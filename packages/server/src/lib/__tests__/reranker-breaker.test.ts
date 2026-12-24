import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.ENABLE_RERANKER = 'true';
process.env.RERANKER_PROVIDER = 'openai-compatible';
process.env.RERANKER_BASE_URL = 'http://reranker.test';
process.env.RERANKER_MODEL = 'fake';
process.env.LOG_LEVEL = 'silent';

const { rerankResults, getRerankerMetrics } = await import('../reranker.js');
const cands = ['a', 'b', 'c'].map((title, index) => ({ index, title, snippet: title }));
const answer = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"ranking":[3,1,2]}' } }] }));

const fetchMock = vi.fn();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('reranker circuit breaker', () => {
  it('opens after 3 failures, then recovers through a probe that no query waits for', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    for (let i = 0; i < 3; i++) expect(await rerankResults('q', cands)).toEqual([0, 1, 2]);
    expect(getRerankerMetrics().circuitBreaker.state).toBe('open');
    await rerankResults('q', cands);
    expect(fetchMock).toHaveBeenCalledTimes(3); // open: provider left alone

    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    let finish!: (r: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((r) => { finish = r; }));
    // The probe is still pending when these resolve, and only one is sent.
    expect(await rerankResults('q', cands)).toEqual([0, 1, 2]);
    expect(await rerankResults('q', cands)).toEqual([0, 1, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    finish(answer());
    await vi.waitFor(() => expect(getRerankerMetrics().circuitBreaker.state).toBe('closed'));
    fetchMock.mockImplementation(async () => answer());
    expect(await rerankResults('q', cands)).toEqual([2, 0, 1]);
    expect(getRerankerMetrics()).toMatchObject({ totalCalls: 5, totalErrors: 3 });
  });
});
