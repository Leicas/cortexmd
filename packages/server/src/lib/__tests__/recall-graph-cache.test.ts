import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = mkdtempSync(path.join(os.tmpdir(), 'cortexmd-graphcache-'));
const vault = path.join(root, 'vault');
mkdirSync(vault, { recursive: true });
process.env.BRAIN_VAULT = vault;
process.env.DATA_DIR = path.join(root, 'data');
process.env.EMBEDDINGS_DATA_DIR = path.join(root, 'data', 'embeddings');
process.env.API_KEY = 'test-graphcache';
process.env.DASHBOARD_PASSWORD = 'test-graphcache';
process.env.ENABLE_EMBEDDINGS = 'false';
process.env.LOG_LEVEL = 'silent';

const builds = vi.fn();
vi.mock('../graph-recall.js', async (original) => {
  const real = await original<typeof import('../graph-recall.js')>();
  return { ...real, buildRecallGraph: (i: any) => { builds(); return real.buildRecallGraph(i); } };
});
const { rebuildIndex, indexNote, removeFromIndex, hybridSearch } = await import('../search.js');

afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (p: string, fm: string, body: string) => writeFileSync(path.join(vault, p), `---\n${fm}\n---\n${body}\n`);
const neighbours = async () =>
  (await hybridSearch('zebra', { limit: 10, graph: true } as any)).filter((r) => r.graphScore > 0).map((r) => r.path);

describe('recall graph cache', () => {
  it('survives heat/access writes and follows every link, title and path change', async () => {
    write('a.md', 'title: Stripes\nheat_score: 3', 'zebra zebra, see [[b]]');
    write('b.md', 'title: Hay', 'dry grass');
    write('c.md', 'title: Water', 'river');
    await rebuildIndex();
    expect(await neighbours()).toContain('b.md');
    expect(builds).toHaveBeenCalledTimes(1);

    write('a.md', 'title: Stripes\nheat_score: 9', 'zebra zebra, see [[b]]');
    await indexNote('a.md');
    expect(await neighbours()).toContain('b.md');
    expect(builds).toHaveBeenCalledTimes(1);

    write('a.md', 'title: Stripes\nheat_score: 9', 'zebra zebra, see [[c]]');
    await indexNote('a.md');
    const after = await neighbours();
    expect(after).toContain('c.md');
    expect(after).not.toContain('b.md');

    removeFromIndex('c.md');
    expect(await neighbours()).not.toContain('c.md');
  });
});
