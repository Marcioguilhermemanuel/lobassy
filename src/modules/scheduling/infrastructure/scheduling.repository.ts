import {
  Prisma,
  type AppointmentStatus,
  type CalendarBlockType,
  type PrismaClient,
  type ProfessionalCalendarBlock,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';
import { DEFAULT_TIMEZONE } from '../../offerings/domain/offering.types.js';
import type { AppointmentWithRelations, TimeInterval } from '../domain/scheduling.types.js';

export interface ListAppointmentsFilter {
  status?: AppointmentStatus | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  page: number;
  limit: number;
}

export interface PaginatedAppointmentsResult {
  items: AppointmentWithRelations[];
  total: number;
}

export interface ListCalendarBlocksFilter {
  from?: Date | undefined;
  to?: Date | undefined;
  onlyActive?: boolean | undefined;
  page: number;
  limit: number;
}

export interface PaginatedCalendarBlocksResult {
  items: ProfessionalCalendarBlock[];
  total: number;
}

export interface CreateCalendarBlockData {
  professionalProfileId: string;
  professionalUserId: string;
  startAt: Date;
  endAt: Date;
  timezone?: string | undefined;
  type: CalendarBlockType;
  reason?: string | null | undefined;
  now: Date;
}

const appointmentInclude = {
  serviceRequest: {
    include: {
      service: true,
    },
  },
  patientProfile: {
    include: {
      user: true,
    },
  },
  professionalProfile: {
    include: {
      user: true,
      category: true,
      specialty: true,
    },
  },
};

export function isSchedulingConflictError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002' || err.code === 'P2034' || err.code === 'P2004') {
      return true;
    }
    const metaCode = (err.meta as { code?: unknown } | undefined)?.code;
    if (metaCode === '23P01' || metaCode === '40001') {
      return true;
    }
  }
  if (err instanceof Error) {
    return (
      err.message.includes('23P01') ||
      err.message.includes('40001') ||
      err.message.includes('exclusion constraint') ||
      err.message.includes('appointments_no_overlapping_active_slot') ||
      err.message.includes('could not serialize access')
    );
  }
  return false;
}

/**
 * Acquires an exclusive row lock on the target ProfessionalProfile inside an active transaction.
 * Strict lock acquisition order prevents cross-table write skew and deadlocks between
 * appointment reservations, cancellations, calendar blocks, and weekly availability changes.
 */
