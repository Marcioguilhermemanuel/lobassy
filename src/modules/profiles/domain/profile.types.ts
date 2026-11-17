import type {
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalServiceZone,
  ProfessionalSpecialty,
  User,
  VerificationStatus as PrismaVerificationStatus,
} from '@prisma/client';
import type { SafeUser } from '../../auth/domain/auth.types.js';
import {
  filterCompatibleActiveServices,
  isAvailabilitySlotValidAndActive,
  toProfessionalServiceView,
  toProfessionalServiceZoneView,
  toWeeklyAvailabilityView,
  type ProfessionalServiceView,
  type ProfessionalServiceZoneView,
  type WeeklyAvailabilityView,
} from '../../offerings/domain/offering.types.js';

export type VerificationStatus = PrismaVerificationStatus;
export const VerificationStatus = {
  NOT_SUBMITTED: 'NOT_SUBMITTED' as const,
  PENDING: 'PENDING' as const,
  APPROVED: 'APPROVED' as const,
  REJECTED: 'REJECTED' as const,
};

export type PatientProfileWithUser = PatientProfile & {
  user: User;
};

export type ProfessionalProfileWithRelations = Omit<
  ProfessionalProfile,
  'isActive' | 'isAdminDeactivated'
> & {
  isActive?: boolean;
  isAdminDeactivated?: boolean;
  user: User;
  category: ProfessionalCategory | null;
  specialty: ProfessionalSpecialty | null;
  services?: ProfessionalService[];
  serviceZones?: ProfessionalServiceZone[];
  availabilitySlots?: ProfessionalAvailabilitySlot[];
};

export interface PatientProfileView {
  id: string;
  userId: string;
  municipality: string | null;
  zone: string | null;
  createdAt: Date;
  updatedAt: Date;
  user: SafeUser;
}

export interface ClassificationSummary {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
}

export interface SpecialtySummary extends ClassificationSummary {
  categoryId: string;
}

export interface ProfessionalProfileOwnView {
  id: string;
  userId: string;
  publicName: string;
  publicPhone: string | null;
  categoryId: string | null;
  specialtyId: string | null;
  category: ClassificationSummary | null;
  specialty: SpecialtySummary | null;
  municipality: string | null;
  zone: string | null;
  yearsOfExperience: number | null;
  publicPhotoUrl: string | null;
  publicContactEnabled: boolean;
  isActive: boolean;
  isAdminDeactivated: boolean;
  verificationStatus: VerificationStatus;
  isVerified: boolean;
  isProfileComplete: boolean;
  isPubliclyEligible: boolean;
  createdAt: Date;
  updatedAt: Date;
  user: SafeUser;
}

export interface ProfessionalProfilePublicView {
  id: string;
  userId: string;
  publicName: string;
  publicPhone: string | null;
  categoryId: string | null;
  specialtyId: string | null;
  category: ClassificationSummary | null;
  specialty: SpecialtySummary | null;
  municipality: string | null;
  zone: string | null;
  yearsOfExperience: number | null;
  publicPhotoUrl: string | null;
  publicContactEnabled: boolean;
  isVerified: boolean;
  isPubliclyEligible: boolean;
  services: ProfessionalServiceView[];
  zones: ProfessionalServiceZoneView[];
  weeklyAvailability: WeeklyAvailabilityView;
  createdAt: Date;
  updatedAt: Date;
}

export function isProfessionalProfileCompleteAndValid(
  entity: ProfessionalProfileWithRelations,
): boolean {
  return Boolean(
    entity.categoryId &&
    entity.specialtyId &&
    entity.category?.isActive === true &&
    entity.specialty?.isActive === true &&
    entity.specialty.categoryId === entity.category.id &&
    entity.municipality &&
    entity.municipality.trim().length >= 2 &&
    entity.zone &&
    entity.zone.trim().length >= 2,
  );
}

export function hasValidActiveServiceOffering(entity: ProfessionalProfileWithRelations): boolean {
  return (
    filterCompatibleActiveServices(entity.services ?? [], entity.categoryId, entity.specialtyId)
      .length > 0
  );
}

export function hasValidActiveWeeklyAvailability(
  entity: ProfessionalProfileWithRelations,
): boolean {
  return (entity.availabilitySlots ?? []).some((slot) => isAvailabilitySlotValidAndActive(slot));
}

