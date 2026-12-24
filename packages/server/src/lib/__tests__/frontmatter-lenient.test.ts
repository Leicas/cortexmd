import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = mkdtempSync(path.join(os.tmpdir(), 'cortexmd-lenient-'));
const vault = path.join(root, 'vault');
mkdirSync(path.join(vault, 'Notes'), { recursive: true });
process.env.BRAIN_VAULT = vault;
process.env.DATA_DIR = path.join(root, 'data');
process.env.EMBEDDINGS_DATA_DIR = path.join(root, 'data', 'embeddings');
process.env.API_KEY = 'test-lenient';
process.env.DASHBOARD_PASSWORD = 'test-lenient';
process.env.ENABLE_EMBEDDINGS = 'false';
process.env.LOG_LEVEL = 'silent';
delete process.env.VAULT_RO_PERSO;

const { parseFrontmatter, parseFrontmatterLenient, salvageFrontmatter } = await import('../frontmatter.js');
const { rebuildIndex, getDocMeta, getLastIndexUpdate, getIndexHealth, searchNotes } = await import('../search.js');

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The damage seen in real vaults: indentation lost, so folded text and list
// items sit at column 0 (invented content).
const DAMAGED = `---
type: task
title: Order the lamps
tags:
- lighting
- 'office: desk'
description: >-
Compare three models on price and colour
and see https: //example.com/lamps for sizes.
status: open
heat_score: 51
---
# Order the lamps

Zanzibar supplier, see [[Suppliers]].
`;

describe('parseFrontmatterLenient', () => {
  it('returns exactly what the strict parser returns for valid YAML', () => {
    const ok = '---\ntitle: A\ntags: [x, y]\nnested:\n  a: 1\n---\nBody\n';
    expect(parseFrontmatterLenient(ok)).toEqual(parseFrontmatter(ok));
    expect(parseFrontmatterLenient('no frontmatter')).toEqual(parseFrontmatter('no frontmatter'));
  });

  it('salvages properties, spilled text and body from a damaged block', () => {
    expect(() => parseFrontmatter(DAMAGED)).toThrow();
    const { data, body, error } = parseFrontmatterLenient(DAMAGED);
    expect(error).toBeTruthy();
    expect(data).toMatchObject({ type: 'task', title: 'Order the lamps', status: 'open', heat_score: 51 });
    expect(data.tags).toEqual(['lighting', 'office: desk']);
    expect(data.description).toBe('Compare three models on price and colour and see https://example.com/lamps for sizes.');
    expect(body).toMatch(/^# Order the lamps/);
  });
});

describe('index with a damaged note', () => {
  it('indexes the note, does not touch the file, and does not retry it every tick', async () => {
    const file = path.join(vault, 'Notes', 'lamps.md');
    writeFileSync(file, DAMAGED);
    writeFileSync(path.join(vault, 'Suppliers.md'), '# Suppliers\n');
    await rebuildIndex();
    expect(getDocMeta().get('Notes/lamps.md')).toMatchObject({ title: 'Order the lamps', type: 'task' });
    expect(searchNotes('zanzibar', { limit: 3 }).map((r) => r.path)).toContain('Notes/lamps.md');
    expect(getIndexHealth()[0].otherErrors).toBe(0);

    await rebuildIndex();
    expect(getLastIndexUpdate()!.updated).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
  });
});

describe('salvageFrontmatter on email notes', () => {
  it('keeps the email properties that follow a spilled text', () => {
    const block = [
      'email_id: abc123', 'subject: >-', 'Re: website | fix: menu', "from_email: 'ci@example.com'",
      'summary_snippet: >-', 'Merge request URL:', 'https: //example.com/mr/1 Branches:', "actionable: 'false'", 'status: new',
    ].join('\n');
    expect(salvageFrontmatter(block)).toEqual({
      email_id: 'abc123',
      subject: 'Re: website | fix: menu',
      from_email: 'ci@example.com',
      summary_snippet: 'Merge request URL: https://example.com/mr/1 Branches:',
      actionable: 'false',
      status: 'new',
    });
  });
});
