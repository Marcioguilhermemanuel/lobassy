import {
  Prisma,
  type PrismaClient,
  type ServiceRequest,
  type ServiceRequestActorType,
  type ServiceRequestEventType,
  type ServiceRequestStatus,
  type UserRole,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { env } from '../../../config/env.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';
import { DEFAULT_TIMEZONE } from '../../offerings/domain/offering.types.js';
import {
  computeAppointmentEndAt,
  validateIntervalAgainstWeeklyAvailability,
} from '../../scheduling/domain/scheduling.types.js';
import {
  isSchedulingConflictError,
  lockProfessionalScheduleInTx,
} from '../../scheduling/infrastructure/scheduling.repository.js';
import {
  buildServiceRequestOutboxKey,
  CURRENT_OUTBOX_SCHEMA_VERSION,
} from '../../notifications/domain/notification.types.js';
import { enqueueOutboxEventInTx } from '../../notifications/infrastructure/outbox.repository.js';
import type { ServiceRequestWithRelations } from '../domain/service-request.types.js';

export interface CreateServiceRequestPersistenceData {
  patientProfileId: string;
  patientUserId: string;
  professionalProfileId: string;
  professionalUserId: string;
  serviceId: string;
  serviceName: string;
  serviceDescription: string | null;
  servicePriceAmount: number;
  serviceCurrency: string;
  serviceDurationMinutes: number;
  categoryId: string;
  specialtyId: string;
  municipality: string;
  zone: string;
  normalizedZoneKey: string;
  addressReference?: string | null | undefined;
  preferredDate?: Date | null | undefined;
  patientNotes?: string | null | undefined;
  idempotencyKey?: string | null | undefined;
  now: Date;
  expiresAt: Date;
}

export interface TransitionServiceRequestPersistenceData {
  requestId: string;
  professionalProfileId?: string | undefined;
  expectedCurrentStatus: ServiceRequestStatus;
  expectedVersion: number;
  newStatus: ServiceRequestStatus;
  eventType: ServiceRequestEventType;
  actorUserId: string | null;
  actorType: ServiceRequestActorType;
  cancelledByRole?: UserRole | null | undefined;
  reason?: string | null | undefined;
  metadata?: Record<string, unknown> | null | undefined;
  now: Date;
}

export interface AcceptServiceRequestAndReserveAppointmentData {
  requestId: string;
  professionalProfileId: string;
  actorUserId: string;
  expectedVersion: number;
  reason?: string | null | undefined;
  now: Date;
}

export interface ListServiceRequestsFilter {
  status?: ServiceRequestStatus | undefined;
  fromDate?: Date | undefined;
  toDate?: Date | undefined;
  page: number;
  limit: number;
}

export interface ListAdminServiceRequestsFilter extends ListServiceRequestsFilter {
  patientProfileId?: string | undefined;
  professionalProfileId?: string | undefined;
}

export interface PaginatedServiceRequestsResult {
  items: ServiceRequestWithRelations[];
  total: number;
}

export interface ExpireOverdueBatchResult {
  acquiredCount: number;
  expiredCount: number;
  outboxEventsCreatedCount: number;
}

export interface ExpireOverdueRequestsParams {
  now?: Date | undefined;
  requestId?: string | undefined;
  patientProfileId?: string | undefined;
  professionalProfileId?: string | undefined;
  batchSize?: number | undefined;
  maxRequests?: number | undefined;
  shouldContinue?: (() => boolean) | undefined;
  onBatch?: ((batch: ExpireOverdueBatchResult) => void) | undefined;
}

interface RawOverdueCandidateRow {
  id: string;
  version: number;
}

interface RawExpiredReturningRow {
  id: string;
  version: number;
  patient_user_id: string;
  professional_user_id: string;
  service_name: string;
}

const serviceRequestInclude = {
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
      serviceZones: true,
    },
  },
  service: true,
  appointment: true,
  events: {
    orderBy: {
      createdAt: 'asc' as const,
    },
  },
};

function isSerializationOrUniqueConflict(err: unknown): boolean {
  return isSchedulingConflictError(err);
}

/**
 * Verifies inside a transaction that [startAt, endAt) falls inside an active weekly
 * availability slot (Africa/Luanda) and does not overlap any active calendar block or
 * active appointment for the professional.
 */
async function assertScheduleIntervalAvailableInTx(
  tx: Prisma.TransactionClient,
  params: {
    professionalProfileId: string;
    professionalUserId: string;
    startAt: Date;
    endAt: Date;
  },
): Promise<void> {
  const activeSlots = await tx.professionalAvailabilitySlot.findMany({
    where: {
      professionalProfileId: params.professionalProfileId,
      isActive: true,
    },
  });

  validateIntervalAgainstWeeklyAvailability({
    startAt: params.startAt,
    endAt: params.endAt,
    slots: activeSlots,
  });

  const overlappingBlock = await tx.professionalCalendarBlock.findFirst({
    where: {
      professionalProfileId: params.professionalProfileId,
      isActive: true,
      startAt: { lt: params.endAt },
      endAt: { gt: params.startAt },
    },
    select: { id: true },
  });

  if (overlappingBlock) {
    throw new ConflictError(
      'Requested attendance interval conflicts with a professional calendar block',
      [
        {
          field: 'preferredDate',
          message: 'Professional calendar is blocked for the requested interval',
        },
      ],
      'CALENDAR_BLOCK_CONFLICT',
    );
  }

  const overlappingAppointment = await tx.appointment.findFirst({
    where: {
      professionalUserId: params.professionalUserId,
      status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
      startAt: { lt: params.endAt },
      endAt: { gt: params.startAt },
    },
    select: { id: true },
  });

  if (overlappingAppointment) {
    throw new ConflictError(
      'Requested attendance interval overlaps with an existing active appointment',
      [
        {
          field: 'preferredDate',
          message: 'Professional already has a conflicting appointment in this interval',
        },
      ],
      'APPOINTMENT_CONFLICT',
    );
  }
}

