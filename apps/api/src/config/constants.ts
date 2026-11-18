// ---------------------------------------------------------------------------
// Application-wide constants
// ---------------------------------------------------------------------------

/** Current API version string (used in routes and OpenAPI spec) */
export const API_VERSION = 'v1' as const;

/** Maximum request body size in bytes (10 MB) */
export const MAX_BODY_SIZE_BYTES = 10 * 1024 * 1024;

/** Request timeout in milliseconds (30 s) */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Application name (used in OpenAPI and logs) */
export const APP_NAME = 'Lobasy API' as const;

/** Short description (used in OpenAPI) */
export const APP_DESCRIPTION =
  'Backend API for the Lobasy platform — connecting patients to verified healthcare professionals.' as const;

/** HTTP status codes used across the application */
export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
} as const;
