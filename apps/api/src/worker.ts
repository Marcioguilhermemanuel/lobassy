import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectDatabase, disconnectDatabase } from './infrastructure/database/prisma.js';
import {
  OutboxWorkerRunner,
  sanitizeOutboxErrorMessage,
} from './modules/notifications/application/outbox-worker.js';
import {
  defaultOutboxLogger,
  type OutboxLogger,
} from './modules/notifications/application/outbox-processor.js';

export const DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS = 25_000;

export { sanitizeOutboxErrorMessage as sanitizeWorkerErrorMessage };
const sanitizeWorkerErrorMessage = sanitizeOutboxErrorMessage;

export interface WorkerLifecycleDeps {
  argv?: readonly string[] | undefined;
  shutdownTimeoutMs?: number | undefined;
  logger?: OutboxLogger | undefined;
  connectDb?: (() => Promise<void>) | undefined;
  disconnectDb?: (() => Promise<void>) | undefined;
  createRunner?:
    | (() => Pick<
        OutboxWorkerRunner,
        'getWorkerId' | 'getMetrics' | 'runOnce' | 'drainAvailableBatches' | 'start' | 'stop'
      > &
        Partial<Pick<OutboxWorkerRunner, 'getExpirationMetrics' | 'countOverduePendingRequests'>>)
    | undefined;
  registerSignalHandlers?: boolean | undefined;
  onExit?: ((code: number) => void) | undefined;
}

export interface WorkerCliHandle {
  workerId: string;
  mode: 'continuous' | 'once' | 'drain' | 'metrics';
  shutdown: (signal: string) => Promise<void>;
}

/**
 * Standalone Transactional Outbox Worker entry point.
 *
 * Execution modes:
 * - Default (continuous polling): processes batches every OUTBOX_POLL_INTERVAL_MS
 *   and drains backlog until SIGTERM/SIGINT.
 * - `--once`: acquires & processes a single bounded batch (ideal for serverless cron triggers).
 * - `--drain`: processes all currently available batches and exits cleanly.
 * - `--metrics`: outputs safe operational Outbox metrics as JSON and exits.
 */
