import type { FastifyInstance, FastifyError, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { isProduction } from '../config/env.js';
import { isAppError } from '../shared/errors/index.js';
import { createErrorResponse } from '../shared/contracts/index.js';

/**
 * Global error handler plugin.
 *
 * Provides a single, consistent error response shape for all errors:
 *
 * ```json
 * {
 *   "success": false,
 *   "error": { "code": "...", "message": "...", "details": [] },
 *   "requestId": "..."
 * }
 * ```
 *
 * Security guarantees:
 * - Stack traces are NEVER sent to the client.
 * - SQL errors and internal details are NEVER forwarded.
 * - Unexpected errors produce a generic 500 message.
 * - Request IDs are always included for log correlation.
 */
function errorHandlerPlugin(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((error: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) => {
    const requestId = req.id;

    // -----------------------------------------------------------------------
    // 1. Known application error (ValidationError, NotFoundError, etc.)
    // -----------------------------------------------------------------------
    if (isAppError(error)) {
      // Log at warn level — these are expected operational errors
      req.log.warn(
        { err: { name: error.name, code: error.code, message: error.message }, requestId },
        'Application error',
      );

      return reply
        .status(error.statusCode)
        .send(createErrorResponse(error.code, error.message, requestId, error.details));
    }

    // -----------------------------------------------------------------------
    // 2. Fastify validation error (schema validation via JSON schema / Zod)
    // -----------------------------------------------------------------------
    if ('validation' in error) {
      req.log.warn({ err: { message: error.message }, requestId }, 'Request validation error');

      const details = (error.validation as { instancePath: string; message?: string }[]).map(
        (v) => ({
          field: v.instancePath.replace(/^\//, '') || 'body',
          message: v.message ?? 'Invalid value',
        }),
      );

      return reply
        .status(400)
        .send(
          createErrorResponse('VALIDATION_ERROR', 'Request validation failed', requestId, details),
        );
    }

    // -----------------------------------------------------------------------
    // 3. Fastify built-in errors (404 from router, 413 payload too large, etc.)
    // -----------------------------------------------------------------------
    if ('statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500) {
      req.log.info(
        { err: { statusCode: error.statusCode, message: error.message }, requestId },
        'Client error',
      );

      const statusCode = error.statusCode;
      const code =
        statusCode === 404
          ? 'NOT_FOUND'
          : statusCode === 401
            ? 'UNAUTHORIZED'
            : statusCode === 403
              ? 'FORBIDDEN'
              : statusCode === 429
                ? 'TOO_MANY_REQUESTS'
                : 'CLIENT_ERROR';

      return reply.status(statusCode).send(createErrorResponse(code, error.message, requestId));
    }

    // -----------------------------------------------------------------------
    // 4. Unexpected / internal errors
    // -----------------------------------------------------------------------
    // Log the full error with stack trace internally for debugging,
    // but never expose internal details to the client.
    req.log.error(
      {
        err: {
          name: error.name,
          message: error.message,
          // Only attach stack in non-production to prevent log flooding
          ...(!isProduction && { stack: error.stack }),
        },
        requestId,
      },
      'Unhandled internal error',
    );

    return reply
      .status(500)
      .send(
        createErrorResponse('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', requestId),
      );
  });

  // Handle 404 for unmatched routes
  app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
    const requestId = req.id;

    req.log.info({ method: req.method, url: req.url, requestId }, 'Route not found');

    return reply
      .status(404)
      .send(
        createErrorResponse('NOT_FOUND', `Route ${req.method} ${req.url} not found`, requestId),
      );
  });

  return Promise.resolve();
}

export default fp(errorHandlerPlugin, {
  fastify: '5.x',
  name: 'error-handler',
});
