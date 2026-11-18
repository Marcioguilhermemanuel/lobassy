// @vitest-environment node
// ---------------------------------------------------------------------------
// Swagger / OpenAPI integration tests
// ---------------------------------------------------------------------------
// Verifies the OpenAPI specification endpoint and Swagger UI behaviour both
// when Swagger is enabled and when it is disabled, without requiring any
// database connection or full module graph reload.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

let appWithSwagger: FastifyInstance;
let appWithoutSwagger: FastifyInstance;

beforeAll(async () => {
  appWithSwagger = await buildApp({ swaggerEnabled: true });
  appWithoutSwagger = await buildApp({ swaggerEnabled: false });
}, 60_000);

afterAll(async () => {
  await appWithSwagger.close();
  await appWithoutSwagger.close();
});

// ---------------------------------------------------------------------------
// Swagger enabled
// ---------------------------------------------------------------------------

describe('Swagger UI — SWAGGER_ENABLED=true', () => {
  it('GET /docs responds with 200', async () => {
    const res = await appWithSwagger.inject({
      method: 'GET',
      url: '/docs',
    });
    // Swagger UI redirects /docs to /docs/ (301) or returns the HTML directly
    expect([200, 301, 302]).toContain(res.statusCode);
  });

  it('GET /docs/json returns the OpenAPI specification', async () => {
    const res = await appWithSwagger.inject({
      method: 'GET',
      url: '/docs/json',
    });
    expect(res.statusCode).toBe(200);

    const spec = res.json<{
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, unknown>;
    }>();

    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe('Lobasy API');
    expect(typeof spec.info.version).toBe('string');
  });

  it('OpenAPI spec includes the /health paths', async () => {
    const res = await appWithSwagger.inject({
      method: 'GET',
      url: '/docs/json',
    });
    const spec = res.json<{ paths: Record<string, unknown> }>();
    const paths = Object.keys(spec.paths);
    // Health routes are registered at /health, /health/live, /health/ready
    const hasHealthPath = paths.some((p) => p.startsWith('/health'));
    expect(hasHealthPath).toBe(true);
  });

  it('OpenAPI spec does not expose DATABASE_URL or credentials', async () => {
    const res = await appWithSwagger.inject({
      method: 'GET',
      url: '/docs/json',
    });
    const bodyText = res.body;
    expect(bodyText).not.toContain('postgresql://');
    expect(bodyText).not.toContain('postgres://');
    expect(bodyText).not.toContain('DATABASE_URL');
    expect(bodyText).not.toContain('password_hash');
    expect(bodyText).not.toContain('passwordHash');
  });

  it('OpenAPI spec does not expose environment variable values', async () => {
    const res = await appWithSwagger.inject({
      method: 'GET',
      url: '/docs/json',
    });
    const bodyText = res.body;
    // Must not contain actual runtime env var values that could reveal infra
    expect(bodyText).not.toContain('lobasy_dev_password');
    expect(bodyText).not.toContain('process.env');
  });
});

// ---------------------------------------------------------------------------
// Swagger disabled
// ---------------------------------------------------------------------------

describe('Swagger UI — SWAGGER_ENABLED=false', () => {
  it('GET /docs returns 404 when Swagger is disabled', async () => {
    const res = await appWithoutSwagger.inject({
      method: 'GET',
      url: '/docs',
    });
    expect(res.statusCode).toBe(404);
  });

  it('GET /docs/json returns 404 when Swagger is disabled', async () => {
    const res = await appWithoutSwagger.inject({
      method: 'GET',
      url: '/docs/json',
    });
    expect(res.statusCode).toBe(404);
  });
});
