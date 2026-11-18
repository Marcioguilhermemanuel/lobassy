import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { ConflictError, NotFoundError } from '../../../shared/errors/index.js';
import {
  buildClassificationChangeServiceConflictError,
  findIncompatibleServicesForClassification,
} from '../../offerings/domain/offering.types.js';
import {
  buildModerationOutboxKey,
  CURRENT_OUTBOX_SCHEMA_VERSION,
} from '../../notifications/domain/notification.types.js';
import { enqueueOutboxEventInTx } from '../../notifications/infrastructure/outbox.repository.js';
import type {
  PatientProfileWithUser,
  ProfessionalProfileWithRelations,
} from '../domain/profile.types.js';

export interface UpdatePatientProfileData {
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
}

export interface UpdateProfessionalProfileData {
  categoryId?: string | null | undefined;
  specialtyId?: string | null | undefined;
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
  yearsOfExperience?: number | null | undefined;
  publicPhotoUrl?: string | null | undefined;
  publicContactEnabled?: boolean | undefined;
  isActive?: boolean | undefined;
  isAdminDeactivated?: boolean | undefined;
}

const professionalProfileEligibilityInclude = {
  user: true,
  category: true,
  specialty: true,
  services: {
    where: { isActive: true },
    orderBy: { name: 'asc' as const },
  },
  availabilitySlots: {
    where: { isActive: true },
    orderBy: { startMinuteOfDay: 'asc' as const },
  },
} as const;

function isSerializationError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2034';
  }
  if (err instanceof Error) {
    return err.message.includes('40001') || err.message.includes('could not serialize access');
  }
  return false;
}