export async function startWorkerCli(
  deps: WorkerLifecycleDeps = {},
): Promise<WorkerCliHandle | null> {
  const args = new Set(deps.argv ?? process.argv.slice(2));
  const runOnce = args.has('--once');
  const drain = args.has('--drain');
  const showMetrics = args.has('--metrics');
  const mode: WorkerCliHandle['mode'] = showMetrics
    ? 'metrics'
    : runOnce
      ? 'once'
      : drain
        ? 'drain'
        : 'continuous';

  const logger = deps.logger ?? defaultOutboxLogger;
  const connectDb = deps.connectDb ?? connectDatabase;
  const disconnectDb = deps.disconnectDb ?? disconnectDatabase;
  const shutdownTimeoutMs = deps.shutdownTimeoutMs ?? DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS;
  const exit =
    deps.onExit ??
    ((code: number) => {
      process.exit(code);
    });

  const worker = deps.createRunner
    ? deps.createRunner()
    : new OutboxWorkerRunner({
        logger,
      });

  try {
    await connectDb();
    logger.info(
      {
        workerId: worker.getWorkerId(),
        mode,
      },
      'Outbox worker connected to database',
    );
  } catch (err: unknown) {
    logger.error(
      {
        workerId: worker.getWorkerId(),
        mode,
        errorMessage: sanitizeWorkerErrorMessage(err),
      },
      'Outbox worker failed to connect to database',
    );
    exit(1);
    return null;
  }

  if (showMetrics) {
    try {
      const [metrics, overduePendingCount] = await Promise.all([
        worker.getMetrics(),
        worker.countOverduePendingRequests
          ? worker.countOverduePendingRequests()
          : Promise.resolve(null),
      ]);
      const expirationMetrics = worker.getExpirationMetrics?.() ?? null;
      const serviceRequestExpiration =
        expirationMetrics || overduePendingCount !== null
          ? {
              ...(expirationMetrics ?? {}),
              overduePendingCount,
            }
          : undefined;
      process.stdout.write(
        JSON.stringify({
          workerId: worker.getWorkerId(),
          metrics,
          ...(serviceRequestExpiration ? { serviceRequestExpiration } : {}),
        }) + '\n',
      );
      return {
        workerId: worker.getWorkerId(),
        mode,
        shutdown: () => Promise.resolve(),
      };
    } catch (err: unknown) {
      logger.error(
        {
          workerId: worker.getWorkerId(),
          errorMessage: sanitizeWorkerErrorMessage(err),
        },
        'Outbox worker failed to read metrics',
      );
      exit(1);
      return null;
    } finally {
      await disconnectDb();
    }
  }

  if (runOnce) {
    try {
      const summary = await worker.runOnce();
      logger.info({ ...summary }, 'Outbox worker single batch finished');
      return {
        workerId: worker.getWorkerId(),
        mode,
        shutdown: () => Promise.resolve(),
      };
    } catch (err: unknown) {
      logger.error(
        {
          workerId: worker.getWorkerId(),
          errorMessage: sanitizeWorkerErrorMessage(err),
        },
        'Outbox worker single batch failed',
      );
      exit(1);
      return null;
    } finally {
      await disconnectDb();
    }
  }

  if (drain) {
    try {
      const processed = await worker.drainAvailableBatches();
      logger.info(
        { workerId: worker.getWorkerId(), totalAcquired: processed },
        'Outbox worker drain completed',
      );
      return {
        workerId: worker.getWorkerId(),
        mode,
        shutdown: () => Promise.resolve(),
      };
    } catch (err: unknown) {
      logger.error(
        {
          workerId: worker.getWorkerId(),
          errorMessage: sanitizeWorkerErrorMessage(err),
        },
        'Outbox worker drain failed',
      );
      exit(1);
      return null;
    } finally {
      await disconnectDb();
    }
  }

  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown && shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;

    shutdownPromise = (async () => {
      logger.info(
        { workerId: worker.getWorkerId(), signal, shutdownTimeoutMs },
        'Shutdown signal received — waiting for active outbox batch to complete',
      );
      try {
        const stopResult = await worker.stop({ timeoutMs: shutdownTimeoutMs });
        await disconnectDb();
        if (stopResult.timedOut) {
          exit(1);
        } else {
          exit(0);
        }
      } catch (err: unknown) {
        logger.error(
          {
            workerId: worker.getWorkerId(),
            errorMessage: sanitizeWorkerErrorMessage(err),
          },
          'Error during outbox worker shutdown',
        );
        try {
          await disconnectDb();
        } catch {
          // Best-effort cleanup before exiting non-zero
        }
        exit(1);
      }
    })();

    return shutdownPromise;
  };

  if (deps.registerSignalHandlers !== false) {
    process.on('SIGTERM', () => {
      void shutdown('SIGTERM');
    });

    process.on('SIGINT', () => {
      void shutdown('SIGINT');
    });

    process.on('unhandledRejection', (reason) => {
      logger.error(
        {
          workerId: worker.getWorkerId(),
          errorMessage: sanitizeWorkerErrorMessage(reason),
        },
        'Unhandled rejection in outbox worker — shutting down',
      );
      void shutdown('unhandledRejection');
    });

    process.on('uncaughtException', (err) => {
      logger.error(
        {
          workerId: worker.getWorkerId(),
          errorMessage: sanitizeWorkerErrorMessage(err),
        },
        'Uncaught exception in outbox worker — shutting down',
      );
      void shutdown('uncaughtException');
    });
  }

  worker.start();
  return {
    workerId: worker.getWorkerId(),
    mode,
    shutdown,
  };
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  void startWorkerCli();
}
