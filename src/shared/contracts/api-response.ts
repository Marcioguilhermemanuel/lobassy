// ---------------------------------------------------------------------------
// API Response Contracts
// ---------------------------------------------------------------------------
// These types define the shape of every HTTP response body in the API.
// Consistency here is critical — clients depend on a stable contract.
// ---------------------------------------------------------------------------

import type { ErrorDetail } from '../errors/index.js';

// ---------------------------------------------------------------------------
// Success responses
// ---------------------------------------------------------------------------

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  requestId?: string;
}

export interface ApiSuccessListResponse<T> {
  success: true;
  data: T[];
  meta: PaginationMeta;
  requestId?: string;
}

// ---------------------------------------------------------------------------
// Error responses
// ---------------------------------------------------------------------------

export interface ApiErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: ErrorDetail[];
  };
  requestId?: string;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export interface PaginationMeta {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface PaginationParams {
  page: number;
  pageSize: number;
}

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

export function createSuccessResponse<T>(data: T, requestId?: string): ApiSuccessResponse<T> {
  return { success: true, data, ...(requestId && { requestId }) };
}

export function createErrorResponse(
  code: string,
  message: string,
  requestId?: string,
  details?: ErrorDetail[],
): ApiErrorResponse {
  return {
    success: false,
    error: {
      code,
      message,
      ...(details && details.length > 0 && { details }),
    },
    ...(requestId && { requestId }),
  };
}

export function buildPaginationMeta(total: number, params: PaginationParams): PaginationMeta {
  return {
    total,
    page: params.page,
    pageSize: params.pageSize,
    totalPages: Math.ceil(total / params.pageSize),
  };
}
