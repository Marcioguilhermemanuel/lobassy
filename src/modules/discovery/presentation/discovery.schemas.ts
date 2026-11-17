import { z } from 'zod';
import {
  DEFAULT_DISCOVERY_LIMIT,
  DEFAULT_DISCOVERY_PAGE,
  DISCOVERY_SORT_FIELDS,
  DISCOVERY_SORT_ORDERS,
  MAX_DISCOVERY_LIMIT,
  MAX_DISCOVERY_PAGE,
  MAX_LOCATION_FILTER_LENGTH,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_SERVICE_FILTER_LENGTH,
} from '../domain/discovery.types.js';

const PositiveIntegerFromQuery = (
  fieldName: string,
  min: number,
  max: number,
  defaultVal: number,
) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) return defaultVal;
      if (typeof val === 'number') {
        if (!Number.isInteger(val) || val < min || val > max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${fieldName} must be an integer between ${min.toString()} and ${max.toString()}`,
          });
          return z.NEVER;
        }
        return val;
      }
      const trimmed = val.trim();
      if (!/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${fieldName} must be a valid positive integer`,
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${fieldName} must be between ${min.toString()} and ${max.toString()}`,
        });
        return z.NEVER;
      }
      return parsed;
    });

export const SearchProfessionalsQuerySchema = z
  .object({
    q: z
      .string()
      .max(
        MAX_SEARCH_QUERY_LENGTH,
        `Search query cannot exceed ${MAX_SEARCH_QUERY_LENGTH.toString()} characters`,
      )
      .optional(),
    search: z
      .string()
      .max(
        MAX_SEARCH_QUERY_LENGTH,
        `Search query cannot exceed ${MAX_SEARCH_QUERY_LENGTH.toString()} characters`,
      )
      .optional(),
    categoryId: z.string().uuid('Invalid categoryId UUID').optional(),
    specialtyId: z.string().uuid('Invalid specialtyId UUID').optional(),
    municipality: z
      .string()
      .max(
        MAX_LOCATION_FILTER_LENGTH,
        `Municipality cannot exceed ${MAX_LOCATION_FILTER_LENGTH.toString()} characters`,
      )
      .optional(),
    zone: z
      .string()
      .max(
        MAX_LOCATION_FILTER_LENGTH,
        `Zone cannot exceed ${MAX_LOCATION_FILTER_LENGTH.toString()} characters`,
      )
      .optional(),
    serviceId: z.string().uuid('Invalid serviceId UUID').optional(),
    service: z
      .string()
      .max(
        MAX_SERVICE_FILTER_LENGTH,
        `Service filter cannot exceed ${MAX_SERVICE_FILTER_LENGTH.toString()} characters`,
      )
      .optional(),
    sortBy: z
      .enum(DISCOVERY_SORT_FIELDS, {
        errorMap: () => ({ message: 'sortBy must be "name" or "createdAt"' }),
      })
      .optional()
      .default('name'),
    sortOrder: z
      .enum(DISCOVERY_SORT_ORDERS, {
        errorMap: () => ({ message: 'sortOrder must be "asc" or "desc"' }),
      })
      .optional()
      .default('asc'),
    page: PositiveIntegerFromQuery('page', 1, MAX_DISCOVERY_PAGE, DEFAULT_DISCOVERY_PAGE),
    limit: PositiveIntegerFromQuery('limit', 1, MAX_DISCOVERY_LIMIT, DEFAULT_DISCOVERY_LIMIT),
  })
  .strict();
