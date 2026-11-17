import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

// ---------------------------------------------------------------------------
// Security — CORS integration tests
// ---------------------------------------------------------------------------
// These tests verify that CORS is properly enforced:
// - Requests from listed origins are accepted
// - Requests from unknown origins are rejected
// ---------------------------------------------------------------------------

describe('CORS', () => {
  const allowedOrigin = 'http://localhost:3000';
  const forbiddenOrigin = 'https://evil.attacker.com';

  it('returns CORS headers for allowed origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: {
        Origin: allowedOrigin,
      },
    });
    expect(res.statusCode).toBe(200);
    const acao = res.headers['access-control-allow-origin'];
    expect(acao).toBe(allowedOrigin);
  });

  it('returns 403 or drops CORS header for disallowed origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: {
        Origin: forbiddenOrigin,
      },
    });
    // Disallowed origin returns 403 Forbidden with error response
    expect(res.statusCode).toBe(403);
    const acao = res.headers['access-control-allow-origin'];
    expect(acao).not.toBe(forbiddenOrigin);
  });

  it('rejects preflight OPTIONS request from disallowed origin', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/health/live',
      headers: {
        Origin: forbiddenOrigin,
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).not.toBe(forbiddenOrigin);
  });

  it('handles preflight OPTIONS request from allowed origin', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/health/live',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type',
      },
    });
    // Preflight must return 2xx and include CORS headers
    expect(res.statusCode).toBeLessThan(300);
    expect(res.headers['access-control-allow-origin']).toBe(allowedOrigin);
    expect(res.headers['access-control-allow-methods']).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Security — HTTP security headers (Helmet)
// ---------------------------------------------------------------------------

describe('Security headers', () => {
  it('includes X-Content-Type-Options: nosniff', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('includes X-Frame-Options: DENY', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('does not expose X-Powered-By', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('includes Strict-Transport-Security header', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['strict-transport-security']).toBeDefined();
  });

  it('includes Cross-Origin-Opener-Policy: same-origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
  });

  it('includes Referrer-Policy: strict-origin-when-cross-origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });
});

// ---------------------------------------------------------------------------
// Security — Error sanitization
// ---------------------------------------------------------------------------

describe('Error sanitization', () => {
  it('never exposes stack traces, SQL, or environment variables in responses', async () => {
    const res = await app.inject({ method: 'GET', url: '/nonexistent-route-for-security-test' });
    const text = res.body;

    expect(text).not.toContain('node_modules');
    expect(text).not.toContain('at Object.');
    expect(text).not.toContain('process.env');
    expect(text).not.toContain('SELECT ');
    expect(text).not.toContain('DATABASE_URL');
    expect(text).not.toContain('postgresql://');
    expect(text).not.toContain('password');
  });
});

// ---------------------------------------------------------------------------
// Security — Payload size limit
// ---------------------------------------------------------------------------

describe('Payload size limit', () => {
  it('rejects requests exceeding the body limit', async () => {
    // Generate a payload larger than 10MB (10 * 1024 * 1024 bytes)
    const largePayload = Buffer.alloc(11 * 1024 * 1024, 'x');

    const res = await app.inject({
      method: 'POST',
      url: '/health/live', // Route doesn't accept POST but limit check happens before routing
      headers: {
        'Content-Type': 'application/json',
      },
      body: largePayload,
    });

    // Should get 413 Payload Too Large
    expect(res.statusCode).toBe(413);
  });
});

// ---------------------------------------------------------------------------
// Security — Request ID
// ---------------------------------------------------------------------------

describe('Request ID', () => {
  it('assigns a request ID to every response', async () => {
    // The request ID is embedded in the response body (via error handler for 404s)
    // For success responses, it can be checked via headers if configured
    // Here we check the 404 which includes requestId in body
    const errRes = await app.inject({ method: 'GET', url: '/nonexistent' });
    const body = errRes.json<{ requestId?: string }>();
    expect(body.requestId).toBeDefined();
    expect(typeof body.requestId).toBe('string');
    expect(body.requestId?.length).toBeGreaterThan(0);
  });

  it('honours upstream X-Request-Id header', async () => {
    const upstreamId = 'upstream-request-123';
    const res = await app.inject({
      method: 'GET',
      url: '/nonexistent',
      headers: {
        'x-request-id': upstreamId,
      },
    });
    const body = res.json<{ requestId?: string }>();
    expect(body.requestId).toBe(upstreamId);
  });
});
