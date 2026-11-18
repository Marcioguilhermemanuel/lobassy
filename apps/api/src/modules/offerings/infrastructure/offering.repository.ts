import {
  Prisma,
  type DayOfWeek,
  type PrismaClient,
  type ProfessionalAvailabilitySlot,
  type ProfessionalService,
  type ProfessionalServiceZone,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';
import {
  assertServiceCompatibleWithCurrentProfile,
  doTimeIntervalsOverlap,
} from '../domain/offering.types.js';
import { lockProfessionalScheduleInTx } from '../../scheduling/infrastructure/scheduling.repository.js';

export interface CreateServiceData {
  professionalProfileId: string;
  categoryId: string;
  specialtyId: string;
  name: string;
  normalizedName: string;
  description?: string | null | undefined;
  priceAmount: number;
  currency?: string | undefined;
  durationMinutes: number;
  isActive?: boolean | undefined;
}

export interface UpdateServiceData {
  name?: string | undefined;
  normalizedName?: string | undefined;
  description?: string | null | undefined;
  priceAmount?: number | undefined;
  durationMinutes?: number | undefined;
  isActive?: boolean | undefined;
}

export interface CreateZoneData {
  professionalProfileId: string;
  municipality: string;
  zone: string;
  normalizedKey: string;
  isActive?: boolean | undefined;
}

export interface UpdateZoneData {
  municipality?: string | undefined;
  zone?: string | undefined;
  normalizedKey?: string | undefined;
  isActive?: boolean | undefined;
}

export interface CreateAvailabilitySlotData {
  professionalProfileId: string;
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  timezone?: string | undefined;
  isActive?: boolean | undefined;
}

export interface UpdateAvailabilitySlotData {
  dayOfWeek?: DayOfWeek | undefined;
  startTime?: string | undefined;
  endTime?: string | undefined;
  startMinuteOfDay?: number | undefined;
  endMinuteOfDay?: number | undefined;
  isActive?: boolean | undefined;
}

function isUniqueOrSerializationError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2002' || err.code === 'P2034';
  }
  if (err instanceof Error) {
    return err.message.includes('40001') || err.message.includes('could not serialize access');
  }
  return false;
}

