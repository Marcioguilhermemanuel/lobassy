import { describe, expect, it, vi } from 'vitest';
import type { OutboxProcessor } from '../../../src/modules/notifications/application/outbox-processor.js';
import { OutboxWorkerRunner } from '../../../src/modules/notifications/application/outbox-worker.js';
import type { OutboxRepository } from '../../../src/modules/notifications/infrastructure/outbox.repository.js';
import { ServiceRequestExpirationScheduler } from '../../../src/modules/service-requests/application/service-request-expiration.scheduler.js';
import {
  isServiceRequestOverdue,
  validateServiceRequestStateTransition,
} from '../../../src/modules/service-requests/domain/service-request.types.js';
import type {
  ExpireOverdueBatchResult,
  ExpireOverdueRequestsParams,
  ServiceRequestRepository,
} from '../../../src/modules/service-requests/infrastructure/service-request.repository.js';

function createCapturingLogger() {
  const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
  return {
    logs,
    logger: {
      info: (obj: Record<string, unknown>, msg: string) => {
        logs.push({ level: 'info', obj, msg });
      },
      warn: (obj: Record<string, unknown>, msg: string) => {
        logs.push({ level: 'warn', obj, msg });
      },
      error: (obj: Record<string, unknown>, msg: string) => {
        logs.push({ level: 'error', obj, msg });
      },
    },
  };
}

interface InMemoryReqRecord {
  id: string;
  status:
    'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED' | 'IN_PROGRESS' | 'COMPLETED';
  expiresAt: Date;
  expiredAt: Date | null;
  version: number;
}

function createFakeExpirationRepository(records: InMemoryReqRecord[]) {
  const batchesObserved: number[] = [];

  const expireOverdueRequestsAtomic = vi.fn(
    (params?: ExpireOverdueRequestsParams): Promise<number> => {
      const now = params?.now ?? new Date();
      const batchSize = params?.batchSize ?? 25;
      const maxRequests = params?.maxRequests ?? 100;
      let remaining = maxRequests;
      let totalExpired = 0;

      while (remaining > 0) {
        if (params?.shouldContinue && !params.shouldContinue()) {
          break;
        }
        const limit = Math.min(batchSize, remaining);
        const candidates = records
          .filter((r) => r.status === 'PENDING' && r.expiresAt.getTime() <= now.getTime())
          .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
          .slice(0, limit);

        batchesObserved.push(candidates.length);
        let expiredInBatch = 0;
        for (const row of candidates) {
          row.status = 'EXPIRED';
          row.version += 1;
          row.expiredAt = now;
          expiredInBatch += 1;
        }

        const batchResult: ExpireOverdueBatchResult = {
          acquiredCount: candidates.length,
          expiredCount: expiredInBatch,
          outboxEventsCreatedCount: expiredInBatch * 2,
        };
        params?.onBatch?.(batchResult);
        totalExpired += expiredInBatch;

        if (candidates.length === 0 || candidates.length < limit) {
          break;
        }
        remaining -= candidates.length;
      }

      return Promise.resolve(totalExpired);
    },
  );

  const countOverduePending = vi.fn((now: Date = new Date()): Promise<number> => {
    const count = records.filter(
      (r) => r.status === 'PENDING' && r.expiresAt.getTime() <= now.getTime(),
    ).length;
    return Promise.resolve(count);
  });

  return {
    batchesObserved,
    repo: {
      expireOverdueRequestsAtomic,
      countOverduePending,
    } as Pick<ServiceRequestRepository, 'expireOverdueRequestsAtomic' | 'countOverduePending'>,
    expireOverdueRequestsAtomic,
    countOverduePending,
  };
}