export class ProfileRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  // ---------------------------------------------------------------------------
  // Patient Profile
  // ---------------------------------------------------------------------------

  async findPatientProfileByUserId(userId: string): Promise<PatientProfileWithUser | null> {
    return this.db.patientProfile.findUnique({
      where: { userId },
      include: { user: true },
    });
  }

  async updatePatientProfileByUserId(
    userId: string,
    data: UpdatePatientProfileData,
  ): Promise<PatientProfileWithUser> {
    return this.db.patientProfile.update({
      where: { userId },
      data: {
        ...(data.municipality !== undefined
          ? { municipality: data.municipality ? data.municipality.trim() : null }
          : {}),
        ...(data.zone !== undefined ? { zone: data.zone ? data.zone.trim() : null } : {}),
      },
      include: { user: true },
    });
  }

  // ---------------------------------------------------------------------------
  // Professional Profile
  // ---------------------------------------------------------------------------

  async findProfessionalProfileByUserId(
    userId: string,
  ): Promise<ProfessionalProfileWithRelations | null> {
    return this.db.professionalProfile.findUnique({
      where: { userId },
      include: professionalProfileEligibilityInclude,
    });
  }

  async findProfessionalProfileByIdOrUserId(
    idOrUserId: string,
  ): Promise<ProfessionalProfileWithRelations | null> {
    return this.db.professionalProfile.findFirst({
      where: {
        OR: [{ id: idOrUserId }, { userId: idOrUserId }],
      },
      include: {
        user: true,
        category: true,
        specialty: true,
        services: {
          where: { isActive: true },
          orderBy: { name: 'asc' },
        },
        serviceZones: {
          where: { isActive: true },
          orderBy: [{ municipality: 'asc' }, { zone: 'asc' }],
        },
        availabilitySlots: {
          where: { isActive: true },
          orderBy: { startMinuteOfDay: 'asc' },
        },
      },
    });
  }

  async updateProfessionalProfileByUserId(
    userId: string,
    data: UpdateProfessionalProfileData,
    options?: {
      beforeCommitInTx?: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
    },
  ): Promise<ProfessionalProfileWithRelations> {
    const requiresClassificationCheck =
      data.categoryId !== undefined ||
      data.specialtyId !== undefined ||
      options?.beforeCommitInTx !== undefined;

    const buildUpdateData = () => ({
      ...(data.categoryId !== undefined ? { categoryId: data.categoryId } : {}),
      ...(data.specialtyId !== undefined ? { specialtyId: data.specialtyId } : {}),
      ...(data.municipality !== undefined
        ? { municipality: data.municipality ? data.municipality.trim() : null }
        : {}),
      ...(data.zone !== undefined ? { zone: data.zone ? data.zone.trim() : null } : {}),
      ...(data.yearsOfExperience !== undefined
        ? { yearsOfExperience: data.yearsOfExperience }
        : {}),
      ...(data.publicPhotoUrl !== undefined
        ? { publicPhotoUrl: data.publicPhotoUrl ? data.publicPhotoUrl.trim() : null }
        : {}),
      ...(data.publicContactEnabled !== undefined
        ? { publicContactEnabled: data.publicContactEnabled }
        : {}),
      ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      ...(data.isAdminDeactivated !== undefined
        ? { isAdminDeactivated: data.isAdminDeactivated }
        : {}),
    });

    if (!requiresClassificationCheck) {
      return this.db.professionalProfile.update({
        where: { userId },
        data: buildUpdateData(),
        include: professionalProfileEligibilityInclude,
      });
    }

    try {
      return await this.db.$transaction(
        async (tx) => {
          const lockedRows = await tx.$queryRaw<
            { id: string; category_id: string | null; specialty_id: string | null }[]
          >`
            SELECT "id", "category_id", "specialty_id"
            FROM "professional_profiles"
            WHERE "user_id" = ${userId}::uuid
            FOR UPDATE
          `;

          const locked = lockedRows[0];
          if (!locked) {
            throw new NotFoundError('Professional profile not found');
          }

          const targetCategoryId =
            data.categoryId !== undefined ? data.categoryId : locked.category_id;
          const targetSpecialtyId =
            data.specialtyId !== undefined ? data.specialtyId : locked.specialty_id;

          if (
            targetCategoryId !== locked.category_id ||
            targetSpecialtyId !== locked.specialty_id
          ) {
            const existingServices = await tx.professionalService.findMany({
              where: {
                professionalProfileId: locked.id,
                isActive: true,
              },
              select: {
                id: true,
                name: true,
                categoryId: true,
                specialtyId: true,
                isActive: true,
              },
              orderBy: { createdAt: 'asc' },
            });

            const incompatibleActive = findIncompatibleServicesForClassification(
              existingServices,
              targetCategoryId,
              targetSpecialtyId,
              { onlyActive: true },
            );

            if (incompatibleActive.length > 0) {
              throw buildClassificationChangeServiceConflictError(incompatibleActive);
            }
          }

          const updated = await tx.professionalProfile.update({
            where: { userId },
            data: buildUpdateData(),
            include: professionalProfileEligibilityInclude,
          });

          if (options?.beforeCommitInTx) {
            await options.beforeCommitInTx(tx);
          }

          return updated;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (isSerializationError(err)) {
        throw new ConflictError(
          'Concurrent update detected while updating professional classification',
        );
      }
      throw err;
    }
  }

  async setProfessionalAdminDeactivationById(
    profileId: string,
    isAdminDeactivated: boolean,
  ): Promise<ProfessionalProfileWithRelations> {
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT "id" FROM "professional_profiles" WHERE "id" = ${profileId}::uuid FOR UPDATE
        `;

        const existing = await tx.professionalProfile.findUnique({
          where: { id: profileId },
          select: { id: true, userId: true, isAdminDeactivated: true },
        });

        if (!existing) {
          throw new NotFoundError('Professional profile not found');
        }

        const updated = await tx.professionalProfile.update({
          where: { id: profileId },
          data: { isAdminDeactivated },
          include: professionalProfileEligibilityInclude,
        });

        if (existing.isAdminDeactivated !== isAdminDeactivated) {
          const occurrenceId = randomUUID();
          const eventType = isAdminDeactivated
            ? ('PROFESSIONAL_ACCOUNT_DEACTIVATED' as const)
            : ('PROFESSIONAL_ACCOUNT_REACTIVATED' as const);
          const action = isAdminDeactivated ? ('DEACTIVATED' as const) : ('REACTIVATED' as const);

          await enqueueOutboxEventInTx(tx, {
            eventType,
            aggregateType: 'PROFESSIONAL_PROFILE',
            aggregateId: updated.id,
            recipientUserId: updated.userId,
            category: 'ACCOUNT_MODERATION',
            schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
            idempotencyKey: buildModerationOutboxKey({
              professionalProfileId: updated.id,
              occurrenceId,
              recipientUserId: updated.userId,
              eventType,
            }),
            payload: {
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              professionalProfileId: updated.id,
              occurrenceId,
              action,
            },
          });
        }

        return updated;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 20_000,
      },
    );
  }

  async setProfessionalUserStatusByProfileId(
    profileId: string,
    userId: string,
    status: 'ACTIVE' | 'SUSPENDED',
  ): Promise<ProfessionalProfileWithRelations> {
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT "id" FROM "users" WHERE "id" = ${userId}::uuid FOR UPDATE
        `;

        const existingUser = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, status: true },
        });

        if (!existingUser) {
          throw new NotFoundError('Professional user not found');
        }

        await tx.user.update({
          where: { id: userId },
          data: { status },
        });

        const updated = await tx.professionalProfile.findUnique({
          where: { id: profileId },
          include: professionalProfileEligibilityInclude,
        });

        if (!updated) {
          throw new NotFoundError('Professional profile not found after user status update');
        }

        if (existingUser.status !== status) {
          const occurrenceId = randomUUID();
          const eventType =
            status === 'SUSPENDED'
              ? ('PROFESSIONAL_ACCOUNT_SUSPENDED' as const)
              : ('PROFESSIONAL_ACCOUNT_UNSUSPENDED' as const);
          const action = status === 'SUSPENDED' ? ('SUSPENDED' as const) : ('UNSUSPENDED' as const);

          await enqueueOutboxEventInTx(tx, {
            eventType,
            aggregateType: 'PROFESSIONAL_PROFILE',
            aggregateId: updated.id,
            recipientUserId: updated.userId,
            category: 'ACCOUNT_MODERATION',
            schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
            idempotencyKey: buildModerationOutboxKey({
              professionalProfileId: updated.id,
              occurrenceId,
              recipientUserId: updated.userId,
              eventType,
            }),
            payload: {
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              professionalProfileId: updated.id,
              occurrenceId,
              action,
            },
          });
        }

        return updated;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 20_000,
      },
    );
  }
}

export const profileRepository = new ProfileRepository();