export class OfferingRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  // ===========================================================================
  // Professional Services
  // ===========================================================================

  async findServiceById(serviceId: string): Promise<ProfessionalService | null> {
    return this.db.professionalService.findUnique({
      where: { id: serviceId },
    });
  }

  async findServiceByNormalizedName(
    professionalProfileId: string,
    normalizedName: string,
  ): Promise<ProfessionalService | null> {
    return this.db.professionalService.findUnique({
      where: {
        professionalProfileId_normalizedName: {
          professionalProfileId,
          normalizedName,
        },
      },
    });
  }

  async listServicesByProfessionalProfileId(
    professionalProfileId: string,
    options?: { onlyActive?: boolean | undefined },
  ): Promise<ProfessionalService[]> {
    return this.db.professionalService.findMany({
      where: {
        professionalProfileId,
        ...(options?.onlyActive ? { isActive: true } : {}),
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });
  }

  async createService(data: CreateServiceData): Promise<ProfessionalService> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          await lockProfessionalScheduleInTx(tx, data.professionalProfileId);

          const profile = await tx.professionalProfile.findUnique({
            where: { id: data.professionalProfileId },
            select: {
              categoryId: true,
              specialtyId: true,
              category: { select: { isActive: true } },
              specialty: { select: { isActive: true, categoryId: true } },
            },
          });

          if (!profile) {
            throw new NotFoundError('Professional profile not found');
          }

          if (
            profile.categoryId !== data.categoryId ||
            profile.specialtyId !== data.specialtyId ||
            !profile.category?.isActive ||
            !profile.specialty?.isActive ||
            profile.specialty.categoryId !== profile.categoryId
          ) {
            throw new ConflictError(
              'Cannot create service because professional classification is inactive or changed concurrently',
              [
                {
                  field: 'classification',
                  message:
                    'Service classification must match an active professional profile category and specialty',
                },
              ],
              'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
            );
          }

          return tx.professionalService.create({
            data: {
              professionalProfileId: data.professionalProfileId,
              categoryId: data.categoryId,
              specialtyId: data.specialtyId,
              name: data.name.trim(),
              normalizedName: data.normalizedName,
              description: data.description ? data.description.trim() : null,
              priceAmount: data.priceAmount,
              currency: data.currency ?? 'AOA',
              durationMinutes: data.durationMinutes,
              isActive: data.isActive ?? true,
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (err instanceof ConflictError || err instanceof NotFoundError) {
        throw err;
      }
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError('A service with this name already exists for this professional');
      }
      throw err;
    }
  }

  async updateService(serviceId: string, data: UpdateServiceData): Promise<ProfessionalService> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          const existing = await tx.professionalService.findUnique({
            where: { id: serviceId },
          });

          if (!existing) {
            throw new NotFoundError('Professional service not found');
          }

          await lockProfessionalScheduleInTx(tx, existing.professionalProfileId);

          const isDeactivateOnly =
            data.isActive === false &&
            data.name === undefined &&
            data.normalizedName === undefined &&
            data.description === undefined &&
            data.priceAmount === undefined &&
            data.durationMinutes === undefined;

          const profile = await tx.professionalProfile.findUnique({
            where: { id: existing.professionalProfileId },
            select: {
              categoryId: true,
              specialtyId: true,
              category: { select: { isActive: true } },
              specialty: { select: { isActive: true, categoryId: true } },
            },
          });

          if (!profile) {
            throw new NotFoundError('Professional profile not found');
          }

          assertServiceCompatibleWithCurrentProfile({
            service: existing,
            profile,
            targetIsActive: data.isActive,
            isDeactivateOnly,
          });

          return tx.professionalService.update({
            where: { id: serviceId },
            data: {
              ...(data.name !== undefined ? { name: data.name.trim() } : {}),
              ...(data.normalizedName !== undefined ? { normalizedName: data.normalizedName } : {}),
              ...(data.description !== undefined
                ? { description: data.description ? data.description.trim() : null }
                : {}),
              ...(data.priceAmount !== undefined ? { priceAmount: data.priceAmount } : {}),
              ...(data.durationMinutes !== undefined
                ? { durationMinutes: data.durationMinutes }
                : {}),
              ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (err instanceof ConflictError || err instanceof NotFoundError) {
        throw err;
      }
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError(
          'Another service with this name already exists for this professional',
        );
      }
      throw err;
    }
  }

  // ===========================================================================
  // Professional Service Zones
  // ===========================================================================

  async findZoneById(zoneId: string): Promise<ProfessionalServiceZone | null> {
    return this.db.professionalServiceZone.findUnique({
      where: { id: zoneId },
    });
  }

  async findZoneByNormalizedKey(
    professionalProfileId: string,
    normalizedKey: string,
  ): Promise<ProfessionalServiceZone | null> {
    return this.db.professionalServiceZone.findUnique({
      where: {
        professionalProfileId_normalizedKey: {
          professionalProfileId,
          normalizedKey,
        },
      },
    });
  }

  async listZonesByProfessionalProfileId(
    professionalProfileId: string,
    options?: { onlyActive?: boolean | undefined },
  ): Promise<ProfessionalServiceZone[]> {
    return this.db.professionalServiceZone.findMany({
      where: {
        professionalProfileId,
        ...(options?.onlyActive ? { isActive: true } : {}),
      },
      orderBy: [{ isActive: 'desc' }, { municipality: 'asc' }, { zone: 'asc' }],
    });
  }

  async createZone(data: CreateZoneData): Promise<ProfessionalServiceZone> {
    try {
      return await this.db.professionalServiceZone.create({
        data: {
          professionalProfileId: data.professionalProfileId,
          municipality: data.municipality.trim(),
          zone: data.zone.trim(),
          normalizedKey: data.normalizedKey,
          isActive: data.isActive ?? true,
        },
      });
    } catch (err: unknown) {
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError('This service zone is already configured for this professional');
      }
      throw err;
    }
  }

  async updateZone(zoneId: string, data: UpdateZoneData): Promise<ProfessionalServiceZone> {
    try {
      return await this.db.professionalServiceZone.update({
        where: { id: zoneId },
        data: {
          ...(data.municipality !== undefined ? { municipality: data.municipality.trim() } : {}),
          ...(data.zone !== undefined ? { zone: data.zone.trim() } : {}),
          ...(data.normalizedKey !== undefined ? { normalizedKey: data.normalizedKey } : {}),
          ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
        },
      });
    } catch (err: unknown) {
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError(
          'Another service zone with this municipality and zone already exists',
        );
      }
      throw err;
    }
  }

  // ===========================================================================
  // Professional Weekly Availability Slots
  // ===========================================================================

  async findAvailabilitySlotById(slotId: string): Promise<ProfessionalAvailabilitySlot | null> {
    return this.db.professionalAvailabilitySlot.findUnique({
      where: { id: slotId },
    });
  }

  async listAvailabilitySlotsByProfileId(
    professionalProfileId: string,
    options?: { dayOfWeek?: DayOfWeek | undefined; onlyActive?: boolean | undefined },
  ): Promise<ProfessionalAvailabilitySlot[]> {
    return this.db.professionalAvailabilitySlot.findMany({
      where: {
        professionalProfileId,
        ...(options?.dayOfWeek ? { dayOfWeek: options.dayOfWeek } : {}),
        ...(options?.onlyActive ? { isActive: true } : {}),
      },
      orderBy: [{ startMinuteOfDay: 'asc' }],
    });
  }

  async createAvailabilitySlotAtomic(
    data: CreateAvailabilitySlotData,
  ): Promise<ProfessionalAvailabilitySlot> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          // Canonical schedule lock on ProfessionalProfile to serialize with accept/block operations
          await lockProfessionalScheduleInTx(tx, data.professionalProfileId);

          const existingDaySlots = await tx.professionalAvailabilitySlot.findMany({
            where: {
              professionalProfileId: data.professionalProfileId,
              dayOfWeek: data.dayOfWeek,
            },
          });

          // Check for exact duplicate
          const exactDuplicate = existingDaySlots.find(
            (s) =>
              s.startMinuteOfDay === data.startMinuteOfDay &&
              s.endMinuteOfDay === data.endMinuteOfDay,
          );
          if (exactDuplicate) {
            throw new ConflictError(
              `An availability interval ${data.startTime}-${data.endTime} on ${data.dayOfWeek} already exists`,
            );
          }

          // Check for overlap with any active interval on the same day
          const willBeActive = data.isActive ?? true;
          if (willBeActive) {
            const overlapping = existingDaySlots.find(
              (s) =>
                s.isActive &&
                doTimeIntervalsOverlap(
                  data.startMinuteOfDay,
                  data.endMinuteOfDay,
                  s.startMinuteOfDay,
                  s.endMinuteOfDay,
                ),
            );
            if (overlapping) {
              throw new ConflictError(
                `Availability interval ${data.startTime}-${data.endTime} overlaps with existing active interval ${overlapping.startTime}-${overlapping.endTime} on ${data.dayOfWeek}`,
              );
            }
          }

          return tx.professionalAvailabilitySlot.create({
            data: {
              professionalProfileId: data.professionalProfileId,
              dayOfWeek: data.dayOfWeek,
              startTime: data.startTime,
              endTime: data.endTime,
              startMinuteOfDay: data.startMinuteOfDay,
              endMinuteOfDay: data.endMinuteOfDay,
              timezone: data.timezone ?? 'Africa/Luanda',
              isActive: willBeActive,
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (err instanceof ConflictError) {
        throw err;
      }
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError(
          `An availability interval ${data.startTime}-${data.endTime} on ${data.dayOfWeek} already exists`,
        );
      }
      throw err;
    }
  }

  async updateAvailabilitySlotAtomic(
    slotId: string,
    professionalProfileId: string,
    data: UpdateAvailabilitySlotData,
  ): Promise<ProfessionalAvailabilitySlot> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          // Canonical schedule lock on ProfessionalProfile to serialize with accept/block operations
          await lockProfessionalScheduleInTx(tx, professionalProfileId);

          const existing = await tx.professionalAvailabilitySlot.findUnique({
            where: { id: slotId },
          });

          if (!existing) {
            throw new NotFoundError('Availability slot not found');
          }

          if (existing.professionalProfileId !== professionalProfileId) {
            throw new ForbiddenError(
              'Access denied: cannot modify another professional availability slot',
            );
          }

          const targetDay = data.dayOfWeek ?? existing.dayOfWeek;
          const targetStartTime = data.startTime ?? existing.startTime;
          const targetEndTime = data.endTime ?? existing.endTime;
          const targetStartMin = data.startMinuteOfDay ?? existing.startMinuteOfDay;
          const targetEndMin = data.endMinuteOfDay ?? existing.endMinuteOfDay;
          const targetIsActive = data.isActive ?? existing.isActive;

          const otherDaySlots = await tx.professionalAvailabilitySlot.findMany({
            where: {
              professionalProfileId,
              dayOfWeek: targetDay,
              id: { not: slotId },
            },
          });

          const exactDuplicate = otherDaySlots.find(
            (s) => s.startMinuteOfDay === targetStartMin && s.endMinuteOfDay === targetEndMin,
          );
          if (exactDuplicate) {
            throw new ConflictError(
              `Another availability interval ${targetStartTime}-${targetEndTime} already exists on ${targetDay}`,
            );
          }

          if (targetIsActive) {
            const overlapping = otherDaySlots.find(
              (s) =>
                s.isActive &&
                doTimeIntervalsOverlap(
                  targetStartMin,
                  targetEndMin,
                  s.startMinuteOfDay,
                  s.endMinuteOfDay,
                ),
            );
            if (overlapping) {
              throw new ConflictError(
                `Updated interval ${targetStartTime}-${targetEndTime} overlaps with existing active interval ${overlapping.startTime}-${overlapping.endTime} on ${targetDay}`,
              );
            }
          }

          // Existing confirmed appointments are NOT modified or invalidated by weekly schedule updates
          return tx.professionalAvailabilitySlot.update({
            where: { id: slotId },
            data: {
              dayOfWeek: targetDay,
              startTime: targetStartTime,
              endTime: targetEndTime,
              startMinuteOfDay: targetStartMin,
              endMinuteOfDay: targetEndMin,
              isActive: targetIsActive,
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (
        err instanceof ConflictError ||
        err instanceof NotFoundError ||
        err instanceof ForbiddenError
      ) {
        throw err;
      }
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError('Duplicate availability interval for this day of week');
      }
      throw err;
    }
  }

  async replaceWeeklyAvailabilityAtomic(
    professionalProfileId: string,
    slots: CreateAvailabilitySlotData[],
  ): Promise<ProfessionalAvailabilitySlot[]> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          // 1. Canonical schedule lock on ProfessionalProfile before modifying recurring availability
          await lockProfessionalScheduleInTx(tx, professionalProfileId);

          // 2. Deactivate all currently active slots for this professional (existing appointments remain untouched)
          await tx.professionalAvailabilitySlot.updateMany({
            where: {
              professionalProfileId,
              isActive: true,
            },
            data: {
              isActive: false,
            },
          });

          // 3. Upsert each requested slot in the new schedule
          for (const slot of slots) {
            await tx.professionalAvailabilitySlot.upsert({
              where: {
                professionalProfileId_dayOfWeek_startMinuteOfDay_endMinuteOfDay: {
                  professionalProfileId,
                  dayOfWeek: slot.dayOfWeek,
                  startMinuteOfDay: slot.startMinuteOfDay,
                  endMinuteOfDay: slot.endMinuteOfDay,
                },
              },
              update: {
                startTime: slot.startTime,
                endTime: slot.endTime,
                timezone: slot.timezone ?? 'Africa/Luanda',
                isActive: slot.isActive ?? true,
              },
              create: {
                professionalProfileId,
                dayOfWeek: slot.dayOfWeek,
                startTime: slot.startTime,
                endTime: slot.endTime,
                startMinuteOfDay: slot.startMinuteOfDay,
                endMinuteOfDay: slot.endMinuteOfDay,
                timezone: slot.timezone ?? 'Africa/Luanda',
                isActive: slot.isActive ?? true,
              },
            });
          }

          return tx.professionalAvailabilitySlot.findMany({
            where: { professionalProfileId },
            orderBy: [{ startMinuteOfDay: 'asc' }],
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 15_000,
          timeout: 25_000,
        },
      );
    } catch (err: unknown) {
      if (isUniqueOrSerializationError(err)) {
        throw new ConflictError(
          'Concurrent schedule modification detected while replacing availability',
        );
      }
      throw err;
    }
  }
}

export const offeringRepository = new OfferingRepository();
