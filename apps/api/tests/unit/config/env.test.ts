import { describe, it, expect } from 'vitest';
import { EnvSchema } from '../../../src/config/env.js';

// ---------------------------------------------------------------------------
// Config — environment schema validation unit tests
// ---------------------------------------------------------------------------

const validBase = {
  NODE_ENV: 'test',
  PORT: '3001',
  HOST: '127.0.0.1',
  API_PREFIX: '/api/v1',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/testdb',
  CORS_ORIGINS: 'http://localhost:3000',
  LOG_LEVEL: 'silent',
  RATE_LIMIT_MAX: '100',
  RATE_LIMIT_WINDOW: '60000',
  SWAGGER_ENABLED: 'false',
  JWT_SECRET: 'test-secret-at-least-32-chars-long-for-valid-testing!',
} as const;

describe('Config — environment schema validation', () => {
  describe('Valid configuration', () => {
    it('parses a complete valid configuration', () => {
      const result = EnvSchema.safeParse(validBase);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.PORT).toBe(3001);
        expect(result.data.NODE_ENV).toBe('test');
        expect(result.data.SWAGGER_ENABLED).toBe(false);
        expect(result.data.JWT_ACCESS_EXPIRES_IN).toBe('15m');
        expect(result.data.REFRESH_TOKEN_EXPIRES_IN_DAYS).toBe(7);
        expect(result.data.RECOVERY_DELIVERY_PROVIDER).toBe('memory');
      }
    });

    it('applies defaults for optional fields', () => {
      const minimal = {
        DATABASE_URL: 'postgresql://test:test@localhost:5432/testdb',
      };
      const result = EnvSchema.safeParse(minimal);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.PORT).toBe(3000);
        expect(result.data.HOST).toBe('0.0.0.0');
        expect(result.data.API_PREFIX).toBe('/api/v1');
        expect(result.data.NODE_ENV).toBe('development');
        expect(result.data.LOG_LEVEL).toBe('info');
        expect(result.data.RATE_LIMIT_MAX).toBe(100);
        expect(result.data.RATE_LIMIT_WINDOW).toBe(60_000);
        expect(result.data.SWAGGER_ENABLED).toBe(true);
        expect(result.data.JWT_SECRET).toBeDefined();
        expect(result.data.ARGON2_MEMORY_COST).toBe(65536);
        expect(result.data.ARGON2_TIME_COST).toBe(3);
        expect(result.data.ARGON2_PARALLELISM).toBe(1);
        expect(result.data.SERVICE_REQUEST_EXPIRATION_ENABLED).toBe(true);
        expect(result.data.SERVICE_REQUEST_EXPIRATION_INTERVAL_MS).toBe(60_000);
        expect(result.data.SERVICE_REQUEST_EXPIRATION_BATCH_SIZE).toBe(25);
        expect(result.data.SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE).toBe(100);
        expect(result.data.TRUST_PROXY).toBe('false');
        expect(result.data.TRUST_PROXY_HOPS).toBeUndefined();
        expect(result.data.RATE_LIMIT_STORE).toBe('auto');
        expect(result.data.RATE_LIMIT_FAILURE_POLICY).toBe('differentiated');
        expect(result.data.RATE_LIMIT_REDIS_KEY_PREFIX).toBe('lobasy:rl:');
        expect(result.data.RATE_LIMIT_REDIS_CONNECT_TIMEOUT_MS).toBe(2_000);
        expect(result.data.RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS).toBe(500);
        expect(result.data.RATE_LIMIT_LOCAL_FALLBACK_DIVISOR).toBe(2);
      }
    });

    it('accepts postgres:// prefix in DATABASE_URL', () => {
      const result = EnvSchema.safeParse({
        ...validBase,
        DATABASE_URL: 'postgres://test:test@localhost:5432/testdb',
      });
      expect(result.success).toBe(true);
    });

    it('transforms SWAGGER_ENABLED "1" to true', () => {
      const result = EnvSchema.safeParse({ ...validBase, SWAGGER_ENABLED: '1' });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.SWAGGER_ENABLED).toBe(true);
      }
    });
  });

  describe('Missing required fields', () => {
    it('fails when DATABASE_URL is missing', () => {
      const withoutDb = Object.fromEntries(
        Object.entries(validBase).filter(([key]) => key !== 'DATABASE_URL'),
      );
      const result = EnvSchema.safeParse(withoutDb);
      expect(result.success).toBe(false);
    });

    it('fails when DATABASE_URL is empty string', () => {
      const result = EnvSchema.safeParse({ ...validBase, DATABASE_URL: '' });
      expect(result.success).toBe(false);
    });
  });

  describe('Invalid field values', () => {
    it('fails with an invalid DATABASE_URL scheme', () => {
      const result = EnvSchema.safeParse({
        ...validBase,
        DATABASE_URL: 'mysql://test:test@localhost:3306/testdb',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const messages = result.error.errors.map((e) => e.message);
        expect(messages.some((m) => m.includes('PostgreSQL'))).toBe(true);
      }
    });

    it('fails with PORT out of range (0)', () => {
      const result = EnvSchema.safeParse({ ...validBase, PORT: '0' });
      expect(result.success).toBe(false);
    });

    it('fails with PORT out of range (65536)', () => {
      const result = EnvSchema.safeParse({ ...validBase, PORT: '65536' });
      expect(result.success).toBe(false);
    });

    it('fails with PORT as a non-numeric string', () => {
      const result = EnvSchema.safeParse({ ...validBase, PORT: 'abc' });
      expect(result.success).toBe(false);
    });

    it('fails with invalid NODE_ENV', () => {
      const result = EnvSchema.safeParse({ ...validBase, NODE_ENV: 'staging' });
      expect(result.success).toBe(false);
    });

    it('fails with invalid LOG_LEVEL', () => {
      const result = EnvSchema.safeParse({ ...validBase, LOG_LEVEL: 'verbose' });
      expect(result.success).toBe(false);
    });

    it('fails when API_PREFIX does not start with /', () => {
      const result = EnvSchema.safeParse({ ...validBase, API_PREFIX: 'api/v1' });
      expect(result.success).toBe(false);
    });

    it('fails with RATE_LIMIT_MAX of 0', () => {
      const result = EnvSchema.safeParse({ ...validBase, RATE_LIMIT_MAX: '0' });
      expect(result.success).toBe(false);
    });

    it('fails with negative RATE_LIMIT_WINDOW', () => {
      const result = EnvSchema.safeParse({ ...validBase, RATE_LIMIT_WINDOW: '-1000' });
      expect(result.success).toBe(false);
    });

    it('fails when JWT_SECRET is shorter than 32 characters', () => {
      const result = EnvSchema.safeParse({
        ...validBase,
        JWT_SECRET: 'short-secret-key',
      });
      expect(result.success).toBe(false);
    });

    it('fails in production if JWT_SECRET is the default placeholder', () => {
      const result = EnvSchema.safeParse({
        ...validBase,
        NODE_ENV: 'production',
        JWT_SECRET: 'lobasy-dev-jwt-secret-must-be-at-least-32-bytes-long!',
      });
      expect(result.success).toBe(false);
    });

    it('fails with invalid RECOVERY_DELIVERY_PROVIDER', () => {
      const result = EnvSchema.safeParse({
        ...validBase,
        RECOVERY_DELIVERY_PROVIDER: 'unsupported-provider',
      });
      expect(result.success).toBe(false);
    });

    it('rejects out-of-range SERVICE_REQUEST_EXPIRATION_* values', () => {
      expect(
        EnvSchema.safeParse({ ...validBase, SERVICE_REQUEST_EXPIRATION_INTERVAL_MS: '500' })
          .success,
      ).toBe(false);
      expect(
        EnvSchema.safeParse({ ...validBase, SERVICE_REQUEST_EXPIRATION_BATCH_SIZE: '101' }).success,
      ).toBe(false);
      expect(
        EnvSchema.safeParse({ ...validBase, SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE: '0' })
          .success,
      ).toBe(false);
    });

    it('rejects unsafe or invalid TRUST_PROXY and distributed rate-limit Redis configurations', () => {
      for (const badTrustProxy of [
        '',
        'true',
        '*',
        'all',
        '1',
        '0.0.0.0/0',
        '::/0',
        'not-an-ip',
        '10.0.0.0/33',
        '127.0.0.1,',
      ]) {
        expect(EnvSchema.safeParse({ ...validBase, TRUST_PROXY: badTrustProxy }).success).toBe(
          false,
        );
      }

      // TRUST_PROXY_HOPS cannot be set when TRUST_PROXY is disabled
      expect(
        EnvSchema.safeParse({ ...validBase, TRUST_PROXY: 'false', TRUST_PROXY_HOPS: '1' }).success,
      ).toBe(false);

      // Valid TRUST_PROXY + TRUST_PROXY_HOPS
      expect(
        EnvSchema.safeParse({
          ...validBase,
          TRUST_PROXY: 'loopback, 10.0.0.0/8',
          TRUST_PROXY_HOPS: '2',
        }).success,
      ).toBe(true);

      // RATE_LIMIT_STORE=redis requires REDIS_URL with valid scheme
      expect(EnvSchema.safeParse({ ...validBase, RATE_LIMIT_STORE: 'redis' }).success).toBe(false);
      expect(
        EnvSchema.safeParse({
          ...validBase,
          RATE_LIMIT_STORE: 'redis',
          REDIS_URL: 'http://localhost:6379',
        }).success,
      ).toBe(false);
      expect(
        EnvSchema.safeParse({
          ...validBase,
          RATE_LIMIT_STORE: 'redis',
          REDIS_URL: 'rediss://user:secret@redis.internal:6380/0',
        }).success,
      ).toBe(true);
      expect(
        EnvSchema.safeParse({
          ...validBase,
          RATE_LIMIT_REDIS_KEY_PREFIX: 'lobasy rl',
        }).success,
      ).toBe(false);
    });

    it('blocks memory/local private storage in production and validates S3/R2 storage configuration', () => {
      const prodBase = {
        ...validBase,
        NODE_ENV: 'production',
        JWT_SECRET: 'prod-unique-jwt-secret-must-be-at-least-32-chars!',
        PRIVATE_STORAGE_SIGNING_SECRET: 'prod-unique-storage-signing-secret-32-chars!',
        REDIS_URL: 'rediss://default:secret@redis.internal:6380/0',
      };

      // 1. Rejects default ('memory'), explicit 'memory', and 'local' in production
      expect(EnvSchema.safeParse(prodBase).success).toBe(false);
      expect(EnvSchema.safeParse({ ...prodBase, PRIVATE_STORAGE_PROVIDER: 'memory' }).success).toBe(
        false,
      );
      expect(EnvSchema.safeParse({ ...prodBase, PRIVATE_STORAGE_PROVIDER: 'local' }).success).toBe(
        false,
      );

      // 2. Rejects incomplete S3 config
      expect(
        EnvSchema.safeParse({
          ...prodBase,
          PRIVATE_STORAGE_PROVIDER: 's3',
        }).success,
      ).toBe(false);

      // Rejects missing endpoint when region is 'auto' (Cloudflare R2 mode)
      expect(
        EnvSchema.safeParse({
          ...prodBase,
          PRIVATE_STORAGE_PROVIDER: 's3',
          PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
          PRIVATE_STORAGE_S3_REGION: 'auto',
          PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'r2-access-key',
          PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'r2-secret-key',
        }).success,
      ).toBe(false);

      // Rejects non-HTTPS endpoint in production
      expect(
        EnvSchema.safeParse({
          ...prodBase,
          PRIVATE_STORAGE_PROVIDER: 's3',
          PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
          PRIVATE_STORAGE_S3_REGION: 'auto',
          PRIVATE_STORAGE_S3_ENDPOINT: 'http://minio.internal:9000',
          PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'r2-access-key',
          PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'r2-secret-key',
        }).success,
      ).toBe(false);

      // Rejects unsafe key prefixes
      for (const badPrefix of ['../escape', '/leading', 'trailing/', 'has space']) {
        expect(
          EnvSchema.safeParse({
            ...validBase,
            PRIVATE_STORAGE_S3_KEY_PREFIX: badPrefix,
          }).success,
        ).toBe(false);
      }

      // Accepts valid production Cloudflare R2 configuration
      const validR2 = EnvSchema.safeParse({
        ...prodBase,
        PRIVATE_STORAGE_PROVIDER: 's3',
        PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
        PRIVATE_STORAGE_S3_REGION: 'auto',
        PRIVATE_STORAGE_S3_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
        PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'r2-access-key',
        PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'r2-secret-key',
        PRIVATE_STORAGE_S3_KEY_PREFIX: 'lobasy/prod',
        PRIVATE_STORAGE_TIMEOUT_MS: '8000',
      });
      expect(validR2.success).toBe(true);

      // Accepts valid production AWS S3 configuration without custom endpoint
      const validAwsS3 = EnvSchema.safeParse({
        ...prodBase,
        PRIVATE_STORAGE_PROVIDER: 's3',
        PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
        PRIVATE_STORAGE_S3_REGION: 'eu-west-1',
        PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'aws-access-key',
        PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'aws-secret-key',
      });
      expect(validAwsS3.success).toBe(true);
    });
  });
});
