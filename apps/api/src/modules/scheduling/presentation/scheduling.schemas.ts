import { z } from 'zod';
import { DEFAULT_TIMEZONE } from '../../offerings/domain/offering.types.js';
import {
  AVAILABLE_SLOTS_STEP_MINUTES,
  DEFAULT_APPOINTMENT_LIMIT,
  DEFAULT_APPOINTMENT_PAGE,
  MAX_APPOINTMENT_LIMIT,
  MAX_AVAILABLE_SLOTS_RANGE_DAYS,
  MAX_AVAILABLE_SLOTS_RANGE_MS,
  MAX_BLOCK_REASON_LENGTH,
  MAX_CALENDAR_QUERY_RANGE_DAYS,
  MIN_BLOCK_REASON_LENGTH,
} from '../domain/scheduling.types.js';

function hasDisallowedControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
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

const ONE_DAY_MS = 86_400_000;

export const AppointmentStatusEnumSchema = z.enum([
  'SCHEDULED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
]);

export const CalendarBlockTypeEnumSchema = z.enum([
  'MANUAL_BLOCK',
  'UNAVAILABLE',
  'VACATION',
  'EXTERNAL_APPOINTMENT',
]);

export const SchedulingIdParamSchema = z
  .object({
    id: z.string().uuid('Invalid resource UUID'),
  })
  .strict();

