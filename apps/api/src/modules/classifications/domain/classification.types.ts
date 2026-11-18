import type { ProfessionalCategory, ProfessionalSpecialty } from '@prisma/client';

export type CategoryEntity = ProfessionalCategory;
export type SpecialtyEntity = ProfessionalSpecialty;

export interface CategoryWithDetails extends ProfessionalCategory {
  specialties?: ProfessionalSpecialty[];
  associatedProfessionalsCount?: number;
}

export interface SpecialtyWithDetails extends ProfessionalSpecialty {
  category?: ProfessionalCategory;
  associatedProfessionalsCount?: number;
}

export type DeactivationStrategy = 'PRESERVE_EXISTING';

/**
 * Generates a URL-safe, normalized slug from a human-readable classification name.
 */
export function toClassificationSlug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
