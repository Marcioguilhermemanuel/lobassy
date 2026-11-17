import type { FastifyInstance } from 'fastify';
import { checkDatabaseHealth } from '../../infrastructure/database/prisma.js';

/**
 * Health check routes.
 *
 * GET /health        — General application health (liveness + readiness)
 * GET /health/live   — Liveness probe (process is running)
 * GET /health/ready  — Readiness probe (dependencies are available)
 *
 * SECURITY: These endpoints deliberately expose NO internal details,
 * version strings, database URLs, or credentials. Status codes alone
 * are sufficient for infrastructure probes.
 */
export function healthRoutes(app: FastifyInstance): Promise<void> {
  // -------------------------------------------------------------------------
  // GET /health/live — Is the process alive?
  // -------------------------------------------------------------------------
  app.get(
    '/live',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness probe',
        description: 'Returns 200 if the process is running. Used by container orchestrators.',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['ok'] },
            },
          },
        },
      },
    },
    async (_req, reply) => {
      return reply.status(200).send({ status: 'ok' });
    },
  );

  // -------------------------------------------------------------------------
  // GET /health/ready — Are all dependencies available?
  // -------------------------------------------------------------------------
  app.get(
    '/ready',
    {
      schema: {
        tags: ['Health'],
        summary: 'Readiness probe',
        description:
          'Returns 200 if the application is ready to serve traffic (database reachable). Returns 503 otherwise.',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['ready'] },
            },
          },
          503: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['not_ready'] },
            },
          },
        },
      },
    },
    async (_req, reply) => {
      const dbHealthy = await checkDatabaseHealth();

      if (dbHealthy) {
        return reply.status(200).send({ status: 'ready' });
      }

      return reply.status(503).send({ status: 'not_ready' });
    },
  );

  // -------------------------------------------------------------------------
  // GET /health — Combined status
  // -------------------------------------------------------------------------
  app.get(
    '/',
    {
      schema: {
        tags: ['Health'],
        summary: 'Application health',
        description:
          'Returns the overall application health. 200 if fully healthy, 503 if any critical dependency is unavailable.',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['ok'] },
            },
          },
          503: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['degraded'] },
            },
          },
        },
      },
    },
    async (_req, reply) => {
      const dbHealthy = await checkDatabaseHealth();

      if (dbHealthy) {
        return reply.status(200).send({ status: 'ok' });
      }

      return reply.status(503).send({ status: 'degraded' });
    },
  );

  return Promise.resolve();
}
