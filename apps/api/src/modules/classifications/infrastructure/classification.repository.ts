import type { PrismaClient, ProfessionalCategory, ProfessionalSpecialty } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import type { CategoryWithDetails, SpecialtyWithDetails } from '../domain/classification.types.js';

export interface CreateCategoryData {
  name: string;
  slug: string;
  description?: string | null | undefined;
}

export interface UpdateCategoryData {
  name?: string | undefined;
  slug?: string | undefined;
  description?: string | null | undefined;
  isActive?: boolean | undefined;
}

export interface CreateSpecialtyData {
  categoryId: string;
  name: string;
  slug: string;
  description?: string | null | undefined;
}

export interface UpdateSpecialtyData {
  categoryId?: string | undefined;
  name?: string | undefined;
  slug?: string | undefined;
  description?: string | null | undefined;
  isActive?: boolean | undefined;
}

export class ClassificationRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  // ---------------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------------

  async findCategoryById(id: string): Promise<ProfessionalCategory | null> {
    return this.db.professionalCategory.findUnique({
      where: { id },
    });
  }

  async findCategoryByNameOrSlug(name: string, slug: string): Promise<ProfessionalCategory | null> {
    return this.db.professionalCategory.findFirst({
      where: {
        OR: [
          { name: { equals: name, mode: 'insensitive' } },
          { slug: { equals: slug, mode: 'insensitive' } },
        ],
      },
    });
  }

  async listCategories(options?: {
    onlyActive?: boolean | undefined;
    includeSpecialties?: boolean | undefined;
    includeCounts?: boolean | undefined;
  }): Promise<CategoryWithDetails[]> {
    const onlyActive = options?.onlyActive ?? false;
    const includeSpecialties = options?.includeSpecialties ?? false;
    const includeCounts = options?.includeCounts ?? false;

    const categories = await this.db.professionalCategory.findMany({
      ...(onlyActive ? { where: { isActive: true } } : {}),
      include: {
        ...(includeSpecialties
          ? {
              specialties: {
                ...(onlyActive ? { where: { isActive: true } } : {}),
                orderBy: { name: 'asc' as const },
              },
            }
          : {}),
        ...(includeCounts
          ? {
              _count: {
                select: { professionals: true },
              },
            }
          : {}),
      },
      orderBy: { name: 'asc' },
    });

    return categories.map((cat) => {
      const { _count, ...rest } = cat as ProfessionalCategory & {
        specialties?: ProfessionalSpecialty[];
        _count?: { professionals: number };
      };
      return {
        ...rest,
        ...(includeCounts && _count ? { associatedProfessionalsCount: _count.professionals } : {}),
      };
    });
  }

  async createCategory(data: CreateCategoryData): Promise<ProfessionalCategory> {
    return this.db.professionalCategory.create({
      data: {
        name: data.name.trim(),
        slug: data.slug.trim(),
        description: data.description?.trim() ?? null,
        isActive: true,
      },
    });
  }

  async updateCategory(id: string, data: UpdateCategoryData): Promise<ProfessionalCategory> {
    return this.db.professionalCategory.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.slug !== undefined ? { slug: data.slug.trim() } : {}),
        ...(data.description !== undefined
          ? { description: data.description ? data.description.trim() : null }
          : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
    });
  }

  async countProfessionalsByCategory(categoryId: string): Promise<number> {
    return this.db.professionalProfile.count({
      where: { categoryId },
    });
  }

  // ---------------------------------------------------------------------------
  // Specialties
  // ---------------------------------------------------------------------------

  async findSpecialtyById(id: string): Promise<SpecialtyWithDetails | null> {
    return this.db.professionalSpecialty.findUnique({
      where: { id },
      include: { category: true },
    });
  }

  async findSpecialtyConflict(params: {
    categoryId: string;
    name: string;
    slug: string;
    excludeId?: string | undefined;
  }): Promise<ProfessionalSpecialty | null> {
    return this.db.professionalSpecialty.findFirst({
      where: {
        ...(params.excludeId ? { id: { not: params.excludeId } } : {}),
        OR: [
          {
            categoryId: params.categoryId,
            name: { equals: params.name, mode: 'insensitive' },
          },
          {
            slug: { equals: params.slug, mode: 'insensitive' },
          },
        ],
      },
    });
  }

  async listSpecialties(options?: {
    categoryId?: string | undefined;
    onlyActive?: boolean | undefined;
    includeCategory?: boolean | undefined;
    includeCounts?: boolean | undefined;
  }): Promise<SpecialtyWithDetails[]> {
    const onlyActive = options?.onlyActive ?? false;
    const includeCategory = options?.includeCategory ?? true;
    const includeCounts = options?.includeCounts ?? false;

    const specialties = await this.db.professionalSpecialty.findMany({
      where: {
        ...(options?.categoryId ? { categoryId: options.categoryId } : {}),
        ...(onlyActive
          ? {
              isActive: true,
              category: { isActive: true },
            }
          : {}),
      },
      include: {
        ...(includeCategory ? { category: true } : {}),
        ...(includeCounts
          ? {
              _count: {
                select: { professionals: true },
              },
            }
          : {}),
      },
      orderBy: { name: 'asc' },
    });

    return specialties.map((spec) => {
      const { _count, ...rest } = spec as ProfessionalSpecialty & {
        category?: ProfessionalCategory;
        _count?: { professionals: number };
      };
      return {
        ...rest,
        ...(includeCounts && _count ? { associatedProfessionalsCount: _count.professionals } : {}),
      };
    });
  }

  async createSpecialty(data: CreateSpecialtyData): Promise<SpecialtyWithDetails> {
    return this.db.professionalSpecialty.create({
      data: {
        categoryId: data.categoryId,
        name: data.name.trim(),
        slug: data.slug.trim(),
        description: data.description?.trim() ?? null,
        isActive: true,
      },
      include: { category: true },
    });
  }

  async updateSpecialty(id: string, data: UpdateSpecialtyData): Promise<SpecialtyWithDetails> {
    return this.db.professionalSpecialty.update({
      where: { id },
      data: {
        ...(data.categoryId !== undefined ? { categoryId: data.categoryId } : {}),
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.slug !== undefined ? { slug: data.slug.trim() } : {}),
        ...(data.description !== undefined
          ? { description: data.description ? data.description.trim() : null }
          : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
      include: { category: true },
    });
  }

  async countProfessionalsBySpecialty(specialtyId: string): Promise<number> {
    return this.db.professionalProfile.count({
      where: { specialtyId },
    });
  }
}

export const classificationRepository = new ClassificationRepository();
