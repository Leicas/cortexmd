/**
 * Context ledger: what the server's tools cost its clients, and what they are
 * worth. Per UTC day and per tool: calls, calls that came through
 * `tool_invoke`, distinct sessions behind those, and characters returned; plus
 * how many times `tools/list` was served (each one is a client paying for the
 * whole manifest). Persisted with the metrics; one small number block per tool
 * per day, RETENTION_DAYS days.
 *
 * `adaptiveSurface` turns the ledger into the tool list of
 * TOOL_PROFILE=adaptive (lib/tool-profile.ts). Pure bookkeeping: no I/O here.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const DAY_MS = 86_400_000;
export const RETENTION_DAYS = 60;
/** Look-back of the adaptive profile and of the dashboard's Context panel. */
export const USAGE_WINDOW_DAYS = 30;

export interface ToolDay {
  calls: number;
  /** Calls dispatched by tool_invoke: the client did not have the tool listed. */
  invoked: number;
  /** Distinct sessions behind `invoked`. */
  invokedSessions: number;
  /** Characters of text returned to the client. */
  outChars: number;
}

interface UsageState {
  /** Per day: tools/list responses served. */
  lists: Record<string, number>;
  days: Record<string, Record<string, ToolDay>>;
  /** First time each tool was advertised (ms). A new tool gets a full window before it can be judged unused. */
  firstAdvertised: Record<string, number>;
}

let state: UsageState = { lists: {}, days: {}, firstAdvertised: {} };
/** `${tool}|${session}` already counted in invokedSessions today. */
let seenSessions: { day: string; keys: Set<string> } = { day: '', keys: new Set() };

export function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function prune(now: number): void {
  const oldest = dayKey(now - RETENTION_DAYS * DAY_MS);
  for (const k of Object.keys(state.days)) if (k < oldest) delete state.days[k];
  for (const k of Object.keys(state.lists)) if (k < oldest) delete state.lists[k];
}

const invokeScope = new AsyncLocalStorage<true>();
/** Run a dispatch so the tool it reaches is counted as invoked, not called directly. */
export function runAsInvoked<T>(fn: () => Promise<T>): Promise<T> {
  return invokeScope.run(true, fn);
}

export function recordToolUse(tool: string, use: { outChars: number; sessionId?: string }, now = Date.now()): void {
  const day = dayKey(now);
  if (!state.days[day]) { state.days[day] = {}; prune(now); }
  const t = (state.days[day][tool] ??= { calls: 0, invoked: 0, invokedSessions: 0, outChars: 0 });
  t.calls++;
  t.outChars += use.outChars;
  if (!invokeScope.getStore()) return;
  t.invoked++;
  if (seenSessions.day !== day) seenSessions = { day, keys: new Set() };
  const key = `${tool}|${use.sessionId ?? ''}`;
  if (!seenSessions.keys.has(key)) { seenSessions.keys.add(key); t.invokedSessions++; }
}

/** One tools/list response carrying `names` was served. */
export function recordToolsListed(names: ReadonlyArray<string>, now = Date.now()): void {
  const day = dayKey(now);
  state.lists[day] = (state.lists[day] ?? 0) + 1;
  for (const n of names) state.firstAdvertised[n] ??= now;
}

export interface UsageSummary {
  /** First day with data inside the window (null = none). */
  since: string | null;
  lists: number;
  tools: Record<string, ToolDay>;
}

/** Totals over the last `days` days, today included. */
export function usageSummary(days = USAGE_WINDOW_DAYS, now = Date.now()): UsageSummary {
  const from = dayKey(now - (days - 1) * DAY_MS);
  const covered = [...Object.keys(state.lists), ...Object.keys(state.days)].filter((d) => d >= from).sort();
  const out: UsageSummary = { since: covered[0] ?? null, lists: 0, tools: {} };
  for (const [day, n] of Object.entries(state.lists)) if (day >= from) out.lists += n;
  for (const [day, tools] of Object.entries(state.days)) {
    if (day < from) continue;
    for (const [name, t] of Object.entries(tools)) {
      const sum = (out.tools[name] ??= { calls: 0, invoked: 0, invokedSessions: 0, outChars: 0 });
      sum.calls += t.calls;
      sum.invoked += t.invoked;
      sum.invokedSessions += t.invokedSessions;
      sum.outChars += t.outChars;
    }
  }
  return out;
}

