import { env } from '../../../config/env.js';
import {
  defaultOutboxLogger,
  sanitizeOutboxErrorMessage,
  type OutboxLogger,
} from '../../notifications/application/outbox-processor.js';
import {
  serviceRequestRepository,
  type ExpireOverdueBatchResult,
  type ServiceRequestRepository,
} from '../infrastructure/service-request.repository.js';

export interface ServiceRequestExpirationCycleSummary {
  workerId: string;
  ran: boolean;
  skippedReason?:
    'disabled' | 'not_due' | 'already_running' | 'stop_requested' | 'error' | undefined;
  batchesProcessed: number;
  acquiredCount: number;
  expiredCount: number;
  outboxEventsCreatedCount: number;
  hitCycleLimit: boolean;
  durationMs: number;
  errorMessage?: string | undefined;
}

export interface ServiceRequestExpirationMetrics {
  enabled: boolean;
  intervalMs: number;
  batchSize: number;
  maxPerCycle: number;
  totalCyclesRun: number;
  totalFailedCycles: number;
  totalExpiredCount: number;
  isCycleInFlight: boolean;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
  lastCycleExpiredCount: number;
  lastCycleHitLimit: boolean;
}

export interface ServiceRequestExpirationSchedulerOptions {
  requests?:
    | Pick<ServiceRequestRepository, 'expireOverdueRequestsAtomic' | 'countOverduePending'>
    | undefined;
  workerId?: string | undefined;
  enabled?: boolean | undefined;
  intervalMs?: number | undefined;
  batchSize?: number | undefined;
  maxPerCycle?: number | undefined;
  nowProvider?: (() => Date) | undefined;
  logger?: OutboxLogger | undefined;
}

/**
 * Bounded, non-overlapping periodic scheduler for expiring overdue PENDING service requests.
 * Reuses `ServiceRequestRepository.expireOverdueRequestsAtomic()` inside the main worker loop
 * so expiration never blocks Outbox delivery indefinitely and survives concurrent workers and shutdowns.
 */
export class ServiceRequestExpirationScheduler {
  private readonly requests: Pick<
    ServiceRequestRepository,
    'expireOverdueRequestsAtomic' | 'countOverduePending'
  >;
  private readonly workerId: string;
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly maxPerCycle: number;
  private readonly nowProvider: () => Date;
  private readonly logger: OutboxLogger;

  private cycleInFlight = false;
  private lastAttemptAtMs: number | null = null;
  private lastRunStartedAt: Date | null = null;
  private lastRunFinishedAt: Date | null = null;
  private totalCyclesRun = 0;
  private totalFailedCycles = 0;
  private totalExpiredCount = 0;
  private lastCycleExpiredCount = 0;
  private lastCycleHitLimit = false;

