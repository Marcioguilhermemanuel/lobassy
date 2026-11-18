import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import rateLimit from '@fastify/rate-limit';
import { env, isProduction } from '../config/env.js';
import {
  closeRateLimitRedisClient,
  createRateLimitRedisClient,
  sanitizeRedisErrorMessage,
  type RateLimitRedisClient,
} from '../infrastructure/redis/rate-limit-redis.js';
import {
  createResilientRateLimitStoreCtor,
  isCriticalRateLimitRoute,
  type RateLimitFailurePolicy,
  type RateLimitStoreBackend,
} from './rate-limit-store.js';

export interface RateLimitPluginOptions {
  storeMode?: 'auto' | 'memory' | 'redis' | undefined;
  failurePolicy?: RateLimitFailurePolicy | undefined;
  redisUrl?: string | undefined;
  redisClient?: RateLimitRedisClient | undefined;
  redisKeyPrefix?: string | undefined;
  connectTimeoutMs?: number | undefined;
  commandTimeoutMs?: number | undefined;
  fallbackDivisor?: number | undefined;
  max?: number | undefined;
  timeWindow?: number | undefined;
}

function resolveStoreBackend(
  requestedMode: 'auto' | 'memory' | 'redis',
  hasRedisConfig: boolean,
): RateLimitStoreBackend {
  if (requestedMode === 'memory') {
    return 'memory';
  }
  if (requestedMode === 'redis') {
    if (!hasRedisConfig) {
      throw new Error('RATE_LIMIT_STORE="redis" requires REDIS_URL or an injected Redis client');
    }
    return 'redis';
  }
  // 'auto': require Redis in production unless explicitly opted out via RATE_LIMIT_STORE="memory"
  if (hasRedisConfig) {
    return 'redis';
  }
  if (isProduction) {
    throw new Error(
      'Distributed Redis rate limiting is required in production (set REDIS_URL and RATE_LIMIT_STORE=redis, or explicitly set RATE_LIMIT_STORE=memory for single-instance non-distributed mode)',
    );
  }
  return 'memory';
}

/**
 * Registers `@fastify/rate-limit` backed by Redis (`ioredis` atomic Lua store)
 * when distributed mode is enabled, or bounded in-memory storage in local/test runs.
 *
 * Security notes:
 * - `req.ip` reflects Fastify's strictly validated `trustProxy` configuration.
 * - Different routes/policies use isolated Redis namespaces.
 * - Critical auth routes (`/login`, `/forgot-password`, `/reset-password`, `/register`, `/refresh`)
 *   fail closed (`503 RATE_LIMIT_UNAVAILABLE`) on Redis outage under the default `differentiated` policy.
 */
async function rateLimitPlugin(
  app: FastifyInstance,
  pluginOptions: RateLimitPluginOptions = {},
): Promise<void> {
  const requestedMode = pluginOptions.storeMode ?? env.RATE_LIMIT_STORE;
  const redisUrl = pluginOptions.redisUrl ?? env.REDIS_URL;
  const injectedClient = pluginOptions.redisClient;
  const backend = resolveStoreBackend(requestedMode, Boolean(redisUrl ?? injectedClient));
  const failurePolicy = pluginOptions.failurePolicy ?? env.RATE_LIMIT_FAILURE_POLICY;
  const keyPrefix = pluginOptions.redisKeyPrefix ?? env.RATE_LIMIT_REDIS_KEY_PREFIX;
  const connectTimeoutMs =
    pluginOptions.connectTimeoutMs ?? env.RATE_LIMIT_REDIS_CONNECT_TIMEOUT_MS;
  const commandTimeoutMs =
    pluginOptions.commandTimeoutMs ?? env.RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS;
  const fallbackDivisor = pluginOptions.fallbackDivisor ?? env.RATE_LIMIT_LOCAL_FALLBACK_DIVISOR;
  const globalMax = pluginOptions.max ?? env.RATE_LIMIT_MAX;
  const globalTimeWindow = pluginOptions.timeWindow ?? env.RATE_LIMIT_WINDOW;

  let ownedClient: RateLimitRedisClient | undefined;
  let activeRedisClient: RateLimitRedisClient | undefined = injectedClient;

  if (backend === 'redis' && !activeRedisClient) {
    if (!redisUrl) {
      throw new Error('REDIS_URL is required when distributed Redis rate limiting is active');
    }
    ownedClient = createRateLimitRedisClient({
      redisUrl,
      connectTimeoutMs,
      commandTimeoutMs,
      logger: app.log,
    });
    activeRedisClient = ownedClient;

    // Initiate non-blocking connection at startup; outage policy protects routes if unavailable.
    ownedClient.connect?.().catch((err: unknown) => {
      app.log.warn(
        { errorMessage: sanitizeRedisErrorMessage(err), failurePolicy },
        'Initial Redis rate-limit connection failed; outage policy active until reconnect',
      );
    });

    app.addHook('onClose', async () => {
      if (ownedClient) {
        await closeRateLimitRedisClient(ownedClient, app.log);
      }
    });
  }

  // Ensure every critical auth route gets an explicit child store namespace & critical policy
  // even if it uses global max/timeWindow thresholds (e.g. POST /auth/register, POST /auth/refresh).
  app.addHook('onRoute', (routeOptions) => {
    const method = Array.isArray(routeOptions.method)
      ? (routeOptions.method[0] ?? 'GET')
      : routeOptions.method;
    if (
      isCriticalRateLimitRoute(method, routeOptions.url) &&
      routeOptions.config?.rateLimit == null
    ) {
      routeOptions.config = {
        ...routeOptions.config,
        rateLimit: {
          max: globalMax,
          timeWindow: globalTimeWindow,
        },
      };
    }
  });

  const ResilientStoreCtor = createResilientRateLimitStoreCtor({
    mode: backend,
    redisClient: activeRedisClient,
    keyPrefix,
    failurePolicy,
    fallbackDivisor,
    logger: app.log,
  });

  await app.register(rateLimit, {
    global: true,
    max: globalMax,
    timeWindow: globalTimeWindow,
    skipOnError: false,
    store: ResilientStoreCtor as unknown as NonNullable<
      Parameters<typeof rateLimit>[1] extends infer O
        ? O extends { store?: infer S }
          ? S
          : never
        : never
    >,

    keyGenerator: (req: FastifyRequest) => req.ip,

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
