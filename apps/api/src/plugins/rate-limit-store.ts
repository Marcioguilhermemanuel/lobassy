import { ServiceUnavailableError } from '../shared/errors/index.js';
import {
  sanitizeRedisErrorMessage,
  type RateLimitRedisClient,
  type RateLimitRedisLogger,
} from '../infrastructure/redis/rate-limit-redis.js';

export type RateLimitFailurePolicy = 'differentiated' | 'fail-closed' | 'fallback-local';
export type RateLimitStoreBackend = 'memory' | 'redis';

export interface RateLimitStoreResult {
  current: number;
  ttl: number;
}

export interface FastifyRateLimitChildContext {
  continueExceeding?: boolean | undefined;
  exponentialBackoff?: boolean | undefined;
  cache?: number | undefined;
  routeInfo?:
    | {
        method?: string | string[] | undefined;
        url?: string | undefined;
      }
    | undefined;
  method?: string | string[] | undefined;
  url?: string | undefined;
  path?: string | undefined;
}

interface LocalWindowEntry {
  current: number;
  iterationStartMs: number;
  ttl: number;
}

const DEFAULT_LOCAL_CACHE_SIZE = 10_000;
const OUTAGE_LOG_THROTTLE_MS = 30_000;

const CRITICAL_AUTH_SUFFIXES = [
  '/auth/login',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/register',
  '/auth/refresh',
] as const;

export function normalizeRouteUrl(url: string): string {
  const withoutQuery = url.split('?')[0] ?? url;
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery;
}

export function isCriticalRateLimitRoute(method: string, url: string): boolean {
  if (method.toUpperCase() !== 'POST') {
    return false;
  }
  const normalizedUrl = normalizeRouteUrl(url);
  return CRITICAL_AUTH_SUFFIXES.some(
    (suffix) => normalizedUrl === suffix || normalizedUrl.endsWith(suffix),
  );
}

/**
 * Bounded in-memory fixed-window store used either in explicit `memory` mode
 * or as a conservative emergency fallback for non-critical routes during Redis outage.
 */
class BoundedLocalRateLimitStore {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, LocalWindowEntry>();

  constructor(maxEntries: number = DEFAULT_LOCAL_CACHE_SIZE) {
    this.maxEntries = Math.max(100, maxEntries);
  }

  increment(params: {
    key: string;
    timeWindowMs: number;
    max: number;
    step: number;
    continueExceeding: boolean;
    exponentialBackoff: boolean;
    nowMs?: number;
  }): RateLimitStoreResult {
    const nowInMs = params.nowMs ?? Date.now();
    const existing = this.entries.get(params.key);
    let next: LocalWindowEntry;

    if (!existing || existing.iterationStartMs + existing.ttl <= nowInMs) {
      next = {
        current: params.step,
        iterationStartMs: nowInMs,
        ttl: params.timeWindowMs,
      };
    } else {
      const updatedCount = existing.current + params.step;
      let nextTtl = Math.max(1, existing.ttl - (nowInMs - existing.iterationStartMs));
      let nextStart = existing.iterationStartMs;

      if (params.continueExceeding && updatedCount > params.max) {
        nextTtl = params.timeWindowMs;
        nextStart = nowInMs;
      } else if (params.exponentialBackoff && updatedCount > params.max) {
        const exponent = Math.min(30, updatedCount - params.max - 1);
        const computed = params.timeWindowMs * 2 ** exponent;
        nextTtl = Number.isSafeInteger(computed) ? computed : Number.MAX_SAFE_INTEGER;
        nextStart = nowInMs;
      }

      next = {
        current: updatedCount,
        iterationStartMs: nextStart,
        ttl: nextTtl,
      };
    }

    // Refresh insertion order for simple FIFO/LRU bounding
    this.entries.delete(params.key);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(params.key, next);

    return {
      current: next.current,
      ttl: Math.max(1, next.ttl),
    };
  }
}

export interface ResilientRateLimitStoreSharedConfig {
  mode: RateLimitStoreBackend;
  redisClient?: RateLimitRedisClient | undefined;
  keyPrefix: string;
  failurePolicy: RateLimitFailurePolicy;
  fallbackDivisor: number;
  logger?: RateLimitRedisLogger | undefined;
  localCacheSize?: number | undefined;
}

class OutageTracker {
  private degraded = false;
  private lastLogAtMs = 0;

  onFailure(
    err: unknown,
    context: {
      namespace: string;
      criticalRoute: boolean;
      failurePolicy: RateLimitFailurePolicy;
      action: 'fail_closed' | 'fallback_local';
    },
    logger?: RateLimitRedisLogger,
  ): void {
    const nowMs = Date.now();
    const shouldLog = !this.degraded || nowMs - this.lastLogAtMs >= OUTAGE_LOG_THROTTLE_MS;
    this.degraded = true;
    if (shouldLog) {
      this.lastLogAtMs = nowMs;
      logger?.error(
        {
          namespace: context.namespace,
          criticalRoute: context.criticalRoute,
          failurePolicy: context.failurePolicy,
          outageAction: context.action,
          errorMessage: sanitizeRedisErrorMessage(err),
        },
        'Redis rate-limit store unavailable; applying outage protection policy',
      );
    }
  }

  onRecovery(logger?: RateLimitRedisLogger): void {
    if (this.degraded) {
      this.degraded = false;
      this.lastLogAtMs = 0;
      logger?.info({}, 'Redis rate-limit store recovered to normal distributed operation');
    }
  }
}

