import { env } from '../../../config/env.js';
import {
  ServiceRequestExpirationScheduler,
  type ServiceRequestExpirationMetrics,
} from '../../service-requests/application/service-request-expiration.scheduler.js';
import type { OutboxMetricsView } from '../domain/notification.types.js';
import { outboxRepository, type OutboxRepository } from '../infrastructure/outbox.repository.js';
import {
  defaultOutboxLogger,
  OutboxProcessor,
  sanitizeOutboxErrorMessage,
  type OutboxLogger,
  type ProcessBatchSummary,
} from './outbox-processor.js';

export { sanitizeOutboxErrorMessage };

export interface OutboxWorkerRunnerOptions {
  processor?: OutboxProcessor | undefined;
  outbox?: OutboxRepository | undefined;
  pollIntervalMs?: number | undefined;
  logger?: OutboxLogger | undefined;
  expirationScheduler?: ServiceRequestExpirationScheduler | null | undefined;
}

/**
 * Managed asynchronous polling loop for Outbox delivery.
 * Supports:
 * - Standalone worker process execution (`src/worker.ts`)
 * - Single-shot deterministic sweep (`runOnce()` for serverless cron triggers or tests)
 * - Optional embedded lifecycle inside `server.ts` with clean graceful shutdown
 *
 * Uses cancelable sequential awaits instead of unawaited fire-and-forget timers,
 * guaranteeing in-flight database batches finish cleanly on SIGTERM/SIGINT.
 */
export class OutboxWorkerRunner {
  private readonly processor: OutboxProcessor;
  private readonly outbox: OutboxRepository;
  private readonly pollIntervalMs: number;
  private readonly logger: OutboxLogger;
  private readonly expirationScheduler: ServiceRequestExpirationScheduler | null;

  private running = false;
  private stopRequested = false;
  private loopPromise: Promise<void> | null = null;
  private cancelSleep: (() => void) | null = null;

  constructor(options: OutboxWorkerRunnerOptions = {}) {
    this.processor = options.processor ?? new OutboxProcessor();
    this.outbox = options.outbox ?? outboxRepository;
    this.pollIntervalMs = options.pollIntervalMs ?? env.OUTBOX_POLL_INTERVAL_MS;
    this.logger = options.logger ?? defaultOutboxLogger;
    if (options.expirationScheduler !== undefined) {
      this.expirationScheduler = options.expirationScheduler;
    } else if (!options.processor && !options.outbox) {
      this.expirationScheduler = new ServiceRequestExpirationScheduler({
        workerId: this.processor.getWorkerId(),
        logger: this.logger,
      });
    } else {
      this.expirationScheduler = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  getWorkerId(): string {
    return this.processor.getWorkerId();
  }

  getExpirationMetrics(): ServiceRequestExpirationMetrics | null {
    return this.expirationScheduler ? this.expirationScheduler.getMetrics() : null;
  }

  async countOverduePendingRequests(): Promise<number | null> {
    if (!this.expirationScheduler) {
      return null;
    }
    return this.expirationScheduler.countOverduePending();
  }

  async runOnce(): Promise<ProcessBatchSummary> {
    if (this.expirationScheduler) {
      await this.expirationScheduler.runCycle({ force: true, throwOnError: true });
    }
    return this.processor.processBatch();
  }

  async drainAvailableBatches(maxCycles = 20): Promise<number> {
    if (this.expirationScheduler) {
      await this.expirationScheduler.runCycle({ force: true, throwOnError: true });
    }
    let totalProcessed = 0;
    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      const summary = await this.processor.processBatch();
      totalProcessed += summary.acquiredCount;
      if (summary.acquiredCount === 0) {
        break;
      }
    }
    return totalProcessed;
  }

  async getMetrics(): Promise<OutboxMetricsView> {
    return this.outbox.getOutboxMetrics();
  }

  start(): void {
    if (this.running) {
      return;
    }

    this.running = true;
    this.stopRequested = false;

    const expMetrics = this.expirationScheduler?.getMetrics() ?? null;
    this.logger.info(
      {
        workerId: this.processor.getWorkerId(),
        pollIntervalMs: this.pollIntervalMs,
        expirationEnabled: expMetrics?.enabled ?? false,
        expirationIntervalMs: expMetrics?.intervalMs ?? null,
        expirationBatchSize: expMetrics?.batchSize ?? null,
        expirationMaxPerCycle: expMetrics?.maxPerCycle ?? null,
      },
      'Outbox worker loop started',
    );

    this.loopPromise = this.runLoop().finally(() => {
      this.running = false;
      this.loopPromise = null;
      this.cancelSleep = null;
    });
  }

  async stop(options?: { timeoutMs?: number | undefined }): Promise<{ timedOut: boolean }> {
    if (!this.running && !this.loopPromise) {
      return { timedOut: false };
    }

    this.stopRequested = true;
    if (this.cancelSleep) {
      this.cancelSleep();
    }

    let timedOut = false;
    const timeoutMs = options?.timeoutMs;

    if (this.loopPromise) {
      if (timeoutMs !== undefined && timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          timedOut = await Promise.race([
            this.loopPromise.then(() => false),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => {
                resolve(true);
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      } else {
        await this.loopPromise;
      }
    }

    if (timedOut) {
      this.logger.warn(
        {
          workerId: this.processor.getWorkerId(),
          timeoutMs,
        },
        'Outbox worker loop did not finish within graceful shutdown timeout',
      );
    } else {
      this.logger.info(
        {
          workerId: this.processor.getWorkerId(),
        },
        'Outbox worker loop stopped gracefully',
      );
    }

    return { timedOut };
  }

  private isStopRequested(): boolean {
    return this.stopRequested;
  }

  private async runLoop(): Promise<void> {
    while (!this.isStopRequested()) {
      let expiredCount = 0;
      if (this.expirationScheduler && !this.isStopRequested()) {
        const expSummary = await this.expirationScheduler.runCycle({
          shouldContinue: () => !this.isStopRequested(),
        });
        expiredCount = expSummary.expiredCount;
      }

      if (this.isStopRequested()) {
        break;
      }

      let acquiredCount = 0;
      try {
        const summary = await this.processor.processBatch();
        acquiredCount = summary.acquiredCount;
      } catch (err: unknown) {
        this.logger.error(
          {
            workerId: this.processor.getWorkerId(),
            errorMessage: sanitizeOutboxErrorMessage(err),
          },
          'Outbox worker poll cycle failed',
        );
      }

      if (this.isStopRequested()) {
        break;
      }

      // Immediately drain backlog if Outbox had work or expirations enqueued new events
      if (acquiredCount === 0 && expiredCount === 0) {
        const msUntilExpiration = this.expirationScheduler
          ? this.expirationScheduler.getMsUntilNextRun()
          : Number.POSITIVE_INFINITY;
        const sleepMs = Math.max(50, Math.min(this.pollIntervalMs, msUntilExpiration));
        await this.sleepWithCancel(sleepMs);
      }
    }
  }

  private sleepWithCancel(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.cancelSleep = null;
        resolve();
      }, ms);

      this.cancelSleep = () => {
        clearTimeout(timer);
        this.cancelSleep = null;
        resolve();
      };
    });
  }
}

export const outboxWorkerRunner = new OutboxWorkerRunner();
