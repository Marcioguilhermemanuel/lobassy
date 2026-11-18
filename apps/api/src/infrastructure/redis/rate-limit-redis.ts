import { Redis } from 'ioredis';

/**
 * Atomic fixed-window rate-limit Lua script compatible with `@fastify/rate-limit`.
 * Executes INCR + conditional PEXPIRE / self-healing PTTL in a single Redis round-trip.
 */
export const RATE_LIMIT_LUA_SCRIPT = `
  local key = KEYS[1]
  local timeWindow = tonumber(ARGV[1])
  local max = tonumber(ARGV[2])
  local continueExceeding = ARGV[3] == 'true'
  local exponentialBackoff = ARGV[4] == 'true'
  local MAX_SAFE_INTEGER = (2^53) - 1

  local current = redis.call('INCR', key)

  if current == 1 or (continueExceeding and current > max) then
    redis.call('PEXPIRE', key, timeWindow)
  elseif exponentialBackoff and current > max then
    local backoffExponent = current - max - 1
    timeWindow = math.min(timeWindow * (2 ^ backoffExponent), MAX_SAFE_INTEGER)
    redis.call('PEXPIRE', key, timeWindow)
  else
    local pttl = redis.call('PTTL', key)
    if pttl < 0 then
      redis.call('PEXPIRE', key, timeWindow)
    else
      timeWindow = pttl
    end
  end

  return {current, timeWindow}
`;

export interface RateLimitRedisClient {
  rateLimit(
    key: string,
    timeWindowMs: number,
    max: number,
    continueExceeding: string,
    exponentialBackoff: string,
  ): Promise<[number, number]>;
  ping?(): Promise<string>;
  connect?(): Promise<void>;
  quit(): Promise<unknown>;
  disconnect?(): void;
}

export interface RateLimitRedisLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Redacts credentials, tokens, and full connection URIs before emitting Redis diagnostics.
 */
export function sanitizeRedisErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/rediss?:\/\/[^\s'"]+/gi, '[redacted-redis-url]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[redacted-database-url]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/([a-zA-Z0-9._-]*(?:secret|password|token|key))=([^\s&'"]+)/gi, '$1=[redacted]')
    .slice(0, 400);
}

type RedisWithRateLimit = Redis & {
  rateLimit: RateLimitRedisClient['rateLimit'];
};

export interface CreateRateLimitRedisClientOptions {
  redisUrl: string;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
  logger?: RateLimitRedisLogger | undefined;
}

/**
 * Creates a fail-fast `ioredis` client tailored for distributed API rate limiting:
 * - `enableOfflineQueue: false` so outages reject immediately instead of hanging HTTP requests
 * - explicit connect and command timeouts
 * - atomic Lua script registered as `rateLimit`
 * - credential-safe error and reconnect logging
 */
export function createRateLimitRedisClient(
  options: CreateRateLimitRedisClientOptions,
): RateLimitRedisClient {
  const isTls = options.redisUrl.startsWith('rediss://');
  const client = new Redis(options.redisUrl, {
    connectTimeout: options.connectTimeoutMs,
    commandTimeout: options.commandTimeoutMs,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    ...(isTls ? { tls: {} } : {}),
    retryStrategy: (times: number) => Math.min(times * 250, 5_000),
  }) as RedisWithRateLimit;

  client.defineCommand('rateLimit', {
    numberOfKeys: 1,
    lua: RATE_LIMIT_LUA_SCRIPT,
  });

  let loggedOutage = false;

  client.on('error', (err: unknown) => {
    if (!loggedOutage) {
      loggedOutage = true;
      options.logger?.error(
        { errorMessage: sanitizeRedisErrorMessage(err) },
        'Rate-limit Redis client error',
      );
    }
  });

  client.on('ready', () => {
    if (loggedOutage) {
      loggedOutage = false;
      options.logger?.info({}, 'Rate-limit Redis connection ready');
    }
  });

  return client;
}

/**
 * Gracefully closes a Redis client during Fastify shutdown with a bounded timeout fallback.
 */
export async function closeRateLimitRedisClient(
  client: RateLimitRedisClient,
  logger?: RateLimitRedisLogger,
  timeoutMs = 2_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.quit(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          client.disconnect?.();
          resolve();
        }, timeoutMs);
      }),
    ]);
  } catch (err: unknown) {
    logger?.warn(
      { errorMessage: sanitizeRedisErrorMessage(err) },
      'Rate-limit Redis quit failed during shutdown; forcing disconnect',
    );
    client.disconnect?.();
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
