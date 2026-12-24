/**
 * Context panel of the Overview tab: what this server puts in its clients'
 * context windows. Two costs, both read from the usage ledger
 * (lib/tool-usage.ts): the tool list every session pays for, and the text the
 * tools return.
 */
import { config } from '../../config.js';
import { getToolsMeta, manifestTokens } from '../../lib/tool-meta.js';
import { parseToolProfile, profileToolNames } from '../../lib/tool-profile.js';
import { currentSurface } from '../../lib/tool-surface.js';
import { USAGE_WINDOW_DAYS, usageSummary } from '../../lib/tool-usage.js';

/** Called by the cortexmd CLI to sync its index: their replies never reach a model. */
const CLI_SYNC_TOOLS = new Set([
  'code_sync_pull', 'code_ingest_repo', 'code_repos_sync', 'code_index_requests_poll', 'code_savings_push',
]);

export interface ContextToolUse {
  /** Calls in the window. */
  calls: number;
  /** Of those, how many went through tool_invoke. */
  invoked: number;
  /** Tokens returned to clients in the window (characters / 4). */
  tokens: number;
}

export interface ContextPayload {
  profile: string;
  windowDays: number;
  /** First day the ledger covers (YYYY-MM-DD); null = nothing recorded yet. */
  since: string | null;
  /** Times a client fetched the tool list in the window. */
  lists: number;
  /** Tools in tools/list, and what they weigh in tokens. */
  listed: string[];
  listedTokens: number;
  /** Every registered tool, and what listing them all would weigh. */
  registered: number;
  registeredTokens: number;
  /** Adaptive profile: optional tools left out / hidden tools brought in. */
  dropped: string[];
  promoted: string[];
  /** Listed, but not called in the window. */
  idle: string[];
  /** Registered and never called since metrics are kept. */
  neverCalled: string[];
  /** Without the tools only the CLI calls. */
  tools: Record<string, ContextToolUse>;
}

/** Null until a first MCP session has registered the tools. */
export function buildContextPayload(toolCalls: Readonly<Record<string, { count: number; lastCalled?: number }>>, now = Date.now()): ContextPayload | null {
  const all = getToolsMeta().map((t) => t.name);
  if (all.length === 0) return null;
  const profile = parseToolProfile(config.toolProfile);
  const surface = profile === 'adaptive' ? currentSurface(now) : null;
  const known = new Set(all);
  const listed = [...(surface?.tools ?? profileToolNames(profile) ?? all)].filter((t) => known.has(t)).sort();
  const usage = usageSummary(USAGE_WINDOW_DAYS, now);
  const weigh = (names: ReadonlyArray<string>) => names.reduce((sum, n) => sum + (manifestTokens(n) ?? 0), 0);
  const windowStart = now - USAGE_WINDOW_DAYS * 86_400_000;

  const tools: Record<string, ContextToolUse> = {};
  for (const [name, t] of Object.entries(usage.tools)) {
    if (CLI_SYNC_TOOLS.has(name)) continue;
    tools[name] = { calls: t.calls, invoked: t.invoked, tokens: Math.round(t.outChars / 4) };
  }
  return {
    profile,
    windowDays: USAGE_WINDOW_DAYS,
    since: usage.since,
    lists: usage.lists,
    listed,
    listedTokens: weigh(listed),
    registered: all.length,
    registeredTokens: weigh(all),
    dropped: surface?.dropped ?? [],
    promoted: surface?.promoted ?? [],
    idle: listed.filter((t) => !tools[t] && (toolCalls[t]?.lastCalled ?? 0) < windowStart),
    neverCalled: all.filter((t) => !toolCalls[t]?.count).sort(),
    tools,
  };
}
