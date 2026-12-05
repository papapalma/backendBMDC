import {
  getPoolMetrics,
  getResponseTimeSamples,
  getSlowQueryLog,
  instrumentedFetch,
  recordApiResponseTime,
  resetApiResponseTimes,
  resetPoolMetrics,
} from './connectionPool';
import { cacheClear, cacheGet, cacheSet, getCacheStats } from './cache';

describe('PerformanceDashboard telemetry collectors', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetPoolMetrics();
    resetApiResponseTimes();
    cacheClear();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('records API response times and resets cleanly', () => {
    recordApiResponseTime({
      endpoint: '/api/items',
      method: 'GET',
      durationMs: 42,
      statusCode: 200,
      tenantId: 'tenant-1',
    });

    const samples = getResponseTimeSamples();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      endpoint: '/api/items',
      method: 'GET',
      durationMs: 42,
      statusCode: 200,
      tenantId: 'tenant-1',
    });

    resetApiResponseTimes();
    expect(getResponseTimeSamples()).toHaveLength(0);
  });

  it('tracks DB pool requests, errors, and release via instrumentedFetch', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('err', { status: 503 }));

    await instrumentedFetch('https://example.supabase.co/rest/v1/items');
    await instrumentedFetch('https://example.supabase.co/rest/v1/items');

    const pool = getPoolMetrics();
    expect(pool.totalRequests).toBe(2);
    expect(pool.activeConnections).toBe(0);
    expect(pool.peakConnections).toBeGreaterThanOrEqual(1);
    expect(pool.connectionErrors).toBe(1);
    expect(Array.isArray(getSlowQueryLog())).toBe(true);
  });

  it('resets cache hit/miss counters when cacheClear is invoked', () => {
    cacheSet('platform:test', { ok: true }, 60_000);
    expect(cacheGet('platform:test')).toEqual({ ok: true });
    expect(cacheGet('platform:missing')).toBeUndefined();
    expect(getCacheStats().totalHits).toBe(1);
    expect(getCacheStats().totalMisses).toBe(1);

    cacheClear();
    const after = getCacheStats();
    expect(after.size).toBe(0);
    expect(after.totalHits).toBe(0);
    expect(after.totalMisses).toBe(0);
  });
});
