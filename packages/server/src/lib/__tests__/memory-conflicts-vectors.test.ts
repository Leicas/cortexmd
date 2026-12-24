import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = mkdtempSync(path.join(os.tmpdir(), 'cortexmd-conflicts-'));
const vault = path.join(root, 'vault');
mkdirSync(path.join(vault, 'Memories'), { recursive: true });
process.env.BRAIN_VAULT = vault;
process.env.DATA_DIR = path.join(root, 'data');
process.env.EMBEDDINGS_DATA_DIR = path.join(root, 'data', 'embeddings');
process.env.API_KEY = 'test-conflicts';
process.env.DASHBOARD_PASSWORD = 'test-conflicts';
process.env.ENABLE_EMBEDDINGS = 'false';
process.env.LOG_LEVEL = 'silent';

const { config } = await import('../../config.js');
const emb = await import('../embeddings.js');
const { rebuildIndex, getDocMeta } = await import('../search.js');
const { detectMemoryConflicts } = await import('../memory.js');
const hnswlib: any = await import('hnswlib-node');

afterAll(() => { emb.__embeddingsTestHooks.reset(); rmSync(root, { recursive: true, force: true }); });

describe('detectMemoryConflicts', () => {
  it('compares against the stored vectors: one model pass, whatever the number of candidates', async () => {
    for (let i = 0; i < 30; i++) {
      const text = i === 7
        ? 'Nightly snapshots remain switched off, operators forbid them ([[Atlas]]).'
        : `Unrelated remark number ${i} concerning [[Atlas]].`;
      writeFileSync(path.join(vault, 'Memories', `m${i}.md`), `---\ntype: memory\ntitle: note ${i}\n---\n${text}\n`);
    }
    await rebuildIndex();
    let calls = 0;
    // Topic model: backups on one axis, everything else on another.
    const embed = (t: string) => {
      calls++;
      const v = new Array(config.embeddingDimension).fill(0);
      v[/backup|snapshot/i.test(t) ? 0 : 1] = 1;
      return v;
    };
    emb.__embeddingsTestHooks.install({ embed, hnsw: (hnswlib.default ?? hnswlib).HierarchicalNSW, capacity: 200 });
    await emb.buildFullIndex(new Map([...getDocMeta()].map(([p, m]) => [p, { title: m.title, content: m.content }])));

    calls = 0;
    const found = await detectMemoryConflicts('[[Atlas]] backups run every evening since Monday.');
    expect(found.map((f) => f.path)).toEqual(['Memories/m7.md']);
    expect(calls).toBe(1);
  });
});
