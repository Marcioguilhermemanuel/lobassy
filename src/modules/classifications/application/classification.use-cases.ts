import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors/index.js';
import { auditService } from '../../audit/audit.service.js';
import {
  toClassificationSlug,
  type CategoryEntity,
  type CategoryWithDetails,
  type DeactivationStrategy,
  type SpecialtyWithDetails,
} from '../domain/classification.types.js';
import { classificationRepository } from '../infrastructure/classification.repository.js';

export interface AuditContext {
  actorId?: string | null | undefined;
  actorType?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface CreateCategoryInput extends AuditContext {
  name: string;
  slug?: string | undefined;
  description?: string | null | undefined;
}

export interface UpdateCategoryInput extends AuditContext {
  id: string;
  name?: string | undefined;
  slug?: string | undefined;
  description?: string | null | undefined;
  isActive?: boolean | undefined;
}

export interface DeactivateClassificationInput extends AuditContext {
  id: string;
  strategy?: DeactivationStrategy | undefined;
}

export interface CreateSpecialtyInput extends AuditContext {
  categoryId: string;
  name: string;
  slug?: string | undefined;
  description?: string | null | undefined;
}

export interface UpdateSpecialtyInput extends AuditContext {
  id: string;
  categoryId?: string | undefined;
  name?: string | undefined;
  slug?: string | undefined;
  description?: string | null | undefined;
  isActive?: boolean | undefined;
}

export interface DeactivateCategoryResult {
  category: CategoryEntity;
  associatedProfessionalsCount: number;
  preservedExistingAssociations: boolean;
}

export interface DeactivateSpecialtyResult {
  specialty: SpecialtyWithDetails;
  associatedProfessionalsCount: number;
  preservedExistingAssociations: boolean;
}

/**
 * Validates that a (categoryId, specialtyId) pair is valid, active, and coherent
 * (i.e. the specialty belongs to the selected category).
 */
export async function validateCategoryAndSpecialtyPair(
  categoryId: string,
  specialtyId: string,
): Promise<{ category: CategoryEntity; specialty: SpecialtyWithDetails }> {
  const category = await classificationRepository.findCategoryById(categoryId);
  if (!category) {
    throw new NotFoundError('Professional category not found');
  }
  if (!category.isActive) {
    throw new ValidationError('Selected professional category is inactive', [
      { field: 'categoryId', message: 'Category is not active' },
    ]);
  }

  const specialty = await classificationRepository.findSpecialtyById(specialtyId);
  if (!specialty) {
    throw new NotFoundError('Professional specialty not found');
  }
  if (!specialty.isActive) {
    throw new ValidationError('Selected professional specialty is inactive', [
      { field: 'specialtyId', message: 'Specialty is not active' },
    ]);
  }

  if (specialty.categoryId !== category.id) {
    throw new ValidationError('Selected specialty does not belong to the selected category', [
      {
        field: 'specialtyId',
        message: 'Specialty must belong to the selected category',
      },
    ]);
  }

  return { category, specialty };
}

export class ClassificationUseCases {
  // ---------------------------------------------------------------------------
  // Public / Professional Discovery
  // ---------------------------------------------------------------------------

  async listAvailableCategories(includeSpecialties = true): Promise<CategoryWithDetails[]> {
    return classificationRepository.listCategories({
      onlyActive: true,
      includeSpecialties,
      includeCounts: false,
    });
  }

  async listAvailableSpecialties(categoryId?: string): Promise<SpecialtyWithDetails[]> {
    return classificationRepository.listSpecialties({
      categoryId,
      onlyActive: true,
      includeCategory: true,
      includeCounts: false,
    });
  }

  // ---------------------------------------------------------------------------
  // Admin — Categories
  // ---------------------------------------------------------------------------

  async listAllCategoriesAdmin(): Promise<CategoryWithDetails[]> {
    return classificationRepository.listCategories({
      onlyActive: false,
      includeSpecialties: true,
      includeCounts: true,
    });
  }

  async createCategory(input: CreateCategoryInput): Promise<CategoryEntity> {
    const name = input.name.trim();
    const slug = input.slug ? toClassificationSlug(input.slug) : toClassificationSlug(name);

    if (!slug) {
      throw new ValidationError('Category name or slug must contain alphanumeric characters', [
        { field: 'name', message: 'Invalid category name' },
      ]);
    }

    const existing = await classificationRepository.findCategoryByNameOrSlug(name, slug);
    if (existing) {
      throw new ConflictError('A professional category with this name or slug already exists');
    }

    const category = await classificationRepository.createCategory({
      name,
      slug,
      description: input.description,
    });

    await auditService.record({
      eventType: 'CATEGORY_CREATED',
      entityType: 'ProfessionalCategory',
      entityId: category.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: { name: category.name, slug: category.slug },
    });

    return category;
  }

