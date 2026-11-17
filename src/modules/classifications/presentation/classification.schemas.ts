import { z } from 'zod';

export const UuidParamSchema = z
  .object({
    id: z.string().uuid('Invalid UUID identifier'),
  })
  .strict();

export const ListSpecialtiesQuerySchema = z
  .object({
    categoryId: z.string().uuid('Invalid categoryId UUID').optional(),
  })
  .strict();

export const CreateCategorySchema = z
  .object({
    name: z.string().trim().min(2, 'Category name must be at least 2 characters').max(120),
    slug: z
      .string()
      .trim()
      .min(2, 'Category slug must be at least 2 characters')
      .max(140)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const UpdateCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(140)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.slug !== undefined ||
      data.description !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one field must be provided for update' },
  );

export const DeactivateClassificationSchema = z
  .object({
    strategy: z.enum(['PRESERVE_EXISTING']).optional(),
  })
  .strict();

export const CreateSpecialtySchema = z
  .object({
    categoryId: z.string().uuid('Valid categoryId UUID is required'),
    name: z.string().trim().min(2, 'Specialty name must be at least 2 characters').max(120),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(140)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const UpdateSpecialtySchema = z
  .object({
    categoryId: z.string().uuid('Valid categoryId UUID is required').optional(),
    name: z.string().trim().min(2).max(120).optional(),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(140)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.categoryId !== undefined ||
      data.name !== undefined ||
      data.slug !== undefined ||
      data.description !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one field must be provided for update' },
  );
