import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';

// ---------------------------------------------------------------------------
// Health endpoint integration tests
// ---------------------------------------------------------------------------
// Uses Fastify's inject() method (no TCP port opened) and controls the
// underlying Prisma $queryRaw call so that both reachable and unreachable
// database states are deterministically verified by checkDatabaseHealth()
// without making unnecessary TCP connections during offline test runs.
// ---------------------------------------------------------------------------

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
  vi.restoreAllMocks();
});

describe('GET /health/live', () => {
  it('returns 200 and status ok without touching the database', async () => {
    const querySpy = vi.spyOn(prisma, '$queryRaw');
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('ok');
    expect(querySpy).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('returns 200 and status ready when database is reachable', async () => {
    vi.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([{ '?column?': 1 }]);

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('ready');
  });

  it('returns 503 and status not_ready when database is unavailable', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(
      new Error("Can't reach database server at localhost:5432"),
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('not_ready');
  });

  it('does NOT expose database credentials or internal details on failure', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(
      new Error('Connection failed: postgresql://secret_user:secret_pass@db.internal:5432/prod'),
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    const bodyText = res.body;
    expect(bodyText).not.toContain('postgresql://');
    expect(bodyText).not.toContain('postgres://');
    expect(bodyText).not.toContain('password');
    expect(bodyText).not.toContain('secret_pass');
    expect(bodyText).not.toContain('DATABASE_URL');
  });
});

describe('GET /health', () => {
  it('returns 200 and status ok when database is reachable', async () => {
    vi.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([{ '?column?': 1 }]);

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('ok');
  });

  it('returns 503 and status degraded when database is unavailable', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Error('Database connection refused'));

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('degraded');
  });
});

describe('404 — Unknown routes', () => {
  it('returns 404 for unknown GET route', async () => {
    const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
    expect(res.statusCode).toBe(404);
  });

  it('returns error response structure', async () => {
    const res = await app.inject({ method: 'GET', url: '/unknown-path' });
    const body = res.json<{ success: boolean; error: { code: string; message: string } }>();
    expect(body.success).toBe(false);
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toBeDefined();
  });

  it('does not expose stack traces', async () => {
    const res = await app.inject({ method: 'GET', url: '/unknown-path' });
    const bodyText = res.body;
    expect(bodyText).not.toContain('at Object.');
    expect(bodyText).not.toContain('.ts:');
    expect(bodyText).not.toContain('Error:');
  });
});

describe('Error response format', () => {
  it('includes requestId in error responses', async () => {
    const res = await app.inject({ method: 'GET', url: '/unknown-path' });
    const body = res.json<{ requestId?: string }>();
    expect(body.requestId).toBeDefined();
    expect(typeof body.requestId).toBe('string');
  });

  it('success is false on error responses', async () => {
    const res = await app.inject({ method: 'GET', url: '/unknown-path' });
    const body = res.json<{ success: boolean }>();
    expect(body.success).toBe(false);
  });
});
