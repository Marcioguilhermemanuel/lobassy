import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createRateLimitRedisClient } from '../../src/infrastructure/redis/rate-limit-redis.js';

function parseRedisHostPort(rawUrl: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || '6379'),
    };
  } catch {
    return null;
  }
}

async function isTcpReachable(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      done(true);
    });
    socket.once('timeout', () => {
      done(false);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

const candidateRedisUrl = process.env['TEST_REDIS_URL'] ?? process.env['REDIS_URL'];
const target = candidateRedisUrl ? parseRedisHostPort(candidateRedisUrl) : null;
const realRedisAvailable = target ? await isTcpReachable(target.host, target.port) : false;

describe.skipIf(!realRedisAvailable || !candidateRedisUrl)(
  'GAP-P0-05 Real Redis Integration (conditional on reachable REDIS_URL/TEST_REDIS_URL)',
  () => {
    const keyPrefix = `lobasy:rl:real-test:${Date.now().toString()}:`;
    let redisUrl = '';

    beforeAll(() => {
      redisUrl = candidateRedisUrl ?? '';
    });

    afterAll(() => {
      // Connections are closed via app.close() hooks inside each test
    });

    it('shares real Redis counters, TTL expiry, and clean shutdown across two API instances', async () => {
      const clientA = createRateLimitRedisClient({
        redisUrl,
        connectTimeoutMs: 2_000,
        commandTimeoutMs: 1_000,
      });
      const clientB = createRateLimitRedisClient({
        redisUrl,
        connectTimeoutMs: 2_000,
        commandTimeoutMs: 1_000,
      });
      await Promise.all([clientA.connect?.(), clientB.connect?.()]);

      const appA = await buildApp({
        rateLimit: {
          storeMode: 'redis',
          redisClient: clientA,
          redisKeyPrefix: keyPrefix,
          max: 4,
          timeWindow: 600,
        },
      });
      const appB = await buildApp({
        rateLimit: {
          storeMode: 'redis',
          redisClient: clientB,
          redisKeyPrefix: keyPrefix,
          max: 4,
          timeWindow: 600,
        },
      });

      try {
        expect((await appA.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
        expect((await appA.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
        expect((await appB.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
        expect((await appB.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
        expect((await appB.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(429);

        await new Promise((resolve) => setTimeout(resolve, 650));
        expect((await appA.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
      } finally {
        await Promise.all([appA.close(), appB.close(), clientA.quit(), clientB.quit()]);
      }
    });
  },
);
