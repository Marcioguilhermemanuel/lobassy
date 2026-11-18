import { describe, expect, it, vi } from 'vitest';
import {
  closeRateLimitRedisClient,
  sanitizeRedisErrorMessage,
  type RateLimitRedisClient,
  type RateLimitRedisLogger,
} from '../../../src/infrastructure/redis/rate-limit-redis.js';
import {
  isCriticalRateLimitRoute,
  ResilientRateLimitStore,
} from '../../../src/plugins/rate-limit-store.js';
import { ServiceUnavailableError } from '../../../src/shared/errors/index.js';

function createCapturingLogger(): {
  logs: { level: string; obj: Record<string, unknown>; msg: string }[];
  logger: RateLimitRedisLogger;
} {
  const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
  return {
    logs,
    logger: {
      info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
    },
  };
}

function incrPromise(
  store: ResilientRateLimitStore,
  key: string,
  timeWindow = 60_000,
  max = 10,
): Promise<{ current: number; ttl: number }> {
  return new Promise((resolve, reject) => {
    store.incr(
      key,
      (err, res) => {
        if (err) {
          reject(err);
          return;
        }
        if (!res) {
          reject(new Error('Missing rate-limit result'));
          return;
        }
        resolve(res);
      },
      timeWindow,
      max,
    );
  });
}

describe('GAP-P0-05 Unit — Redis Rate-Limit Store, Sanitization & Failure Policies', () => {
  it('redacts Redis credentials, database URLs, and bearer secrets in error messages', () => {
    const sanitized = sanitizeRedisErrorMessage(
      new Error(
        'ECONNREFUSED rediss://default:TopSecretRedisPass@redis-prod.internal:6380/0 password=AnotherSecret Bearer jwt.tok.val',
      ),
    );
    expect(sanitized).not.toContain('TopSecretRedisPass');
    expect(sanitized).not.toContain('AnotherSecret');
    expect(sanitized).not.toContain('jwt.tok.val');
    expect(sanitized).toContain('[redacted-redis-url]');
    expect(sanitized).toContain('password=[redacted]');
    expect(sanitized).toContain('Bearer [redacted]');
  });

  it('classifies critical auth endpoints strictly regardless of trailing slashes', () => {
    expect(isCriticalRateLimitRoute('POST', '/api/v1/auth/login')).toBe(true);
    expect(isCriticalRateLimitRoute('POST', '/api/v1/auth/forgot-password/')).toBe(true);
    expect(isCriticalRateLimitRoute('POST', '/api/v1/auth/reset-password')).toBe(true);
    expect(isCriticalRateLimitRoute('POST', '/api/v1/auth/register')).toBe(true);
    expect(isCriticalRateLimitRoute('POST', '/api/v1/auth/refresh')).toBe(true);
    expect(isCriticalRateLimitRoute('GET', '/api/v1/auth/me')).toBe(false);
    expect(isCriticalRateLimitRoute('GET', '/health/ready')).toBe(false);
    expect(isCriticalRateLimitRoute('GET', '/api/v1/auth/login')).toBe(false);
  });

  it('isolates namespaces per route child and executes differentiated outage & recovery policy', async () => {
    const { logs, logger } = createCapturingLogger();
    let redisOnline = true;
    const seenKeys: string[] = [];

    const mockRedis: RateLimitRedisClient = {
      rateLimit: vi.fn((key: string, timeWindowMs: number): Promise<[number, number]> => {
        if (!redisOnline) {
          return Promise.reject(
            new Error('Command timed out on redis://default:SecretPwd@redis:6379/0'),
          );
        }
        seenKeys.push(key);
        return Promise.resolve([1, timeWindowMs]);
      }),
      quit: vi.fn().mockResolvedValue('OK'),
    };

    const rootStore = new ResilientRateLimitStore({
      mode: 'redis',
      redisClient: mockRedis,
      keyPrefix: 'lobasy:rl:',
      failurePolicy: 'differentiated',
      fallbackDivisor: 2,
      logger,
    });

    const loginStore = rootStore.child({
      routeInfo: { method: 'POST', url: '/api/v1/auth/login' },
    });
    const generalStore = rootStore.child({
      routeInfo: { method: 'GET', url: '/api/v1/professionals' },
    });

    // Healthy distributed calls use isolated route namespaces
    await expect(incrPromise(loginStore, '203.0.113.10', 60_000, 15)).resolves.toEqual({
      current: 1,
      ttl: 60_000,
    });
    await expect(incrPromise(generalStore, '203.0.113.10', 60_000, 100)).resolves.toEqual({
      current: 1,
      ttl: 60_000,
    });
    expect(seenKeys).toEqual([
      'lobasy:rl:route:POST:/api/v1/auth/login:203.0.113.10',
      'lobasy:rl:route:GET:/api/v1/professionals:203.0.113.10',
    ]);

    // Redis outage -> critical route fails closed with 503 ServiceUnavailableError;
    // general route degrades cleanly to stricter local fallback (step = fallbackDivisor = 2)
    redisOnline = false;
    await expect(incrPromise(loginStore, '203.0.113.10', 60_000, 15)).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    await expect(incrPromise(generalStore, '203.0.113.10', 60_000, 100)).resolves.toMatchObject({
      current: 2,
    });
    await expect(incrPromise(generalStore, '203.0.113.10', 60_000, 100)).resolves.toMatchObject({
      current: 4,
    });

    // Outage error log never contains Redis password
    const logText = JSON.stringify(logs);
    expect(logText).not.toContain('SecretPwd');
    expect(logText).toContain('[redacted-redis-url]');

    // Recovery -> Redis resumes normal operation and logs recovery
    redisOnline = true;
    await expect(incrPromise(loginStore, '203.0.113.10', 60_000, 15)).resolves.toEqual({
      current: 1,
      ttl: 60_000,
    });
    expect(logs.some((l) => l.level === 'info' && l.msg.includes('recovered'))).toBe(true);
  });

  it('supports fail-closed and fallback-local policies explicitly and closes Redis cleanly with timeout fallback', async () => {
    const { logger } = createCapturingLogger();
    const quitMock = vi.fn(() => new Promise<void>(() => undefined));
    const disconnectMock = vi.fn();
    const downRedis: RateLimitRedisClient = {
      rateLimit: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      quit: quitMock,
      disconnect: disconnectMock,
    };

    const failClosedStore = new ResilientRateLimitStore({
      mode: 'redis',
      redisClient: downRedis,
      keyPrefix: 'lobasy:rl:',
      failurePolicy: 'fail-closed',
      fallbackDivisor: 2,
      logger,
    });
    const nonCriticalChild = failClosedStore.child({
      routeInfo: { method: 'GET', url: '/api/v1/categories' },
    });
    await expect(incrPromise(nonCriticalChild, '198.51.100.5')).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );

    const fallbackOnlyStore = new ResilientRateLimitStore({
      mode: 'redis',
      redisClient: downRedis,
      keyPrefix: 'lobasy:rl:',
      failurePolicy: 'fallback-local',
      fallbackDivisor: 3,
      logger,
    });
    const loginFallback = fallbackOnlyStore.child({
      routeInfo: { method: 'POST', url: '/api/v1/auth/login' },
    });
    await expect(incrPromise(loginFallback, '198.51.100.5', 60_000, 15)).resolves.toMatchObject({
      current: 3,
    });

    // Hung quit() falls back to disconnect() cleanly within timeout
    await closeRateLimitRedisClient(downRedis, logger, 20);
    expect(quitMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
  });
});
