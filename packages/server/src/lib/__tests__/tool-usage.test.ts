import { describe, it, expect, beforeEach } from 'vitest';
import {
  adaptiveSurface, exportToolUsage, importToolUsage, recordToolsListed, recordToolUse, resetToolUsage,
  runAsInvoked, usageSummary, getFirstAdvertised, RETENTION_DAYS, type AdaptiveInput,
} from '../tool-usage.js';
import { ESSENTIAL_TOOLS, OPTIONAL_TOOLS, STANDARD_TOOLS } from '../tool-profile.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-30T12:00:00Z');

beforeEach(() => resetToolUsage());

describe('usage ledger', () => {
  it('counts calls, returned characters and the sessions behind tool_invoke', async () => {
    recordToolUse('notes_get', { outChars: 100, sessionId: 's1' }, NOW);
    await runAsInvoked(async () => {
      recordToolUse('kg_query', { outChars: 10, sessionId: 's1' }, NOW);
      recordToolUse('kg_query', { outChars: 10, sessionId: 's1' }, NOW);
      recordToolUse('kg_query', { outChars: 10, sessionId: 's2' }, NOW);
    });
    const { tools } = usageSummary(30, NOW);
    expect(tools.notes_get).toEqual({ calls: 1, invoked: 0, invokedSessions: 0, outChars: 100 });
    expect(tools.kg_query).toEqual({ calls: 3, invoked: 3, invokedSessions: 2, outChars: 30 });
  });

  it('sums the window only, and forgets days past the retention', () => {
    recordToolUse('a', { outChars: 1 }, NOW - (RETENTION_DAYS + 5) * DAY);
    recordToolUse('a', { outChars: 1 }, NOW - 40 * DAY);
    recordToolUse('a', { outChars: 1 }, NOW);
    expect(usageSummary(30, NOW).tools.a.calls).toBe(1);
    expect(Object.keys(exportToolUsage().days)).toHaveLength(2);
  });

  it('survives a save / load round trip; a pre-ledger file seeds since when tools were offered', () => {
    recordToolsListed(['a'], NOW);
    const saved = JSON.parse(JSON.stringify(exportToolUsage()));
    resetToolUsage();
    importToolUsage(saved);
    expect(usageSummary(30, NOW).lists).toBe(1);

    resetToolUsage();
    importToolUsage(undefined, { since: NOW - 90 * DAY, advertised: ['code_call_chain'] });
    expect(getFirstAdvertised().code_call_chain).toBe(NOW - 90 * DAY);
  });
});

describe('adaptiveSurface', () => {
  const input = (over: Partial<AdaptiveInput> = {}): AdaptiveInput => ({
    essential: ESSENTIAL_TOOLS,
    optional: OPTIONAL_TOOLS,
    usage: { lists: 0, tools: {} },
    firstAdvertised: {},
    lastCalled: {},
    manifestTokens: () => 200,
    now: NOW,
    ...over,
  });
  const offeredFor = (days: number) => Object.fromEntries(STANDARD_TOOLS.map((t) => [t, NOW - days * DAY]));

  it('is the standard profile on a new server', () => {
    expect(adaptiveSurface(input()).tools.sort()).toEqual([...STANDARD_TOOLS].sort());
    expect(adaptiveSurface(input({ firstAdvertised: offeredFor(10) })).dropped).toEqual([]);
  });

  it('drops an optional tool nobody called for a whole window, never an essential one', () => {
    const s = adaptiveSurface(input({
      firstAdvertised: offeredFor(90),
      lastCalled: { code_symbol_search: NOW - 5 * DAY, code_symbol_callers: NOW - 83 * DAY },
    }));
    expect(s.tools).toEqual([...ESSENTIAL_TOOLS, 'code_symbol_search']);
    expect(s.dropped).toContain('code_symbol_callers');
    expect(s.dropped).toContain('code_call_chain');
  });

  it('brings a dropped tool back as soon as it is called again', () => {
    const s = adaptiveSurface(input({ firstAdvertised: offeredFor(90), lastCalled: { code_call_chain: NOW - 1000 } }));
    expect(s.tools).toContain('code_call_chain');
  });

  it('promotes a hidden tool only when looking it up costs more than listing it', () => {
    const tools = { tasks_resolve: { calls: 40, invoked: 40, invokedSessions: 30, outChars: 0 } };
    // 30 lookups × 900 > 100 lists × 200
    expect(adaptiveSurface(input({ usage: { lists: 100, tools } })).promoted).toEqual(['tasks_resolve']);
    // …but not when 1000 sessions would each pay for it
    expect(adaptiveSurface(input({ usage: { lists: 1000, tools } })).promoted).toEqual([]);
  });

  it('does not promote what scripts call directly, nor names that no longer exist', () => {
    const script = { code_sync_pull: { calls: 900, invoked: 0, invokedSessions: 0, outChars: 0 } };
    expect(adaptiveSurface(input({ usage: { lists: 1, tools: script } })).promoted).toEqual([]);
    const gone = { old_tool: { calls: 9, invoked: 9, invokedSessions: 9, outChars: 0 } };
    expect(adaptiveSurface(input({ usage: { lists: 1, tools: gone }, manifestTokens: () => undefined })).promoted).toEqual([]);
  });
});