export const ListAppointmentsQuerySchema = z
  .object({
    status: AppointmentStatusEnumSchema.optional(),
    from: z
      .string()
      .datetime({ offset: true, message: 'from must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    to: z
      .string()
      .datetime({ offset: true, message: 'to must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    page: z.coerce
      .number()
      .int('page must be an integer')
      .min(1, 'page must be >= 1')
      .default(DEFAULT_APPOINTMENT_PAGE),
    limit: z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be >= 1')
      .max(MAX_APPOINTMENT_LIMIT, `limit cannot exceed ${MAX_APPOINTMENT_LIMIT.toString()}`)
      .default(DEFAULT_APPOINTMENT_LIMIT),
  })
  .strict()
  .refine(
    (data) => {
      if (data.from && data.to) {
        return data.from.getTime() <= data.to.getTime();
      }
      return true;
    },
    {
      message: 'from cannot be later than to',
      path: ['from'],
    },
  )
  .refine(
    (data) => {
      if (data.from && data.to) {
        return (
          data.to.getTime() - data.from.getTime() <= MAX_CALENDAR_QUERY_RANGE_DAYS * ONE_DAY_MS
        );
      }
      return true;
    },
    {
      message: `Query range cannot exceed ${MAX_CALENDAR_QUERY_RANGE_DAYS.toString()} days`,
      path: ['to'],
    },
  );

export const AvailableSlotsQuerySchema = z
  .object({
    from: z
      .string({
        required_error: 'from is required',
        invalid_type_error: 'from must be a valid ISO-8601 datetime string with timezone offset',
      })
      .datetime({
        offset: true,
        message: 'from must be a valid ISO-8601 datetime string with explicit timezone offset',
      })
      .transform((v) => new Date(v)),
    to: z
      .string({
        required_error: 'to is required',
        invalid_type_error: 'to must be a valid ISO-8601 datetime string with timezone offset',
      })
      .datetime({
        offset: true,
        message: 'to must be a valid ISO-8601 datetime string with explicit timezone offset',
      })
      .transform((v) => new Date(v)),
    serviceId: z
      .string({
        required_error: 'serviceId is required',
        invalid_type_error: 'serviceId must be a valid UUID',
      })
      .uuid('Invalid serviceId UUID'),
  })
  .strict()
  .refine((data) => data.from.getTime() < data.to.getTime(), {
    message: 'from must be strictly earlier than to',
    path: ['from'],
  })
  .refine((data) => data.to.getTime() - data.from.getTime() <= MAX_AVAILABLE_SLOTS_RANGE_MS, {
    message: `Query range cannot exceed ${MAX_AVAILABLE_SLOTS_RANGE_DAYS.toString()} days`,
    path: ['to'],
  });

export const AvailableSlotItemResponseSchema = z
  .object({
    startAt: z.string().datetime({ offset: true }),
    endAt: z.string().datetime({ offset: true }),
    localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    localStartTime: z.string().regex(/^\d{2}:\d{2}$/),
    localEndTime: z.string().regex(/^\d{2}:\d{2}$/),
  })
  .strict();

export const AvailableSlotsResponseDataSchema = z
  .object({
    professionalProfileId: z.string().uuid(),
    service: z
      .object({
        id: z.string().uuid(),
        name: z.string(),
        durationMinutes: z.number().int().min(15).max(720),
      })
      .strict(),
    timezone: z.literal(DEFAULT_TIMEZONE),
    range: z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
      })
      .strict(),
    stepMinutes: z.literal(AVAILABLE_SLOTS_STEP_MINUTES),
    slots: z.array(AvailableSlotItemResponseSchema),
  })
  .strict();

export const AvailableSlotsResponseSchema = z
  .object({
    success: z.literal(true),
    data: AvailableSlotsResponseDataSchema,
    requestId: z.string().optional(),
  })
  .strict();

export const CreateCalendarBlockBodySchema = z
  .object({
    startAt: z
      .string({
        required_error: 'startAt is required',
        invalid_type_error: 'startAt must be a valid ISO-8601 datetime string',
      })
      .datetime({ offset: true, message: 'startAt must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v)),
    endAt: z
      .string({
        required_error: 'endAt is required',
        invalid_type_error: 'endAt must be a valid ISO-8601 datetime string',
      })
      .datetime({ offset: true, message: 'endAt must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v)),
    timezone: z
      .literal(DEFAULT_TIMEZONE, {
        errorMap: () => ({ message: `Only "${DEFAULT_TIMEZONE}" timezone is supported` }),
      })
      .optional(),
    type: CalendarBlockTypeEnumSchema.default('MANUAL_BLOCK'),
    reason: z
      .string()
      .trim()
      .min(
        MIN_BLOCK_REASON_LENGTH,
        `reason must be at least ${MIN_BLOCK_REASON_LENGTH.toString()} characters when provided`,
      )
      .max(
        MAX_BLOCK_REASON_LENGTH,
        `reason cannot exceed ${MAX_BLOCK_REASON_LENGTH.toString()} characters`,
      )
      .refine((v) => !hasDisallowedControlChar(v), {
        message: 'reason contains invalid control characters',
      })
      .nullable()
      .optional(),
  })
  .strict()
  .refine((data) => data.startAt.getTime() < data.endAt.getTime(), {
    message: 'startAt must be strictly earlier than endAt',
    path: ['startAt'],
  });

export const ListCalendarBlocksQuerySchema = z
  .object({
    from: z
      .string()
      .datetime({ offset: true, message: 'from must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    to: z
      .string()
      .datetime({ offset: true, message: 'to must be a valid ISO-8601 datetime string' })
      .transform((v) => new Date(v))
      .optional(),
    onlyActive: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    page: z.coerce
      .number()
      .int('page must be an integer')
      .min(1, 'page must be >= 1')
      .default(DEFAULT_APPOINTMENT_PAGE),
    limit: z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be >= 1')
      .max(MAX_APPOINTMENT_LIMIT, `limit cannot exceed ${MAX_APPOINTMENT_LIMIT.toString()}`)
      .default(DEFAULT_APPOINTMENT_LIMIT),
  })
  .strict()
  .refine(
    (data) => {
      if (data.from && data.to) {
        return data.from.getTime() <= data.to.getTime();
      }
      return true;
    },
    {
      message: 'from cannot be later than to',
      path: ['from'],
    },
  )
  .refine(
    (data) => {
      if (data.from && data.to) {
        return (
          data.to.getTime() - data.from.getTime() <= MAX_CALENDAR_QUERY_RANGE_DAYS * ONE_DAY_MS
        );
      }
      return true;
    },
    {
      message: `Query range cannot exceed ${MAX_CALENDAR_QUERY_RANGE_DAYS.toString()} days`,
      path: ['to'],
    },
  );
