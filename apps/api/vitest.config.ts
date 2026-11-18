import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    hookTimeout: 30000,
    testTimeout: 30000,
    env: {
      NODE_ENV: 'test',
      PORT: '3001',
      HOST: '127.0.0.1',
      API_PREFIX: '/api/v1',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test_unit?schema=public&connect_timeout=2',
      DIRECT_URL: 'postgresql://test:test@localhost:5432/test_unit?schema=public&connect_timeout=2',
      CORS_ORIGINS: 'http://localhost:3000',
      LOG_LEVEL: 'silent',
      RATE_LIMIT_MAX: '100',
      RATE_LIMIT_WINDOW: '60000',
      SWAGGER_ENABLED: 'false',
      JWT_SECRET: 'super-secret-test-jwt-key-with-at-least-32-chars!',
      JWT_ACCESS_EXPIRES_IN: '15m',
      REFRESH_TOKEN_EXPIRES_IN_DAYS: '7',
      PASSWORD_RESET_TOKEN_EXPIRES_IN_MINUTES: '30',
      ARGON2_MEMORY_COST: '4096',
      ARGON2_TIME_COST: '1',
      ARGON2_PARALLELISM: '1',
      RECOVERY_DELIVERY_PROVIDER: 'memory',
    },
  },
});
