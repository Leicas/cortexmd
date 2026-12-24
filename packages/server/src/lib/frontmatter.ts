import matter from 'gray-matter';
import { v4 as uuidv4 } from 'uuid';

/**
 * Disable gray-matter's process-global parse cache. `matter(str)` (no options)
 * memoizes every input in `matter.cache[str]` FOREVER — the full raw note as
 * the key, plus a `file` object holding a Buffer copy of it (`orig`), the body
 * and the parsed data. Every index rebuild, rescan and note edit adds an entry
 * and nothing ever evicts one, so a 10k-note vault carried a second (and third)
 * copy of every note version it had ever parsed. Parsing frontmatter is cheap;
 * the cache only ever hit for byte-identical re-parses. Installed here because
 * this module is imported by everything that indexes notes; it applies to
 * every `matter()` caller in the process (the module is a singleton).
 */
export function disableGrayMatterCache(): void {
  const m = matter as unknown as { cache: Record<string, unknown> };
  m.cache = new Proxy(Object.create(null) as Record<string, unknown>, {
    get: () => undefined,
    set: () => true,
    has: () => false,
  });
}
disableGrayMatterCache();

/**
 * Parse YAML front-matter from markdown content.
 */
export function parseFrontmatter(content: string): {
  data: Record<string, any>;
  body: string;
} {
  const { data, content: body } = matter(content);
  return { data, body };
}

const FRONTMATTER_BLOCK = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const KEY_LINE = /^([A-Za-z_][\w -]*?):(?:[ \t]+(.*))?$/;

/**
 * Keys that end a damaged block. Only names this vault really uses: the text
 * that spilled out of a block often looks like `word: more text` itself.
 */
const KNOWN_KEYS = new Set([
  'id', 'type', 'title', 'status', 'owner', 'created', 'updated', 'last_updated', 'date', 'due', 'due_date',
  'priority', 'project', 'tags', 'aliases', 'description', 'summary', 'category', 'importance', 'source',
  'temperature', 'heat_score', 'last_temp_refresh', 'last_accessed', 'last_decayed', 'decay_origin_at',
  'access_count', 'related', 'auto_related', 'entities', 'consolidated_from', 'auto_reconciled', 'contradicts',
  'context', 'agent', 'machine', 'client', 'memory_kind', 'code_refs', 'valid_from', 'valid_to',
  'superseded_by', 'supersedes', 'archived',
  'email_id', 'gmail_id', 'email_label', 'subject', 'from_email', 'domain', 'match_confidence', 'match_reason',
  'suggested_entity', 'matched_entity', 'summary_snippet', 'actionable', 'thread',
]);

function parseYamlBlock(yaml: string): Record<string, any> | undefined {
  try {
    const { data } = matter(`---\n${yaml}\n---\n`);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Undo the damage done to one spilled line: list dash, stray quotes, `https: //`. */
function cleanSpilled(line: string): string {
  return line
    .trim()
    .replace(/^- /, '')
    .replace(/^(['"])(.*)\1$/, (_m, q: string, inner: string) => (q === "'" ? inner.replace(/''/g, "'") : inner))
    .replace(/\b(https?): \/\//g, '$1://');
}

/**
 * Best-effort reading of front-matter that is not valid YAML.
 *
 * The usual damage: a tool re-wrote the block line by line and dropped the
 * indentation, so the text of `description: >-` or the items of a list sit at
 * column 0. Each `key:` is parsed on its own; when that fails, its following
 * lines are taken as its text (or as list items when the header is empty).
 */
export function salvageFrontmatter(block: string): Record<string, any> {
  const lines = block.split(/\r?\n/);
  const data: Record<string, any> = {};
  let i = 0;
  while (i < lines.length) {
    const head = KEY_LINE.exec(lines[i]);
    if (!head) { i++; continue; }
    const key = head[1];
    const value = (head[2] ?? '').trim();
    const open = value === '' || /^[>|][+-]?\d*$/.test(value);
    const start = i++;
    while (i < lines.length) {
      const next = KEY_LINE.exec(lines[i]);
      if (next && (!open || KNOWN_KEYS.has(next[1]))) break;
      i++;
    }
    const whole = parseYamlBlock(lines.slice(start, i).join('\n'));
    const spilled = lines.slice(start + 1, i).map(cleanSpilled).filter(Boolean);
    let parsed: unknown;
    if (whole && Object.keys(whole).length === 1 && key in whole) {
      parsed = whole[key];
    } else if (open) {
      parsed = value === '' ? spilled : spilled.join(' ');
    } else {
      const single = parseYamlBlock(lines[start]);
      const first = single && key in single ? single[key] : value;
      parsed = spilled.length > 0 ? [String(first), ...spilled].join(' ') : first;
    }
    // A repeated key keeps its last non-empty value.
    if (parsed !== null && parsed !== undefined && parsed !== '') data[key] = parsed;
    else if (!(key in data)) data[key] = parsed ?? null;
  }
  return data;
}

/**
 * `parseFrontmatter` for READ paths (index, notes_get, listings): a note with
 * invalid YAML is still returned, with the properties that could be salvaged
 * and the parse error. Never use it before writing a note back — the strict
 * parser throwing is what protects a damaged block from being overwritten.
 */
export function parseFrontmatterLenient(content: string): {
  data: Record<string, any>;
  body: string;
  error?: string;
} {
  try {
    return parseFrontmatter(content);
  } catch (err) {
    const m = FRONTMATTER_BLOCK.exec(content);
    const error = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    if (!m) return { data: {}, body: content, error };
    return { data: salvageFrontmatter(m[1]), body: content.slice(m[0].length), error };
  }
}

/**
 * Serialize front-matter data and body back into a markdown string.
 */
export function stringifyFrontmatter(
  data: Record<string, any>,
  body: string,
): string {
  return matter.stringify(body, data);
}

/**
 * Ensure the front-matter data object has an `id` field; add a UUID v4 if missing.
 */
export function ensureId(data: Record<string, any>): Record<string, any> {
  if (!data.id) {
    return { ...data, id: uuidv4() };
  }
  return data;
}
