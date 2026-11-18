import { buildApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './infrastructure/database/prisma.js';
import { privateStorageLifecycle } from './infrastructure/storage/index.js';
import { outboxWorkerRunner } from './modules/notifications/application/outbox-worker.js';

// ---------------------------------------------------------------------------
// Server entry point
// ---------------------------------------------------------------------------
// This file is responsible ONLY for:
//   1. Starting the HTTP server on the configured port.
//   2. Managing the process lifecycle (graceful shutdown).
//
// All application construction happens in app.ts.
// ---------------------------------------------------------------------------

async function start(): Promise<void> {
  // Validate configuration at startup — buildApp imports env which throws on
  // invalid config, so errors surface here before the server binds.
  const app = await buildApp();

  // -------------------------------------------------------------------------
  // Database connection
  // -------------------------------------------------------------------------
  try {
    await connectDatabase();
    app.log.info('Database connection established');
  } catch (err) {
    app.log.fatal({ err }, 'Failed to connect to the database — aborting startup');
    process.exit(1);
  }

  // Controlled one-time storage check (never blocks API startup or polls on /health/ready)
  await privateStorageLifecycle.probeConnectivity(app.log);

  // -------------------------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------------------------
  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutdown signal received — closing server');

    try {
      await outboxWorkerRunner.stop();
      await app.close();
      await privateStorageLifecycle.shutdown(app.log);
      await disconnectDatabase();
      app.log.info('Server closed gracefully');
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  // Register signal handlers BEFORE listening to avoid lost signals
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  // Handle unhandled promise rejections — log and exit to avoid unknown state
  process.on('unhandledRejection', (reason) => {
    app.log.fatal({ err: reason }, 'Unhandled promise rejection — exiting');
    process.exit(1);
  });

  // Handle uncaught exceptions — log and exit to avoid unknown state
  process.on('uncaughtException', (err) => {
    app.log.fatal({ err }, 'Uncaught exception — exiting');
    process.exit(1);
  });

  // -------------------------------------------------------------------------
  // Start listening
  // -------------------------------------------------------------------------
  try {
    await app.listen({ port: env.PORT, host: env.HOST });
    if (env.OUTBOX_EMBEDDED_WORKER_ENABLED) {
      if (env.NODE_ENV === 'production') {
        app.log.warn(
          'OUTBOX_EMBEDDED_WORKER_ENABLED is true in production; prefer running dedicated `node dist/worker.js` replicas separately from HTTP API instances',
        );
      }
      outboxWorkerRunner.start();
      app.log.info('Embedded outbox worker started');
    }
    // Fastify logs the address automatically when listen() resolves
  } catch (err) {
    app.log.fatal({ err }, 'Failed to start server');
    process.exit(1);
  }
}

// Run
void start();
