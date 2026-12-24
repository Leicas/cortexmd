/**
 * Bitemporal knowledge-graph recall integration (v1) — supersession detection
 * at ingest + as-of note-validity filtering at recall.
 *
 * DORMANCY (two independent, non-negotiable safety gates):
 *   1. Ingest supersession + note-validity stamping run ONLY when
 *      `config.bitemporalKg` is true. `runSupersessionPass` / `runSupersessionForNotes`
 *      short-circuit to a no-op when the flag is off, so with the flag off
 *      ingestion behaves exactly as it does today.
 *   2. As-of recall filtering (`withinWindow` / `filterByAsOf`) is applied by
 *      `search.ts` ONLY when an `asOf` argument is supplied. Normal production
 *      recall passes no `asOf`, so it behaves exactly as today.
 *
 * Never hard-deletes: supersession CLOSES the earlier fact (sets event-time
 * `valid_to`, transaction-time `invalidated_at`, and the `superseded_by` link
 * via KG-core's `kgSupersede`) and stamps the earlier SOURCE note's frontmatter
 * with `valid_to` / `superseded_by`. History is preserved on both sides.
 */
import { config } from '../config.js';
import { logger } from './logger.js';
import {
  kgAddTriple,
  kgSupersede,
  kgQueryEntity,
  isKgInitialized,
} from './knowledge-graph.js';
import { readNote, writeNote } from './vault.js';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { indexNote } from './search.js';
import { extractTypedFacts, SINGLE_VALUED_TYPED } from './memory-extractor.js';

/**
 * Single-valued (functional) predicate allowlist. Only a fact whose predicate
 * is in this set triggers supersession — i.e. relations where the object is
 * expected to change over time and the LATEST value replaces the prior one
 * (an office location, a role holder, a chosen database). Multi-valued
 * predicates emitted elsewhere (`mentions_person`, `co_mentioned`, `tagged`,
 * `links_to`, `in_collection`) are deliberately absent: they must NEVER
 * supersede, so the additive `kgAddTriple` path continues to own them.
 */
export const SINGLE_VALUED: ReadonlySet<string> = new Set([
  'located_in',
  'office_location',
  'tech_lead_of',
  'leads',
  'role_of',
  'primary_database',
  'uses_database',
  'status_of',
  'assigned_to',
  'reports_to',
  // Typed predicates from memory-extractor.ts extractTypedFacts (decision /
  // fact notes only). runs_on / depends_on / replaced_by are multi-valued:
  // never here ("runs on server-2" and "runs on CPU" are both true).
  'version_is',
  'owned_by',
  'located_at',
]);

export interface DerivedFact {
  subject: string;
  predicate: string;
  object: string;
  /** Event time (ISO date/instant) the fact became true — the note's valid_from/date. */
  validFrom: string;
  /** Source note path. */
  source: string;
}

/**
 * A single prose→triple extraction rule. `build` receives the regex match's
 * named groups and returns a `{subject, predicate, object}` (or null to skip),
 * so a rule can derive the subject from a captured group (e.g. project name)
 * rather than a fixed literal. `predicate` MUST be in {@link SINGLE_VALUED}.
 */
interface ExtractRule {
  re: RegExp;
  build: (groups: Record<string, string>, ctx: RuleContext) => { subject: string; predicate: string; object: string } | null;
}

interface RuleContext {
  /** The sentence the rule matched in. */
  sentence: string;
  /** The one project the note is about, when that is unambiguous. */
  project?: string;
}

// Words that name no particular thing: "the office", "our new service".
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'our', 'my', 'your', 'their', 'his', 'her', 'its', 'this', 'that', 'each', 'every', 'any', 'some',
  'and', 'or', 'but', 'so', 'if', 'for', 'of', 'in', 'on', 'at', 'to', 'by', 'with', 'from', 'as',
  'new', 'old', 'main', 'other', 'same', 'whole', 'entire', 'current', 'primary', 'production', 'prod', 'staging', 'dev', 'test', 'local',
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'notre', 'mon', 'ma', 'ce', 'cette', 'nouveau', 'nouvelle',
]);

// Nouns that are a KIND of thing, not a thing. A fact about "the server" in one
// note says nothing about "the server" of another note.
const GENERIC_NOUNS: ReadonlySet<string> = new Set([
  'server', 'service', 'app', 'application', 'api', 'backend', 'frontend', 'site', 'website', 'platform', 'project',
  'database', 'db', 'model', 'system', 'tool', 'script', 'bot', 'agent', 'dashboard', 'version', 'build', 'release',
  'image', 'container', 'package', 'library', 'plugin', 'extension', 'office', 'team', 'repo', 'repository', 'it',
  'serveur', 'application', 'projet', 'base', 'outil', 'bureau', 'équipe', 'equipe', 'site', 'modèle', 'modele', 'dépôt', 'depot',
]);