  async updateCategory(input: UpdateCategoryInput): Promise<CategoryEntity> {
    const existing = await classificationRepository.findCategoryById(input.id);
    if (!existing) {
      throw new NotFoundError('Professional category not found');
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const nextSlug =
      input.slug !== undefined
        ? toClassificationSlug(input.slug)
        : input.name !== undefined
          ? toClassificationSlug(nextName)
          : existing.slug;

    if (!nextSlug) {
      throw new ValidationError('Category slug must contain alphanumeric characters', [
        { field: 'slug', message: 'Invalid category slug' },
      ]);
    }

    if (
      nextName.toLowerCase() !== existing.name.toLowerCase() ||
      nextSlug.toLowerCase() !== existing.slug.toLowerCase()
    ) {
      const conflict = await classificationRepository.findCategoryByNameOrSlug(nextName, nextSlug);
      if (conflict && conflict.id !== existing.id) {
        throw new ConflictError(
          'Another professional category with this name or slug already exists',
        );
      }
    }

    // Prevent silent deactivation via PATCH /admin/categories/:id when professionals are associated
    if (input.isActive === false && existing.isActive) {
      const associatedCount = await classificationRepository.countProfessionalsByCategory(
        existing.id,
      );
      if (associatedCount > 0) {
        throw new ConflictError(
          `Cannot deactivate category "${existing.name}" silently because it has ${String(associatedCount)} associated professional(s). Use the deactivation endpoint with an explicit reclassification strategy.`,
          [
            {
              field: 'associatedProfessionalsCount',
              message: String(associatedCount),
            },
            {
              field: 'strategy',
              message: 'Explicit reclassification strategy required',
            },
          ],
        );
      }
    }

    const updated = await classificationRepository.updateCategory(existing.id, {
      ...(input.name !== undefined ? { name: nextName } : {}),
      ...(input.slug !== undefined || input.name !== undefined ? { slug: nextSlug } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    });

    await auditService.record({
      eventType: 'CATEGORY_UPDATED',
      entityType: 'ProfessionalCategory',
      entityId: updated.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: { name: updated.name, slug: updated.slug, isActive: updated.isActive },
    });

    return updated;
  }

  async deactivateCategory(
    input: DeactivateClassificationInput,
  ): Promise<DeactivateCategoryResult> {
    const existing = await classificationRepository.findCategoryById(input.id);
    if (!existing) {
      throw new NotFoundError('Professional category not found');
    }

    const associatedCount = await classificationRepository.countProfessionalsByCategory(
      existing.id,
    );

    if (associatedCount > 0 && input.strategy !== 'PRESERVE_EXISTING') {
      throw new ConflictError(
        `Cannot deactivate category "${existing.name}" silently because it has ${String(associatedCount)} associated professional(s). An explicit reclassification strategy is required.`,
        [
          {
            field: 'associatedProfessionalsCount',
            message: String(associatedCount),
          },
          {
            field: 'strategy',
            message:
              'Explicit strategy (e.g. PRESERVE_EXISTING) or prior reclassification of associated professionals is required',
          },
        ],
      );
    }

    const updated = await classificationRepository.updateCategory(existing.id, {
      isActive: false,
    });

    await auditService.record({
      eventType: 'CATEGORY_DEACTIVATED',
      entityType: 'ProfessionalCategory',
      entityId: updated.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        name: updated.name,
        associatedProfessionalsCount: associatedCount,
        strategy: input.strategy ?? 'NONE',
      },
    });

    return {
      category: updated,
      associatedProfessionalsCount: associatedCount,
      preservedExistingAssociations: associatedCount > 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Admin — Specialties
  // ---------------------------------------------------------------------------

  async listAllSpecialtiesAdmin(categoryId?: string): Promise<SpecialtyWithDetails[]> {
    return classificationRepository.listSpecialties({
      categoryId,
      onlyActive: false,
      includeCategory: true,
      includeCounts: true,
    });
  }

  async createSpecialty(input: CreateSpecialtyInput): Promise<SpecialtyWithDetails> {
    const category = await classificationRepository.findCategoryById(input.categoryId);
    if (!category) {
      throw new NotFoundError('Parent professional category not found');
    }
    if (!category.isActive) {
      throw new ValidationError('Cannot create a specialty under an inactive category', [
        { field: 'categoryId', message: 'Parent category is inactive' },
      ]);
    }

    const name = input.name.trim();
    const slug = input.slug
      ? toClassificationSlug(input.slug)
      : toClassificationSlug(`${category.slug}-${name}`);

    if (!slug) {
      throw new ValidationError('Specialty name or slug must contain alphanumeric characters', [
        { field: 'name', message: 'Invalid specialty name' },
      ]);
    }

    const conflict = await classificationRepository.findSpecialtyConflict({
      categoryId: category.id,
      name,
      slug,
    });
    if (conflict) {
      throw new ConflictError(
        'A professional specialty with this name in the selected category or slug already exists',
      );
    }

    const specialty = await classificationRepository.createSpecialty({
      categoryId: category.id,
      name,
      slug,
      description: input.description,
    });

    await auditService.record({
      eventType: 'SPECIALTY_CREATED',
      entityType: 'ProfessionalSpecialty',
      entityId: specialty.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        categoryId: specialty.categoryId,
        name: specialty.name,
        slug: specialty.slug,
      },
    });

    return specialty;
  }

  async updateSpecialty(input: UpdateSpecialtyInput): Promise<SpecialtyWithDetails> {
    const existing = await classificationRepository.findSpecialtyById(input.id);
    if (!existing) {
      throw new NotFoundError('Professional specialty not found');
    }

    let targetCategoryId = existing.categoryId;
    let targetCategorySlug = existing.category?.slug ?? '';

    if (input.categoryId !== undefined && input.categoryId !== existing.categoryId) {
      const associatedCount = await classificationRepository.countProfessionalsBySpecialty(
        existing.id,
      );
      if (associatedCount > 0) {
        throw new ConflictError(
          `Cannot move specialty "${existing.name}" to another category because it has ${String(associatedCount)} associated professional(s).`,
          [
            {
              field: 'associatedProfessionalsCount',
              message: String(associatedCount),
            },
          ],
        );
      }

      const newCategory = await classificationRepository.findCategoryById(input.categoryId);
      if (!newCategory) {
        throw new NotFoundError('Target professional category not found');
      }
      if (!newCategory.isActive) {
        throw new ValidationError('Target professional category is inactive', [
          { field: 'categoryId', message: 'Target category is inactive' },
        ]);
      }

      targetCategoryId = newCategory.id;
      targetCategorySlug = newCategory.slug;
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const nextSlug =
      input.slug !== undefined
        ? toClassificationSlug(input.slug)
        : input.name !== undefined || input.categoryId !== undefined
          ? toClassificationSlug(`${targetCategorySlug}-${nextName}`)
          : existing.slug;

    const conflict = await classificationRepository.findSpecialtyConflict({
      categoryId: targetCategoryId,
      name: nextName,
      slug: nextSlug,
      excludeId: existing.id,
    });
    if (conflict) {
      throw new ConflictError(
        'Another specialty with this name in the category or slug already exists',
      );
    }

    if (input.isActive === false && existing.isActive) {
      const associatedCount = await classificationRepository.countProfessionalsBySpecialty(
        existing.id,
      );
      if (associatedCount > 0) {
        throw new ConflictError(
          `Cannot deactivate specialty "${existing.name}" silently because it has ${String(associatedCount)} associated professional(s). Use the deactivation endpoint with an explicit strategy.`,
          [
            {
              field: 'associatedProfessionalsCount',
              message: String(associatedCount),
            },
          ],
        );
      }
    }

    const updated = await classificationRepository.updateSpecialty(existing.id, {
      ...(input.categoryId !== undefined ? { categoryId: targetCategoryId } : {}),
      ...(input.name !== undefined ? { name: nextName } : {}),
      ...(input.slug !== undefined || input.name !== undefined || input.categoryId !== undefined
        ? { slug: nextSlug }
        : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    });

    await auditService.record({
      eventType: 'SPECIALTY_UPDATED',
      entityType: 'ProfessionalSpecialty',
      entityId: updated.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        categoryId: updated.categoryId,
        name: updated.name,
        slug: updated.slug,
        isActive: updated.isActive,
      },
    });

    return updated;
  }

  async deactivateSpecialty(
    input: DeactivateClassificationInput,
  ): Promise<DeactivateSpecialtyResult> {
    const existing = await classificationRepository.findSpecialtyById(input.id);
    if (!existing) {
      throw new NotFoundError('Professional specialty not found');
    }

    const associatedCount = await classificationRepository.countProfessionalsBySpecialty(
      existing.id,
    );

    if (associatedCount > 0 && input.strategy !== 'PRESERVE_EXISTING') {
      throw new ConflictError(
        `Cannot deactivate specialty "${existing.name}" silently because it has ${String(associatedCount)} associated professional(s). An explicit reclassification strategy is required.`,
        [
          {
            field: 'associatedProfessionalsCount',
            message: String(associatedCount),
          },
          {
            field: 'strategy',
            message:
              'Explicit strategy (e.g. PRESERVE_EXISTING) or prior reclassification of associated professionals is required',
          },
        ],
      );
    }

    const updated = await classificationRepository.updateSpecialty(existing.id, {
      isActive: false,
    });

    await auditService.record({
      eventType: 'SPECIALTY_DEACTIVATED',
      entityType: 'ProfessionalSpecialty',
      entityId: updated.id,
      actorId: input.actorId,
      actorType: input.actorType,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        name: updated.name,
        categoryId: updated.categoryId,
        associatedProfessionalsCount: associatedCount,
        strategy: input.strategy ?? 'NONE',
      },
    });

    return {
      specialty: updated,
      associatedProfessionalsCount: associatedCount,
      preservedExistingAssociations: associatedCount > 0,
    };
  }
}

export const classificationUseCases = new ClassificationUseCases();