export class ServiceRequestRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async findByIdWithRelations(id: string): Promise<ServiceRequestWithRelations | null> {
    return this.db.serviceRequest.findUnique({
      where: { id },
      include: serviceRequestInclude,
    });
  }

  async findByIdempotencyKey(
    patientUserId: string,
    idempotencyKey: string,
  ): Promise<ServiceRequestWithRelations | null> {
    return this.db.serviceRequest.findUnique({
      where: {
        patientUserId_idempotencyKey: {
          patientUserId,
          idempotencyKey,
        },
      },
      include: serviceRequestInclude,
    });
  }

  async findActivePendingDuplicate(params: {
    patientProfileId: string;
    professionalProfileId: string;
    serviceId: string;
    now: Date;
  }): Promise<ServiceRequest | null> {
    return this.db.serviceRequest.findFirst({
      where: {
        patientProfileId: params.patientProfileId,
        professionalProfileId: params.professionalProfileId,
        serviceId: params.serviceId,
        status: 'PENDING',
        expiresAt: {
          gt: params.now,
        },
      },
    });
  }

  /**
   * Atomically creates a ServiceRequest and its initial CREATED ServiceRequestEvent.
   * Re-verifies professional eligibility and active service state inside the transaction,
   * enforces idempotencyKey uniqueness, and blocks duplicate active PENDING requests.
   */
  async createServiceRequestAtomic(
    data: CreateServiceRequestPersistenceData,
  ): Promise<{ request: ServiceRequestWithRelations; idempotentReplay: boolean }> {
    if (data.idempotencyKey) {
      const existingByKey = await this.findByIdempotencyKey(
        data.patientUserId,
        data.idempotencyKey,
      );
      if (existingByKey) {
        return { request: existingByKey, idempotentReplay: true };
      }
    }

    try {
      const createdId = await this.db.$transaction(
        async (tx) => {
          // 1. Re-verify professional eligibility inside transaction to prevent TOCTOU races
          const prof = await tx.professionalProfile.findUnique({
            where: { id: data.professionalProfileId },
            include: {
              user: true,
              category: true,
              specialty: true,
            },
          });

          if (!prof) {
            throw new NotFoundError('Professional profile not found');
          }

          if (prof.user.status !== 'ACTIVE') {
            throw new ConflictError('Professional is suspended and cannot receive new requests');
          }

          if (prof.isAdminDeactivated) {
            throw new ConflictError(
              'Professional is administratively deactivated and cannot receive new requests',
            );
          }

          if (!prof.isActive) {
            throw new ConflictError(
              'Professional is currently inactive and cannot receive new requests',
            );
          }

          if (
            prof.verificationStatus !== 'APPROVED' ||
            !prof.category?.isActive ||
            !prof.specialty?.isActive
          ) {
            throw new ConflictError(
              'Professional is not publicly eligible to receive service requests',
            );
          }

          // 2. Re-verify service belongs to professional and is active
          const service = await tx.professionalService.findUnique({
            where: { id: data.serviceId },
          });

          if (
            service?.isActive !== true ||
            service.professionalProfileId !== data.professionalProfileId
          ) {
            throw new ConflictError('Selected service is no longer active or available');
          }

          // 3. Verify schedule feasibility inside the transaction (preferredDate + weekly availability + no conflicts)
          if (!data.preferredDate) {
            throw new ConflictError(
              'Service request requires a valid preferredDate',
              [
                {
                  field: 'preferredDate',
                  message: 'preferredDate is required to schedule a service request',
                },
              ],
              'SERVICE_REQUEST_MISSING_SCHEDULE_DATE',
            );
          }

          const requestedEndAt = computeAppointmentEndAt(
            data.preferredDate,
            data.serviceDurationMinutes,
          );
          await assertScheduleIntervalAvailableInTx(tx, {
            professionalProfileId: data.professionalProfileId,
            professionalUserId: data.professionalUserId,
            startAt: data.preferredDate,
            endAt: requestedEndAt,
          });

          // 4. Check for duplicate active PENDING request for the same (patient, professional, service)
          const activeDuplicate = await tx.serviceRequest.findFirst({
            where: {
              patientProfileId: data.patientProfileId,
              professionalProfileId: data.professionalProfileId,
              serviceId: data.serviceId,
              status: 'PENDING',
              expiresAt: {
                gt: data.now,
              },
            },
            select: { id: true },
          });

          if (activeDuplicate) {
            throw new ConflictError(
              'An active pending service request already exists for this professional and service',
            );
          }

          // 5. Create the ServiceRequest with immutable service snapshot
          const created = await tx.serviceRequest.create({
            data: {
              patientProfileId: data.patientProfileId,
              patientUserId: data.patientUserId,
              professionalProfileId: data.professionalProfileId,
              professionalUserId: data.professionalUserId,
              serviceId: data.serviceId,
              serviceName: data.serviceName,
              serviceDescription: data.serviceDescription,
              servicePriceAmount: data.servicePriceAmount,
              serviceCurrency: data.serviceCurrency,
              serviceDurationMinutes: data.serviceDurationMinutes,
              categoryId: data.categoryId,
              specialtyId: data.specialtyId,
              municipality: data.municipality,
              zone: data.zone,
              normalizedZoneKey: data.normalizedZoneKey,
              addressReference: data.addressReference ?? null,
              preferredDate: data.preferredDate ?? null,
              patientNotes: data.patientNotes ?? null,
              status: 'PENDING',
              version: 1,
              idempotencyKey: data.idempotencyKey ?? null,
              expiresAt: data.expiresAt,
              createdAt: data.now,
            },
          });

          // 5. Append initial CREATED event in the same transaction
          const createdEvent = await tx.serviceRequestEvent.create({
            data: {
              serviceRequestId: created.id,
              previousStatus: null,
              newStatus: 'PENDING',
              eventType: 'CREATED',
              actorUserId: data.patientUserId,
              actorType: 'PATIENT',
              reason: null,
              metadata: {
                serviceId: data.serviceId,
                serviceName: data.serviceName,
                servicePriceAmount: data.servicePriceAmount,
                serviceCurrency: data.serviceCurrency,
                serviceDurationMinutes: data.serviceDurationMinutes,
                municipality: data.municipality,
                zone: data.zone,
                expiresAt: data.expiresAt.toISOString(),
              },
              createdAt: data.now,
            },
          });

          // 6. Enqueue Transactional Outbox event for the target professional
          if (data.patientUserId !== data.professionalUserId) {
            await enqueueOutboxEventInTx(tx, {
              eventType: 'SERVICE_REQUEST_CREATED',
              aggregateType: 'SERVICE_REQUEST',
              aggregateId: created.id,
              recipientUserId: data.professionalUserId,
              category: 'BOOKING_CRITICAL',
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              idempotencyKey: buildServiceRequestOutboxKey({
                serviceRequestId: created.id,
                serviceRequestEventId: createdEvent.id,
                version: 1,
                recipientUserId: data.professionalUserId,
                eventType: 'SERVICE_REQUEST_CREATED',
              }),
              payload: {
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                serviceRequestId: created.id,
                serviceRequestEventId: createdEvent.id,
                serviceName: data.serviceName,
                municipality: data.municipality,
                zone: data.zone,
                preferredDate: data.preferredDate.toISOString(),
              },
              now: data.now,
            });
          }

          return created.id;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const full = await this.findByIdWithRelations(createdId);
      if (!full) {
        throw new NotFoundError('Service request not found after creation');
      }

      return { request: full, idempotentReplay: false };
    } catch (err: unknown) {
      if (data.idempotencyKey && isSerializationOrUniqueConflict(err)) {
        const existingByKey = await this.findByIdempotencyKey(
          data.patientUserId,
          data.idempotencyKey,
        );
        if (existingByKey) {
          return { request: existingByKey, idempotentReplay: true };
        }
      }
      if (
        err instanceof ConflictError ||
        err instanceof NotFoundError ||
        err instanceof ForbiddenError
      ) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError('Concurrent service request creation conflict detected');
      }
      throw err;
    }
  }

  /**
   * Atomically transitions a ServiceRequest from PENDING to ACCEPTED and creates the
   * 1:1 reserved Appointment inside a single Serializable transaction.
   *
   * Strict lock & validation order:
   * 1. Acquire exclusive lock on ProfessionalProfile (prevents races with blocks/availability/other accepts)
   * 2. Re-verify request ownership, PENDING status, non-expiration, preferredDate presence, and professional status
   * 3. Compute [startAt, endAt) from preferredDate + immutable snapshot serviceDurationMinutes
   * 4. Validate against active weekly availability (Africa/Luanda)
   * 5. Verify no overlapping active calendar blocks or active appointments
   * 6. Execute Compare-And-Swap on service_requests (id, status, version, expiresAt)
   * 7. Insert Appointment (protected additionally by PostgreSQL EXCLUDE USING GIST + composite FKs)
   * 8. Insert append-only ACCEPTED event
   */
  async acceptServiceRequestAndReserveAppointmentAtomic(
    data: AcceptServiceRequestAndReserveAppointmentData,
  ): Promise<ServiceRequestWithRelations> {
    try {
      await this.db.$transaction(
        async (tx) => {
          // 1. Canonical schedule lock on ProfessionalProfile
          await lockProfessionalScheduleInTx(tx, data.professionalProfileId);

          // 2. Load request & professional user status inside lock
          const request = await tx.serviceRequest.findUnique({
            where: { id: data.requestId },
            include: {
              professionalProfile: {
                include: {
                  user: true,
                },
              },
            },
          });

          if (!request) {
            throw new NotFoundError('Service request not found');
          }

          if (
            request.professionalUserId !== data.actorUserId ||
            request.professionalProfileId !== data.professionalProfileId
          ) {
            throw new ForbiddenError('Access denied: this service request is not directed to you');
          }

          if (request.professionalProfile.user.status === 'SUSPENDED') {
            throw new ForbiddenError(
              'Suspended professionals cannot accept pending service requests',
            );
          }

          if (request.professionalProfile.verificationStatus !== 'APPROVED') {
            throw new ForbiddenError(
              'Only verified (APPROVED) professionals can accept pending service requests',
            );
          }

          if (request.status !== 'PENDING') {
            throw new ConflictError(
              `Service request cannot be accepted because its status is ${request.status}`,
            );
          }

          if (data.now.getTime() >= request.expiresAt.getTime()) {
            throw new ConflictError('Service request has expired and can no longer be accepted');
          }

          // Historical requests created before Phase 06 without preferredDate cannot be accepted
          if (!request.preferredDate) {
            throw new ConflictError(
              'Service request has no scheduled preferredDate and cannot create an appointment',
              [
                {
                  field: 'preferredDate',
                  message: 'Service request requires a valid preferredDate to be accepted',
                },
              ],
              'SERVICE_REQUEST_MISSING_SCHEDULE_DATE',
            );
          }

          // 3. Compute [startAt, endAt) using immutable snapshot durationMinutes
          const startAt = request.preferredDate;
          const endAt = computeAppointmentEndAt(startAt, request.serviceDurationMinutes);

          // 4. Validate weekly availability & check no overlapping active calendar blocks or appointments
          await assertScheduleIntervalAvailableInTx(tx, {
            professionalProfileId: data.professionalProfileId,
            professionalUserId: request.professionalUserId,
            startAt,
            endAt,
          });

          // 5. CAS transition on ServiceRequest (PENDING -> ACCEPTED)
          const updated = await tx.serviceRequest.updateMany({
            where: {
              id: request.id,
              status: 'PENDING',
              version: data.expectedVersion,
              expiresAt: { gt: data.now },
            },
            data: {
              status: 'ACCEPTED',
              version: { increment: 1 },
              acceptedAt: data.now,
              updatedAt: data.now,
            },
          });

          if (updated.count === 0) {
            throw new ConflictError(
              'Service request acceptance failed due to concurrent state modification or expiration',
            );
          }

          // 7. Create 1:1 Appointment (protected by EXCLUDE USING GIST and composite FKs)
          const appointment = await tx.appointment.create({
            data: {
              serviceRequestId: request.id,
              patientProfileId: request.patientProfileId,
              patientUserId: request.patientUserId,
              professionalProfileId: request.professionalProfileId,
              professionalUserId: request.professionalUserId,
              startAt,
              endAt,
              timezone: DEFAULT_TIMEZONE,
              status: 'SCHEDULED',
              createdAt: data.now,
            },
          });

          // 8. Append ACCEPTED domain event
          const acceptedEvent = await tx.serviceRequestEvent.create({
            data: {
              serviceRequestId: request.id,
              previousStatus: 'PENDING',
              newStatus: 'ACCEPTED',
              eventType: 'ACCEPTED',
              actorUserId: data.actorUserId,
              actorType: 'PROFESSIONAL',
              reason: data.reason ?? null,
              metadata: {
                appointmentId: appointment.id,
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                timezone: DEFAULT_TIMEZONE,
                durationMinutes: request.serviceDurationMinutes,
              },
              createdAt: data.now,
            },
          });

          // 9. Enqueue Transactional Outbox event for the patient in the same transaction
          if (request.patientUserId !== request.professionalUserId) {
            await enqueueOutboxEventInTx(tx, {
              eventType: 'SERVICE_REQUEST_ACCEPTED',
              aggregateType: 'SERVICE_REQUEST',
              aggregateId: request.id,
              recipientUserId: request.patientUserId,
              category: 'BOOKING_CRITICAL',
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              idempotencyKey: buildServiceRequestOutboxKey({
                serviceRequestId: request.id,
                serviceRequestEventId: acceptedEvent.id,
                version: data.expectedVersion + 1,
                recipientUserId: request.patientUserId,
                eventType: 'SERVICE_REQUEST_ACCEPTED',
              }),
              payload: {
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                serviceRequestId: request.id,
                serviceRequestEventId: acceptedEvent.id,
                appointmentId: appointment.id,
                serviceName: request.serviceName,
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                timezone: DEFAULT_TIMEZONE,
              },
              now: data.now,
            });
          }
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const full = await this.findByIdWithRelations(data.requestId);
      if (!full) {
        throw new NotFoundError('Service request not found after acceptance');
      }

      return full;
    } catch (err: unknown) {
      if (
        err instanceof ConflictError ||
        err instanceof ForbiddenError ||
        err instanceof NotFoundError
      ) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError(
          'Schedule conflict or concurrent modification prevented appointment reservation',
          [],
          'APPOINTMENT_CONFLICT',
        );
      }
      throw err;
    }
  }

  /**
   * Atomically transitions a ServiceRequest from expectedCurrentStatus to newStatus
   * using Compare-And-Swap (CAS) on (id, status, version, and expiresAt), synchronizes
   * the associated Appointment when applicable under canonical ProfessionalProfile locking,
   * and appends a ServiceRequestEvent in the same Serializable transaction.
   */
  async transitionStatusAtomic(
    data: TransitionServiceRequestPersistenceData,
  ): Promise<ServiceRequestWithRelations> {
    try {
      await this.db.$transaction(
        async (tx) => {
          // 1. Canonical schedule lock on ProfessionalProfile before any CAS or Appointment update
          if (data.professionalProfileId) {
            await lockProfessionalScheduleInTx(tx, data.professionalProfileId);
          } else {
            const targetReq = await tx.serviceRequest.findUnique({
              where: { id: data.requestId },
              select: { professionalProfileId: true },
            });
            if (targetReq) {
              await lockProfessionalScheduleInTx(tx, targetReq.professionalProfileId);
            }
          }

          // 2. If the actor is a PROFESSIONAL performing an action, verify they have not been suspended concurrently
          if (data.actorType === 'PROFESSIONAL' && data.actorUserId) {
            const profUser = await tx.user.findUnique({
              where: { id: data.actorUserId },
              select: { status: true },
            });
            if (!profUser || profUser.status === 'SUSPENDED') {
              throw new ForbiddenError(
                'Suspended professionals cannot accept or modify service requests',
              );
            }
          }

          const whereClause: Prisma.ServiceRequestWhereInput = {
            id: data.requestId,
            status: data.expectedCurrentStatus,
            version: data.expectedVersion,
            ...(data.expectedCurrentStatus === 'PENDING' && data.newStatus !== 'EXPIRED'
              ? { expiresAt: { gt: data.now } }
              : {}),
            ...(data.expectedCurrentStatus === 'PENDING' && data.newStatus === 'EXPIRED'
              ? { expiresAt: { lte: data.now } }
              : {}),
          };

          const updatePayload: Prisma.ServiceRequestUpdateManyMutationInput = {
            status: data.newStatus,
            version: { increment: 1 },
            updatedAt: data.now,
            ...(data.newStatus === 'ACCEPTED' ? { acceptedAt: data.now } : {}),
            ...(data.newStatus === 'REJECTED'
              ? { rejectedAt: data.now, rejectionReason: data.reason ?? null }
              : {}),
            ...(data.newStatus === 'CANCELLED'
              ? {
                  cancelledAt: data.now,
                  cancellationReason: data.reason ?? null,
                  cancelledByRole: data.cancelledByRole ?? null,
                }
              : {}),
            ...(data.newStatus === 'EXPIRED' ? { expiredAt: data.now } : {}),
            ...(data.newStatus === 'IN_PROGRESS' ? { startedAt: data.now } : {}),
            ...(data.newStatus === 'COMPLETED' ? { completedAt: data.now } : {}),
          };

          const updated = await tx.serviceRequest.updateMany({
            where: whereClause,
            data: updatePayload,
          });

          if (updated.count === 0) {
            throw new ConflictError(
              `Service request transition from ${data.expectedCurrentStatus} to ${data.newStatus} failed due to concurrent state modification or expiration`,
            );
          }

          // Synchronize associated Appointment atomically (never deleting history)
          if (data.expectedCurrentStatus === 'ACCEPTED' && data.newStatus === 'CANCELLED') {
            const cancelledAppt = await tx.appointment.updateMany({
              where: {
                serviceRequestId: data.requestId,
                status: 'SCHEDULED',
              },
              data: {
                status: 'CANCELLED',
                cancelledAt: data.now,
                cancellationReason: data.reason ?? null,
                cancelledByRole: data.cancelledByRole ?? null,
                updatedAt: data.now,
              },
            });
            if (cancelledAppt.count === 0) {
              throw new ConflictError(
                'Associated scheduled appointment could not be cancelled atomically',
              );
            }
          } else if (
            data.expectedCurrentStatus === 'ACCEPTED' &&
            data.newStatus === 'IN_PROGRESS'
          ) {
            const startedAppt = await tx.appointment.updateMany({
              where: {
                serviceRequestId: data.requestId,
                status: 'SCHEDULED',
              },
              data: {
                status: 'IN_PROGRESS',
                startedAt: data.now,
                updatedAt: data.now,
              },
            });
            if (startedAppt.count === 0) {
              throw new ConflictError(
                'Associated scheduled appointment could not be transitioned to IN_PROGRESS',
              );
            }
          } else if (
            data.expectedCurrentStatus === 'IN_PROGRESS' &&
            data.newStatus === 'COMPLETED'
          ) {
            const completedAppt = await tx.appointment.updateMany({
              where: {
                serviceRequestId: data.requestId,
                status: 'IN_PROGRESS',
              },
              data: {
                status: 'COMPLETED',
                completedAt: data.now,
                updatedAt: data.now,
              },
            });
            if (completedAppt.count === 0) {
              throw new ConflictError(
                'Associated in-progress appointment could not be completed atomically',
              );
            }
          }

          const domainEvent = await tx.serviceRequestEvent.create({
            data: {
              serviceRequestId: data.requestId,
              previousStatus: data.expectedCurrentStatus,
              newStatus: data.newStatus,
              eventType: data.eventType,
              actorUserId: data.actorUserId,
              actorType: data.actorType,
              reason: data.reason ?? null,
              ...(data.metadata ? { metadata: data.metadata as Prisma.InputJsonValue } : {}),
              createdAt: data.now,
            },
          });

          const reqContext = await tx.serviceRequest.findUnique({
            where: { id: data.requestId },
            select: {
              id: true,
              patientUserId: true,
              professionalUserId: true,
              serviceName: true,
              version: true,
              appointment: { select: { id: true } },
            },
          });

          if (reqContext && reqContext.patientUserId !== reqContext.professionalUserId) {
            if (data.newStatus === 'REJECTED') {
              await enqueueOutboxEventInTx(tx, {
                eventType: 'SERVICE_REQUEST_REJECTED',
                aggregateType: 'SERVICE_REQUEST',
                aggregateId: reqContext.id,
                recipientUserId: reqContext.patientUserId,
                category: 'BOOKING_CRITICAL',
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                idempotencyKey: buildServiceRequestOutboxKey({
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  version: reqContext.version,
                  recipientUserId: reqContext.patientUserId,
                  eventType: 'SERVICE_REQUEST_REJECTED',
                }),
                payload: {
                  schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  serviceName: reqContext.serviceName,
                },
                now: data.now,
              });
            } else if (data.newStatus === 'CANCELLED') {
              const actorRoleForCancel =
                data.cancelledByRole ?? (data.actorType === 'ADMIN' ? 'ADMIN' : null);
              const hadAppointment =
                data.expectedCurrentStatus === 'ACCEPTED' || Boolean(reqContext.appointment);

              const cancelRecipients: string[] = [];
              if (actorRoleForCancel === 'PATIENT') {
                cancelRecipients.push(reqContext.professionalUserId);
              } else if (actorRoleForCancel === 'PROFESSIONAL') {
                cancelRecipients.push(reqContext.patientUserId);
              } else if (actorRoleForCancel === 'ADMIN') {
                cancelRecipients.push(reqContext.patientUserId, reqContext.professionalUserId);
              }

              for (const recipientUserId of cancelRecipients) {
                if (!actorRoleForCancel) {
                  continue;
                }
                await enqueueOutboxEventInTx(tx, {
                  eventType: 'SERVICE_REQUEST_CANCELLED',
                  aggregateType: 'SERVICE_REQUEST',
                  aggregateId: reqContext.id,
                  recipientUserId,
                  category: 'BOOKING_CRITICAL',
                  schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                  idempotencyKey: buildServiceRequestOutboxKey({
                    serviceRequestId: reqContext.id,
                    serviceRequestEventId: domainEvent.id,
                    version: reqContext.version,
                    recipientUserId,
                    eventType: 'SERVICE_REQUEST_CANCELLED',
                  }),
                  payload: {
                    schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                    serviceRequestId: reqContext.id,
                    serviceRequestEventId: domainEvent.id,
                    serviceName: reqContext.serviceName,
                    cancelledByRole: actorRoleForCancel,
                    hadAppointment,
                  },
                  now: data.now,
                });
              }
            } else if (data.newStatus === 'IN_PROGRESS') {
              await enqueueOutboxEventInTx(tx, {
                eventType: 'APPOINTMENT_STARTED',
                aggregateType: 'SERVICE_REQUEST',
                aggregateId: reqContext.id,
                recipientUserId: reqContext.patientUserId,
                category: 'ATTENDANCE_PROGRESS',
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                idempotencyKey: buildServiceRequestOutboxKey({
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  version: reqContext.version,
                  recipientUserId: reqContext.patientUserId,
                  eventType: 'APPOINTMENT_STARTED',
                }),
                payload: {
                  schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  appointmentId: reqContext.appointment?.id ?? null,
                  serviceName: reqContext.serviceName,
                },
                now: data.now,
              });
            } else if (data.newStatus === 'COMPLETED') {
              await enqueueOutboxEventInTx(tx, {
                eventType: 'APPOINTMENT_COMPLETED',
                aggregateType: 'SERVICE_REQUEST',
                aggregateId: reqContext.id,
                recipientUserId: reqContext.patientUserId,
                category: 'ATTENDANCE_PROGRESS',
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                idempotencyKey: buildServiceRequestOutboxKey({
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  version: reqContext.version,
                  recipientUserId: reqContext.patientUserId,
                  eventType: 'APPOINTMENT_COMPLETED',
                }),
                payload: {
                  schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                  serviceRequestId: reqContext.id,
                  serviceRequestEventId: domainEvent.id,
                  appointmentId: reqContext.appointment?.id ?? null,
                  serviceName: reqContext.serviceName,
                },
                now: data.now,
              });
            }
          }
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const full = await this.findByIdWithRelations(data.requestId);
      if (!full) {
        throw new NotFoundError('Service request not found after state transition');
      }

      return full;
    } catch (err: unknown) {
      if (
        err instanceof ConflictError ||
        err instanceof ForbiddenError ||
        err instanceof NotFoundError
      ) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError('Concurrent state transition detected on this service request');
      }
      throw err;
    }
  }

  /**
   * Counts currently overdue PENDING service requests (expiresAt <= now) for telemetry.
   */
  async countOverduePending(now: Date = new Date()): Promise<number> {
    return this.db.serviceRequest.count({
      where: {
        status: 'PENDING',
        expiresAt: {
          lte: now,
        },
      },
    });
  }

  /**
   * Acquires and atomically expires a single bounded batch of overdue PENDING service requests
   * using PostgreSQL `FOR UPDATE SKIP LOCKED` on the `(status, expires_at)` index + CAS update.
   * Appends `EXPIRED` domain events and idempotent `SERVICE_REQUEST_EXPIRED` OutboxEvents
   * within the same atomic database transaction.
   */
  async expireOverdueRequestsBatch(params?: {
    now?: Date | undefined;
    batchSize?: number | undefined;
    requestId?: string | undefined;
    patientProfileId?: string | undefined;
    professionalProfileId?: string | undefined;
  }): Promise<ExpireOverdueBatchResult> {
    const now = params?.now ?? new Date();
    const safeBatchSize = params?.requestId
      ? 1
      : Math.max(
          1,
          Math.min(100, Math.floor(params?.batchSize ?? env.SERVICE_REQUEST_EXPIRATION_BATCH_SIZE)),
        );

    const conditions = [`"status" = 'PENDING'`, `"expires_at" <= $1`];
    const queryArgs: unknown[] = [now];
    let nextParamIndex = 2;

    if (params?.requestId) {
      conditions.push(`"id" = $${nextParamIndex.toString()}::uuid`);
      queryArgs.push(params.requestId);
      nextParamIndex += 1;
    }
    if (params?.patientProfileId) {
      conditions.push(`"patient_profile_id" = $${nextParamIndex.toString()}::uuid`);
      queryArgs.push(params.patientProfileId);
      nextParamIndex += 1;
    }
    if (params?.professionalProfileId) {
      conditions.push(`"professional_profile_id" = $${nextParamIndex.toString()}::uuid`);
      queryArgs.push(params.professionalProfileId);
      nextParamIndex += 1;
    }

    const limitParam = `$${nextParamIndex.toString()}`;
    queryArgs.push(safeBatchSize);

    const selectSql = `
      SELECT "id", "version"
      FROM "service_requests"
      WHERE ${conditions.join('\n        AND ')}
      ORDER BY "expires_at" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limitParam}
    `;

    return this.db.$transaction(
      async (tx) => {
        const lockedCandidates = await tx.$queryRawUnsafe<RawOverdueCandidateRow[]>(
          selectSql,
          ...queryArgs,
        );

        if (lockedCandidates.length === 0) {
          return {
            acquiredCount: 0,
            expiredCount: 0,
            outboxEventsCreatedCount: 0,
          };
        }

        const candidateIds = lockedCandidates.map((c) => c.id);
        const expectedVersions = lockedCandidates.map((c) => c.version);

        const expiredRows = await tx.$queryRawUnsafe<RawExpiredReturningRow[]>(
          `
          UPDATE "service_requests" AS sr
          SET "status" = 'EXPIRED',
              "version" = sr."version" + 1,
              "expired_at" = $1,
              "updated_at" = $1
          FROM (
            SELECT UNNEST($2::uuid[]) AS "id", UNNEST($3::int[]) AS "expected_version"
          ) AS c
          WHERE sr."id" = c."id"
            AND sr."status" = 'PENDING'
            AND sr."version" = c."expected_version"
            AND sr."expires_at" <= $1
          RETURNING
            sr."id",
            sr."version",
            sr."patient_user_id",
            sr."professional_user_id",
            sr."service_name"
          `,
          now,
          candidateIds,
          expectedVersions,
        );

        if (expiredRows.length === 0) {
          return {
            acquiredCount: lockedCandidates.length,
            expiredCount: 0,
            outboxEventsCreatedCount: 0,
          };
        }

        const createdEvents = await tx.serviceRequestEvent.createManyAndReturn({
          data: expiredRows.map((row) => ({
            serviceRequestId: row.id,
            previousStatus: 'PENDING' as const,
            newStatus: 'EXPIRED' as const,
            eventType: 'EXPIRED' as const,
            actorUserId: null,
            actorType: 'SYSTEM' as const,
            reason: 'Service request expired after reaching TTL deadline',
            createdAt: now,
          })),
          select: {
            id: true,
            serviceRequestId: true,
          },
        });

        const eventIdByRequestId = new Map<string, string>();
        for (const ev of createdEvents) {
          eventIdByRequestId.set(ev.serviceRequestId, ev.id);
        }

        const outboxRows: Prisma.OutboxEventCreateManyInput[] = [];
        for (const row of expiredRows) {
          if (row.patient_user_id === row.professional_user_id) {
            continue;
          }
          const serviceRequestEventId = eventIdByRequestId.get(row.id);
          if (!serviceRequestEventId) {
            continue;
          }

          outboxRows.push({
            eventType: 'SERVICE_REQUEST_EXPIRED',
            aggregateType: 'SERVICE_REQUEST',
            aggregateId: row.id,
            recipientUserId: row.patient_user_id,
            category: 'BOOKING_CRITICAL',
            channel: 'IN_APP',
            schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
            idempotencyKey: buildServiceRequestOutboxKey({
              serviceRequestId: row.id,
              serviceRequestEventId,
              version: row.version,
              recipientUserId: row.patient_user_id,
              eventType: 'SERVICE_REQUEST_EXPIRED',
            }),
            payload: {
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              serviceRequestId: row.id,
              serviceRequestEventId,
              serviceName: row.service_name,
              recipientRole: 'PATIENT',
            },
            status: 'PENDING',
            attempts: 0,
            maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
            availableAt: now,
            createdAt: now,
            updatedAt: now,
          });

          outboxRows.push({
            eventType: 'SERVICE_REQUEST_EXPIRED',
            aggregateType: 'SERVICE_REQUEST',
            aggregateId: row.id,
            recipientUserId: row.professional_user_id,
            category: 'EXPIRATION_NOTICES',
            channel: 'IN_APP',
            schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
            idempotencyKey: buildServiceRequestOutboxKey({
              serviceRequestId: row.id,
              serviceRequestEventId,
              version: row.version,
              recipientUserId: row.professional_user_id,
              eventType: 'SERVICE_REQUEST_EXPIRED',
            }),
            payload: {
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              serviceRequestId: row.id,
              serviceRequestEventId,
              serviceName: row.service_name,
              recipientRole: 'PROFESSIONAL',
            },
            status: 'PENDING',
            attempts: 0,
            maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
            availableAt: now,
            createdAt: now,
            updatedAt: now,
          });
        }

        let outboxEventsCreatedCount = 0;
        if (outboxRows.length > 0) {
          const outboxInsert = await tx.outboxEvent.createMany({
            data: outboxRows,
            skipDuplicates: true,
          });
          outboxEventsCreatedCount = outboxInsert.count;
        }

        return {
          acquiredCount: lockedCandidates.length,
          expiredCount: expiredRows.length,
          outboxEventsCreatedCount,
        };
      },
      {
        maxWait: 10_000,
        timeout: 20_000,
      },
    );
  }

  /**
   * Idempotently expires overdue PENDING service requests whose expiresAt <= now
   * using bounded batches (`FOR UPDATE SKIP LOCKED` + CAS) up to `maxRequests`.
   * Reused both by opportunistic HTTP flows (scoped) and the periodic worker scheduler (global).
   */
  async expireOverdueRequestsAtomic(params?: ExpireOverdueRequestsParams): Promise<number> {
    const now = params?.now ?? new Date();
    const configuredBatchSize = Math.max(
      1,
      Math.min(100, Math.floor(params?.batchSize ?? env.SERVICE_REQUEST_EXPIRATION_BATCH_SIZE)),
    );
    const maxRequests = params?.requestId
      ? 1
      : Math.max(
          1,
          Math.min(
            1_000,
            Math.floor(params?.maxRequests ?? env.SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE),
          ),
        );

    let remainingBudget = maxRequests;
    let totalExpired = 0;

    while (remainingBudget > 0) {
      if (params?.shouldContinue && !params.shouldContinue()) {
        break;
      }

      const currentLimit = Math.min(configuredBatchSize, remainingBudget);
      const batch = await this.expireOverdueRequestsBatch({
        now,
        batchSize: currentLimit,
        requestId: params?.requestId,
        patientProfileId: params?.patientProfileId,
        professionalProfileId: params?.professionalProfileId,
      });

      params?.onBatch?.(batch);
      totalExpired += batch.expiredCount;

      if (batch.acquiredCount === 0 || batch.acquiredCount < currentLimit) {
        break;
      }

      remainingBudget -= batch.acquiredCount;
    }

    return totalExpired;
  }

  async listByPatientProfile(
    patientProfileId: string,
    filter: ListServiceRequestsFilter,
  ): Promise<PaginatedServiceRequestsResult> {
    const where: Prisma.ServiceRequestWhereInput = {
      patientProfileId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.fromDate || filter.toDate
        ? {
            createdAt: {
              ...(filter.fromDate ? { gte: filter.fromDate } : {}),
              ...(filter.toDate ? { lte: filter.toDate } : {}),
            },
          }
        : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.serviceRequest.count({ where }),
      this.db.serviceRequest.findMany({
        where,
        include: serviceRequestInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }

  async listByProfessionalProfile(
    professionalProfileId: string,
    filter: ListServiceRequestsFilter,
  ): Promise<PaginatedServiceRequestsResult> {
    const where: Prisma.ServiceRequestWhereInput = {
      professionalProfileId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.fromDate || filter.toDate
        ? {
            createdAt: {
              ...(filter.fromDate ? { gte: filter.fromDate } : {}),
              ...(filter.toDate ? { lte: filter.toDate } : {}),
            },
          }
        : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.serviceRequest.count({ where }),
      this.db.serviceRequest.findMany({
        where,
        include: serviceRequestInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }

  async listAllForAdmin(
    filter: ListAdminServiceRequestsFilter,
  ): Promise<PaginatedServiceRequestsResult> {
    const where: Prisma.ServiceRequestWhereInput = {
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.patientProfileId ? { patientProfileId: filter.patientProfileId } : {}),
      ...(filter.professionalProfileId
        ? { professionalProfileId: filter.professionalProfileId }
        : {}),
      ...(filter.fromDate || filter.toDate
        ? {
            createdAt: {
              ...(filter.fromDate ? { gte: filter.fromDate } : {}),
              ...(filter.toDate ? { lte: filter.toDate } : {}),
            },
          }
        : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, items] = await Promise.all([
      this.db.serviceRequest.count({ where }),
      this.db.serviceRequest.findMany({
        where,
        include: serviceRequestInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total };
  }
}

export const serviceRequestRepository = new ServiceRequestRepository();