describe('GAP-P0-06 Unit — ServiceRequestExpirationScheduler & Worker Integration', () => {
  it('expires only overdue PENDING requests while preserving non-overdue and non-PENDING states', async () => {
    const baseNow = new Date('2026-11-17T12:00:00.000Z');
    const past = new Date(baseNow.getTime() - 60_000);
    const future = new Date(baseNow.getTime() + 60_000);

    // Domain guard check
    expect(isServiceRequestOverdue('PENDING', past, baseNow)).toBe(true);
    expect(isServiceRequestOverdue('PENDING', baseNow, baseNow)).toBe(true);
    expect(isServiceRequestOverdue('PENDING', future, baseNow)).toBe(false);
    expect(isServiceRequestOverdue('ACCEPTED', past, baseNow)).toBe(false);
    expect(
      validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'EXPIRED',
        actorType: 'SYSTEM',
        now: baseNow,
        expiresAt: past,
      }).newStatus,
    ).toBe('EXPIRED');

    const records: InMemoryReqRecord[] = [
      { id: 'overdue-1', status: 'PENDING', expiresAt: past, expiredAt: null, version: 1 },
      { id: 'due-exact', status: 'PENDING', expiresAt: baseNow, expiredAt: null, version: 1 },
      { id: 'not-due', status: 'PENDING', expiresAt: future, expiredAt: null, version: 1 },
      { id: 'accepted-old', status: 'ACCEPTED', expiresAt: past, expiredAt: null, version: 2 },
      { id: 'cancelled-old', status: 'CANCELLED', expiresAt: past, expiredAt: null, version: 2 },
      { id: 'rejected-old', status: 'REJECTED', expiresAt: past, expiredAt: null, version: 2 },
      { id: 'inprog-old', status: 'IN_PROGRESS', expiresAt: past, expiredAt: null, version: 3 },
      { id: 'done-old', status: 'COMPLETED', expiresAt: past, expiredAt: null, version: 4 },
      { id: 'already-exp', status: 'EXPIRED', expiresAt: past, expiredAt: past, version: 2 },
    ];

    const fake = createFakeExpirationRepository(records);
    const { logger } = createCapturingLogger();
    const scheduler = new ServiceRequestExpirationScheduler({
      requests: fake.repo,
      workerId: 'w-exp-1',
      intervalMs: 60_000,
      batchSize: 10,
      maxPerCycle: 50,
      nowProvider: () => baseNow,
      logger,
    });

    const summary = await scheduler.runCycle();
    expect(summary.ran).toBe(true);
    expect(summary.expiredCount).toBe(2);
    expect(summary.outboxEventsCreatedCount).toBe(4);
    expect(summary.hitCycleLimit).toBe(false);

    expect(records.find((r) => r.id === 'overdue-1')?.status).toBe('EXPIRED');
    expect(records.find((r) => r.id === 'due-exact')?.status).toBe('EXPIRED');
    expect(records.find((r) => r.id === 'not-due')?.status).toBe('PENDING');
    expect(records.find((r) => r.id === 'accepted-old')?.status).toBe('ACCEPTED');
    expect(records.find((r) => r.id === 'cancelled-old')?.status).toBe('CANCELLED');
    expect(records.find((r) => r.id === 'rejected-old')?.status).toBe('REJECTED');
    expect(records.find((r) => r.id === 'inprog-old')?.status).toBe('IN_PROGRESS');
    expect(records.find((r) => r.id === 'done-old')?.status).toBe('COMPLETED');
  });

  it('handles empty batches, full multi-batch pagination, and maxPerCycle caps safely', async () => {
    const baseNow = new Date('2026-11-17T12:00:00.000Z');
    const past = new Date(baseNow.getTime() - 120_000);

    // Empty batch
    const emptyFake = createFakeExpirationRepository([]);
    const emptyScheduler = new ServiceRequestExpirationScheduler({
      requests: emptyFake.repo,
      workerId: 'w-empty',
      batchSize: 2,
      maxPerCycle: 5,
      nowProvider: () => baseNow,
    });
    const emptyRes = await emptyScheduler.runCycle();
    expect(emptyRes.ran).toBe(true);
    expect(emptyRes.batchesProcessed).toBe(1);
    expect(emptyRes.expiredCount).toBe(0);
    expect(emptyRes.hitCycleLimit).toBe(false);

    // 5 overdue records with batchSize=2 and maxPerCycle=4 -> Cycle 1 expires 4 (2 full batches, hitLimit=true),
    // Cycle 2 expires remaining 1 (1 partial batch, hitLimit=false)
    const fiveOverdue: InMemoryReqRecord[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `req-${(idx + 1).toString()}`,
      status: 'PENDING',
      expiresAt: new Date(past.getTime() + idx * 1_000),
      expiredAt: null,
      version: 1,
    }));

    const cappedFake = createFakeExpirationRepository(fiveOverdue);
    const { logger, logs } = createCapturingLogger();
    let clockMs = baseNow.getTime();
    const cappedScheduler = new ServiceRequestExpirationScheduler({
      requests: cappedFake.repo,
      workerId: 'w-cap',
      intervalMs: 1_000,
      batchSize: 2,
      maxPerCycle: 4,
      nowProvider: () => new Date(clockMs),
      logger,
    });

    const cycle1 = await cappedScheduler.runCycle();
    expect(cycle1.ran).toBe(true);
    expect(cycle1.batchesProcessed).toBe(2);
    expect(cycle1.expiredCount).toBe(4);
    expect(cycle1.hitCycleLimit).toBe(true);
    expect(cappedFake.batchesObserved).toEqual([2, 2]);
    expect(logs.some((l) => l.level === 'warn' && l.msg.includes('per-cycle limit'))).toBe(true);

    // Before interval elapses -> skipped as not_due
    const skippedEarly = await cappedScheduler.runCycle();
    expect(skippedEarly.ran).toBe(false);
    expect(skippedEarly.skippedReason).toBe('not_due');

    // Advance clock past interval -> remaining 1 expired
    clockMs += 1_500;
    const cycle2 = await cappedScheduler.runCycle();
    expect(cycle2.ran).toBe(true);
    expect(cycle2.batchesProcessed).toBe(1);
    expect(cycle2.expiredCount).toBe(1);
    expect(cycle2.hitCycleLimit).toBe(false);
    expect(await cappedScheduler.countOverduePending(baseNow)).toBe(0);
  });

  it('prevents overlapping cycles on the same scheduler instance and recovers after DB failures without leaking secrets', async () => {
    const { logger, logs } = createCapturingLogger();
    let releaseSlowRun!: () => void;
    let callCount = 0;

    const flakyRepo: Pick<
      ServiceRequestRepository,
      'expireOverdueRequestsAtomic' | 'countOverduePending'
    > = {
      expireOverdueRequestsAtomic: vi.fn((params?: ExpireOverdueRequestsParams) => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.reject(
            new Error(
              'connect ETIMEDOUT postgresql://admin:VerySecretDbPwd@db.internal:5432/lobasy',
            ),
          );
        }
        if (callCount === 2) {
          return new Promise<number>((resolve) => {
            releaseSlowRun = () => {
              params?.onBatch?.({
                acquiredCount: 2,
                expiredCount: 2,
                outboxEventsCreatedCount: 4,
              });
              resolve(2);
            };
          });
        }
        return Promise.resolve(0);
      }),
      countOverduePending: vi.fn().mockResolvedValue(0),
    };

    let nowMs = 1_700_000_000_000;
    const scheduler = new ServiceRequestExpirationScheduler({
      requests: flakyRepo,
      workerId: 'w-flaky',
      intervalMs: 1_000,
      batchSize: 10,
      maxPerCycle: 50,
      nowProvider: () => new Date(nowMs),
      logger,
    });

    // Cycle 1 fails on DB error -> sanitized error log, isCycleInFlight resets cleanly
    const failed = await scheduler.runCycle();
    expect(failed.ran).toBe(false);
    expect(failed.skippedReason).toBe('error');
    expect(failed.errorMessage).toContain('[redacted-database-url]');
    expect(failed.errorMessage).not.toContain('VerySecretDbPwd');
    expect(scheduler.isCycleInFlight()).toBe(false);
    expect(scheduler.getMetrics().totalFailedCycles).toBe(1);
    expect(JSON.stringify(logs)).not.toContain('VerySecretDbPwd');

    // Cycle 2 recovers after interval, and concurrent runCycle call must be rejected as already_running
    nowMs += 1_500;
    const inFlightPromise = scheduler.runCycle();
    expect(scheduler.isCycleInFlight()).toBe(true);
    const overlapping = await scheduler.runCycle({ force: true });
    expect(overlapping.ran).toBe(false);
    expect(overlapping.skippedReason).toBe('already_running');

    releaseSlowRun();
    const recovered = await inFlightPromise;
    expect(recovered.ran).toBe(true);
    expect(recovered.expiredCount).toBe(2);
    expect(scheduler.isCycleInFlight()).toBe(false);
    expect(scheduler.getMetrics().totalCyclesRun).toBe(1);
    expect(scheduler.getMetrics().totalExpiredCount).toBe(2);
  });

  it('integrates bounded expiration into OutboxWorkerRunner without starving Outbox and stops cleanly on shutdown', async () => {
    const { logger } = createCapturingLogger();
    const outboxBatchMock = vi
      .fn()
      .mockResolvedValueOnce({
        workerId: 'w-unified',
        acquiredCount: 2,
        deliveredCount: 2,
        alreadyFinalizedCount: 0,
        skippedCount: 0,
        retriedCount: 0,
        deadCount: 0,
        leasesRecoveredCount: 0,
        leasesRenewedCount: 0,
      })
      .mockResolvedValue({
        workerId: 'w-unified',
        acquiredCount: 0,
        deliveredCount: 0,
        alreadyFinalizedCount: 0,
        skippedCount: 0,
        retriedCount: 0,
        deadCount: 0,
        leasesRecoveredCount: 0,
        leasesRenewedCount: 0,
      });

    const mockProcessor = {
      getWorkerId: () => 'w-unified',
      processBatch: outboxBatchMock,
    } as unknown as OutboxProcessor;
    const mockOutbox = {
      getOutboxMetrics: vi.fn(),
    } as unknown as OutboxRepository;

    let enteredSlowBatch!: () => void;
    const waitSlowBatch = new Promise<void>((resolve) => {
      enteredSlowBatch = resolve;
    });
    let releaseSlowBatch!: () => void;

    const shutdownRepo: Pick<
      ServiceRequestRepository,
      'expireOverdueRequestsAtomic' | 'countOverduePending'
    > = {
      expireOverdueRequestsAtomic: vi.fn(async (params?: ExpireOverdueRequestsParams) => {
        // Check shouldContinue respects stop signal cleanly between batches
        expect(params?.shouldContinue?.()).toBe(true);
        enteredSlowBatch();
        await new Promise<void>((resolve) => {
          releaseSlowBatch = resolve;
        });
        // Even if stop was requested mid-batch, current batch completes atomically and loop stops before batch 2
        params?.onBatch?.({
          acquiredCount: 1,
          expiredCount: 1,
          outboxEventsCreatedCount: 2,
        });
        expect(params?.shouldContinue?.()).toBe(false);
        return 1;
      }),
      countOverduePending: vi.fn().mockResolvedValue(0),
    };

    const scheduler = new ServiceRequestExpirationScheduler({
      requests: shutdownRepo,
      workerId: 'w-unified',
      intervalMs: 60_000,
      batchSize: 5,
      maxPerCycle: 20,
      logger,
    });

    const runner = new OutboxWorkerRunner({
      processor: mockProcessor,
      outbox: mockOutbox,
      pollIntervalMs: 50,
      expirationScheduler: scheduler,
      logger,
    });

    runner.start();
    await waitSlowBatch;

    const stopPromise = runner.stop({ timeoutMs: 5_000 });
    releaseSlowBatch();
    const stopResult = await stopPromise;

    expect(stopResult.timedOut).toBe(false);
    expect(runner.isRunning()).toBe(false);
    expect(runner.getExpirationMetrics()?.totalExpiredCount).toBe(1);
    // Outbox did not start after stop was requested during expiration sweep
    expect(outboxBatchMock).not.toHaveBeenCalled();

    // Now test --once path runs expiration BEFORE Outbox batch so expired events can be delivered in the same --once run
    const onceEvents: string[] = [];
    const seqScheduler = new ServiceRequestExpirationScheduler({
      requests: {
        expireOverdueRequestsAtomic: vi.fn(() => {
          onceEvents.push('expire');
          return Promise.resolve(1);
        }),
        countOverduePending: vi.fn().mockResolvedValue(0),
      },
      workerId: 'w-once',
    });
    const seqRunner = new OutboxWorkerRunner({
      processor: {
        getWorkerId: () => 'w-once',
        processBatch: vi.fn(() => {
          onceEvents.push('outbox');
          return Promise.resolve({
            workerId: 'w-once',
            acquiredCount: 2,
            deliveredCount: 2,
            alreadyFinalizedCount: 0,
            skippedCount: 0,
            retriedCount: 0,
            deadCount: 0,
            leasesRecoveredCount: 0,
            leasesRenewedCount: 0,
          });
        }),
      } as unknown as OutboxProcessor,
      outbox: mockOutbox,
      expirationScheduler: seqScheduler,
    });

    await seqRunner.runOnce();
    expect(onceEvents).toEqual(['expire', 'outbox']);
  });
});
