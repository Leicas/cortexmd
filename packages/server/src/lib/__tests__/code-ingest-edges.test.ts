import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'ingest-edges-'));
process.env.API_KEY = 'test-ingest-edges';
process.env.DASHBOARD_PASSWORD = 'test-ingest-edges';
process.env.DATA_DIR = dir;
process.env.BRAIN_VAULT = join(dir, 'vault');
process.env.MACHINE_ID = 'server-box';

const { getCodeDb, closeCodeDb } = await import('../code-nav/db.js');
const { registerCodeIngestRepo } = await import('../../tools/code-nav.js');

const LIB = 'a'.repeat(16);
const APP = 'b'.repeat(16);
const OTHER = 'c'.repeat(16);

let ingest: (p: Record<string, unknown>) => Promise<any>;
registerCodeIngestRepo({ tool: (_n: string, _d: string, _s: unknown, h: any) => { ingest = (p) => h(p, {}); } } as any);

let nextId = 0;
const ids = new Map<string, string>();
/** Stable symbol id per "repo/file#name". */
const idOf = (key: string): string => {
  if (!ids.has(key)) ids.set(key, (++nextId).toString(16).padStart(16, '0'));
  return ids.get(key)!;
};

interface File { path: string; rev?: string; symbols: string[]; calls?: Array<[string, string]>; imports?: Array<[string, string]> }
async function push(repo: string, pkg: string, files: File[], workspaces: string[] = []): Promise<void> {
  const res = await ingest({
    repo_id: repo, slug: pkg, git_origin: null, first_commit_sha: repo + '0'.repeat(24),
    machine_id: 'dev', abs_path: `/src/${pkg}`,
    package_workspaces: { name: pkg, workspace_packages: workspaces.map((name) => ({ name, relative_path: name })) },
    full_replace: true,
    files: files.map((f) => ({
      relative_path: f.path, language: 'typescript', content_hash: `${f.path}@${f.rev ?? 1}`, size_bytes: 1,
      symbols: f.symbols.map((name, i) => ({
        id: idOf(`${repo}/${f.path}#${name}`), name, kind: 'function', qualified_name: name, signature: null,
        docstring: null, start_line: i + 1, end_line: i + 1, parent_id: null, content_hash: 'h',
      })),
      calls: (f.calls ?? []).map(([from, to]) => ({ caller_id: idOf(`${repo}/${f.path}#${from}`), callee_name: to, call_line: 1 })),
      imports: (f.imports ?? []).map(([imported_name, source_module]) => ({ imported_name, source_module })),
    })),
  });
  if (res.isError) throw new Error(res.content[0].text);
}
const callee = (repo: string, file: string, from: string, to: string): string | null =>
  (getCodeDb().prepare('SELECT callee_id FROM calls WHERE caller_id=? AND callee_name=?')
    .get(idOf(`${repo}/${file}#${from}`), to) as { callee_id: string | null }).callee_id;

beforeEach(() => {
  closeCodeDb();
  for (const f of ['code.db', 'code.db-wal', 'code.db-shm']) rmSync(join(dir, f), { force: true });
});
afterEach(() => closeCodeDb());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('call edge resolution on ingest', () => {
  it('resolves a unique callee in the same repo, across files', async () => {
    await push(LIB, 'lib', [
      { path: 'a.ts', symbols: ['main'], calls: [['main', 'helper'], ['main', 'console']] },
      { path: 'b.ts', symbols: ['helper'] },
    ]);
    expect(callee(LIB, 'a.ts', 'main', 'helper')).toBe(idOf(`${LIB}/b.ts#helper`));
    expect(callee(LIB, 'a.ts', 'main', 'console')).toBeNull();
  });

  it('leaves an ambiguous name unresolved, and resolves it once it becomes unique', async () => {
    const main = { path: 'a.ts', symbols: ['main'], calls: [['main', 'run']] as Array<[string, string]> };
    await push(LIB, 'lib', [main, { path: 'b.ts', symbols: ['run'] }, { path: 'c.ts', symbols: ['run'] }]);
    expect(callee(LIB, 'a.ts', 'main', 'run')).toBeNull();
    await push(LIB, 'lib', [main, { path: 'b.ts', symbols: ['run'] }]);
    expect(callee(LIB, 'a.ts', 'main', 'run')).toBe(idOf(`${LIB}/b.ts#run`));
  });

  it('never links to a same-named symbol of a repo that is not imported', async () => {
    await push(OTHER, 'other', [{ path: 'o.ts', symbols: ['helper'] }]);
    await push(APP, 'app', [{ path: 'm.ts', symbols: ['main'], calls: [['main', 'helper']] }]);
    expect(callee(APP, 'm.ts', 'main', 'helper')).toBeNull();
  });

  it('relinks importing repos when the imported repo is pushed again', async () => {
    await push(LIB, 'lib', [{ path: 'l.ts', symbols: ['other'] }]);
    await push(APP, 'app', [
      { path: 'm.ts', symbols: ['main'], calls: [['main', 'helper']], imports: [['helper', 'lib']] },
      { path: 'n.ts', symbols: ['noImport'], calls: [['noImport', 'helper']] },
    ], ['lib']);
    expect(callee(APP, 'm.ts', 'main', 'helper')).toBeNull();

    // Only the library changes; the edge lives in the app.
    await push(LIB, 'lib', [{ path: 'l.ts', rev: '2', symbols: ['other', 'helper'] }]);
    expect(callee(APP, 'm.ts', 'main', 'helper')).toBe(idOf(`${LIB}/l.ts#helper`));
    expect(callee(APP, 'n.ts', 'noImport', 'helper')).toBeNull();

    // Re-parsing the library file drops its symbols first: the edge must come back.
    await push(LIB, 'lib', [{ path: 'l.ts', rev: '3', symbols: ['other', 'helper'] }]);
    expect(callee(APP, 'm.ts', 'main', 'helper')).toBe(idOf(`${LIB}/l.ts#helper`));
  });
});