/** True when a subject names a kind of thing only ("the server", "main app"). */
export function isGenericSubject(subject: string): boolean {
  const words = subject.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((w) => GENERIC_WORDS.has(w) || GENERIC_NOUNS.has(w));
}

/**
 * The single project a note is about: frontmatter `project`, else the only
 * `[[Projects/x]]` link in its body. Undefined when there is none or several.
 */
export function noteProject(frontmatter: Record<string, unknown>, body: string): string | undefined {
  if (typeof frontmatter.project === 'string' && frontmatter.project.trim()) {
    return frontmatter.project.replace(/^\[\[|\]\]$/g, '').replace(/^Projects\//i, '').split('|')[0].trim().toLowerCase() || undefined;
  }
  const names = new Set<string>();
  for (const m of body.matchAll(/\[\[Projects\/([^\]|#]+)/gi)) names.add(m[1].trim().replace(/\.md$/i, '').toLowerCase());
  return names.size === 1 ? [...names][0] : undefined;
}

/**
 * The named component a database sentence is about ("for the billing service"),
 * else the note's project, else null: with no known subject the sentence must
 * not produce a fact. It used to be a literal 'billing service', so one
 * project's database choice closed every other project's.
 */
function databaseSubject(ctx: RuleContext): string | null {
  const names = new Set<string>();
  for (const m of ctx.sentence.matchAll(/([A-Za-z0-9][\w-]*)\s+(service|project|app|application|api|backend|platform|site|server)\b/gi)) {
    if (!isGenericSubject(m[1])) names.add(`${m[1]} ${m[2]}`.toLowerCase());
  }
  if (names.size > 1) return null;
  const named = [...names][0];
  if (named) return ctx.project && !named.startsWith(`${ctx.project} `) ? `${named} (${ctx.project})` : named;
  return ctx.project ? `${ctx.project} project` : null;
}

/** "the engineering team office" → "engineering team office"; a bare "the office" needs the note's project. */
function officeSubject(mods: string | undefined, ctx: RuleContext): string | null {
  const words = (mods ?? '').toLowerCase().split(/\s+/).filter((w) => w && !GENERIC_WORDS.has(w));
  if (words.length > 0) return `${words.join(' ')} office`;
  return ctx.project ? `${ctx.project} office` : null;
}

/**
 * Normalize a captured "Building X[, floor N]" phrase to its stable building
 * designator ("Building X"), dropping any floor clause. This keeps the
 * single-valued object key stable so "moved to Building C, floor 3" and a later
 * "office is in Building C" resolve to the SAME object (no spurious
 * supersession), while a genuine move to "Building D" still supersedes.
 */
function normalizeBuilding(raw: string): string {
  return raw.replace(/,?\s+floor\s+\d+\s*$/i, '').trim();
}

// Deterministic (no-LLM) relation rules covering the eval scenario families:
// office/location moves, tech-lead role changes, and primary-database choices.
// Each rule maps a sentence to a single-valued (subject, predicate, object).
// Facts that match nothing produce no triple — recall then falls back to
// today's behavior for that note (still counts toward recallAtK).
const EXTRACT_RULES: ExtractRule[] = [
  // "the office moved to Building C" / "office has moved to Building C, floor 3"
  {
    re: /(?<mods>(?:[\w-]+\s+){0,3})office\s+(?:has\s+)?moved\s+to\s+(?<obj>Building\s+[A-Za-z0-9]+(?:,?\s+floor\s+\d+)?)/i,
    build: (g, ctx) => {
      const subject = officeSubject(g.mods, ctx);
      return subject ? { subject, predicate: 'office_location', object: normalizeBuilding(g.obj) } : null;
    },
  },
  // "the office is located in Building A" / "office is in Building A, floor 3"
  {
    re: /(?<mods>(?:[\w-]+\s+){0,3})office\s+is\s+(?:located\s+)?in\s+(?<obj>Building\s+[A-Za-z0-9]+(?:,?\s+floor\s+\d+)?)/i,
    build: (g, ctx) => {
      const subject = officeSubject(g.mods, ctx);
      return subject ? { subject, predicate: 'office_location', object: normalizeBuilding(g.obj) } : null;
    },
  },
  // "<Person> is (now) the tech lead of (the) <Project>" — subject is the
  // project (the thing whose lead changes), object is the person.
  {
    re: /(?<person>[A-Z][a-zA-Z]+)\s+is\s+(?:now\s+)?the\s+tech\s+lead\s+of\s+(?:the\s+)?(?<proj>[A-Za-z0-9][\w-]*)/i,
    build: (g) => (isGenericSubject(g.proj) ? null : { subject: `${g.proj.trim()} project`, predicate: 'tech_lead_of', object: g.person.trim() }),
  },
  // "<Person> now leads (the) <Project>"
  {
    re: /(?<person>[A-Z][a-zA-Z]+)\s+now\s+leads\s+(?:the\s+)?(?<proj>[A-Za-z0-9][\w-]*)/i,
    build: (g) => (isGenericSubject(g.proj) ? null : { subject: `${g.proj.trim()} project`, predicate: 'tech_lead_of', object: g.person.trim() }),
  },
  // "use Postgres as the primary database" / "chose Postgres as our primary db"
  {
    re: /(?:use|using|chose|choosing|switched\s+to|migrated\s+to)\s+(?<obj>[A-Za-z0-9][\w-]*)\s+as\s+(?:the|our)\s+primary\s+(?:database|db)/i,
    build: (g, ctx) => {
      const subject = databaseSubject(ctx);
      return subject ? { subject, predicate: 'primary_database', object: g.obj.trim() } : null;
    },
  },
  // "primary database is now Postgres" / "primary db is Postgres"
  {
    re: /primary\s+(?:database|db)\s+is\s+(?:now\s+)?(?<obj>[A-Za-z0-9][\w-]*)/i,
    build: (g, ctx) => {
      const subject = databaseSubject(ctx);
      return subject ? { subject, predicate: 'primary_database', object: g.obj.trim() } : null;
    },
  },
];

/**
 * Extract single-valued facts from a note's prose. Deterministic and
 * unit-testable. Runs each rule against the body; only rules producing a
 * predicate in {@link SINGLE_VALUED} yield a fact. Never throws.
 *
 * `validFrom` and `source` are left blank here (the caller fills them from the
 * note's frontmatter/path) — `extractFacts` is purely the prose→triple step.
 *
 * `project` scopes sentences that do not name their subject; without it they
 * yield nothing.
 */
export function extractFacts(noteTitle: string, body: string, project?: string): Array<{ subject: string; predicate: string; object: string }> {
  const sentences = `${noteTitle}\n${body}`.split(/\n+|(?<=[.!?;])\s+/);
  const out: Array<{ subject: string; predicate: string; object: string }> = [];
  const seen = new Set<string>();
  try {
    for (const rule of EXTRACT_RULES) {
      let m: RegExpExecArray | null = null;
      let sentence = '';
      for (sentence of sentences) if ((m = rule.re.exec(sentence))) break;
      if (!m) continue;
      const groups = (m.groups ?? {}) as Record<string, string>;
      const fact = rule.build(groups, { sentence, project });
      if (!fact) continue;
      if (!fact.subject || !fact.object) continue;
      if (!SINGLE_VALUED.has(fact.predicate)) continue;
      const key = `${fact.subject}\u0000${fact.predicate}\u0000${fact.object}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(fact);
    }
  } catch (err) {
    logger.warn('extractFacts failed', { error: err instanceof Error ? err.message : String(err) });
  }
  return out;
}

export interface SupersessionResult {
  applied: boolean;
  /** Vault paths of EARLIER notes whose frontmatter was stamped with valid_to/superseded_by. */
  stamped: string[];
}

/**
 * Read a note's event start. Prefers explicit `valid_from`, then `date`, then
 * `created` — matching the fallback recall uses in `withinWindow`.
 */
function noteValidFrom(frontmatter: Record<string, unknown>): string | undefined {
  const vf = frontmatter.valid_from;
  if (typeof vf === 'string' && vf) return vf;
  const date = frontmatter.date;
  if (typeof date === 'string' && date) return date;
  const created = frontmatter.created;
  if (typeof created === 'string' && created) return created;
  return undefined;
}

/** A longer note says more than the one fact that changed. */
const SINGLE_FACT_MAX_CHARS = 300;
const SINGLE_FACT_MAX_SENTENCES = 2;

/**
 * True when closing one fact may close the whole note: its text (headings and
 * link-only lines aside) is a sentence or two. `valid_to` hides the NOTE from
 * present-day recall, so stamping a page of facts because one of them changed
 * would lose all the others.
 */
export function isSingleFactNote(body: string): boolean {
  const text = body.split('\n')
    .filter((l) => !/^\s*#/.test(l) && l.replace(/\[\[[^\]]*\]\]|[\s\-*·•,;:|]|related|see also|voir aussi/gi, '') !== '')
    .join('\n').trim();
  if (text.length > SINGLE_FACT_MAX_CHARS) return false;
  return text.split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\d])/u).filter((s) => s.trim()).length <= SINGLE_FACT_MAX_SENTENCES;
}

/**
 * Stamp an EARLIER (superseded) source note's frontmatter with its closing
 * event time and the forward link to the note that replaced it, then re-index
 * so `DocMeta` picks up the new validity window. Best-effort; never throws.
 * Only writes when a value actually changes (idempotent, avoids churn).
 */
async function stampSupersededNote(
  supersededPath: string,
  validTo: string,
  supersededByPath: string,
): Promise<boolean> {
  try {
    const { content } = await readNote(supersededPath);
    const { data, body } = parseFrontmatter(content);
    // The KG row is closed either way; only a one-fact note is hidden with it.
    if (!isSingleFactNote(body)) return false;

    // Only overwrite valid_to when currently unset, so a manually-ended note is
    // never clobbered (mirrors kgSupersede's COALESCE on the KG row).
    let changed = false;
    if (!data.valid_to) {
      data.valid_to = validTo;
      changed = true;
    }
    if (data.superseded_by !== supersededByPath) {
      data.superseded_by = supersededByPath;
      changed = true;
    }
    if (!changed) return false;

    const updated = stringifyFrontmatter(data, body);
    await writeNote(supersededPath, updated);
    // Re-index so hybridSearch(asOf) can see the new window immediately.
    try {
      await indexNote(supersededPath);
    } catch {
      // Index may not be built yet (e.g. eval rebuilds afterward) — non-critical.
    }
    return true;
  } catch (err) {
    logger.warn('stampSupersededNote failed', {
      path: supersededPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Resolve the source note path(s) for a set of superseded triple ids by
 * re-reading the subject's triples from the KG (which carry `id` + `source`).
 * Stays entirely within KG-core's read surface (`kgQueryEntity`) — no direct
 * DB access from this module.
 */
function sourcePathsForSupersededIds(
  subject: string,
  supersededIds: string[],
): Map<string, string> {
  const byId = new Map<string, string>();
  if (supersededIds.length === 0) return byId;
  const wanted = new Set(supersededIds);
  try {
    const { triples } = kgQueryEntity(subject, 'outgoing');
    for (const t of triples) {
      if (!wanted.has(t.id)) continue;
      if (typeof t.source === 'string' && t.source) {
        byId.set(t.id, t.source);
      }
    }
  } catch (err) {
    logger.warn('sourcePathsForSupersededIds failed', {
      subject,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return byId;
}

/**
 * Ingest-time supersession pass for ONE note. DORMANT unless
 * `config.bitemporalKg`. For each single-valued fact derived from the note:
 *   - close any transaction-active KG rival via `kgSupersede` (never deletes);
 *   - stamp each superseded triple's SOURCE note with `valid_to`/`superseded_by`.
 *
 * Returns the paths of earlier notes that were stamped (for logging/eval).
 * Never throws — ingestion must not fail on a bitemporal error.
 */
export async function runSupersessionPass(
  notePath: string,
  frontmatter: Record<string, unknown>,
  body: string,
): Promise<SupersessionResult> {
  if (!config.bitemporalKg) return { applied: false, stamped: [] };
  if (!isKgInitialized()) return { applied: false, stamped: [] };

  const title =
    (typeof frontmatter.title === 'string' && frontmatter.title.trim()) ||
    notePath.replace(/\.md$/, '').split('/').pop() ||
    notePath;
  const validFrom = noteValidFrom(frontmatter) ?? new Date().toISOString().slice(0, 10);

  const project = noteProject(frontmatter, body);
  const facts = extractFacts(title, body, project);
  // Typed single-valued facts (version_is / owned_by / located_at) from
  // deliberate decision / fact notes; email and machine captures yield none.
  for (const t of extractTypedFacts({ body, title, frontmatter, path: notePath })) {
    let subject = t.subject;
    if (isGenericSubject(subject)) {
      if (!project) continue; // "the server": whose?
      subject = `${subject} (${project})`;
    }
    if (t.predicate === 'runs_on') {
      // Multi-valued: recorded, but never closes another fact.
      try { kgAddTriple(subject, t.predicate, t.object, { validFrom, source: notePath }); } catch { /* non-critical */ }
      continue;
    }
    if (!SINGLE_VALUED_TYPED.has(t.predicate)) continue;
    if (facts.some((f) => f.subject === subject && f.predicate === t.predicate)) continue;
    facts.push({ subject, predicate: t.predicate, object: t.object });
  }
  if (facts.length === 0) return { applied: true, stamped: [] };

  const stamped: string[] = [];
  const stampedSet = new Set<string>();

  for (const fact of facts) {
    try {
      const { supersededIds } = kgSupersede(
        fact.subject,
        fact.predicate,
        fact.object,
        validFrom,
        { source: notePath },
      );
      if (supersededIds.length === 0) continue;

      // Recover each superseded triple's source note and stamp it.
      const sources = sourcePathsForSupersededIds(fact.subject, supersededIds);
      for (const supersededPath of sources.values()) {
        // Don't stamp the note we're currently ingesting (self-supersession
        // guard — shouldn't happen since the object differs, but be safe).
        if (supersededPath === notePath) continue;
        if (stampedSet.has(supersededPath)) continue;
        const didStamp = await stampSupersededNote(supersededPath, validFrom, notePath);
        if (didStamp) {
          stampedSet.add(supersededPath);
          stamped.push(supersededPath);
        }
      }
    } catch (err) {
      logger.warn('runSupersessionPass fact failed', {
        notePath,
        predicate: fact.predicate,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { applied: true, stamped };
}

/**
 * Batch supersession pass over a whole scenario's notes (used by the eval
 * harness). Processes notes in `valid_from` order so earlier facts are
 * inserted before later ones supersede them. No-op when the flag is off.
 * Never throws.
 */
export async function runSupersessionForNotes(
  notes: Array<{ path: string; frontmatter: Record<string, unknown>; body: string }>,
): Promise<{ stamped: string[] }> {
  if (!config.bitemporalKg) return { stamped: [] };

  const ordered = [...notes].sort((a, b) => {
    const va = noteValidFrom(a.frontmatter) ?? '';
    const vb = noteValidFrom(b.frontmatter) ?? '';
    if (va < vb) return -1;
    if (va > vb) return 1;
    return 0;
  });

  const stamped: string[] = [];
  for (const note of ordered) {
    const res = await runSupersessionPass(note.path, note.frontmatter, note.body);
    for (const p of res.stamped) stamped.push(p);
  }
  return { stamped };
}

// ── As-of recall filtering ────────────────────────────────────────────────

/**
 * Normalize an ISO date/instant to a comparable form. The eval writes note
 * `date` as `YYYY-MM-DD` and queries with full ISO instants
 * (`2026-02-01T00:00:00Z`). Lexicographic comparison of ISO-8601 strings is
 * order-preserving as long as both sides share a prefix, so we compare on the
 * SHORTER of the two lengths (i.e. day-vs-instant compares by day prefix).
 */
function isoLte(a: string, b: string): boolean {
  const sa = String(a), sb = String(b);
  const n = Math.min(sa.length, sb.length);
  return sa.slice(0, n) <= sb.slice(0, n);
}
function isoLt(a: string, b: string): boolean {
  const sa = String(a), sb = String(b);
  const n = Math.min(sa.length, sb.length);
  return sa.slice(0, n) < sb.slice(0, n);
}

/** A date-ish frontmatter value: an ISO string, or a `Date` (js-yaml parses unquoted timestamps as Date). */
export type IsoLike = string | Date;

/**
 * Coerce a frontmatter date-ish value to an ISO string. js-yaml parses an
 * unquoted `created: 2026-05-30T00:00:00.000Z` as a `Date`, which has no
 * `.slice` — without this coercion the as-of filter crashes on ~every note
 * with an unquoted timestamp. `Date` → `toISOString()`; strings are trimmed;
 * empty / nullish / invalid → `undefined` (treated as "no bound").
 */
export function toIso(v: IsoLike | number | null | undefined): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? undefined : v.toISOString();
  }
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

/**
 * Half-open validity test: a note is valid at instant `asOf` iff
 *   (validFrom is unset OR validFrom <= asOf) AND (validTo is unset OR asOf < validTo).
 * A query exactly at `validFrom` INCLUDES the note; exactly at `validTo`
 * EXCLUDES it — matching the KG's `valid_from <= asOf < valid_to` interval.
 * Accepts `Date` values on every side (coerced via {@link toIso}).
 */
export function withinWindow(
  validFrom: IsoLike | undefined,
  validTo: IsoLike | undefined,
  asOf: IsoLike,
): boolean {
  const vf = toIso(validFrom);
  const vt = toIso(validTo);
  const at = toIso(asOf);
  if (at === undefined) return true; // no usable instant → no filtering
  if (vf && !isoLte(vf, at)) return false; // not yet valid at asOf
  if (vt && !isoLt(at, vt)) return false;  // superseded by asOf
  return true;
}
