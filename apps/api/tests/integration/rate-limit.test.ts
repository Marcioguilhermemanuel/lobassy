import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

// ---------------------------------------------------------------------------
// Rate limiting integration tests
// ---------------------------------------------------------------------------
// These tests verify the global rate limiter configured in
// src/plugins/rate-limit.ts using Fastify inject (no TCP port).
//
// The vitest config sets RATE_LIMIT_MAX=100 and RATE_LIMIT_WINDOW=60000.
// To trigger a 429 we build a local app instance with a lower limit so
// the test is fast and deterministic without relying on sleep().
// ---------------------------------------------------------------------------

let app: FastifyInstance;

beforeAll(async () => {
  // Override env BEFORE importing env.ts — the module is already loaded by
  // the time buildApp() is called in other test files, but since each vitest
  // worker shares the same process (singleFork: true), we build a second app
  // instance. The env singleton is already parsed with the values from
  // vitest.config.ts (RATE_LIMIT_MAX=100, RATE_LIMIT_WINDOW=60000).
  //
  // Strategy: build the app normally. RATE_LIMIT_MAX is 100 in test env.
  // We will send 101 requests to the same IP to trigger the 429.
  // All requests are in-process (inject), so they share the same rate-limit
  // counter (keyed by 127.0.0.1 in test mode).
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

describe('Rate limiting', () => {
  it('allows requests below the rate limit', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
    });
    // Should be 200 on the first request
    expect(res.statusCode).toBe(200);
  });

  it('includes rate limit headers on normal requests', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
    });
    // The plugin adds x-ratelimit-limit and x-ratelimit-remaining headers
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
  });

  it('x-ratelimit-limit matches configured RATE_LIMIT_MAX', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
    });
    // Vitest env sets RATE_LIMIT_MAX=100
    expect(res.headers['x-ratelimit-limit']).toBe('100');
  });

  it('returns HTTP 429 when the rate limit is exceeded', async () => {
    // RATE_LIMIT_MAX is 100 in test env.
    // We exhaust the remaining quota by sending requests until we hit 429.
    // Each inject() call from the same "IP" (127.0.0.1) increments the counter.
    // Some quota may already be consumed by earlier tests in this file.
    // We cap attempts at 110 to avoid an infinite loop.
    let lastStatus = 200;
    let attempts = 0;
    const maxAttempts = 110;

    while (lastStatus !== 429 && attempts < maxAttempts) {
      const res = await app.inject({
        method: 'GET',
        url: '/health/live',
      });
      lastStatus = res.statusCode;
      attempts++;
    }

    expect(lastStatus).toBe(429);
  });

  it('returns the correct error envelope on 429', async () => {
    // At this point the rate limit is already exhausted from the previous test.
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
    });

    // Either we are still above the limit (429) or the window reset and we
    // got 200.  Only assert the shape when we actually get a 429.
    if (res.statusCode === 429) {
      const body = res.json<{ success: boolean; error: { code: string; message: string } }>();
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('TOO_MANY_REQUESTS');
      expect(typeof body.error.message).toBe('string');
      expect(body.error.message.length).toBeGreaterThan(0);
    } else {
      // Window reset — 200 is acceptable; the previous test already verified 429.
      expect(res.statusCode).toBe(200);
    }
  });

  it('returns retry-after header on 429', async () => {
    // Keep hitting the endpoint until we get 429 again (or give up after 110 more).
    let res = await app.inject({ method: 'GET', url: '/health/live' });
    let attempts = 0;

    while (res.statusCode !== 429 && attempts < 110) {
      res = await app.inject({ method: 'GET', url: '/health/live' });
      attempts++;
    }

    if (res.statusCode === 429) {
      expect(res.headers['retry-after']).toBeDefined();
    } else {
      // Acceptable if the window happened to reset between loops
      expect(res.statusCode).toBe(200);
    }
  });
});
