import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeDerived } from '../derive.js';
import { getMetrics, recordCategorizedRequest, recordErrorResponse } from '../../../lib/metrics.js';

const tool = (over: Record<string, number>) => ({ count: 100, avgLatency: 50, p95Latency: 80, maxLatency: 100, samples: 100, errors: 0, ...over });
const stateOf = (t: Record<string, number>, baselineP95: number) =>
  computeDerived({ toolCalls: { x: tool(t) }, toolBaselines: { x: { p95: baselineP95 } } }).toolRegressions.x.state;

describe('tool regressions', () => {
  it('ignores an all-time max outlier when p95 did not get worse', () => {
    expect(stateOf({ p95Latency: 80, maxLatency: 9000 }, 120)).toBe('ok');
    expect(stateOf({ p95Latency: 80, maxLatency: 9000 }, 0)).toBe('ok');
  });
  it('flags a real p95 regression', () => {
    expect(stateOf({ p95Latency: 400 }, 100)).toBe('bad');
    expect(stateOf({ p95Latency: 200 }, 100)).toBe('warn');
  });
  it('is careful with few calls and with timer noise', () => {
    expect(stateOf({ p95Latency: 400, samples: 4 }, 100)).toBe('warn');
    expect(stateOf({ p95Latency: 12 }, 2)).toBe('ok');
  });
});

describe('error rate', () => {
  afterEach(() => vi.useRealTimers());

  it('is the last hour, with the all-time ratio kept apart', () => {
    const d = computeDerived({
      totalRequests: 1000, errorResponses: 200, requestsByCategory: { health: 0 },
      recentErrorWindow: { minutes: 60, requests: 100, errors: 1 },
    });
    expect(d.errorRatePct).toBe(1);
    expect(d.errorRateTotalPct).toBe(20);
  });

  it('drops errors older than an hour and leaves health checks out', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
    recordCategorizedRequest('mcp'); recordErrorResponse('mcp');
    recordCategorizedRequest('health'); recordErrorResponse('health');
    expect(getMetrics().recentErrorWindow).toEqual({ minutes: 60, requests: 1, errors: 1 });
    vi.setSystemTime(new Date('2026-01-01T00:59:00Z'));
    recordCategorizedRequest('mcp');
    expect(getMetrics().recentErrorWindow).toMatchObject({ requests: 2, errors: 1 });
    vi.setSystemTime(new Date('2026-01-01T01:01:00Z'));
    expect(getMetrics().recentErrorWindow).toMatchObject({ requests: 1, errors: 0 });
    expect(getMetrics().errorResponses).toBe(2);
  });
});