/**
 * Custom `@fastify/rate-limit` store supporting:
 * - Atomic distributed counters in Redis via Lua script
 * - Isolated namespaces per policy/route (`global:` vs `route:METHOD:URL:`)
 * - Differentiated Redis outage policy (fail-closed 503 on critical auth endpoints;
 *   conservative local throttling fallback with structured alert logs on general routes)
 */
export class ResilientRateLimitStore {
  private readonly shared: ResilientRateLimitStoreSharedConfig;
  private readonly continueExceeding: boolean;
  private readonly exponentialBackoff: boolean;
  private readonly namespace: string;
  private readonly criticalRoute: boolean;
  private readonly localStore: BoundedLocalRateLimitStore;
  private readonly outageTracker: OutageTracker;

  constructor(
    shared: ResilientRateLimitStoreSharedConfig,
    options: {
      continueExceeding?: boolean | undefined;
      exponentialBackoff?: boolean | undefined;
      namespace?: string | undefined;
      criticalRoute?: boolean | undefined;
      localStore?: BoundedLocalRateLimitStore | undefined;
      outageTracker?: OutageTracker | undefined;
    } = {},
  ) {
    this.shared = shared;
    this.continueExceeding = options.continueExceeding ?? false;
    this.exponentialBackoff = options.exponentialBackoff ?? false;
    this.namespace = options.namespace ?? `${shared.keyPrefix}global:`;
    this.criticalRoute = options.criticalRoute ?? false;
    this.localStore = options.localStore ?? new BoundedLocalRateLimitStore(shared.localCacheSize);
    this.outageTracker = options.outageTracker ?? new OutageTracker();
  }

  incr(
    key: string,
    callback: (error: Error | null, result?: RateLimitStoreResult) => void,
    timeWindow = 60_000,
    max = 100,
  ): void {
    void this.incrementAsync(key, timeWindow, max).then(
      (result) => {
        callback(null, result);
      },
      (err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)));
      },
    );
  }

  child(routeContext: FastifyRateLimitChildContext): ResilientRateLimitStore {
    const rawMethod = routeContext.routeInfo?.method ?? routeContext.method ?? 'ALL';
    const method = Array.isArray(rawMethod)
      ? rawMethod.join(',').toUpperCase()
      : rawMethod.toUpperCase();
    const rawUrl = routeContext.routeInfo?.url ?? routeContext.url ?? routeContext.path ?? 'custom';
    const normalizedUrl = normalizeRouteUrl(rawUrl);
    const routeNamespace = `${this.shared.keyPrefix}route:${method}:${normalizedUrl}:`;
    const isCritical = isCriticalRateLimitRoute(method, normalizedUrl);

    return new ResilientRateLimitStore(this.shared, {
      continueExceeding: routeContext.continueExceeding ?? this.continueExceeding,
      exponentialBackoff: routeContext.exponentialBackoff ?? this.exponentialBackoff,
      namespace: routeNamespace,
      criticalRoute: isCritical,
      localStore: this.localStore,
      outageTracker: this.outageTracker,
    });
  }

  private async incrementAsync(
    key: string,
    timeWindowMs: number,
    max: number,
  ): Promise<RateLimitStoreResult> {
    const scopedKey = `${this.namespace}${key}`;

    if (this.shared.mode === 'memory' || !this.shared.redisClient) {
      return this.localStore.increment({
        key: scopedKey,
        timeWindowMs,
        max,
        step: 1,
        continueExceeding: this.continueExceeding,
        exponentialBackoff: this.exponentialBackoff,
      });
    }

    try {
      const rawResult = await this.shared.redisClient.rateLimit(
        scopedKey,
        timeWindowMs,
        max,
        this.continueExceeding ? 'true' : 'false',
        this.exponentialBackoff ? 'true' : 'false',
      );
      this.outageTracker.onRecovery(this.shared.logger);

      const [current, ttl] = rawResult;
      return {
        current: Number.isFinite(current) && current > 0 ? current : 1,
        ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : timeWindowMs,
      };
    } catch (err: unknown) {
      const shouldFailClosed =
        this.shared.failurePolicy === 'fail-closed' ||
        (this.shared.failurePolicy === 'differentiated' && this.criticalRoute);

      this.outageTracker.onFailure(
        err,
        {
          namespace: this.namespace,
          criticalRoute: this.criticalRoute,
          failurePolicy: this.shared.failurePolicy,
          action: shouldFailClosed ? 'fail_closed' : 'fallback_local',
        },
        this.shared.logger,
      );

      if (shouldFailClosed) {
        throw new ServiceUnavailableError(
          'Rate limiting protection temporarily unavailable; please retry shortly.',
          'RATE_LIMIT_UNAVAILABLE',
        );
      }

      return this.localStore.increment({
        key: scopedKey,
        timeWindowMs,
        max,
        step: Math.max(1, this.shared.fallbackDivisor),
        continueExceeding: this.continueExceeding,
        exponentialBackoff: this.exponentialBackoff,
      });
    }
  }
}

export function createResilientRateLimitStoreCtor(shared: ResilientRateLimitStoreSharedConfig) {
  return class ConfiguredResilientRateLimitStore extends ResilientRateLimitStore {
    constructor(params: {
      continueExceeding?: boolean | undefined;
      exponentialBackoff?: boolean | undefined;
      cache?: number | undefined;
    }) {
      super(shared, {
        continueExceeding: params.continueExceeding,
        exponentialBackoff: params.exponentialBackoff,
      });
    }
  };
}
