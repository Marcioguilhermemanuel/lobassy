// ---------------------------------------------------------------------------
// Application Error Types
// ---------------------------------------------------------------------------
// All domain and application errors extend AppError.
// This allows the global error handler to identify known errors
// and respond with the appropriate HTTP status and error code,
// without ever leaking internal details to the client.
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT'
  | 'SERVICE_REQUEST_MISSING_SCHEDULE_DATE'
  | 'APPOINTMENT_CONFLICT'
  | 'CALENDAR_BLOCK_CONFLICT'
  | 'OUTSIDE_AVAILABILITY_SCHEDULE'
  | 'RATE_LIMIT_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE'
  | 'INTERNAL_SERVER_ERROR';

export interface ErrorDetail {
  field?: string;
  message: string;
}

/**
 * Base class for all application errors.
 * Never instantiate directly — use the specific subclasses.
 */
export abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: ErrorCode;

  readonly details: ErrorDetail[];

  constructor(message: string, details: ErrorDetail[] = []) {
    super(message);
    this.name = this.constructor.name;
    this.details = details;
    // Maintain proper prototype chain across transpilation
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Returns true if the error is an expected, known application error
   * (i.e., not a bug or unexpected infrastructure failure).
   */
  isOperational(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Specific error classes
// ---------------------------------------------------------------------------

/** 400 — Request body or parameter failed schema validation */
export class ValidationError extends AppError {
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR' as const;

  constructor(message = 'Validation failed', details: ErrorDetail[] = []) {
    super(message, details);
  }
}

/** 404 — Resource does not exist or is not visible to the caller */
export class NotFoundError extends AppError {
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND' as const;

  constructor(message = 'Resource not found') {
    super(message);
  }
}

/** 401 — Missing or invalid authentication credentials */
export class UnauthorizedError extends AppError {
  readonly statusCode = 401;
  readonly code = 'UNAUTHORIZED' as const;

  constructor(message = 'Authentication required') {
    super(message);
  }
}

/** 403 — Authenticated caller lacks permission */
export class ForbiddenError extends AppError {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN' as const;

  constructor(message = 'Access denied') {
    super(message);
  }
}

/** 409 — Attempted to create a resource that already exists or violates a domain conflict */
export class ConflictError extends AppError {
  readonly statusCode = 409;
  readonly code: ErrorCode;

  constructor(
    message = 'Resource already exists',
    details: ErrorDetail[] = [],
    code: ErrorCode = 'CONFLICT',
  ) {
    super(message, details);
    this.code = code;
  }
}

/** 500 — Unexpected internal error */
export class InternalServerError extends AppError {
  readonly statusCode = 500;
  readonly code = 'INTERNAL_SERVER_ERROR' as const;

  constructor(message = 'An unexpected error occurred') {
    super(message);
  }

  /** Internal errors are NOT operational — they represent bugs or infra failures */
  override isOperational(): boolean {
    return false;
  }
}

/** 503 — Service or rate-limit backing store temporarily unavailable */
export class ServiceUnavailableError extends AppError {
  readonly statusCode = 503;
  readonly code: ErrorCode;

  constructor(
    message = 'Service temporarily unavailable',
    code: ErrorCode = 'RATE_LIMIT_UNAVAILABLE',
  ) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