export async function lockProfessionalScheduleInTx(
  tx: Prisma.TransactionClient,
  professionalProfileId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT "id"
    FROM "professional_profiles"
    WHERE "id" = ${professionalProfileId}::uuid
    FOR UPDATE
  `;
}

export class SchedulingRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async findAppointmentByIdWithRelations(id: string): Promise<AppointmentWithRelations | null> {
    return this.db.appointment.findUnique({
      where: { id },
      include: appointmentInclude,
    });
  }

  async findAppointmentByServiceRequestId(
    serviceRequestId: string,
  ): Promise<AppointmentWithRelations | null> {
    return this.db.appointment.findUnique({
      where: { serviceRequestId },
      include: appointmentInclude,
    });
  }

  async findOverlappingActiveAppointment(params: {
    professionalProfileId: string;
    startAt: Date;
    endAt: Date;
    excludeAppointmentId?: string | undefined;
  }): Promise<{ id: string } | null> {
    return this.db.appointment.findFirst({
      where: {
        professionalProfileId: params.professionalProfileId,
        status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
        startAt: { lt: params.endAt },
        endAt: { gt: params.startAt },
        ...(params.excludeAppointmentId ? { id: { not: params.excludeAppointmentId } } : {}),
      },
      select: { id: true },
    });
  }

  async findOverlappingActiveCalendarBlock(params: {
    professionalProfileId: string;
    startAt: Date;
    endAt: Date;
  }): Promise<{ id: string } | null> {
    return this.db.professionalCalendarBlock.findFirst({
      where: {
        professionalProfileId: params.professionalProfileId,
        isActive: true,
        startAt: { lt: params.endAt },
        endAt: { gt: params.startAt },
      },
      select: { id: true },
    });
  }

  /**
   * Read-only intersection query for active appointments (SCHEDULED / IN_PROGRESS)
   * overlapping [startAt, endAt), projecting only interval bounds without PII.
   */
  async findActiveAppointmentsInRange(params: {
    professionalProfileId: string;
    startAt: Date;
    endAt: Date;
  }): Promise<TimeInterval[]> {
    return this.db.appointment.findMany({
      where: {
        professionalProfileId: params.professionalProfileId,
        status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
        startAt: { lt: params.endAt },
        endAt: { gt: params.startAt },
      },
      select: {
        startAt: true,
        endAt: true,
      },
      orderBy: [{ startAt: 'asc' }, { endAt: 'asc' }],
    });
  }

  /**
   * Read-only intersection query for active calendar blocks overlapping [startAt, endAt),
   * including multi-day blocks started before startAt, projecting only interval bounds.
   */
  async findActiveCalendarBlocksInRange(params: {
    professionalProfileId: string;
    startAt: Date;
    endAt: Date;
  }): Promise<TimeInterval[]> {
    return this.db.professionalCalendarBlock.findMany({
      where: {
        professionalProfileId: params.professionalProfileId,
        isActive: true,
        startAt: { lt: params.endAt },
        endAt: { gt: params.startAt },
      },
      select: {
        startAt: true,
        endAt: true,
      },
      orderBy: [{ startAt: 'asc' }, { endAt: 'asc' }],
    });
  }

  async listAppointmentsByProfessionalProfile(
    professionalProfileId: string,
    filter: ListAppointmentsFilter,
  ): Promise<PaginatedAppointmentsResult> {
    const where: Prisma.AppointmentWhereInput = {
      professionalProfileId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.from ? { endAt: { gt: filter.from } } : {}),
      ...(filter.to ? { startAt: { lt: filter.to } } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.appointment.count({ where }),
      this.db.appointment.findMany({
        where,
        include: appointmentInclude,
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }

  async listAppointmentsByPatientProfile(
    patientProfileId: string,
    filter: ListAppointmentsFilter,
  ): Promise<PaginatedAppointmentsResult> {
    const where: Prisma.AppointmentWhereInput = {
      patientProfileId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.from ? { endAt: { gt: filter.from } } : {}),
      ...(filter.to ? { startAt: { lt: filter.to } } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.appointment.count({ where }),
      this.db.appointment.findMany({
        where,
        include: appointmentInclude,
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }

  async findCalendarBlockById(blockId: string): Promise<ProfessionalCalendarBlock | null> {
    return this.db.professionalCalendarBlock.findUnique({
      where: { id: blockId },
    });
  }

  async listCalendarBlocksByProfessionalProfile(
    professionalProfileId: string,
    filter: ListCalendarBlocksFilter,
  ): Promise<PaginatedCalendarBlocksResult> {
    const where: Prisma.ProfessionalCalendarBlockWhereInput = {
      professionalProfileId,
      ...(filter.onlyActive ? { isActive: true } : {}),
      ...(filter.from ? { endAt: { gt: filter.from } } : {}),
      ...(filter.to ? { startAt: { lt: filter.to } } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.professionalCalendarBlock.count({ where }),
      this.db.professionalCalendarBlock.findMany({
        where,
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }

  /**
   * Atomically creates a calendar block for a professional.
   * Uses strict professional lock ordering inside Serializable isolation:
   * - Rejects creation if the block overlaps any active appointment (SCHEDULED or IN_PROGRESS).
   * - Intentionally allows overlapping calendar blocks (e.g., manual block inside a vacation period).
   */
  async createCalendarBlockAtomic(
    data: CreateCalendarBlockData,
  ): Promise<ProfessionalCalendarBlock> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          // 1. Canonical schedule lock on ProfessionalProfile
          await lockProfessionalScheduleInTx(tx, data.professionalProfileId);

          // 2. Verify no active appointment overlaps [startAt, endAt)
          const conflictingAppointment = await tx.appointment.findFirst({
            where: {
              professionalProfileId: data.professionalProfileId,
              status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
              startAt: { lt: data.endAt },
              endAt: { gt: data.startAt },
            },
            select: { id: true },
          });

          if (conflictingAppointment) {
            throw new ConflictError(
              'Cannot create a calendar block over an existing active appointment',
              [
                {
                  field: 'startAt',
                  message: 'This interval overlaps an active scheduled or in-progress appointment',
                },
              ],
              'APPOINTMENT_CONFLICT',
            );
          }

          // 3. Persist calendar block (overlapping blocks with other blocks are permitted)
          return tx.professionalCalendarBlock.create({
            data: {
              professionalProfileId: data.professionalProfileId,
              professionalUserId: data.professionalUserId,
              startAt: data.startAt,
              endAt: data.endAt,
              timezone: data.timezone ?? DEFAULT_TIMEZONE,
              type: data.type,
              reason: data.reason ?? null,
              isActive: true,
              createdAt: data.now,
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
      if (isSchedulingConflictError(err)) {
        throw new ConflictError(
          'Concurrent schedule modification detected while creating calendar block',
          [],
          'APPOINTMENT_CONFLICT',
        );
      }
      throw err;
    }
  }

  /**
   * Atomically deactivates a future calendar block without deleting historical records.
   */
  async deactivateCalendarBlockAtomic(params: {
    blockId: string;
    professionalProfileId: string;
    now: Date;
  }): Promise<ProfessionalCalendarBlock> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          // 1. Canonical schedule lock on ProfessionalProfile
          await lockProfessionalScheduleInTx(tx, params.professionalProfileId);

          // 2. Load block and verify ownership and state
          const block = await tx.professionalCalendarBlock.findUnique({
            where: { id: params.blockId },
          });

          if (!block) {
            throw new NotFoundError('Calendar block not found');
          }

          if (block.professionalProfileId !== params.professionalProfileId) {
            throw new ForbiddenError(
              'Access denied: cannot deactivate another professional calendar block',
            );
          }

          if (!block.isActive) {
            throw new ConflictError('Calendar block is already deactivated');
          }

          if (block.endAt.getTime() <= params.now.getTime()) {
            throw new ConflictError(
              'Past calendar blocks are preserved as history and cannot be deactivated',
            );
          }

          const updated = await tx.professionalCalendarBlock.updateMany({
            where: {
              id: params.blockId,
              professionalProfileId: params.professionalProfileId,
              isActive: true,
            },
            data: {
              isActive: false,
              cancelledAt: params.now,
              updatedAt: params.now,
            },
          });

          if (updated.count === 0) {
            throw new ConflictError('Calendar block was concurrently modified');
          }

          const reloaded = await tx.professionalCalendarBlock.findUnique({
            where: { id: params.blockId },
          });
          if (!reloaded) {
            throw new NotFoundError('Calendar block not found after deactivation');
          }
          return reloaded;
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
      if (isSchedulingConflictError(err)) {
        throw new ConflictError('Concurrent calendar block update detected');
      }
      throw err;
    }
  }
}

export const schedulingRepository = new SchedulingRepository();
