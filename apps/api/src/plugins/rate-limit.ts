import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import rateLimit from '@fastify/rate-limit';
import { env } from '../config/env.js';

/**
 * Registers @fastify/rate-limit for global request throttling.
 *
 * Security notes:
 * - Client identification uses X-Forwarded-For only when trusted proxies
 *   are configured. Without that context we fall back to the socket IP.
 * - Exceeding the limit returns 429 Too Many Requests with Retry-After.
 * - No user-level limiting is applied here (auth does not exist yet).
 */
async function rateLimitPlugin(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,

    // Key generator — use the leftmost IP from X-Forwarded-For only if
    // the request came through a known trusted proxy (in practice this
    // means the app is behind a reverse proxy). For now we read the direct
    // remote IP, which is safe. When a load balancer / proxy is added,
    // this should be revisited with an explicit proxy IP allowlist.
    keyGenerator: (req: FastifyRequest) => {
      // req.ip already handles the case where trustProxy is enabled on Fastify
      return req.ip;
    },

    // Expose standard rate-limit headers (RateLimit-Limit, RateLimit-Remaining, etc.)
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },

    errorResponseBuilder: (_req, context) => {
      const err = new Error(
        `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000).toString()} seconds.`,
      );
      Object.assign(err, { statusCode: context.statusCode });
      return err;
    },
  });
}

export default fp(rateLimitPlugin, {
  fastify: '5.x',
  name: 'rate-limit',
});
