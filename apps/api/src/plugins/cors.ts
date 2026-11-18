import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import cors from '@fastify/cors';
import { corsOrigins, isProduction } from '../config/env.js';

/**
 * Registers @fastify/cors with a strict allowlist.
 *
 * Origins are read from the CORS_ORIGINS environment variable.
 * In production, only explicitly listed origins are accepted.
 * Wildcard CORS is never allowed.
 */
async function corsPlugin(app: FastifyInstance): Promise<void> {
  await app.register(cors, {
    // Accept requests only from explicitly listed origins
    origin: (origin, callback) => {
      // Same-origin requests (e.g., server-to-server, health checks from infra)
      // have no Origin header — allow them.
      if (origin === undefined) {
        callback(null, true);
        return;
      }

      if (corsOrigins.includes(origin)) {
        callback(null, true);
      } else {
        if (!isProduction) {
          // In development, log blocked origins to assist debugging
          app.log.warn({ origin }, 'CORS: blocked request from unlisted origin');
        }
        const err = new Error('CORS: origin not allowed');
        Object.assign(err, { statusCode: 403 });
        callback(err, false);
      }
    },
    // Methods allowed — GET/HEAD/OPTIONS for reads, POST/PUT/PATCH/DELETE for writes
    methods: ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'],
    // Allow Authorization header for future JWT auth — Content-Type for JSON bodies
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
    // Expose the request ID so clients can log correlation IDs
    exposedHeaders: ['X-Request-Id'],
    // Allow credentials (cookies, Authorization) — must pair with explicit origin
    credentials: true,
    // Cache preflight for 1 hour
    maxAge: 3600,
  });
}

export default fp(corsPlugin, {
  fastify: '5.x',
  name: 'cors',
});
