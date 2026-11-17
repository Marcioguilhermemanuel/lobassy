import { z } from 'zod';

export const ProfileIdParamSchema = z
  .object({
    id: z.string().uuid('Invalid profile or user UUID'),
  })
  .strict();

export const UpdatePatientProfileSchema = z
  .object({
    municipality: z
      .string()
      .trim()
      .min(2, 'Municipality must be at least 2 characters')
      .max(120, 'Municipality cannot exceed 120 characters')
      .nullable()
      .optional(),
    zone: z
      .string()
      .trim()
      .min(2, 'Zone must be at least 2 characters')
      .max(120, 'Zone cannot exceed 120 characters')
      .nullable()
      .optional(),
  })
  .strict()
  .refine((data) => data.municipality !== undefined || data.zone !== undefined, {
    message: 'At least one field (municipality or zone) must be provided',
  });

export const UpdateProfessionalProfileSchema = z
  .object({
    categoryId: z.string().uuid('Invalid categoryId UUID').optional(),
    specialtyId: z.string().uuid('Invalid specialtyId UUID').optional(),
    municipality: z
      .string()
      .trim()
      .min(2, 'Municipality must be at least 2 characters')
      .max(120, 'Municipality cannot exceed 120 characters')
      .nullable()
      .optional(),
    zone: z
      .string()
      .trim()
      .min(2, 'Zone must be at least 2 characters')
      .max(120, 'Zone cannot exceed 120 characters')
      .nullable()
      .optional(),
    yearsOfExperience: z
      .number()
      .int('Years of experience must be an integer')
      .min(0, 'Years of experience cannot be negative')
      .max(80, 'Years of experience cannot exceed 80')
      .nullable()
      .optional(),
    publicPhotoUrl: z
      .string()
      .trim()
      .url('Public photo must be a valid URL')
      .max(500, 'Public photo URL cannot exceed 500 characters')
      .nullable()
      .optional(),
    publicContactEnabled: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.categoryId !== undefined ||
      data.specialtyId !== undefined ||
      data.municipality !== undefined ||
      data.zone !== undefined ||
      data.yearsOfExperience !== undefined ||
      data.publicPhotoUrl !== undefined ||
      data.publicContactEnabled !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one valid profile field must be provided for update' },
  );

export const AdminModerationReasonBodySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, 'Reason must be at least 3 characters')
      .max(500, 'Reason cannot exceed 500 characters')
      .optional(),
  })
  .strict()
  .optional();
