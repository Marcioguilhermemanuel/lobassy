import type { FastifyBaseLogger, FastifyServerOptions } from 'fastify';
import { env, isProduction } from '../../config/env.js';

// ---------------------------------------------------------------------------
// Pino logger options
// ---------------------------------------------------------------------------

const REDACTED_PATHS = [
  // Authentication / session
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  // Body fields with sensitive data — prevent accidental body logging
  'req.body.password',
  'req.body.passwordConfirmation',
  'req.body.currentPassword',
  'req.body.token',
  'req.body.refreshToken',
  'req.body.secret',
  'req.body.contentBase64',
  'req.body.fileContent',
  'req.body.patientNotes',
  'req.body.addressReference',
  'patientNotes',
  'addressReference',
  // Query / params sensitive tokens
  'req.query.token',
  'req.query.signature',
  // Storage & signed URL fields
  'storageKey',
  'signedUrl',
  'accessUrl',
  'downloadUrl',
  'PRIVATE_STORAGE_SIGNING_SECRET',
  // Response — never log response bodies globally
  'res.body',
  // Database URL from anywhere it may leak
  'DATABASE_URL',
  'databaseUrl',
];

type LoggerConfig = Exclude<FastifyServerOptions['logger'], undefined | boolean>;

/** Logger options consumed by `buildApp` */
export const loggerOptions: LoggerConfig = {
  level: env.LOG_LEVEL,
  redact: {
    paths: REDACTED_PATHS,
    censor: '[REDACTED]',
  },
  ...(env.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'HH:MM:ss.l',
            ignore: 'pid,hostname',
          },
        },
      }
    : {}),
  ...(isProduction
    ? {
        formatters: {
          level(label: string) {
            return { level: label };
          },
        },
      }
    : {}),
};

// Re-export the logger type for convenience across the codebase
export type AppLogger = FastifyBaseLogger;
