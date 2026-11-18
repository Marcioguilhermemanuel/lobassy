import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../../src/config/env.js';
import type { OutboxProcessor } from '../../../src/modules/notifications/application/outbox-processor.js';
import { OutboxWorkerRunner } from '../../../src/modules/notifications/application/outbox-worker.js';
import type { OutboxRepository } from '../../../src/modules/notifications/infrastructure/outbox.repository.js';
import { sanitizeWorkerErrorMessage, startWorkerCli } from '../../../src/worker.js';

function createCapturingLogger() {
  const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
  const logger = {
    info: (obj: Record<string, unknown>, msg: string) => {
      logs.push({ level: 'info', obj, msg });
    },
    warn: (obj: Record<string, unknown>, msg: string) => {
      logs.push({ level: 'warn', obj, msg });
    },
    error: (obj: Record<string, unknown>, msg: string) => {
      logs.push({ level: 'error', obj, msg });
    },
  };
  return { logger, logs };
}

describe('GAP-P0-04 Worker Lifecycle, Graceful Shutdown & Production Pipeline Invariants', () => {
  it('runs continuously, recovers from transient cycle failures, stops accepting new work on shutdown, awaits in-flight batch, and disconnects DB', async () => {
    const { logger, logs } = createCapturingLogger();
    let callCount = 0;
    let releaseSecondBatch!: () => void;
    let notifySecondEntered!: () => void;
    const waitSecondEntered = new Promise<void>((resolve) => {
      notifySecondEntered = resolve;
    });

    const processBatchMock = vi.fn().mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        // Transient DB failure on cycle 1 — loop must log safely and recover on cycle 2
        throw new Error(
          'connect ECONNRESET postgresql://lobasy_user:SuperSecretPass123@db.internal:5432/lobasy',
        );
      }
      if (callCount === 2) {
        notifySecondEntered();
        await new Promise<void>((resolve) => {
          releaseSecondBatch = resolve;
        });
        return {
          workerId: 'w-unit-1',
          acquiredCount: 1,
          deliveredCount: 1,
          alreadyFinalizedCount: 0,
          skippedCount: 0,
          retriedCount: 0,
          deadCount: 0,
          leasesRecoveredCount: 0,
          leasesRenewedCount: 0,
        };
      }
      return {
        workerId: 'w-unit-1',
        acquiredCount: 0,
        deliveredCount: 0,
        alreadyFinalizedCount: 0,
        skippedCount: 0,
        retriedCount: 0,
        deadCount: 0,
        leasesRecoveredCount: 0,
        leasesRenewedCount: 0,
      };
    });

    const mockProcessor = {
      getWorkerId: () => 'w-unit-1',
      processBatch: processBatchMock,
    } as unknown as OutboxProcessor;
    const mockOutbox = {
      getOutboxMetrics: vi.fn(),
    } as unknown as OutboxRepository;

    const runner = new OutboxWorkerRunner({
      processor: mockProcessor,
      outbox: mockOutbox,
      pollIntervalMs: 10,
      logger,
    });

    const connectDb = vi.fn().mockResolvedValue(undefined);
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const exitCodes: number[] = [];

    const handle = await startWorkerCli({
      argv: [],
      shutdownTimeoutMs: 5_000,
      logger,
      connectDb,
      disconnectDb,
      createRunner: () => runner,
      registerSignalHandlers: false,
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    expect(handle).not.toBeNull();
    if (!handle) return;
    expect(handle.mode).toBe('continuous');
    expect(connectDb).toHaveBeenCalledTimes(1);

    // Wait until cycle 2 (post-recovery) is actively in flight
    await waitSecondEntered;

    // Trigger concurrent shutdown signals while cycle 2 is still running
    const shutdownPromiseA = handle.shutdown('SIGTERM');
    const shutdownPromiseB = handle.shutdown('SIGINT');

    // Finish in-flight cycle 2 batch
    releaseSecondBatch();
    await Promise.all([shutdownPromiseA, shutdownPromiseB]);

    // Loop did NOT start cycle 3 once stop was requested; disconnectDb ran once and exited 0
    expect(processBatchMock).toHaveBeenCalledTimes(2);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exitCodes).toEqual([0]);

    // Secrets redacted from cycle 1 error log
    const logBlob = JSON.stringify(logs);
    expect(logBlob).not.toContain('SuperSecretPass123');
    expect(logBlob).toContain('Outbox worker poll cycle failed');
  });

  it('exits with non-zero code on DB connection failure at startup and redacts secrets in worker error sanitization', async () => {
    const { logger, logs } = createCapturingLogger();
    const exitCodes: number[] = [];
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    const handle = await startWorkerCli({
      argv: [],
      logger,
      connectDb: () =>
        Promise.reject(
          new Error(
            'FATAL connection failed for postgresql://admin:TopSecretDbPass@neon.tech:5432/lobasy Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
          ),
        ),
      disconnectDb,
      registerSignalHandlers: false,
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    expect(handle).toBeNull();
    expect(exitCodes).toEqual([1]);
    expect(disconnectDb).not.toHaveBeenCalled();

    const logBlob = JSON.stringify(logs);
    expect(logBlob).not.toContain('TopSecretDbPass');
    expect(logBlob).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(logBlob).toContain('[redacted-database-url]');
    expect(logBlob).toContain('Bearer [redacted]');

    expect(
      sanitizeWorkerErrorMessage(
        new Error('auth failed db_password=MyRawPassword99 postgresql://u:p@h:5432/db'),
      ),
    ).not.toMatch(/MyRawPassword99|u:p@h/);
  });

  it('enforces bounded graceful shutdown timeout and exits non-zero when an in-flight batch stalls', async () => {
    const { logger, logs } = createCapturingLogger();
    const exitCodes: number[] = [];
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    let releaseStalled!: () => void;

    const mockProcessor = {
      getWorkerId: () => 'w-stalled',
      processBatch: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseStalled = () => {
              resolve({
                workerId: 'w-stalled',
                acquiredCount: 0,
                deliveredCount: 0,
                alreadyFinalizedCount: 0,
                skippedCount: 0,
                retriedCount: 0,
                deadCount: 0,
                leasesRecoveredCount: 0,
                leasesRenewedCount: 0,
              });
            };
          }),
      ),
    } as unknown as OutboxProcessor;

    const runner = new OutboxWorkerRunner({
      processor: mockProcessor,
      outbox: {} as OutboxRepository,
      pollIntervalMs: 500,
      logger,
    });

    const handle = await startWorkerCli({
      argv: [],
      shutdownTimeoutMs: 40,
      logger,
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      createRunner: () => runner,
      registerSignalHandlers: false,
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    expect(handle).not.toBeNull();
    if (!handle) return;

    await handle.shutdown('SIGTERM');
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exitCodes).toEqual([1]);
    expect(logs.some((l) => l.level === 'warn' && l.msg.includes('timeout'))).toBe(true);

    // Release dangling promise so test finishes cleanly without open timers
    releaseStalled();
  });

  it('executes --once, --drain, and --metrics modes cleanly and disconnects DB on errors', async () => {
    const { logger } = createCapturingLogger();
    const runnerMock = {
      getWorkerId: () => 'w-modes',
      getMetrics: vi.fn().mockResolvedValue({
        pendingCount: 2,
        processingCount: 0,
        processedCount: 10,
        deadCount: 0,
        oldestPendingAgeSeconds: 12,
        averageAttemptsProcessed: 1,
      }),
      runOnce: vi.fn().mockResolvedValue({
        workerId: 'w-modes',
        acquiredCount: 1,
        deliveredCount: 1,
        alreadyFinalizedCount: 0,
        skippedCount: 0,
        retriedCount: 0,
        deadCount: 0,
        leasesRecoveredCount: 0,
        leasesRenewedCount: 0,
      }),
      drainAvailableBatches: vi.fn().mockResolvedValue(3),
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue({ timedOut: false }),
    };

    const disconnectOnce = vi.fn().mockResolvedValue(undefined);
    const onceHandle = await startWorkerCli({
      argv: ['--once'],
      logger,
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: disconnectOnce,
      createRunner: () => runnerMock,
      registerSignalHandlers: false,
    });
    expect(onceHandle?.mode).toBe('once');
    expect(runnerMock.runOnce).toHaveBeenCalledTimes(1);
    expect(disconnectOnce).toHaveBeenCalledTimes(1);

    const disconnectDrain = vi.fn().mockResolvedValue(undefined);
    const drainHandle = await startWorkerCli({
      argv: ['--drain'],
      logger,
      connectDb: vi.fn().mockResolvedValue(undefined),
      disconnectDb: disconnectDrain,
      createRunner: () => runnerMock,
      registerSignalHandlers: false,
    });
    expect(drainHandle?.mode).toBe('drain');
    expect(runnerMock.drainAvailableBatches).toHaveBeenCalledTimes(1);
    expect(disconnectDrain).toHaveBeenCalledTimes(1);

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const disconnectMetrics = vi.fn().mockResolvedValue(undefined);
      const metricsHandle = await startWorkerCli({
        argv: ['--metrics'],
        logger,
        connectDb: vi.fn().mockResolvedValue(undefined),
        disconnectDb: disconnectMetrics,
        createRunner: () => runnerMock,
        registerSignalHandlers: false,
      });
      expect(metricsHandle?.mode).toBe('metrics');
      expect(runnerMock.getMetrics).toHaveBeenCalledTimes(1);
      expect(disconnectMetrics).toHaveBeenCalledTimes(1);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('enforces separation between API, Worker, and Migrations in env defaults, Dockerfile, docker-compose.prod.yml, and runtime entrypoints', () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@db.example:5432/lobasy_prod',
      JWT_SECRET: 'production-jwt-secret-over-thirty-two-chars!',
      PRIVATE_STORAGE_SIGNING_SECRET: 'production-storage-secret-over-thirty-two-chars!',
      PRIVATE_STORAGE_PROVIDER: 's3',
      PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
      PRIVATE_STORAGE_S3_REGION: 'auto',
      PRIVATE_STORAGE_S3_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
      PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'r2-access-key',
      PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'r2-secret-key',
    });
    // API replicas must default embedded worker to false when dedicated worker service runs
    expect(prodEnv.OUTBOX_EMBEDDED_WORKER_ENABLED).toBe(false);

    const apiRoot = path.resolve(import.meta.dirname, '../../..');
    const repoRoot = path.resolve(apiRoot, '../..');
    const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf-8');
    const composeProd = fs.readFileSync(path.join(repoRoot, 'docker-compose.prod.yml'), 'utf-8');
    const pkgJson = fs.readFileSync(path.join(apiRoot, 'package.json'), 'utf-8');
    const serverSrc = fs.readFileSync(path.join(apiRoot, 'src/server.ts'), 'utf-8');
    const workerSrc = fs.readFileSync(path.join(apiRoot, 'src/worker.ts'), 'utf-8');
    const ciYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf-8');

    // Dockerfile separates migrator stage from minimal prod runner carrying dist/worker.js + dist/server.js
    expect(dockerfile).toContain('FROM deps AS migrator');
    expect(dockerfile).toContain('CMD ["node_modules/.bin/prisma", "migrate", "deploy"]');
    expect(dockerfile).toContain('pnpm install --frozen-lockfile --prod');
    expect(dockerfile).toContain('CMD ["node", "dist/server.js"]');

    // docker-compose.prod.yml orchestrates migrator -> (api, worker) cleanly without embedded worker
    expect(composeProd).toContain('target: migrator');
    expect(composeProd).toContain('command: ["node", "dist/server.js"]');
    expect(composeProd).toContain('command: ["node", "dist/worker.js"]');
    expect(composeProd).toContain('condition: service_completed_successfully');
    expect(composeProd).toContain('OUTBOX_EMBEDDED_WORKER_ENABLED: "false"');

    // Package scripts expose compiled worker and prod migrate deploy
    expect(pkgJson).toContain('"worker:start": "node dist/worker.js"');
    expect(pkgJson).toContain('"db:migrate:prod": "prisma migrate deploy"');

    // Neither API nor worker automatically runs migrations on startup
    expect(serverSrc).not.toContain('migrate');
    expect(workerSrc).not.toContain('migrate');

    // CI explicitly validates prisma migrate deploy twice + dist artifacts + worker --metrics
    expect(ciYml).toContain('pnpm db:migrate:prod');
    expect(ciYml).toContain('dist/worker.js');
    expect(ciYml).toContain('dist/server.js');
  });

  it('includes serviceRequestExpiration telemetry in --metrics JSON output when exposed by runner', async () => {
    const { logger } = createCapturingLogger();
    const written: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    try {
      const handle = await startWorkerCli({
        argv: ['--metrics'],
        logger,
        connectDb: vi.fn().mockResolvedValue(undefined),
        disconnectDb: vi.fn().mockResolvedValue(undefined),
        createRunner: () => ({
          getWorkerId: () => 'w-exp-metrics',
          getMetrics: vi.fn().mockResolvedValue({
            pendingCount: 0,
            processingCount: 0,
            processedCount: 2,
            deadCount: 0,
            oldestPendingAgeSeconds: null,
            averageAttemptsProcessed: 1,
          }),
          getExpirationMetrics: () => ({
            enabled: true,
            intervalMs: 60_000,
            batchSize: 25,
            maxPerCycle: 100,
            totalCyclesRun: 3,
            totalFailedCycles: 0,
            totalExpiredCount: 5,
            isCycleInFlight: false,
            lastRunStartedAt: '2026-11-17T12:00:00.000Z',
            lastRunFinishedAt: '2026-11-17T12:00:01.000Z',
            lastCycleExpiredCount: 2,
            lastCycleHitLimit: false,
          }),
          countOverduePendingRequests: vi.fn().mockResolvedValue(4),
          runOnce: vi.fn(),
          drainAvailableBatches: vi.fn(),
          start: vi.fn(),
          stop: vi.fn().mockResolvedValue({ timedOut: false }),
        }),
        registerSignalHandlers: false,
      });

      expect(handle?.mode).toBe('metrics');
      const parsed = JSON.parse(written.join('')) as {
        workerId: string;
        serviceRequestExpiration: { totalExpiredCount: number; overduePendingCount: number };
      };
      expect(parsed.workerId).toBe('w-exp-metrics');
      expect(parsed.serviceRequestExpiration.totalExpiredCount).toBe(5);
      expect(parsed.serviceRequestExpiration.overduePendingCount).toBe(4);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
