import { z } from 'zod';
import { isValidTrustProxySpec, parseTrustProxySpec } from './trust-proxy.js';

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

    // Proxy Trust (GAP-P0-05)
    TRUST_PROXY: z
      .string()
      .default('false')
      .refine((v) => isValidTrustProxySpec(v), {
        message:
          'TRUST_PROXY must be "false" or a valid comma-separated list of proxy IPs, CIDRs, or named subnets (loopback, linklocal, uniquelocal)',
      }),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(1).max(10).optional(),

    // Rate Limiting & Distributed Redis Store (GAP-P0-05)
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    RATE_LIMIT_WINDOW: z.coerce.number().int().positive().default(60_000),
    REDIS_URL: z
      .string()
      .optional()
      .refine((url) => !url || url.startsWith('redis://') || url.startsWith('rediss://'), {
        message: 'REDIS_URL must be a valid Redis connection string (redis:// or rediss://)',
      }),
    RATE_LIMIT_STORE: z.enum(['auto', 'memory', 'redis']).default('auto'),
    RATE_LIMIT_FAILURE_POLICY: z
      .enum(['differentiated', 'fail-closed', 'fallback-local'])
      .default('differentiated'),
    RATE_LIMIT_REDIS_KEY_PREFIX: z
      .string()
      .min(1)
      .max(64)
      .refine((v) => !/\s/.test(v), {
        message: 'RATE_LIMIT_REDIS_KEY_PREFIX must not contain whitespace',
      })
      .default('lobasy:rl:'),
    RATE_LIMIT_REDIS_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(30_000)
      .default(2_000),
    RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(50).max(10_000).default(500),
    RATE_LIMIT_LOCAL_FALLBACK_DIVISOR: z.coerce.number().int().min(1).max(20).default(2),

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

    // Private Document Storage (Phase 03.2 & GAP-P0-02)
    PRIVATE_STORAGE_PROVIDER: z.enum(['memory', 'local', 's3']).default('memory'),
    PRIVATE_STORAGE_LOCAL_DIR: z.string().min(1).default('.private-storage'),
    PRIVATE_STORAGE_SIGNING_SECRET: z
      .string()
      .min(32, 'PRIVATE_STORAGE_SIGNING_SECRET must be at least 32 characters')
      .default('lobasy-dev-private-storage-signing-secret-32b!'),
    PRIVATE_STORAGE_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
    PRIVATE_STORAGE_S3_BUCKET: z.string().trim().min(1).max(255).optional(),
    PRIVATE_STORAGE_S3_REGION: z.string().trim().min(1).max(64).default('auto'),
    PRIVATE_STORAGE_S3_ENDPOINT: z
      .string()
      .trim()
      .optional()
      .refine((url) => !url || url.startsWith('https://') || url.startsWith('http://'), {
        message: 'PRIVATE_STORAGE_S3_ENDPOINT must start with https:// or http://',
      }),
    PRIVATE_STORAGE_S3_ACCESS_KEY_ID: z.string().trim().min(1).max(256).optional(),
    PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: z.string().min(1).max(512).optional(),
    PRIVATE_STORAGE_S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    PRIVATE_STORAGE_S3_KEY_PREFIX: z
      .string()
      .trim()
      .max(120)
      .default('')
      .refine(
        (v) =>
          v === '' ||
          (!v.includes('..') &&
            !v.includes('\\') &&
            !v.includes('\0') &&
            !/\s/.test(v) &&
            !v.startsWith('/') &&
            !v.endsWith('/')),
        {
          message:
            'PRIVATE_STORAGE_S3_KEY_PREFIX must not contain whitespace, "..", backslashes, null bytes, or leading/trailing slashes',
        },
      ),
    PRIVATE_STORAGE_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),

    // Service Requests (Phase 05 & GAP-P0-06)
    SERVICE_REQUEST_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
    SERVICE_REQUEST_EXPIRATION_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    SERVICE_REQUEST_EXPIRATION_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(3_600_000)
      .default(60_000),
    SERVICE_REQUEST_EXPIRATION_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
    SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE: z.coerce
      .number()
      .int()
      .min(1)
      .max(1_000)
      .default(100),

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
  )
  .refine(
    (data) => {
      if (data.RATE_LIMIT_STORE === 'redis' && !data.REDIS_URL) {
        return false;
      }
      return true;
    },
    {
      message: 'REDIS_URL is required when RATE_LIMIT_STORE is set to "redis"',
      path: ['REDIS_URL'],
    },
  )
  .refine(
    (data) => {
      if (data.TRUST_PROXY_HOPS === undefined) {
        return true;
      }
      try {
        return parseTrustProxySpec(data.TRUST_PROXY).enabled;
      } catch {
        return false;
      }
    },
    {
      message: 'TRUST_PROXY_HOPS cannot be set when TRUST_PROXY is disabled',
      path: ['TRUST_PROXY_HOPS'],
    },
  )
  .superRefine((data, ctx) => {
    // Production MUST use persistent S3/R2 private document storage; no local/memory fallback allowed.
    if (data.NODE_ENV === 'production' && data.PRIVATE_STORAGE_PROVIDER !== 's3') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'PRIVATE_STORAGE_PROVIDER must be set to "s3" in production ("memory" and "local" are forbidden)',
        path: ['PRIVATE_STORAGE_PROVIDER'],
      });
    }

    if (data.PRIVATE_STORAGE_PROVIDER === 's3') {
      if (!data.PRIVATE_STORAGE_S3_BUCKET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'PRIVATE_STORAGE_S3_BUCKET is required when PRIVATE_STORAGE_PROVIDER is "s3"',
          path: ['PRIVATE_STORAGE_S3_BUCKET'],
        });
      }
      if (!data.PRIVATE_STORAGE_S3_ACCESS_KEY_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'PRIVATE_STORAGE_S3_ACCESS_KEY_ID is required when PRIVATE_STORAGE_PROVIDER is "s3"',
          path: ['PRIVATE_STORAGE_S3_ACCESS_KEY_ID'],
        });
      }
      if (!data.PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY is required when PRIVATE_STORAGE_PROVIDER is "s3"',
          path: ['PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY'],
        });
      }
      if (data.PRIVATE_STORAGE_S3_REGION === 'auto' && !data.PRIVATE_STORAGE_S3_ENDPOINT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'PRIVATE_STORAGE_S3_ENDPOINT is required when PRIVATE_STORAGE_S3_REGION is "auto" (e.g. Cloudflare R2 endpoint)',
          path: ['PRIVATE_STORAGE_S3_ENDPOINT'],
        });
      }
      if (
        data.NODE_ENV === 'production' &&
        data.PRIVATE_STORAGE_S3_ENDPOINT &&
        !data.PRIVATE_STORAGE_S3_ENDPOINT.startsWith('https://')
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'PRIVATE_STORAGE_S3_ENDPOINT must use https:// in production',
          path: ['PRIVATE_STORAGE_S3_ENDPOINT'],
        });
      }
    }
  });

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