export function isProfessionalPubliclyEligible(entity: ProfessionalProfileWithRelations): boolean {
  const isActive = entity.isActive ?? true;
  const isAdminDeactivated = entity.isAdminDeactivated ?? false;
  return (
    entity.user.status === 'ACTIVE' &&
    entity.verificationStatus === 'APPROVED' &&
    isActive &&
    !isAdminDeactivated &&
    isProfessionalProfileCompleteAndValid(entity) &&
    hasValidActiveServiceOffering(entity) &&
    hasValidActiveWeeklyAvailability(entity)
  );
}

export function toSafeUser(user: User): SafeUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export function toPatientProfileView(entity: PatientProfileWithUser): PatientProfileView {
  return {
    id: entity.id,
    userId: entity.userId,
    municipality: entity.municipality,
    zone: entity.zone,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    user: toSafeUser(entity.user),
  };
}

export function toProfessionalProfileOwnView(
  entity: ProfessionalProfileWithRelations,
): ProfessionalProfileOwnView {
  return {
    id: entity.id,
    userId: entity.userId,
    // Single source of truth for public name is User.name
    publicName: entity.user.name,
    // Public phone is only exposed publicly when explicit consent is enabled
    publicPhone: entity.publicContactEnabled ? entity.user.phone : null,
    categoryId: entity.categoryId,
    specialtyId: entity.specialtyId,
    category: entity.category
      ? {
          id: entity.category.id,
          name: entity.category.name,
          slug: entity.category.slug,
          isActive: entity.category.isActive,
        }
      : null,
    specialty: entity.specialty
      ? {
          id: entity.specialty.id,
          categoryId: entity.specialty.categoryId,
          name: entity.specialty.name,
          slug: entity.specialty.slug,
          isActive: entity.specialty.isActive,
        }
      : null,
    municipality: entity.municipality,
    zone: entity.zone,
    yearsOfExperience: entity.yearsOfExperience,
    publicPhotoUrl: entity.publicPhotoUrl,
    publicContactEnabled: entity.publicContactEnabled,
    isActive: entity.isActive ?? true,
    isAdminDeactivated: entity.isAdminDeactivated ?? false,
    verificationStatus: entity.verificationStatus,
    // A filled profile alone NEVER makes a professional verified
    isVerified: entity.verificationStatus === 'APPROVED',
    isProfileComplete: isProfessionalProfileCompleteAndValid(entity),
    isPubliclyEligible: isProfessionalPubliclyEligible(entity),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    user: toSafeUser(entity.user),
  };
}

export function toProfessionalProfilePublicView(
  entity: ProfessionalProfileWithRelations,
): ProfessionalProfilePublicView {
  const activeServices = filterCompatibleActiveServices(
    entity.services ?? [],
    entity.categoryId,
    entity.specialtyId,
  ).map((s) => toProfessionalServiceView(s));
  const activeZones = (entity.serviceZones ?? [])
    .filter((z) => z.isActive)
    .map((z) => toProfessionalServiceZoneView(z));
  const activeSlots = (entity.availabilitySlots ?? []).filter((a) => a.isActive);

  return {
    id: entity.id,
    userId: entity.userId,
    publicName: entity.user.name,
    // Strictly enforce consent: phone is null unless publicContactEnabled === true
    publicPhone: entity.publicContactEnabled ? entity.user.phone : null,
    categoryId: entity.categoryId,
    specialtyId: entity.specialtyId,
    category: entity.category
      ? {
          id: entity.category.id,
          name: entity.category.name,
          slug: entity.category.slug,
          isActive: entity.category.isActive,
        }
      : null,
    specialty: entity.specialty
      ? {
          id: entity.specialty.id,
          categoryId: entity.specialty.categoryId,
          name: entity.specialty.name,
          slug: entity.specialty.slug,
          isActive: entity.specialty.isActive,
        }
      : null,
    municipality: entity.municipality,
    zone: entity.zone,
    yearsOfExperience: entity.yearsOfExperience,
    publicPhotoUrl: entity.publicPhotoUrl,
    publicContactEnabled: entity.publicContactEnabled,
    isVerified: entity.verificationStatus === 'APPROVED',
    isPubliclyEligible: isProfessionalPubliclyEligible(entity),
    services: activeServices,
    zones: activeZones,
    weeklyAvailability: toWeeklyAvailabilityView(entity.id, activeSlots, {
      onlyActiveInDays: true,
    }),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}
