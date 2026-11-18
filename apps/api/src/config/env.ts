import { z } from 'zod';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const NodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');

const LogLevelSchema = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');

export const EnvSchema = z
  .object({
    // Application
    NODE_ENV: NodeEnvSchema,
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().min(1).default('0.0.0.0'),
    API_PREFIX: z
      .string()
      .min(1)
      .default('/api/v1')
      .refine((v) => v.startsWith('/'), { message: 'API_PREFIX must start with /' }),

    // Database — required, no default
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .refine((url) => url.startsWith('postgresql://') || url.startsWith('postgres://'), {
        message:
          'DATABASE_URL must be a valid PostgreSQL connection string (postgresql:// or postgres://)',
      }),

    // Direct database connection for migrations (unpooled)
    DIRECT_URL: z
      .string()
      .optional()
      .refine((url) => !url || url.startsWith('postgresql://') || url.startsWith('postgres://'), {
        message:
          'DIRECT_URL must be a valid PostgreSQL connection string (postgresql:// or postgres://)',
      }),

    // CORS — comma-separated list of allowed origins
    CORS_ORIGINS: z.string().default('http://localhost:3000'),

    // Logging
    LOG_LEVEL: LogLevelSchema,

    // Rate Limiting
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    RATE_LIMIT_WINDOW: z.coerce.number().int().positive().default(60_000),

    // Swagger / OpenAPI
    SWAGGER_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v === 'true' || v === '1'),

    // JWT Authentication (Phase 02)
    JWT_SECRET: z
      .string()
      .min(32, 'JWT_SECRET must be at least 32 characters')
      .default('lobasy-dev-jwt-secret-must-be-at-least-32-bytes-long!'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    REFRESH_TOKEN_EXPIRES_IN_DAYS: z.coerce.number().int().positive().default(7),
    PASSWORD_RESET_TOKEN_EXPIRES_IN_MINUTES: z.coerce.number().int().positive().default(30),

    // Argon2id Parameters
    ARGON2_MEMORY_COST: z.coerce.number().int().positive().default(65536),
    ARGON2_TIME_COST: z.coerce.number().int().positive().default(3),
    ARGON2_PARALLELISM: z.coerce.number().int().positive().default(1),

    // Password Recovery Delivery
    RECOVERY_DELIVERY_PROVIDER: z.enum(['memory', 'console', 'smtp']).default('memory'),

    // Private Document Storage (Phase 03.2)
    PRIVATE_STORAGE_PROVIDER: z.enum(['memory', 'local']).default('memory'),
    PRIVATE_STORAGE_LOCAL_DIR: z.string().min(1).default('.private-storage'),
    PRIVATE_STORAGE_SIGNING_SECRET: z
      .string()
      .min(32, 'PRIVATE_STORAGE_SIGNING_SECRET must be at least 32 characters')
      .default('lobasy-dev-private-storage-signing-secret-32b!'),
    PRIVATE_STORAGE_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

    // Service Requests (Phase 05)
    SERVICE_REQUEST_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),

    // Notifications & Outbox Worker (Phase 07)
    OUTBOX_EMBEDDED_WORKER_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(300_000).default(5_000),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(10),
    OUTBOX_LEASE_MS: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
    OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  })
  .refine(
    (data) => {
      if (
        data.NODE_ENV === 'production' &&
        data.JWT_SECRET === 'lobasy-dev-jwt-secret-must-be-at-least-32-bytes-long!'
      ) {
        return false;
      }
      return true;
    },
    {
      message: 'JWT_SECRET must be set to a secure, unique value in production',
      path: ['JWT_SECRET'],
    },
  )
  .refine(
    (data) => {
      if (
        data.NODE_ENV === 'production' &&
        data.PRIVATE_STORAGE_SIGNING_SECRET === 'lobasy-dev-private-storage-signing-secret-32b!'
      ) {
        return false;
      }
      return true;
    },
    {
      message: 'PRIVATE_STORAGE_SIGNING_SECRET must be set to a secure, unique value in production',
      path: ['PRIVATE_STORAGE_SIGNING_SECRET'],
    },
  );

export type Env = z.infer<typeof EnvSchema>;

// ---------------------------------------------------------------------------
// Parse and validate — fail fast on invalid configuration
// ---------------------------------------------------------------------------

export function parseEnv(raw: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(raw);

  if (!result.success) {
    const formatted = result.error.errors
      .map((e) => `  • ${e.path.join('.')}: ${e.message}`)
      .join('\n');

    // Throw immediately — the process must not start with invalid config.
    throw new Error(
      `[Config] Invalid environment configuration:\n${formatted}\n\nCheck your .env file against .env.example`,
    );
  }

  return result.data;
}

export const env = parseEnv(process.env);

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

export const isDevelopment = env.NODE_ENV === 'development';
export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

/** Parsed CORS origins list */
export const corsOrigins: string[] = env.CORS_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter((o) => o.length > 0);
