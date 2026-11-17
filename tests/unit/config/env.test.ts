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
  });
});