// ── Adaptive surface ────────────────────────────────────────────────────────

/** What a client pays to find a hidden tool: a tool_search round trip (query + 3 schemas). */
const DISCOVERY_TOKENS = 900;
const MIN_INVOKED_SESSIONS = 3;
const MAX_PROMOTED = 4;

export interface AdaptiveInput {
  /** Always advertised. */
  essential: ReadonlyArray<string>;
  /** Advertised until a full window passes without a single call. */
  optional: ReadonlyArray<string>;
  usage: UsageSummary;
  firstAdvertised: Readonly<Record<string, number>>;
  /** Last call of each tool, any path (ms). */
  lastCalled: Readonly<Record<string, number | undefined>>;
  /** Tokens a tool adds to tools/list; undefined for an unknown tool. */
  manifestTokens: (tool: string) => number | undefined;
  now: number;
}

export interface AdaptiveSurface {
  tools: string[];
  /** Optional tools left out: unused for a whole window. */
  dropped: string[];
  /** Tools outside the base set that are cheaper listed than searched for. */
  promoted: string[];
}

/**
 * Which tools earn their place in tools/list.
 *   - an optional tool leaves once it has been offered for USAGE_WINDOW_DAYS and
 *     nobody called it in that time; one call (tool_invoke included) brings it back;
 *   - a hidden tool joins when finding it through tool_search cost clients more
 *     over the window than listing it to everyone would have.
 */
export function adaptiveSurface(i: AdaptiveInput): AdaptiveSurface {
  const windowStart = i.now - USAGE_WINDOW_DAYS * DAY_MS;
  const base = new Set([...i.essential, ...i.optional]);
  const dropped = i.optional.filter((t) => {
    if ((i.usage.tools[t]?.calls ?? 0) > 0 || (i.lastCalled[t] ?? 0) >= windowStart) return false;
    return (i.firstAdvertised[t] ?? i.now) <= windowStart;
  });
  const promoted = Object.entries(i.usage.tools)
    .filter(([name, t]) => !base.has(name) && t.invokedSessions >= MIN_INVOKED_SESSIONS)
    .map(([name, t]) => {
      const tokens = i.manifestTokens(name);
      return { name, gain: tokens === undefined ? -1 : t.invokedSessions * DISCOVERY_TOKENS - i.usage.lists * tokens };
    })
    .filter((x) => x.gain > 0)
    .sort((a, b) => b.gain - a.gain || a.name.localeCompare(b.name))
    .slice(0, MAX_PROMOTED)
    .map((x) => x.name);
  return { tools: [...i.essential, ...i.optional.filter((t) => !dropped.includes(t)), ...promoted], dropped, promoted };
}

export function getFirstAdvertised(): Readonly<Record<string, number>> {
  return state.firstAdvertised;
}

// ── Persistence (called by lib/metrics.ts) ──────────────────────────────────

export function exportToolUsage(): UsageState {
  return state;
}

/**
 * Restore the ledger. A metrics file written before the ledger existed still
 * says since when the server has been in use (its oldest last call):
 * `legacyAdvertised` tools were on offer all that time.
 */
export function importToolUsage(raw: unknown, legacy?: { since: number; advertised: ReadonlyArray<string> }): void {
  const r = (raw && typeof raw === 'object' ? raw : undefined) as Partial<UsageState> | undefined;
  if (r?.days && r.lists && r.firstAdvertised) {
    state = { lists: r.lists, days: r.days, firstAdvertised: r.firstAdvertised };
  } else if (legacy && Number.isFinite(legacy.since)) {
    for (const t of legacy.advertised) state.firstAdvertised[t] ??= legacy.since;
  }
}

/** Test seam. */
export function resetToolUsage(): void {
  state = { lists: {}, days: {}, firstAdvertised: {} };
  seenSessions = { day: '', keys: new Set() };
}
