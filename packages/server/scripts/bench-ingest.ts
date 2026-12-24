/**
 * Ingest benchmark at production scale (synthetic data, throwaway data dir).
 *
 *   npx tsx scripts/bench-ingest.ts [--repos 110] [--files 92] [--changed 97] [--json]
 *
 * Seeds a code DB shaped like the live one (~87k symbols, ~489k call edges,
 * ~27% resolved), then re-ingests one repo with `--changed` modified files via
 * the real `code_ingest_repo` handler. Reports the handler's wall time and the
 * longest event-loop stall, which is what every other client waits for.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const arg = (name: string, dflt: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const REPOS = arg('repos', 110);
const FILES = arg('files', 92);
const SYMS = arg('symbols', 8.6);
const CALLS = arg('calls', 5.6);
const CHANGED = arg('changed', 97);
const TARGET_FILES = arg('target-files', 258);

const dir = mkdtempSync(join(tmpdir(), 'bench-ingest-'));
process.env.API_KEY ??= 'bench-key-not-a-secret-000';
process.env.DASHBOARD_PASSWORD ??= 'bench-dashboard';
process.env.DATA_DIR = dir;
process.env.BRAIN_VAULT = join(dir, 'vault');
process.env.VAULT_PATH = join(dir, 'vault');
process.env.MACHINE_ID = 'bench';
process.env.LOG_LEVEL = 'error';

const { getCodeDb, closeCodeDb } = await import('../src/lib/code-nav/db.js');
const { registerCodeIngestRepo } = await import('../src/tools/code-nav.js');

const hex = (n: number): string => n.toString(16).padStart(16, '0');
const sha = (r: number): string => hex(r + 1) + '0'.repeat(24);

interface Sym { id: string; name: string; parent: string | null }
/** Deterministic file content: ids depend on repo/file/index and revision. */
function makeFile(r: number, f: number, rev: number) {
  const n = Math.max(1, Math.round(SYMS + ((f % 5) - 2)));
  const syms: Sym[] = [];
  for (let s = 0; s < n; s++) {
    // A changed file keeps most symbols but gives one a new signature (new id).
    const v = s === 0 ? rev : 0;
    const id = hex((r + 1) * 1e10 + f * 1e5 + s * 100 + v);
    syms.push({ id, name: `sym_${r}_${f}_${s}`, parent: s > 1 ? syms[1].id : null });
  }
  const calls = syms.flatMap((s, i) =>
    Array.from({ length: Math.round(CALLS) }, (_, c) => ({
      caller_id: s.id,
      // ~27% resolve inside the repo; the rest are builtins / library calls.
      callee_name: (i * 7 + c * 3 + f) % 100 < 27 ? `sym_${r}_${(f * 3 + c) % FILES}_0` : `lib_${(i + c * 13 + f) % 400}`,
      call_line: i * 10 + c,
    })),
  );
  return {
    relative_path: `src/f${f}.ts`,
    language: 'typescript',
    content_hash: `h${r}-${f}-${rev}`,
    size_bytes: 1000,
    symbols: syms.map((s, i) => ({
      id: s.id, name: s.name, kind: 'function', qualified_name: s.name,
      signature: `function ${s.name}()`, docstring: null,
      start_line: i * 10, end_line: i * 10 + 9, parent_id: s.parent, content_hash: s.id,
    })),
    calls,
    imports: [{ imported_name: `lib_${f % 400}`, source_module: `pkg-${f % 30}` }],
  };
}

type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
let handler!: Handler;
registerCodeIngestRepo({ tool: (...a: unknown[]) => { handler = a[a.length - 1] as Handler; } } as never);

// ── Seed directly in SQL (one ingest per repo would itself be quadratic) ──
const db = getCodeDb();
const t0 = performance.now();
db.pragma('foreign_keys = OFF');
db.transaction(() => {
  const repo = db.prepare(`INSERT INTO repos (id, slug, git_origin, first_commit_sha, created_at) VALUES (?,?,NULL,?,0)`);
  const file = db.prepare(`INSERT INTO files (repo_id, relative_path, content_hash, language, size_bytes, indexed_at) VALUES (?,?,?,?,?,0)`);
  const sym = db.prepare(`INSERT INTO symbols (id, repo_id, relative_path, name, kind, qualified_name, signature, docstring, start_line, end_line, parent_id, content_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const call = db.prepare(`INSERT OR IGNORE INTO calls (caller_id, callee_name, callee_id, call_line) VALUES (?,?,?,?)`);
  const imp = db.prepare(`INSERT INTO file_imports (repo_id, relative_path, imported_name, source_module) VALUES (?,?,?,?)`);
  for (let r = 0; r < REPOS; r++) {
    const rid = sha(r).slice(0, 16);
    repo.run(rid, `repo-${r}`, sha(r));
    const nFiles = r === 0 ? TARGET_FILES : FILES;
    for (let f = 0; f < nFiles; f++) {
      const x = makeFile(r, f, 0);
      file.run(rid, x.relative_path, x.content_hash, x.language, x.size_bytes);
      for (const s of x.symbols) sym.run(s.id, rid, x.relative_path, s.name, s.kind, s.qualified_name, s.signature, s.docstring, s.start_line, s.end_line, s.parent_id, s.content_hash);
      for (const c of x.calls) call.run(c.caller_id, c.callee_name, null, c.call_line);
      for (const i of x.imports) imp.run(rid, x.relative_path, i.imported_name, i.source_module);
    }
  }
  db.exec(`UPDATE calls SET callee_id = (SELECT s.id FROM symbols s WHERE s.name = calls.callee_name) WHERE callee_name LIKE 'sym_%'`);
})();
db.pragma('foreign_keys = ON');
const count = (q: string): number => (db.prepare(q).get() as { c: number }).c;
const shape = {
  symbols: count('SELECT COUNT(*) c FROM symbols'),
  calls: count('SELECT COUNT(*) c FROM calls'),
  unresolved: count('SELECT COUNT(*) c FROM calls WHERE callee_id IS NULL'),
  seedMs: Math.round(performance.now() - t0),
};

// ── Re-ingest repo 0 with CHANGED modified files, watching the event loop ──
const files = Array.from({ length: TARGET_FILES }, (_, f) => makeFile(0, f, f < CHANGED ? 1 : 0));
let maxStall = 0;
let last = performance.now();
const tick = setInterval(() => {
  const now = performance.now();
  maxStall = Math.max(maxStall, now - last - 5);
  last = now;
}, 5);
await new Promise((r) => setTimeout(r, 50));
maxStall = 0;
last = performance.now();
const start = performance.now();
const res = await handler({
  slug: 'repo-0', first_commit_sha: sha(0), repo_id: sha(0).slice(0, 16),
  machine_id: 'bench', abs_path: '/bench/repo-0', files, full_replace: true,
}, {});
const wallMs = performance.now() - start;
await new Promise((r) => setTimeout(r, 50));
clearInterval(tick);

const out = {
  ...shape,
  ok: !res.isError,
  detail: res.content[0].text.slice(0, 200),
  ingestMs: Math.round(wallMs),
  maxEventLoopStallMs: Math.round(maxStall),
  unresolvedAfter: count('SELECT COUNT(*) c FROM calls WHERE callee_id IS NULL'),
  // Order-independent fingerprint of the resolved graph, to compare versions.
  edgeChecksum: count(`SELECT SUM(LENGTH(callee_id) + unicode(SUBSTR(callee_id, -1)) * call_line) c FROM calls WHERE callee_id IS NOT NULL`),
};
console.log(JSON.stringify(out, null, 2));
closeCodeDb();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
