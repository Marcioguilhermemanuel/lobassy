import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { resolveFastifyTrustProxy } from '../../src/config/trust-proxy.js';
import type { RateLimitRedisClient } from '../../src/infrastructure/redis/rate-limit-redis.js';

/**
 * Shared in-process atomic Redis Lua simulator implementing the exact INCR + PEXPIRE / PTTL
 * contract used by `createRateLimitRedisClient` for deterministic multi-instance,
 * outage, timeout, and reconnect Fastify integration tests without claiming real Redis I/O.
 */
class SharedAtomicRedisTestServer {
  private readonly store = new Map<string, { count: number; expiresAtMs: number }>();
  public mode: 'healthy' | 'down' | 'timeout' = 'healthy';
  public calls = 0;

  createClient(): RateLimitRedisClient {
    return {
      rateLimit: (
        key: string,
        timeWindowMs: number,
        max: number,
        continueExceeding: string,
      ): Promise<[number, number]> => {
        this.calls += 1;
        if (this.mode === 'down') {
          return Promise.reject(
            new Error('connect ECONNREFUSED redis://default:HiddenSecret@redis.internal:6379/0'),
          );
        }
        if (this.mode === 'timeout') {
          return Promise.reject(new Error('Command timed out after 500ms'));
        }

        const nowMs = Date.now();
        const existing = this.store.get(key);
        if (!existing || existing.expiresAtMs <= nowMs) {
          const entry = { count: 1, expiresAtMs: nowMs + timeWindowMs };
          this.store.set(key, entry);
          return Promise.resolve([1, timeWindowMs]);
        }

        existing.count += 1;
        if (continueExceeding === 'true' && existing.count > max) {
          existing.expiresAtMs = nowMs + timeWindowMs;
          return Promise.resolve([existing.count, timeWindowMs]);
        }
        return Promise.resolve([existing.count, Math.max(1, existing.expiresAtMs - nowMs)]);
      },
      quit: () => Promise.resolve('OK'),
      disconnect: () => undefined,
    };
  }
}

