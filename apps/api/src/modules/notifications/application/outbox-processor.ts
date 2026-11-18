import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { env } from '../../../config/env.js';
import {
  classifyOutboxProcessingError,
  computeOutboxRetryDelayMs,
  DEFAULT_OUTBOX_BASE_BACKOFF_MS,
  DEFAULT_OUTBOX_MAX_BACKOFF_MS,
} from '../domain/notification.types.js';
import { outboxRepository, type OutboxRepository } from '../infrastructure/outbox.repository.js';

export function sanitizeOutboxErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[redacted-database-url]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/([a-zA-Z0-9._-]+_?(?:secret|password|token|key))=([^\s&'"]+)/gi, '$1=[redacted]')
    .slice(0, 400);
}

export interface OutboxLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

function writeStructuredLog(
  level: 'info' | 'warn' | 'error',
  obj: Record<string, unknown>,
  msg: string,
): void {
  if (env.LOG_LEVEL === 'silent') {
    return;
  }
  const line =
    JSON.stringify({
      level,
      time: Date.now(),
      name: 'outbox-worker',
      msg,
      ...obj,
    }) + '\n';
  if (level === 'error' || level === 'warn') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

export const defaultOutboxLogger: OutboxLogger = {
  info: (obj, msg) => {
    writeStructuredLog('info', obj, msg);
  },
  warn: (obj, msg) => {
    writeStructuredLog('warn', obj, msg);
  },
  error: (obj, msg) => {
    writeStructuredLog('error', obj, msg);
  },
};

export interface OutboxProcessorOptions {
  workerId?: string | undefined;
  batchSize?: number | undefined;
  leaseMs?: number | undefined;
  baseBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  nowProvider?: (() => Date) | undefined;
  randomFn?: (() => number) | undefined;
  logger?: OutboxLogger | undefined;
  /** Optional test-only hook invoked right before Notification row creation */
  beforePersistNotification?: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
}

export interface ProcessBatchSummary {
  workerId: string;
  acquiredCount: number;
  deliveredCount: number;
  alreadyFinalizedCount: number;
  skippedCount: number;
  retriedCount: number;
  deadCount: number;
  leasesRecoveredCount: number;
  leasesRenewedCount: number;
}

export class OutboxProcessor {
  private readonly outbox: OutboxRepository;
  private readonly workerId: string;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly nowProvider: () => Date;
  private readonly randomFn: () => number;
  private readonly logger: OutboxLogger;
  private readonly beforePersistNotification?:
    ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;

  constructor(outbox: OutboxRepository = outboxRepository, options: OutboxProcessorOptions = {}) {
    this.outbox = outbox;
    this.workerId =
      options.workerId ?? `worker-${process.pid.toString()}-${randomUUID().slice(0, 8)}`;
    this.batchSize = options.batchSize ?? env.OUTBOX_BATCH_SIZE;
    this.leaseMs = options.leaseMs ?? env.OUTBOX_LEASE_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_OUTBOX_MAX_BACKOFF_MS;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.randomFn = options.randomFn ?? Math.random;
    this.logger = options.logger ?? defaultOutboxLogger;
    this.beforePersistNotification = options.beforePersistNotification;
  }

  getWorkerId(): string {
    return this.workerId;
  }

  /**
   * Acquires and processes one bounded batch of outbox events.
   * Actively renews leases for remaining unprocessed items in the batch so slow items
   * never cause an active worker to lose its lease prematurely.
   */
  async processBatch(overrides?: { now?: Date | undefined }): Promise<ProcessBatchSummary> {
    const acquireNow = overrides?.now ?? this.nowProvider();
    const batch = await this.outbox.acquirePendingBatch({
      workerId: this.workerId,
      batchSize: this.batchSize,
      leaseMs: this.leaseMs,
      now: acquireNow,
    });

    const summary: ProcessBatchSummary = {
      workerId: this.workerId,
      acquiredCount: batch.length,
      deliveredCount: 0,
      alreadyFinalizedCount: 0,
      skippedCount: 0,
      retriedCount: 0,
      deadCount: 0,
      leasesRecoveredCount: 0,
      leasesRenewedCount: 0,
    };

    if (batch.length === 0) {
      return summary;
    }

    const remainingIds = new Set(batch.map((item) => item.id));
    let lastLeaseRenewalAtMs = acquireNow.getTime();
    const renewalThresholdMs = Math.max(1_000, Math.floor(this.leaseMs / 2));
    const heartbeatIntervalMs = Math.max(1_000, Math.floor(this.leaseMs / 3));
    let isHeartbeatInFlight = false;
    let pendingHeartbeat: Promise<void> = Promise.resolve();

    const heartbeat = setInterval(() => {
      if (remainingIds.size === 0 || isHeartbeatInFlight) {
        return;
      }
      isHeartbeatInFlight = true;
      const renewalNow = overrides?.now ?? this.nowProvider();
      pendingHeartbeat = this.outbox
        .renewLeases({
          eventIds: Array.from(remainingIds),
          workerId: this.workerId,
          leaseMs: this.leaseMs,
          now: renewalNow,
        })
        .then((renewed) => {
          if (renewed > 0) {
            summary.leasesRenewedCount += renewed;
            lastLeaseRenewalAtMs = renewalNow.getTime();
            this.logger.info(
              { workerId: this.workerId, renewedCount: renewed },
              'Outbox batch leases renewed via heartbeat',
            );
          }
        })
        .catch(() => {
          // Heartbeat errors are non-fatal; explicit per-item check & DB ownership remain authoritative.
        })
        .finally(() => {
          isHeartbeatInFlight = false;
        });
    }, heartbeatIntervalMs);

    try {
      for (const event of batch) {
        if (event.wasLeaseRecovered) {
          summary.leasesRecoveredCount += 1;
          this.logger.warn(
            {
              eventId: event.id,
              eventType: event.eventType,
              attempt: event.attempts + 1,
              workerId: this.workerId,
            },
            'Outbox expired lease recovered',
          );
        }

        this.logger.info(
          {
            eventId: event.id,
            eventType: event.eventType,
            schemaVersion: event.schemaVersion,
            attempt: event.attempts + 1,
            workerId: this.workerId,
          },
          'Outbox event acquired',
        );

        // Synchronous pre-item lease extension guard if more than half the lease elapsed
        const stepNow = overrides?.now ?? this.nowProvider();
        if (
          stepNow.getTime() - lastLeaseRenewalAtMs >= renewalThresholdMs &&
          remainingIds.size > 0
        ) {
          const renewed = await this.outbox.renewLeases({
            eventIds: Array.from(remainingIds),
            workerId: this.workerId,
            leaseMs: this.leaseMs,
            now: stepNow,
          });
          if (renewed > 0) {
            summary.leasesRenewedCount += renewed;
            lastLeaseRenewalAtMs = stepNow.getTime();
          }
        }

        // Remove active item BEFORE opening Serializable transaction and await any in-flight
        // heartbeat so background lease renewal never updates the same row concurrently (40001).
        remainingIds.delete(event.id);
        await pendingHeartbeat;

        try {
          const result = await this.outbox.processEventAtomically({
            eventId: event.id,
            workerId: this.workerId,
            now: stepNow,
            nowProvider: () => overrides?.now ?? this.nowProvider(),
            beforePersistNotification: this.beforePersistNotification,
          });

          if (result.outcome === 'DELIVERED') {
            summary.deliveredCount += 1;
            this.logger.info(
              {
                eventId: event.id,
                eventType: event.eventType,
                notificationId: result.notificationId,
                attempt: event.attempts + 1,
                workerId: this.workerId,
              },
              'Notification created and outbox event processed',
            );
          } else if (
            result.outcome === 'ALREADY_DELIVERED' ||
            result.outcome === 'ALREADY_FINALIZED'
          ) {
            summary.alreadyFinalizedCount += 1;
            this.logger.info(
              {
                eventId: event.id,
                eventType: event.eventType,
                notificationId: result.notificationId,
                attempt: event.attempts + 1,
                workerId: this.workerId,
              },
              'Outbox event already processed idempotently',
            );
          } else {
            summary.skippedCount += 1;
            this.logger.info(
              {
                eventId: event.id,
                eventType: event.eventType,
                notificationId: null,
                attempt: event.attempts + 1,
                workerId: this.workerId,
                skipOutcome: result.outcome,
              },
              'Outbox event skipped by policy or user preference',
            );
          }
        } catch (err: unknown) {
          remainingIds.delete(event.id);
          const classification = classifyOutboxProcessingError(err);

          if (classification.code === 'LEASE_OWNERSHIP_LOST') {
            this.logger.warn(
              {
                eventId: event.id,
                eventType: event.eventType,
                attempt: event.attempts + 1,
                workerId: this.workerId,
              },
              'Outbox lease ownership lost before completion',
            );
            continue;
          }

          const failNow = overrides?.now ?? this.nowProvider();
          const nextAttemptNumber = event.attempts + 1;
          const delayMs = computeOutboxRetryDelayMs(nextAttemptNumber, {
            baseDelayMs: this.baseBackoffMs,
            maxDelayMs: this.maxBackoffMs,
            randomFn: this.randomFn,
          });
          const nextAvailableAt = new Date(failNow.getTime() + delayMs);

          let failureState: {
            newStatus: 'PENDING' | 'DEAD';
            attempts: number;
            maxAttempts: number;
          };
          try {
            failureState = await this.outbox.markEventFailure({
              eventId: event.id,
              workerId: this.workerId,
              classification,
              nextAvailableAt,
              now: failNow,
            });
          } catch (markErr: unknown) {
            const markClass = classifyOutboxProcessingError(markErr);
            if (markClass.code === 'LEASE_OWNERSHIP_LOST') {
              this.logger.warn(
                {
                  eventId: event.id,
                  eventType: event.eventType,
                  attempt: event.attempts + 1,
                  workerId: this.workerId,
                },
                'Outbox lease ownership lost before failure state could be recorded',
              );
              continue;
            }
            throw markErr;
          }

          if (failureState.newStatus === 'DEAD') {
            summary.deadCount += 1;
            this.logger.error(
              {
                eventId: event.id,
                eventType: event.eventType,
                attempt: failureState.attempts,
                workerId: this.workerId,
                errorCode: classification.code,
                errorKind: classification.kind,
              },
              'Outbox event moved to DEAD state',
            );
          } else {
            summary.retriedCount += 1;
            this.logger.warn(
              {
                eventId: event.id,
                eventType: event.eventType,
                attempt: failureState.attempts,
                workerId: this.workerId,
                errorCode: classification.code,
                errorKind: classification.kind,
                nextAvailableAt: nextAvailableAt.toISOString(),
              },
              'Outbox event delivery failed; scheduled for retry',
            );
          }
        }
      }
    } finally {
      clearInterval(heartbeat);
      await pendingHeartbeat;
    }

    return summary;
  }
}

export const outboxProcessor = new OutboxProcessor();
