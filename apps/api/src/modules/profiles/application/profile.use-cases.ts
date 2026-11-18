import { ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors/index.js';
import { auditService } from '../../audit/audit.service.js';
import { validateCategoryAndSpecialtyPair } from '../../classifications/application/classification.use-cases.js';
import {
  buildClassificationChangeServiceConflictError,
  findIncompatibleServicesForClassification,
} from '../../offerings/domain/offering.types.js';
import {
  isProfessionalPubliclyEligible,
  toPatientProfileView,
  toProfessionalProfileOwnView,
  toProfessionalProfilePublicView,
  type PatientProfileView,
  type ProfessionalProfileOwnView,
  type ProfessionalProfilePublicView,
} from '../domain/profile.types.js';
import { profileRepository } from '../infrastructure/profile.repository.js';

export interface UpdatePatientProfileInput {
  userId: string;
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface UpdateProfessionalProfileInput {
  userId: string;
  categoryId?: string | undefined;
  specialtyId?: string | undefined;
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
  yearsOfExperience?: number | null | undefined;
  publicPhotoUrl?: string | null | undefined;
  publicContactEnabled?: boolean | undefined;
  isActive?: boolean | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export class ProfileUseCases {
  // ---------------------------------------------------------------------------
  // Patient Profile
  // ---------------------------------------------------------------------------

  async getMyPatientProfile(userId: string): Promise<PatientProfileView> {
    const profile = await profileRepository.findPatientProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundError('Patient profile not found');
    }
    return toPatientProfileView(profile);
  }

  async updateMyPatientProfile(input: UpdatePatientProfileInput): Promise<PatientProfileView> {
    const existing = await profileRepository.findPatientProfileByUserId(input.userId);
    if (!existing) {
      throw new NotFoundError('Patient profile not found');
    }

    const updated = await profileRepository.updatePatientProfileByUserId(input.userId, {
      ...(input.municipality !== undefined ? { municipality: input.municipality } : {}),
      ...(input.zone !== undefined ? { zone: input.zone } : {}),
    });

    await auditService.record({
      eventType: 'PATIENT_PROFILE_UPDATED',
      entityType: 'PatientProfile',
      entityId: updated.id,
      actorId: input.userId,
      actorType: 'PATIENT',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        municipality: updated.municipality,
        zone: updated.zone,
      },
    });

    return toPatientProfileView(updated);
  }

  // ---------------------------------------------------------------------------
  // Professional Profile
  // ---------------------------------------------------------------------------

  async getMyProfessionalProfile(userId: string): Promise<ProfessionalProfileOwnView> {
    const profile = await profileRepository.findProfessionalProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }
    return toProfessionalProfileOwnView(profile);
  }

  async updateMyProfessionalProfile(
    input: UpdateProfessionalProfileInput,
  ): Promise<ProfessionalProfileOwnView> {
    const existing = await profileRepository.findProfessionalProfileByUserId(input.userId);
    if (!existing) {
      throw new NotFoundError('Professional profile not found');
    }

    if ((existing.isAdminDeactivated ?? false) && input.isActive === true) {
      throw new ForbiddenError(
        'Professional profile has been administratively deactivated and can only be reactivated by an administrator',
      );
    }

    const targetCategoryId = input.categoryId ?? existing.categoryId;
    const targetSpecialtyId = input.specialtyId ?? existing.specialtyId;
    const isClassificationChanging =
      targetCategoryId !== existing.categoryId || targetSpecialtyId !== existing.specialtyId;

    if (input.categoryId !== undefined || input.specialtyId !== undefined) {
      if (!targetCategoryId || !targetSpecialtyId) {
        throw new ValidationError('Both categoryId and specialtyId must be provided together', [
          {
            field: !targetCategoryId ? 'categoryId' : 'specialtyId',
            message: 'Both categoryId and specialtyId are required when setting classification',
          },
        ]);
      }

      await validateCategoryAndSpecialtyPair(targetCategoryId, targetSpecialtyId);

      if (isClassificationChanging) {
        const incompatibleActiveServices = findIncompatibleServicesForClassification(
          existing.services ?? [],
          targetCategoryId,
          targetSpecialtyId,
          { onlyActive: true },
        );

        if (incompatibleActiveServices.length > 0) {
          throw buildClassificationChangeServiceConflictError(incompatibleActiveServices);
        }
      }
    }

    const updated = await profileRepository.updateProfessionalProfileByUserId(input.userId, {
      ...(input.categoryId !== undefined || input.specialtyId !== undefined
        ? {
            categoryId: targetCategoryId,
            specialtyId: targetSpecialtyId,
          }
        : {}),
      ...(input.municipality !== undefined ? { municipality: input.municipality } : {}),
      ...(input.zone !== undefined ? { zone: input.zone } : {}),
      ...(input.yearsOfExperience !== undefined
        ? { yearsOfExperience: input.yearsOfExperience }
        : {}),
      ...(input.publicPhotoUrl !== undefined ? { publicPhotoUrl: input.publicPhotoUrl } : {}),
      ...(input.publicContactEnabled !== undefined
        ? { publicContactEnabled: input.publicContactEnabled }
        : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    });

    await auditService.record({
      eventType: 'PROFESSIONAL_PROFILE_UPDATED',
      entityType: 'ProfessionalProfile',
      entityId: updated.id,
      actorId: input.userId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        categoryId: updated.categoryId,
        specialtyId: updated.specialtyId,
        municipality: updated.municipality,
        zone: updated.zone,
        publicContactEnabled: updated.publicContactEnabled,
        isActive: updated.isActive,
      },
    });

    return toProfessionalProfileOwnView(updated);
  }

  async getPublicProfessionalProfile(idOrUserId: string): Promise<ProfessionalProfilePublicView> {
    const profile = await profileRepository.findProfessionalProfileByIdOrUserId(idOrUserId);
    if (!profile || !isProfessionalPubliclyEligible(profile)) {
      throw new NotFoundError('Professional profile not found or not publicly available');
    }
    return toProfessionalProfilePublicView(profile);
  }

  // ---------------------------------------------------------------------------
  // Administrative Moderation of Professional Profiles (Phase 05)
  // ---------------------------------------------------------------------------

  async adminSetProfessionalDeactivation(params: {
    idOrUserId: string;
    isAdminDeactivated: boolean;
    adminUserId: string;
    reason?: string | null | undefined;
    ipAddress?: string | null | undefined;
    requestId?: string | null | undefined;
  }): Promise<ProfessionalProfileOwnView> {
    const existing = await profileRepository.findProfessionalProfileByIdOrUserId(params.idOrUserId);
    if (!existing) {
      throw new NotFoundError('Professional profile not found');
    }

    const updated = await profileRepository.setProfessionalAdminDeactivationById(
      existing.id,
      params.isAdminDeactivated,
    );

    await auditService.record({
      eventType: params.isAdminDeactivated
        ? 'ADMIN_PROFESSIONAL_DEACTIVATED'
        : 'ADMIN_PROFESSIONAL_REACTIVATED',
      entityType: 'ProfessionalProfile',
      entityId: updated.id,
      actorId: params.adminUserId,
      actorType: 'ADMIN',
      ipAddress: params.ipAddress,
      requestId: params.requestId,
      metadata: {
        professionalUserId: updated.userId,
        isAdminDeactivated: params.isAdminDeactivated,
        reason: params.reason ?? null,
      },
    });

    return toProfessionalProfileOwnView(updated);
  }

  async adminSetProfessionalSuspension(params: {
    idOrUserId: string;
    suspended: boolean;
    adminUserId: string;
    reason?: string | null | undefined;
    ipAddress?: string | null | undefined;
    requestId?: string | null | undefined;
  }): Promise<ProfessionalProfileOwnView> {
    const existing = await profileRepository.findProfessionalProfileByIdOrUserId(params.idOrUserId);
    if (!existing) {
      throw new NotFoundError('Professional profile not found');
    }

    const targetStatus = params.suspended ? 'SUSPENDED' : 'ACTIVE';
    const updated = await profileRepository.setProfessionalUserStatusByProfileId(
      existing.id,
      existing.userId,
      targetStatus,
    );

    await auditService.record({
      eventType: params.suspended
        ? 'ADMIN_PROFESSIONAL_SUSPENDED'
        : 'ADMIN_PROFESSIONAL_UNSUSPENDED',
      entityType: 'ProfessionalProfile',
      entityId: updated.id,
      actorId: params.adminUserId,
      actorType: 'ADMIN',
      ipAddress: params.ipAddress,
      requestId: params.requestId,
      metadata: {
        professionalUserId: updated.userId,
        userStatus: targetStatus,
        reason: params.reason ?? null,
      },
    });

    return toProfessionalProfileOwnView(updated);
  }
}

export const profileUseCases = new ProfileUseCases();
