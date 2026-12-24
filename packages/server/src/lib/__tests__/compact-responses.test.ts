import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// What the most-called tools put in the client's context: no field an agent
// does not use, and a hook block that stays silent on unrelated prompts.
const root = mkdtempSync(path.join(os.tmpdir(), 'cortexmd-compact-'));
process.env.BRAIN_VAULT = root;
process.env.DATA_DIR = path.join(root, 'data');
process.env.EMBEDDINGS_DATA_DIR = path.join(root, 'data', 'embeddings');
process.env.API_KEY = 'test-compact';
process.env.DASHBOARD_PASSWORD = 'test-compact';
process.env.ENABLE_EMBEDDINGS = 'false';

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createServer } = await import('../../mcp-server.js');
const { createNote } = await import('../vault.js');
const { rebuildIndex } = await import('../search.js');
const { recallForHook } = await import('../recall-api.js');

const client = new Client({ name: 'compact-test', version: '0' });

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const res = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> };
  return JSON.parse(res.content[0].text);
}

const NOTE = 'Projects/quokka.md';
const TEXT = '---\ntitle: Quokka migration plan\ntype: project\n---\n\nThe quokkaflux pipeline moves in March. See [[Projects/other]] and [[Projects/other]].\n';

beforeAll(async () => {
  await createNote(NOTE, TEXT);
  // Enough notes for the hook's confidence floor to apply (200).
  const words = ['garden', 'invoice', 'printer', 'holiday', 'router', 'recipe', 'budget', 'lecture', 'bicycle', 'concert'];
  for (let i = 0; i < 220; i++) {
    const w = (k: number) => words[(i * k + k) % words.length];
    await createNote(`Notes/n${i}.md`, `---\ntitle: ${w(1)} ${i}\ntype: note\n---\n\nAbout the ${w(1)}, the ${w(3)} and a ${w(7)} to plan before number ${i}.\n`);
  }
  await rebuildIndex();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ profile: 'adaptive' }).connect(b);
  await client.connect(a);
}, 60_000);
afterAll(async () => { await client.close(); rmSync(root, { recursive: true, force: true }); });

describe('notes_get', () => {
  it('returns the note once: no parsed copy of what content already holds', async () => {
    const res = await call('notes_get', { path: NOTE });
    expect(Object.keys(res)).toEqual(['path', 'etag', 'content']);
    expect(res.content).toBe(TEXT);
  });

  it('adds frontmatter and links on request', async () => {
    const res = await call('notes_get', { path: NOTE, parsed: true });
    expect(res.frontmatter).toMatchObject({ type: 'project' });
    expect(res.linksOut).toEqual(['Projects/other']);
  });
});

describe('notes_get on a long note', () => {
  it('comes in pages that add up to the note, without an etag', async () => {
    const long = `---\ntitle: Long\ntype: note\n---\n\n${'a line of text\n'.repeat(7000)}`;
    await createNote('Notes/long.md', long);
    let offset = 0, text = '', pages = 0;
    for (;;) {
      const res = await call('notes_get', { path: 'Notes/long.md', offset });
      expect(res.etag).toBeUndefined();
      expect(res.content.length).toBeLessThanOrEqual(40_000);
      expect(res.partial).toMatchObject({ offset, total: long.length });
      text += res.content; pages++;
      offset = res.partial.end;
      if (offset === long.length) break;
    }
    expect(pages).toBe(3);
    expect(text).toBe(long);
    const all = await call('notes_get', { path: 'Notes/long.md', limit: 1_000_000 });
    expect(all.content).toBe(long);
    expect(all.etag).toBeTruthy();
  });
});

describe('notes_search', () => {
  it('returns path, title, snippet and score, ten hits by default', async () => {
    const { results } = await call('notes_search', { query: 'garden' });
    expect(results).toHaveLength(10);
    for (const r of results) expect(['path', 'title', 'snippet', 'score']).toEqual(expect.arrayContaining(Object.keys(r)));
    expect((await call('notes_search', { query: 'garden', limit: 15 })).results).toHaveLength(15);
  });
});

describe('tool_search', () => {
  it('returns at most three tools, with a usable schema', async () => {
    const res = await call('tool_search', { query: 'list tags' });
    expect(Object.keys(res)).toEqual(['results', 'invoke']);
    expect(res.results.length).toBeGreaterThan(0);
    expect(res.results.length).toBeLessThanOrEqual(3);
    for (const r of res.results) {
      expect(r.inputSchema.type).toBe('object');
      // A tool without parameters used to come back as a dump of zod internals.
      expect(JSON.stringify(r.inputSchema)).not.toMatch(/_def|typeName|\$schema/);
    }
  });
});

describe('unasked-for recall', () => {
  it('injects the note a prompt is about, and nothing for an unrelated prompt', async () => {
    const hit = await recallForHook({ query: 'when does the quokkaflux pipeline move' });
    expect(hit.notes.map((n) => n.path)).toContain(NOTE);
    const miss = await recallForHook({ query: 'please plan the next refactoring of the parser' });
    expect([...miss.memories, ...miss.notes]).toEqual([]);
  });

  it('still answers a search somebody asked for', async () => {
    const asked = await recallForHook({ query: 'please plan the next refactoring of the parser' }, new Date(), { solicited: true });
    expect(asked.memories.length + asked.notes.length).toBeGreaterThan(0);
  });
});