describe('GAP-P0-05 Integration — Multi-Instance Rate Limiting, Outage Policy & trustProxy', () => {
  const appsToClose: { close: () => Promise<unknown> }[] = [];

  afterAll(async () => {
    await Promise.all(appsToClose.map((app) => app.close().catch(() => undefined)));
  });

  it('shares atomic rate-limit counters and TTL expiration across two API instances', async () => {
    const sharedRedis = new SharedAtomicRedisTestServer();
    const rateLimitConfig = {
      storeMode: 'redis' as const,
      redisClient: sharedRedis.createClient(),
      redisKeyPrefix: 'lobasy:test:shared:',
      failurePolicy: 'differentiated' as const,
      max: 5,
      timeWindow: 350,
    };

    const appA = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    const appB = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    appsToClose.push(appA, appB);

    // 3 requests on instance A -> remaining drops from 4 -> 3 -> 2
    for (const expectedRemaining of ['4', '3', '2']) {
      const res = await appA.inject({ method: 'GET', url: '/health/live' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-ratelimit-remaining']).toBe(expectedRemaining);
    }

    // Next 2 requests on instance B consume the remaining shared quota (1 -> 0)
    const b1 = await appB.inject({ method: 'GET', url: '/health/live' });
    expect(b1.statusCode).toBe(200);
    expect(b1.headers['x-ratelimit-remaining']).toBe('1');

    const b2 = await appB.inject({ method: 'GET', url: '/health/live' });
    expect(b2.statusCode).toBe(200);
    expect(b2.headers['x-ratelimit-remaining']).toBe('0');

    // 6th request exceeds the shared limit on BOTH instance B and instance A -> 429
    const exceededOnB = await appB.inject({ method: 'GET', url: '/health/live' });
    expect(exceededOnB.statusCode).toBe(429);
    expect(exceededOnB.headers['retry-after']).toBeDefined();

    const exceededOnA = await appA.inject({ method: 'GET', url: '/health/live' });
    expect(exceededOnA.statusCode).toBe(429);

    // After TTL expiration, shared counter resets cleanly
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterExpiry = await appA.inject({ method: 'GET', url: '/health/live' });
    expect(afterExpiry.statusCode).toBe(200);
    expect(afterExpiry.headers['x-ratelimit-remaining']).toBe('4');
  });

  it('isolates route policy namespaces across instances and enforces existing auth limits', async () => {
    const sharedRedis = new SharedAtomicRedisTestServer();
    const rateLimitConfig = {
      storeMode: 'redis' as const,
      redisClient: sharedRedis.createClient(),
      redisKeyPrefix: 'lobasy:test:ns:',
      failurePolicy: 'differentiated' as const,
      max: 100,
      timeWindow: 60_000,
    };

    const appA = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    const appB = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    appsToClose.push(appA, appB);

    // Exhaust /api/v1/auth/login (preserved policy: max 15) across appA (8) + appB (7)
    for (let i = 0; i < 15; i += 1) {
      const target = i < 8 ? appA : appB;
      const res = await target.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { invalid: true }, // 400 validation without DB access, still rate-limited on onRequest
      });
      expect(res.statusCode).toBe(400);
    }

    const blockedLogin = await appB.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { invalid: true },
    });
    expect(blockedLogin.statusCode).toBe(429);

    // Separate namespace: /api/v1/auth/forgot-password (max 10) and /health/live remain unblocked
    const forgotRes = await appA.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { invalid: true },
    });
    expect(forgotRes.statusCode).toBe(400);

    const healthRes = await appB.inject({ method: 'GET', url: '/health/live' });
    expect(healthRes.statusCode).toBe(200);
  });

  it('enforces exact atomic limits under concurrent bursts across two API instances', async () => {
    const sharedRedis = new SharedAtomicRedisTestServer();
    const rateLimitConfig = {
      storeMode: 'redis' as const,
      redisClient: sharedRedis.createClient(),
      redisKeyPrefix: 'lobasy:test:conc:',
      failurePolicy: 'differentiated' as const,
      max: 8,
      timeWindow: 60_000,
    };

    const appA = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    const appB = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    appsToClose.push(appA, appB);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        (idx % 2 === 0 ? appA : appB).inject({ method: 'GET', url: '/health/live' }),
      ),
    );

    const okCount = responses.filter((r) => r.statusCode === 200).length;
    const limitedCount = responses.filter((r) => r.statusCode === 429).length;
    expect(okCount).toBe(8);
    expect(limitedCount).toBe(12);
  });

  it('applies differentiated outage policy on Redis downtime/timeouts and recovers on reconnect', async () => {
    const sharedRedis = new SharedAtomicRedisTestServer();
    const rateLimitConfig = {
      storeMode: 'redis' as const,
      redisClient: sharedRedis.createClient(),
      redisKeyPrefix: 'lobasy:test:outage:',
      failurePolicy: 'differentiated' as const,
      fallbackDivisor: 2,
      max: 6,
      timeWindow: 60_000,
    };

    const appA = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    const appB = await buildApp({ trustProxy: false, rateLimit: rateLimitConfig });
    appsToClose.push(appA, appB);

    // 1. Redis unreachable -> critical auth endpoints fail-closed with 503 RATE_LIMIT_UNAVAILABLE
    sharedRedis.mode = 'down';
    for (const criticalUrl of [
      '/api/v1/auth/login',
      '/api/v1/auth/forgot-password',
      '/api/v1/auth/reset-password',
      '/api/v1/auth/register',
      '/api/v1/auth/refresh',
    ]) {
      const res = await appA.inject({
        method: 'POST',
        url: criticalUrl,
        payload: {},
      });
      expect(res.statusCode).toBe(503);
      const body = res.json<{ success: boolean; error: { code: string; message: string } }>();
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('RATE_LIMIT_UNAVAILABLE');
      expect(JSON.stringify(body)).not.toContain('HiddenSecret');
    }

    // 2. Redis command timeout also triggers fail-closed 503 on critical endpoints
    sharedRedis.mode = 'timeout';
    const timeoutAuthRes = await appB.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {},
    });
    expect(timeoutAuthRes.statusCode).toBe(503);

    // 3. Non-critical endpoint degrades to stricter local fallback (max=6 / divisor=2 -> 3 allowed, 4th -> 429)
    for (let i = 0; i < 3; i += 1) {
      const okRes = await appA.inject({ method: 'GET', url: '/health/live' });
      expect(okRes.statusCode).toBe(200);
    }
    const blockedFallback = await appA.inject({ method: 'GET', url: '/health/live' });
    expect(blockedFallback.statusCode).toBe(429);

    // 4. Reconnect -> distributed Redis counters operate across both instances again
    sharedRedis.mode = 'healthy';
    const recoveredLogin = await appB.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {},
    });
    expect(recoveredLogin.statusCode).toBe(400); // Reached route validation (no longer 503)

    const recoveredHealthA = await appA.inject({ method: 'GET', url: '/health/live' });
    expect(recoveredHealthA.statusCode).toBe(200);
    expect(recoveredHealthA.headers['x-ratelimit-remaining']).toBe('5');
  });

  it('enforces strict trustProxy allowlists and defeats X-Forwarded-For spoofing', async () => {
    const sharedDirect = new SharedAtomicRedisTestServer();
    const directApp = await buildApp({
      trustProxy: resolveFastifyTrustProxy('false'),
      rateLimit: {
        storeMode: 'redis',
        redisClient: sharedDirect.createClient(),
        redisKeyPrefix: 'lobasy:test:tp-direct:',
        max: 3,
        timeWindow: 60_000,
      },
    });
    appsToClose.push(directApp);

    // Without trusted proxy, attacker spoofing different X-Forwarded-For values from same socket IP hits 429
    for (let i = 0; i < 3; i += 1) {
      const res = await directApp.inject({
        method: 'GET',
        url: '/health/live',
        remoteAddress: '198.51.100.10',
        headers: { 'x-forwarded-for': `203.0.113.${(i + 1).toString()}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const spoofedAttempt = await directApp.inject({
      method: 'GET',
      url: '/health/live',
      remoteAddress: '198.51.100.10',
      headers: { 'x-forwarded-for': '203.0.113.99' },
    });
    expect(spoofedAttempt.statusCode).toBe(429);

    // With explicit proxy CIDR + TRUST_PROXY_HOPS=1
    const sharedProxied = new SharedAtomicRedisTestServer();
    const proxiedApp = await buildApp({
      trustProxy: resolveFastifyTrustProxy('10.0.0.0/8', 1),
      rateLimit: {
        storeMode: 'redis',
        redisClient: sharedProxied.createClient(),
        redisKeyPrefix: 'lobasy:test:tp-proxy:',
        max: 2,
        timeWindow: 60_000,
      },
    });
    appsToClose.push(proxiedApp);

    // A) Untrusted peer sending X-Forwarded-For cannot spoof client IP -> keyed by real socket IP
    expect(
      (
        await proxiedApp.inject({
          method: 'GET',
          url: '/health/live',
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': '203.0.113.1' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await proxiedApp.inject({
          method: 'GET',
          url: '/health/live',
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': '203.0.113.2' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await proxiedApp.inject({
          method: 'GET',
          url: '/health/live',
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': '203.0.113.3' },
        })
      ).statusCode,
    ).toBe(429);

    // B) Trusted proxy (10.0.1.5) forwarding client IP with forged inner header (e.g. client injected "8.8.8.8, 10.9.9.9" before proxy appended 203.0.113.40):
    // TRUST_PROXY_HOPS=1 stops right after trusted peer 10.0.1.5, so client's real IP 203.0.113.40 is ALWAYS used!
    for (const forgedPrefix of ['8.8.8.8', '10.9.9.9, 1.1.1.1']) {
      const ok = await proxiedApp.inject({
        method: 'GET',
        url: '/health/live',
        remoteAddress: '10.0.1.5',
        headers: { 'x-forwarded-for': `${forgedPrefix}, 203.0.113.40` },
      });
      expect(ok.statusCode).toBe(200);
    }
    const blockedRealClient = await proxiedApp.inject({
      method: 'GET',
      url: '/health/live',
      remoteAddress: '10.0.1.5',
      headers: { 'x-forwarded-for': '4.4.4.4, 203.0.113.40' },
    });
    expect(blockedRealClient.statusCode).toBe(429);

    // C) A different client behind the same trusted proxy still has its own independent limit
    const otherClient = await proxiedApp.inject({
      method: 'GET',
      url: '/health/live',
      remoteAddress: '10.0.1.5',
      headers: { 'x-forwarded-for': '203.0.113.41' },
    });
    expect(otherClient.statusCode).toBe(200);
  });
});
