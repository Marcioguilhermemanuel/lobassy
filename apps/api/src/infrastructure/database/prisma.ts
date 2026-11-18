import { PrismaClient } from '@prisma/client';
import { env, isProduction } from '../../config/env.js';

// ---------------------------------------------------------------------------
// Singleton Prisma Client
// ---------------------------------------------------------------------------
// A single instance is created and reused across the entire application
// lifecycle. Creating a new instance per request would exhaust the connection
// pool and is a common anti-pattern.
// ---------------------------------------------------------------------------

let _client: PrismaClient | null = null;

export function getPrismaClient(): PrismaClient {
  _client ??= new PrismaClient({
    log: isProduction
      ? [{ level: 'error', emit: 'event' }]
      : [
          { level: 'warn', emit: 'event' },
          { level: 'error', emit: 'event' },
          // NOTE: Do NOT add 'query' level in production — it can log SQL
          // that contains user data, defeating the security model.
          ...(env.NODE_ENV === 'development'
            ? [{ level: 'query' as const, emit: 'event' as const }]
            : []),
        ],
  });

  return _client;
}

/** The application Prisma client instance */
export const prisma = getPrismaClient();

// ---------------------------------------------------------------------------
// Lifecycle helpers
// ---------------------------------------------------------------------------

/**
 * Connect to the database and verify the connection.
 * Called during application startup.
 */
export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
}

/**
 * Disconnect from the database.
 * Called during graceful shutdown.
 */
export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}

/**
 * Perform a lightweight health check against the database.
 * Returns true if the database is reachable, false otherwise.
 * Never throws — callers can safely use this in health endpoints.
 */
export async function checkDatabaseHealth(client: PrismaClient = prisma): Promise<boolean> {
  try {
    await client.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}