  constructor(options: ServiceRequestExpirationSchedulerOptions = {}) {
    this.requests = options.requests ?? serviceRequestRepository;
    this.workerId = options.workerId ?? 'expiration-scheduler';
    this.enabled = options.enabled ?? env.SERVICE_REQUEST_EXPIRATION_ENABLED;
    this.intervalMs = options.intervalMs ?? env.SERVICE_REQUEST_EXPIRATION_INTERVAL_MS;
    this.batchSize = options.batchSize ?? env.SERVICE_REQUEST_EXPIRATION_BATCH_SIZE;
    this.maxPerCycle = options.maxPerCycle ?? env.SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.logger = options.logger ?? defaultOutboxLogger;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isCycleInFlight(): boolean {
    return this.cycleInFlight;
  }

  isDue(now: Date = this.nowProvider()): boolean {
    if (!this.enabled || this.cycleInFlight) {
      return false;
    }
    if (this.lastAttemptAtMs === null) {
      return true;
    }
    return now.getTime() - this.lastAttemptAtMs >= this.intervalMs;
  }

  getMsUntilNextRun(now: Date = this.nowProvider()): number {
    if (!this.enabled) {
      return Number.POSITIVE_INFINITY;
    }
    if (this.lastAttemptAtMs === null) {
      return 0;
    }
    return Math.max(0, this.intervalMs - (now.getTime() - this.lastAttemptAtMs));
  }

  getMetrics(): ServiceRequestExpirationMetrics {
    return {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      batchSize: this.batchSize,
      maxPerCycle: this.maxPerCycle,
      totalCyclesRun: this.totalCyclesRun,
      totalFailedCycles: this.totalFailedCycles,
      totalExpiredCount: this.totalExpiredCount,
      isCycleInFlight: this.cycleInFlight,
      lastRunStartedAt: this.lastRunStartedAt ? this.lastRunStartedAt.toISOString() : null,
      lastRunFinishedAt: this.lastRunFinishedAt ? this.lastRunFinishedAt.toISOString() : null,
      lastCycleExpiredCount: this.lastCycleExpiredCount,
      lastCycleHitLimit: this.lastCycleHitLimit,
    };
  }

  async countOverduePending(now: Date = this.nowProvider()): Promise<number> {
    return this.requests.countOverduePending(now);
  }

  async runCycle(options?: {
    force?: boolean | undefined;
    shouldContinue?: (() => boolean) | undefined;
    throwOnError?: boolean | undefined;
    now?: Date | undefined;
  }): Promise<ServiceRequestExpirationCycleSummary> {
    const startWallMs = Date.now();

    if (!this.enabled) {
      return {
        workerId: this.workerId,
        ran: false,
        skippedReason: 'disabled',
        batchesProcessed: 0,
        acquiredCount: 0,
        expiredCount: 0,
        outboxEventsCreatedCount: 0,
        hitCycleLimit: false,
        durationMs: 0,
      };
    }

    if (this.cycleInFlight) {
      return {
        workerId: this.workerId,
        ran: false,
        skippedReason: 'already_running',
        batchesProcessed: 0,
        acquiredCount: 0,
        expiredCount: 0,
        outboxEventsCreatedCount: 0,
        hitCycleLimit: false,
        durationMs: 0,
      };
    }

    if (options?.shouldContinue && !options.shouldContinue()) {
      return {
        workerId: this.workerId,
        ran: false,
        skippedReason: 'stop_requested',
        batchesProcessed: 0,
        acquiredCount: 0,
        expiredCount: 0,
        outboxEventsCreatedCount: 0,
        hitCycleLimit: false,
        durationMs: 0,
      };
    }

    const cycleNow = options?.now ?? this.nowProvider();
    if (!options?.force && !this.isDue(cycleNow)) {
      return {
        workerId: this.workerId,
        ran: false,
        skippedReason: 'not_due',
        batchesProcessed: 0,
        acquiredCount: 0,
        expiredCount: 0,
        outboxEventsCreatedCount: 0,
        hitCycleLimit: false,
        durationMs: 0,
      };
    }

    this.cycleInFlight = true;
    this.lastAttemptAtMs = cycleNow.getTime();
    this.lastRunStartedAt = cycleNow;

    let batchesProcessed = 0;
    let acquiredCount = 0;
    let expiredCount = 0;
    let outboxEventsCreatedCount = 0;
    let totalCountReturned = 0;

    try {
      totalCountReturned = await this.requests.expireOverdueRequestsAtomic({
        now: cycleNow,
        batchSize: this.batchSize,
        maxRequests: this.maxPerCycle,
        shouldContinue: options?.shouldContinue,
        onBatch: (batch: ExpireOverdueBatchResult) => {
          batchesProcessed += 1;
          acquiredCount += batch.acquiredCount;
          expiredCount += batch.expiredCount;
          outboxEventsCreatedCount += batch.outboxEventsCreatedCount;
        },
      });

      // Fallback when callers pass a minimal spy/mock on expireOverdueRequestsAtomic without calling onBatch
      if (batchesProcessed === 0 && totalCountReturned > 0) {
        batchesProcessed = 1;
        acquiredCount = totalCountReturned;
        expiredCount = totalCountReturned;
      }

      const hitCycleLimit = acquiredCount >= this.maxPerCycle;
      const durationMs = Math.max(0, Date.now() - startWallMs);

      this.totalCyclesRun += 1;
      this.totalExpiredCount += expiredCount;
      this.lastCycleExpiredCount = expiredCount;
      this.lastCycleHitLimit = hitCycleLimit;

      if (expiredCount > 0 || hitCycleLimit) {
        const logPayload = {
          workerId: this.workerId,
          batchesProcessed,
          acquiredCount,
          expiredCount,
          outboxEventsCreatedCount,
          hitCycleLimit,
          durationMs,
        };
        if (hitCycleLimit) {
          this.logger.warn(
            logPayload,
            'Service request expiration cycle reached per-cycle limit; remaining overdue requests deferred to next cycle',
          );
        } else {
          this.logger.info(logPayload, 'Service request expiration cycle completed');
        }
      }

      return {
        workerId: this.workerId,
        ran: true,
        batchesProcessed,
        acquiredCount,
        expiredCount,
        outboxEventsCreatedCount,
        hitCycleLimit,
        durationMs,
      };
    } catch (err: unknown) {
      const errorMessage = sanitizeOutboxErrorMessage(err);
      this.totalFailedCycles += 1;
      this.lastCycleHitLimit = false;
      this.logger.error(
        {
          workerId: this.workerId,
          batchesProcessed,
          acquiredCount,
          expiredCount,
          errorMessage,
        },
        'Service request expiration cycle failed',
      );
      if (options?.throwOnError) {
        throw err;
      }
      return {
        workerId: this.workerId,
        ran: false,
        skippedReason: 'error',
        batchesProcessed,
        acquiredCount,
        expiredCount,
        outboxEventsCreatedCount,
        hitCycleLimit: false,
        durationMs: Math.max(0, Date.now() - startWallMs),
        errorMessage,
      };
    } finally {
      this.cycleInFlight = false;
      this.lastRunFinishedAt = this.nowProvider();
    }
  }
}
