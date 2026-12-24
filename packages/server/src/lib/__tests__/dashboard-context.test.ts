import { beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../../mcp-server.js';
import { buildContextPayload } from '../../dashboard/model/context.js';
import { recordToolUse, recordToolsListed, resetToolUsage } from '../tool-usage.js';
import { resetSurface } from '../tool-surface.js';
import { STANDARD_TOOLS } from '../tool-profile.js';
import { getToolsMeta } from '../tool-meta.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12);

describe('dashboard Context panel', () => {
  beforeEach(() => { resetToolUsage(); resetSurface(); });

  it('is absent until the tools are registered', () => {
    if (getToolsMeta().length === 0) expect(buildContextPayload({}, NOW)).toBeNull();
    createServer({ profile: 'adaptive' });
    expect(buildContextPayload({}, NOW)).not.toBeNull();
  });

  it('weighs the listed tools against the whole registry', () => {
    createServer({ profile: 'adaptive' });
    const c = buildContextPayload({}, NOW)!;
    expect(c.profile).toBe('adaptive');
    expect(c.listed).toEqual([...STANDARD_TOOLS].sort());
    expect(c.registered).toBeGreaterThan(c.listed.length);
    expect(c.listedTokens).toBeGreaterThan(0);
    expect(c.listedTokens).toBeLessThan(c.registeredTokens / 2);
    expect(c.since).toBeNull();
  });

  it('reports replies in tokens, dropped tools and tools never called', () => {
    createServer({ profile: 'adaptive' });
    recordToolsListed(STANDARD_TOOLS, NOW - 40 * DAY);
    recordToolUse('notes_get', { outChars: 4000 }, NOW - DAY);
    recordToolUse('notes_get', { outChars: 2000 }, NOW);
    recordToolUse('code_sync_pull', { outChars: 500_000 }, NOW); // the CLI's own traffic
    const c = buildContextPayload({ notes_get: { count: 2, lastCalled: NOW }, code_call_chain: { count: 1, lastCalled: NOW - 90 * DAY } }, NOW)!;
    expect(c.tools.notes_get).toEqual({ calls: 2, invoked: 0, tokens: 1500 });
    expect(c.tools.code_sync_pull).toBeUndefined();
    expect(c.since).toBe('2026-12-19');
    expect(c.dropped).toContain('code_call_chain');
    expect(c.listed).not.toContain('code_call_chain');
    expect(c.idle).toContain('memory_store');
    expect(c.idle).not.toContain('notes_get');
    expect(c.neverCalled).toContain('memory_store');
    expect(c.neverCalled).not.toContain('code_call_chain');
  });
});
