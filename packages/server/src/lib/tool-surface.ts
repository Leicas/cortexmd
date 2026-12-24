/**
 * The tool list TOOL_PROFILE=adaptive serves right now, from the live usage
 * ledger. Computed once per UTC day: a list that changes between two sessions
 * of the same day would defeat clients' prompt caches.
 */
import { getMetrics } from './metrics.js';
import { getToolsMeta, manifestTokens } from './tool-meta.js';
import { ESSENTIAL_TOOLS, OPTIONAL_TOOLS } from './tool-profile.js';
import { adaptiveSurface, dayKey, getFirstAdvertised, usageSummary, type AdaptiveSurface } from './tool-usage.js';
import { logger } from './logger.js';

let cached: { day: string; surface: AdaptiveSurface } | null = null;

export function currentSurface(now = Date.now()): AdaptiveSurface {
  const day = dayKey(now);
  if (cached?.day === day) return cached.surface;
  const lastCalled: Record<string, number | undefined> = {};
  for (const [name, t] of Object.entries(getMetrics().toolCalls)) lastCalled[name] = t.lastCalled;
  const surface = adaptiveSurface({
    essential: ESSENTIAL_TOOLS,
    optional: OPTIONAL_TOOLS,
    usage: usageSummary(undefined, now),
    firstAdvertised: getFirstAdvertised(),
    lastCalled,
    manifestTokens,
    now,
  });
  // Before the first session registers the tools their weight is unknown:
  // nothing could be promoted, so that answer must not stand for the whole day.
  if (getToolsMeta().length === 0) return surface;
  cached = { day, surface };
  logger.info('Adaptive tool surface', { tools: surface.tools.length, dropped: surface.dropped, promoted: surface.promoted });
  return surface;
}

/** Test seam. */
export function resetSurface(): void {
  cached = null;
}
