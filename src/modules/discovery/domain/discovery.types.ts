import { ValidationError } from '../../../shared/errors/index.js';
import type { ProfessionalProfilePublicView } from '../../profiles/domain/profile.types.js';

export const DEFAULT_DISCOVERY_PAGE = 1 as const;
export const DEFAULT_DISCOVERY_LIMIT = 10 as const;
export const MAX_DISCOVERY_LIMIT = 50 as const;
export const MAX_DISCOVERY_PAGE = 10_000 as const;

export const MAX_SEARCH_QUERY_LENGTH = 120 as const;
export const MAX_LOCATION_FILTER_LENGTH = 120 as const;
export const MAX_SERVICE_FILTER_LENGTH = 150 as const;

export const DISCOVERY_SORT_FIELDS = ['name', 'createdAt'] as const;
export type DiscoverySortField = (typeof DISCOVERY_SORT_FIELDS)[number];

export const DISCOVERY_SORT_ORDERS = ['asc', 'desc'] as const;
export type DiscoverySortOrder = (typeof DISCOVERY_SORT_ORDERS)[number];

export interface SearchProfessionalsFilter {
  q?: string | undefined;
  categoryId?: string | undefined;
  specialtyId?: string | undefined;
  municipality?: string | undefined;
  zone?: string | undefined;
  serviceId?: string | undefined;
  service?: string | undefined;
  sortBy: DiscoverySortField;
  sortOrder: DiscoverySortOrder;
  page: number;
  limit: number;
}

export interface DiscoveryPaginationMetadata {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface SearchProfessionalsResultView {
  professionals: ProfessionalProfilePublicView[];
  pagination: DiscoveryPaginationMetadata;
  filtersApplied: {
    q: string | null;
    categoryId: string | null;
    specialtyId: string | null;
    municipality: string | null;
    zone: string | null;
    serviceId: string | null;
    service: string | null;
    sortBy: DiscoverySortField;
    sortOrder: DiscoverySortOrder;
  };
}

const HAS_ALPHANUMERIC_UNICODE_REGEX = /[\p{L}\p{N}]/u;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes and validates a public name search term.
 * Collapses multiple spaces, rejects control characters, wildcard-only/symbol-only strings,
 * empty strings, and terms exceeding MAX_SEARCH_QUERY_LENGTH.
 */
export function normalizeAndValidateSearchTerm(raw: string, fieldName = 'q'): string {
  if (hasControlCharacter(raw)) {
    throw new ValidationError('Invalid search query: control characters are not allowed', [
      { field: fieldName, message: 'Search term contains invalid characters' },
    ]);
  }

  const normalized = raw.trim().replace(/\s+/g, ' ');

  if (normalized.length === 0) {
    throw new ValidationError('Search term cannot be empty or whitespace only', [
      { field: fieldName, message: 'Search term must contain at least 1 character' },
    ]);
  }

  if (raw.length > MAX_SEARCH_QUERY_LENGTH || normalized.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new ValidationError(
      `Search term cannot exceed ${MAX_SEARCH_QUERY_LENGTH.toString()} characters`,
      [
        {
          field: fieldName,
          message: `Search term cannot exceed ${MAX_SEARCH_QUERY_LENGTH.toString()} characters`,
        },
      ],
    );
  }

  if (!HAS_ALPHANUMERIC_UNICODE_REGEX.test(normalized)) {
    throw new ValidationError('Search term must include at least one letter or digit', [
      { field: fieldName, message: 'Search term must include at least one valid letter or digit' },
    ]);
  }

  return normalized;
}

/**
 * Normalizes and validates a municipality or zone filter.
 */
export function normalizeAndValidateLocationFilter(
  raw: string,
  fieldName: 'municipality' | 'zone',
): string {
  if (hasControlCharacter(raw)) {
    throw new ValidationError(`Invalid ${fieldName} filter`, [
      { field: fieldName, message: `${fieldName} contains invalid characters` },
    ]);
  }

  const normalized = raw.trim().replace(/\s+/g, ' ');

  if (normalized.length < 2 || normalized.length > MAX_LOCATION_FILTER_LENGTH) {
    throw new ValidationError(
      `${fieldName} must be between 2 and ${MAX_LOCATION_FILTER_LENGTH.toString()} characters`,
      [
        {
          field: fieldName,
          message: `${fieldName} must be between 2 and ${MAX_LOCATION_FILTER_LENGTH.toString()} characters`,
        },
      ],
    );
  }

  if (!HAS_ALPHANUMERIC_UNICODE_REGEX.test(normalized)) {
    throw new ValidationError(`Invalid ${fieldName} filter`, [
      { field: fieldName, message: `${fieldName} must contain valid letters or digits` },
    ]);
  }

  return normalized;
}

/**
 * Normalizes and validates a service name filter.
 */
export function normalizeAndValidateServiceFilter(raw: string): string {
  if (hasControlCharacter(raw)) {
    throw new ValidationError('Invalid service filter', [
      { field: 'service', message: 'Service filter contains invalid characters' },
    ]);
  }

  const normalized = raw.trim().replace(/\s+/g, ' ').toLowerCase();

  if (normalized.length < 2 || normalized.length > MAX_SERVICE_FILTER_LENGTH) {
    throw new ValidationError(
      `Service filter must be between 2 and ${MAX_SERVICE_FILTER_LENGTH.toString()} characters`,
      [
        {
          field: 'service',
          message: `Service filter must be between 2 and ${MAX_SERVICE_FILTER_LENGTH.toString()} characters`,
        },
      ],
    );
  }

  if (!HAS_ALPHANUMERIC_UNICODE_REGEX.test(normalized)) {
    throw new ValidationError('Invalid service filter', [
      { field: 'service', message: 'Service filter must contain valid letters or digits' },
    ]);
  }

  return normalized;
}

/**
 * Builds deterministic pagination metadata.
 */
export function buildPaginationMetadata(params: {
  total: number;
  page: number;
  limit: number;
}): DiscoveryPaginationMetadata {
  const { total, page, limit } = params;
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  return {
    total,
    page,
    limit,
    totalPages,
    hasNextPage: totalPages > 0 && page < totalPages,
    hasPreviousPage: page > 1,
  };
}
