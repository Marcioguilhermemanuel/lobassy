import { z } from 'zod';
import {
  MAX_SERVICE_DURATION_MINUTES,
  MAX_SERVICE_PRICE_AOA,
  MIN_SERVICE_DURATION_MINUTES,
  MIN_SERVICE_PRICE_AOA,
} from '../domain/offering.types.js';

export const DayOfWeekSchema = z.enum([
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
]);

export const ProfessionalIdParamSchema = z
  .object({
    id: z.string().uuid('Invalid professional profile or user UUID'),
  })
  .strict();

export const ServiceIdParamSchema = z
  .object({
    serviceId: z.string().uuid('Invalid serviceId UUID'),
  })
  .strict();

export const ZoneIdParamSchema = z
  .object({
    zoneId: z.string().uuid('Invalid zoneId UUID'),
  })
  .strict();

export const SlotIdParamSchema = z
  .object({
    slotId: z.string().uuid('Invalid slotId UUID'),
  })
  .strict();

export const OnlyActiveQuerySchema = z
  .object({
    onlyActive: z.enum(['true', 'false']).optional(),
  })
  .strict();

export const CreateServiceSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Service name must be at least 2 characters')
      .max(150, 'Service name cannot exceed 150 characters'),
    description: z
      .string()
      .trim()
      .max(1000, 'Service description cannot exceed 1000 characters')
      .nullable()
      .optional(),
    priceAmount: z
      .number({ invalid_type_error: 'priceAmount must be an integer in Kwanza (AOA)' })
      .int('priceAmount must be an exact integer in Kwanza (AOA) without decimals')
      .min(
        MIN_SERVICE_PRICE_AOA,
        `priceAmount must be at least ${MIN_SERVICE_PRICE_AOA.toString()} AOA`,
      )
      .max(
        MAX_SERVICE_PRICE_AOA,
        `priceAmount cannot exceed ${MAX_SERVICE_PRICE_AOA.toString()} AOA`,
      ),
    durationMinutes: z
      .number({ invalid_type_error: 'durationMinutes must be an integer' })
      .int('durationMinutes must be an integer')
      .min(
        MIN_SERVICE_DURATION_MINUTES,
        `durationMinutes must be at least ${MIN_SERVICE_DURATION_MINUTES.toString()} minutes`,
      )
      .max(
        MAX_SERVICE_DURATION_MINUTES,
        `durationMinutes cannot exceed ${MAX_SERVICE_DURATION_MINUTES.toString()} minutes`,
      ),
    categoryId: z.string().uuid('Invalid categoryId UUID').optional(),
    specialtyId: z.string().uuid('Invalid specialtyId UUID').optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdateServiceSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Service name must be at least 2 characters')
      .max(150, 'Service name cannot exceed 150 characters')
      .optional(),
    description: z
      .string()
      .trim()
      .max(1000, 'Service description cannot exceed 1000 characters')
      .nullable()
      .optional(),
    priceAmount: z
      .number({ invalid_type_error: 'priceAmount must be an integer in Kwanza (AOA)' })
      .int('priceAmount must be an exact integer in Kwanza (AOA) without decimals')
      .min(
        MIN_SERVICE_PRICE_AOA,
        `priceAmount must be at least ${MIN_SERVICE_PRICE_AOA.toString()} AOA`,
      )
      .max(
        MAX_SERVICE_PRICE_AOA,
        `priceAmount cannot exceed ${MAX_SERVICE_PRICE_AOA.toString()} AOA`,
      )
      .optional(),
    durationMinutes: z
      .number({ invalid_type_error: 'durationMinutes must be an integer' })
      .int('durationMinutes must be an integer')
      .min(
        MIN_SERVICE_DURATION_MINUTES,
        `durationMinutes must be at least ${MIN_SERVICE_DURATION_MINUTES.toString()} minutes`,
      )
      .max(
        MAX_SERVICE_DURATION_MINUTES,
        `durationMinutes cannot exceed ${MAX_SERVICE_DURATION_MINUTES.toString()} minutes`,
      )
      .optional(),
    categoryId: z.string().uuid('Invalid categoryId UUID').optional(),
    specialtyId: z.string().uuid('Invalid specialtyId UUID').optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.priceAmount !== undefined ||
      data.durationMinutes !== undefined ||
      data.categoryId !== undefined ||
      data.specialtyId !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one service field must be provided for update' },
  );

export const CreateZoneSchema = z
  .object({
    municipality: z
      .string()
      .trim()
      .min(2, 'Municipality must be at least 2 characters')
      .max(120, 'Municipality cannot exceed 120 characters'),
    zone: z
      .string()
      .trim()
      .min(2, 'Zone must be at least 2 characters')
      .max(120, 'Zone cannot exceed 120 characters'),
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdateZoneSchema = z
  .object({
    municipality: z
      .string()
      .trim()
      .min(2, 'Municipality must be at least 2 characters')
      .max(120, 'Municipality cannot exceed 120 characters')
      .optional(),
    zone: z
      .string()
      .trim()
      .min(2, 'Zone must be at least 2 characters')
      .max(120, 'Zone cannot exceed 120 characters')
      .optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.municipality !== undefined || data.zone !== undefined || data.isActive !== undefined,
    { message: 'At least one zone field (municipality, zone, or isActive) must be provided' },
  );

export const CreateAvailabilitySlotSchema = z
  .object({
    dayOfWeek: DayOfWeekSchema,
    startTime: z.string().trim().min(4, 'startTime must be in HH:MM format').max(5),
    endTime: z.string().trim().min(4, 'endTime must be in HH:MM format').max(5),
    timezone: z.string().trim().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdateAvailabilitySlotSchema = z
  .object({
    dayOfWeek: DayOfWeekSchema.optional(),
    startTime: z.string().trim().min(4, 'startTime must be in HH:MM format').max(5).optional(),
    endTime: z.string().trim().min(4, 'endTime must be in HH:MM format').max(5).optional(),
    timezone: z.string().trim().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.dayOfWeek !== undefined ||
      data.startTime !== undefined ||
      data.endTime !== undefined ||
      data.timezone !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one availability slot field must be provided for update' },
  );

export const ReplaceWeeklyAvailabilitySchema = z
  .object({
    timezone: z.string().trim().optional(),
    slots: z
      .array(CreateAvailabilitySlotSchema)
      .max(70, 'Weekly availability cannot exceed 70 intervals'),
  })
  .strict();
