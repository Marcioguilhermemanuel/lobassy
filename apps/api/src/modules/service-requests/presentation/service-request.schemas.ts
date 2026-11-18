import { z } from 'zod';
import {
  DEFAULT_SERVICE_REQUEST_LIMIT,
  DEFAULT_SERVICE_REQUEST_PAGE,
  MAX_ADDRESS_REFERENCE_LENGTH,
  MAX_PATIENT_NOTES_LENGTH,
  MAX_REASON_LENGTH,
  MAX_SERVICE_REQUEST_LIMIT,
  MIN_REASON_LENGTH,
} from '../domain/service-request.types.js';

function hasDisallowedControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Allow standard newline (\n = 10) and carriage return (\r = 13) in notes, block all other control chars
    if (
      (code >= 0 && code <= 9) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

export const ServiceRequestStatusEnumSchema = z.enum([
  'PENDING',
  'ACCEPTED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'IN_PROGRESS',
  'COMPLETED',
]);

export const ServiceRequestIdParamSchema = z
  .object({
    id: z.string().uuid('Invalid service request UUID'),
  })
  .strict();

export const CreateServiceRequestBodySchema = z
  .object({
    professionalProfileId: z.string().uuid('Invalid professionalProfileId UUID'),
    serviceId: z.string().uuid('Invalid serviceId UUID'),
    municipality: z
      .string()
      .trim()
      .min(2, 'Municipality must be at least 2 characters')
      .max(120, 'Municipality cannot exceed 120 characters')
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'Municipality contains invalid control characters',
      }),
    zone: z
      .string()
      .trim()
      .min(2, 'Zone must be at least 2 characters')
      .max(120, 'Zone cannot exceed 120 characters')
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'Zone contains invalid control characters',
      }),
    addressReference: z
      .string()
      .trim()
      .min(2, 'addressReference must be at least 2 characters when provided')
      .max(
        MAX_ADDRESS_REFERENCE_LENGTH,
        `addressReference cannot exceed ${MAX_ADDRESS_REFERENCE_LENGTH.toString()} characters`,
      )
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'addressReference contains invalid control characters',
      })
      .nullable()
      .optional(),
    preferredDate: z
      .string({
        required_error: 'preferredDate is required to schedule an attendance',
        invalid_type_error: 'preferredDate must be a valid ISO-8601 datetime string',
      })
      .datetime({ offset: true, message: 'preferredDate must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v)),
    patientNotes: z
      .string()
      .trim()
      .min(2, 'patientNotes must be at least 2 characters when provided')
      .max(
        MAX_PATIENT_NOTES_LENGTH,
        `patientNotes cannot exceed ${MAX_PATIENT_NOTES_LENGTH.toString()} characters`,
      )
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'patientNotes contains invalid control characters',
      })
      .nullable()
      .optional(),
    idempotencyKey: z
      .string()
      .trim()
      .min(8, 'idempotencyKey must be at least 8 characters when provided')
      .max(100, 'idempotencyKey cannot exceed 100 characters')
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'idempotencyKey contains invalid control characters',
      })
      .optional(),
  })
  .strict();

export const ServiceRequestReasonBodySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(MIN_REASON_LENGTH, `reason must be at least ${MIN_REASON_LENGTH.toString()} characters`)
      .max(MAX_REASON_LENGTH, `reason cannot exceed ${MAX_REASON_LENGTH.toString()} characters`)
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'reason contains invalid control characters',
      })
      .nullable()
      .optional(),
  })
  .strict()
  .optional();

export const ListServiceRequestsQuerySchema = z
  .object({
    status: ServiceRequestStatusEnumSchema.optional(),
    fromDate: z
      .string()
      .datetime({ message: 'fromDate must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    toDate: z
      .string()
      .datetime({ message: 'toDate must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    page: z.coerce
      .number()
      .int('page must be an integer')
      .min(1, 'page must be >= 1')
      .default(DEFAULT_SERVICE_REQUEST_PAGE),
    limit: z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be >= 1')
      .max(MAX_SERVICE_REQUEST_LIMIT, `limit cannot exceed ${MAX_SERVICE_REQUEST_LIMIT.toString()}`)
      .default(DEFAULT_SERVICE_REQUEST_LIMIT),
  })
  .strict()
  .refine(
    (data) => {
      if (data.fromDate && data.toDate) {
        return data.fromDate.getTime() <= data.toDate.getTime();
      }
      return true;
    },
    {
      message: 'fromDate cannot be later than toDate',
      path: ['fromDate'],
    },
  );

export const ListAdminServiceRequestsQuerySchema = z
  .object({
    status: ServiceRequestStatusEnumSchema.optional(),
    patientProfileId: z.string().uuid('Invalid patientProfileId UUID').optional(),
    professionalProfileId: z.string().uuid('Invalid professionalProfileId UUID').optional(),
    fromDate: z
      .string()
      .datetime({ message: 'fromDate must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    toDate: z
      .string()
      .datetime({ message: 'toDate must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    page: z.coerce
      .number()
      .int('page must be an integer')
      .min(1, 'page must be >= 1')
      .default(DEFAULT_SERVICE_REQUEST_PAGE),
    limit: z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be >= 1')
      .max(MAX_SERVICE_REQUEST_LIMIT, `limit cannot exceed ${MAX_SERVICE_REQUEST_LIMIT.toString()}`)
      .default(DEFAULT_SERVICE_REQUEST_LIMIT),
  })
  .strict()
  .refine(
    (data) => {
      if (data.fromDate && data.toDate) {
        return data.fromDate.getTime() <= data.toDate.getTime();
      }
      return true;
    },
    {
      message: 'fromDate cannot be later than toDate',
      path: ['fromDate'],
    },
  );
