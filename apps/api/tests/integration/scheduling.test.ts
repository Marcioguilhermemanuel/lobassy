import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  Appointment,
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCalendarBlock,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalServiceZone,
  ProfessionalSpecialty,
  ServiceRequest,
  ServiceRequestEvent,
  User,
} from '@prisma/client';
import { buildApp } from '../../src/app.js';
import { auditService } from '../../src/modules/audit/audit.service.js';
import { authRepository } from '../../src/modules/auth/infrastructure/auth.repository.js';
import {
  offeringRepository,
  type CreateAvailabilitySlotData,
} from '../../src/modules/offerings/infrastructure/offering.repository.js';
import { profileRepository } from '../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  computeAppointmentEndAt,
  doDateIntervalsOverlap,
  validateIntervalAgainstWeeklyAvailability,
  type AppointmentWithRelations,
} from '../../src/modules/scheduling/domain/scheduling.types.js';
import {
  schedulingRepository,
  type CreateCalendarBlockData,
  type ListAppointmentsFilter,
  type ListCalendarBlocksFilter,
} from '../../src/modules/scheduling/infrastructure/scheduling.repository.js';
import { AvailableSlotsResponseSchema } from '../../src/modules/scheduling/presentation/scheduling.schemas.js';
import type { ServiceRequestWithRelations } from '../../src/modules/service-requests/domain/service-request.types.js';
import {
  serviceRequestRepository,
  type AcceptServiceRequestAndReserveAppointmentData,
  type CreateServiceRequestPersistenceData,
  type TransitionServiceRequestPersistenceData,
} from '../../src/modules/service-requests/infrastructure/service-request.repository.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../src/shared/errors/index.js';

class InMemoryPhase06Store {
  users: User[] = [];
  patientProfiles: PatientProfile[] = [];
  professionalProfiles: ProfessionalProfile[] = [];
  categories: ProfessionalCategory[] = [];
  specialties: ProfessionalSpecialty[] = [];
  services: ProfessionalService[] = [];
  zones: ProfessionalServiceZone[] = [];
  slots: ProfessionalAvailabilitySlot[] = [];
  calendarBlocks: ProfessionalCalendarBlock[] = [];
  serviceRequests: ServiceRequest[] = [];
  appointments: Appointment[] = [];
  serviceRequestEvents: ServiceRequestEvent[] = [];

  reset() {
    this.users = [];
    this.patientProfiles = [];
    this.professionalProfiles = [];
    this.categories = [];
    this.specialties = [];
    this.services = [];
    this.zones = [];
    this.slots = [];
    this.calendarBlocks = [];
    this.serviceRequests = [];
    this.appointments = [];
    this.serviceRequestEvents = [];
  }
}

const store = new InMemoryPhase06Store();
let app: FastifyInstance;

let uuidSeq = 3000;
function nextUuid(): string {
  uuidSeq += 1;
  return `00000000-0000-4000-8000-${uuidSeq.toString(16).padStart(12, '0')}`;
}

function futureMondayUtc(hourUtc: number, minuteUtc = 0): Date {
  const base = new Date(Date.now() + 14 * 86_400_000);
  const offset = (8 - base.getUTCDay()) % 7;
  const target = new Date(base.getTime() + offset * 86_400_000);
  target.setUTCHours(hourUtc, minuteUtc, 0, 0);
  return target;
}

const CAT_ID = '11111111-1111-4111-8111-111111111601';
const SPEC_ID = '22222222-2222-4222-8222-222222222601';

function hydrateProf(prof: ProfessionalProfile) {
  const user = store.users.find((u) => u.id === prof.userId);
  if (!user) return null;
  const category = store.categories.find((c) => c.id === prof.categoryId) ?? null;
  const specialty = store.specialties.find((s) => s.id === prof.specialtyId) ?? null;
  const services = store.services.filter((s) => s.professionalProfileId === prof.id && s.isActive);
  const serviceZones = store.zones.filter((z) => z.professionalProfileId === prof.id && z.isActive);
  const availabilitySlots = store.slots.filter(
    (s) => s.professionalProfileId === prof.id && s.isActive,
  );
  return {
    ...prof,
    user,
    category,
    specialty,
    services,
    serviceZones,
    availabilitySlots,
  };
}

function hydrateServiceRequest(req: ServiceRequest): ServiceRequestWithRelations | null {
  const pat = store.patientProfiles.find((p) => p.id === req.patientProfileId);
  if (!pat) return null;
  const patUser = store.users.find((u) => u.id === pat.userId);
  if (!patUser) return null;
  const prof = store.professionalProfiles.find((p) => p.id === req.professionalProfileId);
  if (!prof) return null;
  const profHydrated = hydrateProf(prof);
  if (!profHydrated) return null;
  const service = store.services.find((s) => s.id === req.serviceId);
  if (!service) return null;
  const appointment = store.appointments.find((a) => a.serviceRequestId === req.id) ?? null;
  const events = store.serviceRequestEvents.filter((e) => e.serviceRequestId === req.id);
  return {
    ...req,
    patientProfile: { ...pat, user: patUser },
    professionalProfile: profHydrated,
    service,
    appointment,
    events,
  };
}

function hydrateAppointment(appt: Appointment): AppointmentWithRelations | null {
  const sr = store.serviceRequests.find((r) => r.id === appt.serviceRequestId);
  if (!sr) return null;
  const service = store.services.find((s) => s.id === sr.serviceId);
  const pat = store.patientProfiles.find((p) => p.id === appt.patientProfileId);
  if (!pat) return null;
  const patUser = store.users.find((u) => u.id === pat.userId);
  if (!patUser) return null;
  const prof = store.professionalProfiles.find((p) => p.id === appt.professionalProfileId);
  if (!prof) return null;
  const profHydrated = hydrateProf(prof);
  if (!profHydrated) return null;

  return {
    ...appt,
    serviceRequest: {
      ...sr,
      ...(service ? { service } : {}),
    },
    patientProfile: { ...pat, user: patUser },
    professionalProfile: profHydrated,
  };
}

function setupSpies() {
  vi.restoreAllMocks();
  vi.spyOn(auditService, 'record').mockResolvedValue(undefined);

  vi.spyOn(authRepository, 'findUserById').mockImplementation((id: string) => {
    const found = store.users.find((u) => u.id === id);
    return Promise.resolve(found ?? null);
  });

  vi.spyOn(profileRepository, 'findPatientProfileByUserId').mockImplementation((userId: string) => {
    const pat = store.patientProfiles.find((p) => p.userId === userId);
    if (!pat) return Promise.resolve(null);
    const user = store.users.find((u) => u.id === pat.userId);
    if (!user) return Promise.resolve(null);
    return Promise.resolve({ ...pat, user });
  });

  vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockImplementation(
    (userId: string) => {
      const prof = store.professionalProfiles.find((p) => p.userId === userId);
      return Promise.resolve(prof ? hydrateProf(prof) : null);
    },
  );

  vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockImplementation(
    (idOrUserId: string) => {
      const prof = store.professionalProfiles.find(
        (p) => p.id === idOrUserId || p.userId === idOrUserId,
      );
      return Promise.resolve(prof ? hydrateProf(prof) : null);
    },
  );

  vi.spyOn(offeringRepository, 'findServiceById').mockImplementation((serviceId: string) => {
    return Promise.resolve(store.services.find((s) => s.id === serviceId) ?? null);
  });

  vi.spyOn(offeringRepository, 'listAvailabilitySlotsByProfileId').mockImplementation(
    (profId: string) => {
      return Promise.resolve(store.slots.filter((s) => s.professionalProfileId === profId));
    },
  );

  vi.spyOn(offeringRepository, 'replaceWeeklyAvailabilityAtomic').mockImplementation(
    (profId: string, slots: CreateAvailabilitySlotData[]) => {
      store.slots = store.slots.filter((s) => s.professionalProfileId !== profId);
      const now = new Date();
      const created = slots.map((s) => ({
        id: nextUuid(),
        professionalProfileId: profId,
        dayOfWeek: s.dayOfWeek,
        startTime: s.startTime,
        endTime: s.endTime,
        startMinuteOfDay: s.startMinuteOfDay,
        endMinuteOfDay: s.endMinuteOfDay,
        timezone: s.timezone ?? 'Africa/Luanda',
        isActive: s.isActive ?? true,
        createdAt: now,
        updatedAt: now,
      }));
      store.slots.push(...created);
      return Promise.resolve(created);
    },
  );

  vi.spyOn(schedulingRepository, 'findOverlappingActiveCalendarBlock').mockImplementation(
    (params) => {
      const hit = store.calendarBlocks.find(
        (b) =>
          b.professionalProfileId === params.professionalProfileId &&
          b.isActive &&
          doDateIntervalsOverlap(b.startAt, b.endAt, params.startAt, params.endAt),
      );
      return Promise.resolve(hit ? { id: hit.id } : null);
    },
  );

  vi.spyOn(schedulingRepository, 'findOverlappingActiveAppointment').mockImplementation(
    (params) => {
      const hit = store.appointments.find(
        (a) =>
          a.professionalProfileId === params.professionalProfileId &&
          (a.status === 'SCHEDULED' || a.status === 'IN_PROGRESS') &&
          a.id !== params.excludeAppointmentId &&
          doDateIntervalsOverlap(a.startAt, a.endAt, params.startAt, params.endAt),
      );
      return Promise.resolve(hit ? { id: hit.id } : null);
    },
  );

  vi.spyOn(schedulingRepository, 'findActiveAppointmentsInRange').mockImplementation((params) => {
    const items = store.appointments
      .filter(
        (a) =>
          a.professionalProfileId === params.professionalProfileId &&
          (a.status === 'SCHEDULED' || a.status === 'IN_PROGRESS') &&
          a.startAt.getTime() < params.endAt.getTime() &&
          a.endAt.getTime() > params.startAt.getTime(),
      )
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
      .map((a) => ({ startAt: a.startAt, endAt: a.endAt }));
    return Promise.resolve(items);
  });

  vi.spyOn(schedulingRepository, 'findActiveCalendarBlocksInRange').mockImplementation((params) => {
    const items = store.calendarBlocks
      .filter(
        (b) =>
          b.professionalProfileId === params.professionalProfileId &&
          b.isActive &&
          b.startAt.getTime() < params.endAt.getTime() &&
          b.endAt.getTime() > params.startAt.getTime(),
      )
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
      .map((b) => ({ startAt: b.startAt, endAt: b.endAt }));
    return Promise.resolve(items);
  });

  vi.spyOn(schedulingRepository, 'findAppointmentByIdWithRelations').mockImplementation(
    (id: string) => {
      const found = store.appointments.find((a) => a.id === id);
      return Promise.resolve(found ? hydrateAppointment(found) : null);
    },
  );

  vi.spyOn(schedulingRepository, 'listAppointmentsByProfessionalProfile').mockImplementation(
    (profId: string, filter: ListAppointmentsFilter) => {
      const items = store.appointments
        .filter((a) => {
          if (a.professionalProfileId !== profId) return false;
          if (filter.status && a.status !== filter.status) return false;
          if (filter.from && a.endAt.getTime() <= filter.from.getTime()) return false;
          if (filter.to && a.startAt.getTime() >= filter.to.getTime()) return false;
          return true;
        })
        .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
        .map((a) => hydrateAppointment(a))
        .filter((a): a is AppointmentWithRelations => a !== null);

      const skip = (filter.page - 1) * filter.limit;
      return Promise.resolve({
        items: items.slice(skip, skip + filter.limit),
        total: items.length,
      });
    },
  );

  vi.spyOn(schedulingRepository, 'listAppointmentsByPatientProfile').mockImplementation(
    (patId: string, filter: ListAppointmentsFilter) => {
      const items = store.appointments
        .filter((a) => {
          if (a.patientProfileId !== patId) return false;
          if (filter.status && a.status !== filter.status) return false;
          if (filter.from && a.endAt.getTime() <= filter.from.getTime()) return false;
          if (filter.to && a.startAt.getTime() >= filter.to.getTime()) return false;
          return true;
        })
        .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
        .map((a) => hydrateAppointment(a))
        .filter((a): a is AppointmentWithRelations => a !== null);

      const skip = (filter.page - 1) * filter.limit;
      return Promise.resolve({
        items: items.slice(skip, skip + filter.limit),
        total: items.length,
      });
    },
  );

  vi.spyOn(schedulingRepository, 'findCalendarBlockById').mockImplementation((blockId: string) => {
    return Promise.resolve(store.calendarBlocks.find((b) => b.id === blockId) ?? null);
  });

  vi.spyOn(schedulingRepository, 'listCalendarBlocksByProfessionalProfile').mockImplementation(
    (profId: string, filter: ListCalendarBlocksFilter) => {
      const filtered = store.calendarBlocks
        .filter((b) => {
          if (b.professionalProfileId !== profId) return false;
          if (filter.onlyActive && !b.isActive) return false;
          if (filter.from && b.endAt.getTime() <= filter.from.getTime()) return false;
          if (filter.to && b.startAt.getTime() >= filter.to.getTime()) return false;
          return true;
        })
        .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());

      const skip = (filter.page - 1) * filter.limit;
      return Promise.resolve({
        items: filtered.slice(skip, skip + filter.limit),
        total: filtered.length,
      });
    },
  );

  vi.spyOn(schedulingRepository, 'createCalendarBlockAtomic').mockImplementation(
    (data: CreateCalendarBlockData) => {
      const overlappingAppt = store.appointments.find(
        (a) =>
          a.professionalProfileId === data.professionalProfileId &&
          (a.status === 'SCHEDULED' || a.status === 'IN_PROGRESS') &&
          doDateIntervalsOverlap(a.startAt, a.endAt, data.startAt, data.endAt),
      );
      if (overlappingAppt) {
        return Promise.reject(
          new ConflictError(
            'Cannot create a calendar block over an existing active appointment',
            [],
            'APPOINTMENT_CONFLICT',
          ),
        );
      }

      const created: ProfessionalCalendarBlock = {
        id: nextUuid(),
        professionalProfileId: data.professionalProfileId,
        professionalUserId: data.professionalUserId,
        startAt: data.startAt,
        endAt: data.endAt,
        timezone: data.timezone ?? 'Africa/Luanda',
        type: data.type,
        reason: data.reason ?? null,
        isActive: true,
        cancelledAt: null,
        createdAt: data.now,
        updatedAt: data.now,
      };
      store.calendarBlocks.push(created);
      return Promise.resolve(created);
    },
  );

  vi.spyOn(schedulingRepository, 'deactivateCalendarBlockAtomic').mockImplementation((params) => {
    const block = store.calendarBlocks.find((b) => b.id === params.blockId);
    if (!block) return Promise.reject(new NotFoundError('Calendar block not found'));
    if (block.professionalProfileId !== params.professionalProfileId) {
      return Promise.reject(new ForbiddenError('Access denied'));
    }
    if (!block.isActive) {
      return Promise.reject(new ConflictError('Calendar block is already deactivated'));
    }
    if (block.endAt.getTime() <= params.now.getTime()) {
      return Promise.reject(
        new ConflictError(
          'Past calendar blocks are preserved as history and cannot be deactivated',
        ),
      );
    }
    block.isActive = false;
    block.cancelledAt = params.now;
    block.updatedAt = params.now;
    return Promise.resolve(block);
  });

  vi.spyOn(serviceRequestRepository, 'findByIdWithRelations').mockImplementation((id: string) => {
    const found = store.serviceRequests.find((r) => r.id === id);
    return Promise.resolve(found ? hydrateServiceRequest(found) : null);
  });

  vi.spyOn(serviceRequestRepository, 'findByIdempotencyKey').mockImplementation(
    (patientUserId: string, key: string) => {
      const found = store.serviceRequests.find(
        (r) => r.patientUserId === patientUserId && r.idempotencyKey === key,
      );
      return Promise.resolve(found ? hydrateServiceRequest(found) : null);
    },
  );

  vi.spyOn(serviceRequestRepository, 'createServiceRequestAtomic').mockImplementation(
    (data: CreateServiceRequestPersistenceData) => {
      if (!data.preferredDate) {
        return Promise.reject(
          new ConflictError('preferredDate required', [], 'SERVICE_REQUEST_MISSING_SCHEDULE_DATE'),
        );
      }

      const endAt = computeAppointmentEndAt(data.preferredDate, data.serviceDurationMinutes);
      validateIntervalAgainstWeeklyAvailability({
        startAt: data.preferredDate,
        endAt,
        slots: store.slots.filter(
          (s) => s.professionalProfileId === data.professionalProfileId && s.isActive,
        ),
      });

      const created: ServiceRequest = {
        id: nextUuid(),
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
        preferredDate: data.preferredDate,
        patientNotes: data.patientNotes ?? null,
        status: 'PENDING',
        version: 1,
        idempotencyKey: data.idempotencyKey ?? null,
        expiresAt: data.expiresAt,
        acceptedAt: null,
        rejectedAt: null,
        cancelledAt: null,
        expiredAt: null,
        startedAt: null,
        completedAt: null,
        rejectionReason: null,
        cancellationReason: null,
        cancelledByRole: null,
        createdAt: data.now,
        updatedAt: data.now,
      };
      store.serviceRequests.push(created);
      store.serviceRequestEvents.push({
        id: nextUuid(),
        serviceRequestId: created.id,
        previousStatus: null,
        newStatus: 'PENDING',
        eventType: 'CREATED',
        actorUserId: data.patientUserId,
        actorType: 'PATIENT',
        reason: null,
        metadata: null,
        createdAt: data.now,
      });

      const hydrated = hydrateServiceRequest(created);
      if (!hydrated) throw new Error('Failed to hydrate request');
      return Promise.resolve({ request: hydrated, idempotentReplay: false });
    },
  );

  vi.spyOn(
    serviceRequestRepository,
    'acceptServiceRequestAndReserveAppointmentAtomic',
  ).mockImplementation((data: AcceptServiceRequestAndReserveAppointmentData) => {
    const target = store.serviceRequests.find((r) => r.id === data.requestId);
    if (!target) return Promise.reject(new NotFoundError('Service request not found'));
    if (
      target.status !== 'PENDING' ||
      target.version !== data.expectedVersion ||
      target.expiresAt.getTime() <= data.now.getTime()
    ) {
      return Promise.reject(new ConflictError('Request state or expiration conflict'));
    }
    if (!target.preferredDate) {
      return Promise.reject(
        new ConflictError(
          'Service request has no preferredDate',
          [],
          'SERVICE_REQUEST_MISSING_SCHEDULE_DATE',
        ),
      );
    }

    const startAt = target.preferredDate;
    const endAt = computeAppointmentEndAt(startAt, target.serviceDurationMinutes);

    validateIntervalAgainstWeeklyAvailability({
      startAt,
      endAt,
      slots: store.slots.filter(
        (s) => s.professionalProfileId === data.professionalProfileId && s.isActive,
      ),
    });

    const overlappingBlock = store.calendarBlocks.find(
      (b) =>
        b.professionalProfileId === data.professionalProfileId &&
        b.isActive &&
        doDateIntervalsOverlap(b.startAt, b.endAt, startAt, endAt),
    );
    if (overlappingBlock) {
      return Promise.reject(
        new ConflictError('Blocked calendar conflict', [], 'CALENDAR_BLOCK_CONFLICT'),
      );
    }

    const overlappingAppt = store.appointments.find(
      (a) =>
        a.professionalProfileId === data.professionalProfileId &&
        (a.status === 'SCHEDULED' || a.status === 'IN_PROGRESS') &&
        doDateIntervalsOverlap(a.startAt, a.endAt, startAt, endAt),
    );
    if (overlappingAppt) {
      return Promise.reject(
        new ConflictError('Overlapping appointment conflict', [], 'APPOINTMENT_CONFLICT'),
      );
    }

    target.status = 'ACCEPTED';
    target.version += 1;
    target.acceptedAt = data.now;
    target.updatedAt = data.now;

    store.appointments.push({
      id: nextUuid(),
      serviceRequestId: target.id,
      patientProfileId: target.patientProfileId,
      patientUserId: target.patientUserId,
      professionalProfileId: target.professionalProfileId,
      professionalUserId: target.professionalUserId,
      startAt,
      endAt,
      timezone: 'Africa/Luanda',
      status: 'SCHEDULED',
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      cancellationReason: null,
      cancelledByRole: null,
      createdAt: data.now,
      updatedAt: data.now,
    });

    store.serviceRequestEvents.push({
      id: nextUuid(),
      serviceRequestId: target.id,
      previousStatus: 'PENDING',
      newStatus: 'ACCEPTED',
      eventType: 'ACCEPTED',
      actorUserId: data.actorUserId,
      actorType: 'PROFESSIONAL',
      reason: data.reason ?? null,
      metadata: null,
      createdAt: data.now,
    });

    const hydrated = hydrateServiceRequest(target);
    if (!hydrated) throw new Error('Failed to hydrate request');
    return Promise.resolve(hydrated);
  });

  vi.spyOn(serviceRequestRepository, 'transitionStatusAtomic').mockImplementation(
    (data: TransitionServiceRequestPersistenceData) => {
      const target = store.serviceRequests.find((r) => r.id === data.requestId);
      if (!target) return Promise.reject(new NotFoundError('Service request not found'));
      if (target.status !== data.expectedCurrentStatus || target.version !== data.expectedVersion) {
        return Promise.reject(new ConflictError('Concurrent transition conflict'));
      }

      target.status = data.newStatus;
      target.version += 1;
      target.updatedAt = data.now;

      if (data.newStatus === 'CANCELLED') {
        target.cancelledAt = data.now;
        target.cancellationReason = data.reason ?? null;
        target.cancelledByRole = data.cancelledByRole ?? null;
      }
      if (data.newStatus === 'IN_PROGRESS') target.startedAt = data.now;
      if (data.newStatus === 'COMPLETED') target.completedAt = data.now;

      const appt = store.appointments.find((a) => a.serviceRequestId === target.id);
      if (appt) {
        if (data.newStatus === 'IN_PROGRESS') {
          appt.status = 'IN_PROGRESS';
          appt.startedAt = data.now;
          appt.updatedAt = data.now;
        } else if (data.newStatus === 'COMPLETED') {
          appt.status = 'COMPLETED';
          appt.completedAt = data.now;
          appt.updatedAt = data.now;
        } else if (data.newStatus === 'CANCELLED') {
          appt.status = 'CANCELLED';
          appt.cancelledAt = data.now;
          appt.cancellationReason = data.reason ?? null;
          appt.cancelledByRole = data.cancelledByRole ?? null;
          appt.updatedAt = data.now;
        }
      }

      const hydrated = hydrateServiceRequest(target);
      if (!hydrated) throw new Error('Failed to hydrate request');
      return Promise.resolve(hydrated);
    },
  );

  vi.spyOn(serviceRequestRepository, 'expireOverdueRequestsAtomic').mockImplementation((params) => {
    const req = store.serviceRequests.find((r) => r.id === params?.requestId);
    if (req?.status !== 'PENDING') return Promise.resolve(0);
    req.status = 'EXPIRED';
    req.version += 1;
    return Promise.resolve(1);
  });
}

function seedBaseActors() {
  const now = new Date();
  store.categories.push({
    id: CAT_ID,
    name: 'Enfermagem',
    slug: 'enfermagem',
    description: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  store.specialties.push({
    id: SPEC_ID,
    categoryId: CAT_ID,
    name: 'Enfermagem Geral',
    slug: 'enfermagem-geral',
    description: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
}

function createPatientActor(email: string, name: string) {
  const now = new Date();
  const userId = nextUuid();
  const profileId = nextUuid();
  store.users.push({
    id: userId,
    name,
    email,
    phone: '+244923111000',
    passwordHash: 'hash',
    role: 'PATIENT',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });
  store.patientProfiles.push({
    id: profileId,
    userId,
    municipality: 'Luanda',
    zone: 'Maianga',
    createdAt: now,
    updatedAt: now,
  });
  const token = app.jwt.sign({
    sub: userId,
    email,
    role: 'PATIENT',
    status: 'ACTIVE',
    tokenType: 'access',
  });
  return { userId, profileId, token };
}

function createProfessionalActor(email: string, name: string) {
  const now = new Date();
  const userId = nextUuid();
  const profileId = nextUuid();
  const serviceId = nextUuid();
  store.users.push({
    id: userId,
    name,
    email,
    phone: '+244924222000',
    passwordHash: 'hash',
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });
  store.professionalProfiles.push({
    id: profileId,
    userId,
    categoryId: CAT_ID,
    specialtyId: SPEC_ID,
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 7,
    publicPhotoUrl: null,
    publicContactEnabled: false,
    isActive: true,
    isAdminDeactivated: false,
    verificationStatus: 'APPROVED',
    createdAt: now,
    updatedAt: now,
  });
  store.services.push({
    id: serviceId,
    professionalProfileId: profileId,
    categoryId: CAT_ID,
    specialtyId: SPEC_ID,
    name: 'Atendimento Enfermagem',
    normalizedName: 'atendimento enfermagem',
    description: 'Serviço domiciliar',
    priceAmount: 18_000,
    currency: 'AOA',
    durationMinutes: 60,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  store.zones.push({
    id: nextUuid(),
    professionalProfileId: profileId,
    municipality: 'Luanda',
    zone: 'Maianga',
    normalizedKey: 'luanda::maianga',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  // Monday multi-interval availability in Africa/Luanda: 00:00-02:00 (0-120), 08:00-12:00 (480-720), 14:00-18:00 (840-1080)
  store.slots.push(
    {
      id: nextUuid(),
      professionalProfileId: profileId,
      dayOfWeek: 'MONDAY',
      startTime: '00:00',
      endTime: '02:00',
      startMinuteOfDay: 0,
      endMinuteOfDay: 120,
      timezone: 'Africa/Luanda',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: nextUuid(),
      professionalProfileId: profileId,
      dayOfWeek: 'MONDAY',
      startTime: '08:00',
      endTime: '12:00',
      startMinuteOfDay: 480,
      endMinuteOfDay: 720,
      timezone: 'Africa/Luanda',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: nextUuid(),
      professionalProfileId: profileId,
      dayOfWeek: 'MONDAY',
      startTime: '14:00',
      endTime: '18:00',
      startMinuteOfDay: 840,
      endMinuteOfDay: 1080,
      timezone: 'Africa/Luanda',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  );
  const token = app.jwt.sign({
    sub: userId,
    email,
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    tokenType: 'access',
  });
  return { userId, profileId, serviceId, token };
}

describe('Phase 06 HTTP Integration Tests — Agenda Real, Appointments, Calendar Blocks & Conflict Prevention', () => {
  beforeAll(async () => {
    app = await buildApp();
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  beforeEach(() => {
    store.reset();
    seedBaseActors();
    setupSpies();
  });

  it('requires preferredDate, enforces Africa/Luanda availability & day shift, and creates Appointment on accept using snapshot duration', async () => {
    const patient = createPatientActor('pat1@lobasy.ao', 'Maria Silva');
    const prof = createProfessionalActor('prof1@lobasy.ao', 'Dr. João Costa');

    // Missing preferredDate -> 400
    const missingDateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
      },
    });
    expect(missingDateRes.statusCode).toBe(400);

    // Inside lunch gap (12:30-13:30 Africa/Luanda = 11:30-12:30 UTC Monday) -> 409 OUTSIDE_AVAILABILITY_SCHEDULE
    const lunchTime = futureMondayUtc(11, 30);
    const lunchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: lunchTime.toISOString(),
      },
    });
    expect(lunchRes.statusCode).toBe(409);
    expect(lunchRes.json<{ error: { code: string } }>().error.code).toBe(
      'OUTSIDE_AVAILABILITY_SCHEDULE',
    );

    // Day-shift boundary: Sunday 23:00 UTC is Monday 00:00 Africa/Luanda -> fits Monday 00:00-02:00 slot!
    const mondayStart = futureMondayUtc(8, 0); // Monday 08:00 UTC
    const sundayNightUtc = new Date(mondayStart.getTime() - 9 * 3_600_000); // Sunday 23:00 UTC = Monday 00:00 Luanda
    const dayShiftRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: sundayNightUtc.toISOString(),
      },
    });
    expect(dayShiftRes.statusCode).toBe(201);

    const reqId = dayShiftRes.json<{ data: { serviceRequest: { id: string } } }>().data
      .serviceRequest.id;

    // PENDING request must NOT appear in appointments yet
    const profApptsBefore = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/appointments',
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(profApptsBefore.statusCode).toBe(200);
    expect(
      profApptsBefore.json<{ data: { appointments: unknown[] } }>().data.appointments,
    ).toHaveLength(0);

    // Alter service duration to 30m before accept -> Appointment MUST still use snapshot 60m!
    const storedService = store.services.find((s) => s.id === prof.serviceId);
    if (storedService) storedService.durationMinutes = 30;

    // Accept -> 200 and reserves 60-minute Appointment
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(acceptRes.statusCode).toBe(200);
    const acceptedSr = acceptRes.json<{
      data: {
        serviceRequest: {
          appointment: { id: string; startAt: string; endAt: string; status: string };
        };
      };
    }>().data.serviceRequest;
    expect(acceptedSr.appointment.status).toBe('SCHEDULED');
    expect(
      new Date(acceptedSr.appointment.endAt).getTime() -
        new Date(acceptedSr.appointment.startAt).getTime(),
    ).toBe(60 * 60_000);

    // Another patient trying an overlapping time fails with 409 APPOINTMENT_CONFLICT
    const patient2 = createPatientActor('pat2@lobasy.ao', 'Paulo Mendes');
    const overlapCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient2.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: new Date(sundayNightUtc.getTime() + 30 * 60_000).toISOString(),
      },
    });
    expect(overlapCreate.statusCode).toBe(409);
    expect(overlapCreate.json<{ error: { code: string } }>().error.code).toBe(
      'APPOINTMENT_CONFLICT',
    );

    // Adjacent [00:00, 01:00) + [01:00, 02:00) Luanda succeeds!
    const adjacentRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient2.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: new Date(sundayNightUtc.getTime() + 60 * 60_000).toISOString(),
      },
    });
    expect(adjacentRes.statusCode).toBe(201);
  });

  it('synchronizes Appointment through IN_PROGRESS -> COMPLETED and CANCELLED (releasing slot for rebooking)', async () => {
    const patient = createPatientActor('patlife@lobasy.ao', 'Ana Tavares');
    const prof = createProfessionalActor('proflife@lobasy.ao', 'Dra. Beatriz Lemos');
    const startAt = futureMondayUtc(8, 0); // 09:00-10:00 Africa/Luanda

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: startAt.toISOString(),
      },
    });
    const req1Id = createRes.json<{ data: { serviceRequest: { id: string } } }>().data
      .serviceRequest.id;

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req1Id}/accept`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    const appt1Id = acceptRes.json<{
      data: { serviceRequest: { appointment: { id: string } } };
    }>().data.serviceRequest.appointment.id;

    // Professional sees patient phone when SCHEDULED
    const profDetailScheduled = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/me/appointments/${appt1Id}`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(profDetailScheduled.statusCode).toBe(200);
    expect(
      profDetailScheduled.json<{ data: { appointment: { patient: { phone: string | null } } } }>()
        .data.appointment.patient.phone,
    ).toBe('+244923111000');

    // Start -> IN_PROGRESS
    await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req1Id}/start`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    const patDetailInProgress = await app.inject({
      method: 'GET',
      url: `/api/v1/patients/me/appointments/${appt1Id}`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(
      patDetailInProgress.json<{ data: { appointment: { status: string } } }>().data.appointment
        .status,
    ).toBe('IN_PROGRESS');

    // Complete -> COMPLETED (patient phone hidden again, history preserved)
    await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req1Id}/complete`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    const profDetailCompleted = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/me/appointments/${appt1Id}`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(
      profDetailCompleted.json<{
        data: { appointment: { status: string; patient: { phone: string | null } } };
      }>().data.appointment,
    ).toMatchObject({ status: 'COMPLETED', patient: { phone: null } });

    // Slot 2: 09:00 UTC (10:00 Luanda) accepted -> cancelled -> slot freed for patient 2!
    const slot2 = futureMondayUtc(9, 0);
    const req2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: slot2.toISOString(),
      },
    });
    const req2Id = req2Res.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;
    const acc2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req2Id}/accept`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(acc2Res.statusCode).toBe(200);

    const cancel2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${req2Id}/cancel`,
      headers: { authorization: `Bearer ${patient.token}` },
      payload: { reason: 'Remarcação para outro dia' },
    });
    expect(cancel2Res.statusCode).toBe(200);
    expect(
      cancel2Res.json<{ data: { serviceRequest: { appointment: { status: string } } } }>().data
        .serviceRequest.appointment.status,
    ).toBe('CANCELLED');

    // Another patient can now book & professional can accept the released slot2!
    const patient2 = createPatientActor('patrebook@lobasy.ao', 'Carlos Dantas');
    const req3Res = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient2.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: slot2.toISOString(),
      },
    });
    expect(req3Res.statusCode).toBe(201);
    const req3Id = req3Res.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;
    const acc3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req3Id}/accept`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(acc3Res.statusCode).toBe(200);
  });

  it('manages calendar blocks (blocks new requests, rejects over active appointments, allows overlapping blocks, deactivates future blocks cleanly)', async () => {
    const patient = createPatientActor('patblk@lobasy.ao', 'Rita Lopes');
    const prof = createProfessionalActor('profblk@lobasy.ao', 'Dr. Rui Pires');

    // 1. Create calendar block on Monday 14:00-16:00 Luanda (13:00-15:00 UTC)
    const blockStart = futureMondayUtc(13, 0);
    const blockEnd = futureMondayUtc(15, 0);
    const block1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/calendar/blocks',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        startAt: blockStart.toISOString(),
        endAt: blockEnd.toISOString(),
        type: 'EXTERNAL_APPOINTMENT',
        reason: 'Turno na Clínica Girassol',
      },
    });
    expect(block1Res.statusCode).toBe(201);
    const block1Id = block1Res.json<{ data: { calendarBlock: { id: string } } }>().data
      .calendarBlock.id;

    // 2. Overlapping second block (14:00-15:30 UTC) IS allowed!
    const block2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/calendar/blocks',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        startAt: futureMondayUtc(14, 0).toISOString(),
        endAt: futureMondayUtc(15, 30).toISOString(),
        type: 'MANUAL_BLOCK',
        reason: 'Almoço prolongado',
      },
    });
    expect(block2Res.statusCode).toBe(201);
    const block2Id = block2Res.json<{ data: { calendarBlock: { id: string } } }>().data
      .calendarBlock.id;

    // 3. Request overlapping block1 is rejected with 409 CALENDAR_BLOCK_CONFLICT
    const blockedReqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: blockStart.toISOString(),
      },
    });
    expect(blockedReqRes.statusCode).toBe(409);
    expect(blockedReqRes.json<{ error: { code: string } }>().error.code).toBe(
      'CALENDAR_BLOCK_CONFLICT',
    );

    // 4. Deactivate both future blocks -> slot opens cleanly while blocks remain in history with isActive=false
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/calendar/blocks/${block1Id}/deactivate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/calendar/blocks/${block2Id}/deactivate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });

    const listAllBlocks = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/calendar/blocks',
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(listAllBlocks.statusCode).toBe(200);
    expect(
      listAllBlocks.json<{ data: { calendarBlocks: { isActive: boolean }[] } }>().data
        .calendarBlocks,
    ).toHaveLength(2);

    // Now booking succeeds and cannot be overwritten by a new block (409 APPOINTMENT_CONFLICT)
    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.token}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: blockStart.toISOString(),
      },
    });
    expect(reqRes.statusCode).toBe(201);
    const reqId = reqRes.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;
    await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${prof.token}` },
    });

    const conflictBlockRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/calendar/blocks',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        startAt: blockStart.toISOString(),
        endAt: futureMondayUtc(14, 0).toISOString(),
        type: 'MANUAL_BLOCK',
        reason: 'Tentativa em cima de agendamento confirmado',
      },
    });
    expect(conflictBlockRes.statusCode).toBe(409);
    expect(conflictBlockRes.json<{ error: { code: string } }>().error.code).toBe(
      'APPOINTMENT_CONFLICT',
    );
  });

  it('enforces historical preferredDate=null guard (409 SERVICE_REQUEST_MISSING_SCHEDULE_DATE), RBAC, IDOR, and blocks direct appointment tampering', async () => {
    const patientA = createPatientActor('pata@lobasy.ao', 'Patient A');
    const patientB = createPatientActor('patb@lobasy.ao', 'Patient B');
    const profA = createProfessionalActor('profa@lobasy.ao', 'Prof A');
    const profB = createProfessionalActor('profb@lobasy.ao', 'Prof B');

    // Insert historical request directly with preferredDate = null
    const historicalId = nextUuid();
    const now = new Date();
    store.serviceRequests.push({
      id: historicalId,
      patientProfileId: patientA.profileId,
      patientUserId: patientA.userId,
      professionalProfileId: profA.profileId,
      professionalUserId: profA.userId,
      serviceId: profA.serviceId,
      serviceName: 'Atendimento Histórico',
      serviceDescription: null,
      servicePriceAmount: 15_000,
      serviceCurrency: 'AOA',
      serviceDurationMinutes: 60,
      categoryId: CAT_ID,
      specialtyId: SPEC_ID,
      municipality: 'Luanda',
      zone: 'Maianga',
      normalizedZoneKey: 'luanda::maianga',
      addressReference: null,
      preferredDate: null,
      patientNotes: null,
      status: 'PENDING',
      version: 1,
      idempotencyKey: null,
      expiresAt: new Date(now.getTime() + 86_400_000),
      acceptedAt: null,
      rejectedAt: null,
      cancelledAt: null,
      expiredAt: null,
      startedAt: null,
      completedAt: null,
      rejectionReason: null,
      cancellationReason: null,
      cancelledByRole: null,
      createdAt: now,
      updatedAt: now,
    });

    const acceptHist = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${historicalId}/accept`,
      headers: { authorization: `Bearer ${profA.token}` },
    });
    expect(acceptHist.statusCode).toBe(409);
    expect(acceptHist.json<{ error: { code: string } }>().error.code).toBe(
      'SERVICE_REQUEST_MISSING_SCHEDULE_DATE',
    );

    // Valid booking for IDOR & RBAC checks
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patientA.token}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtc(8, 0).toISOString(),
      },
    });
    const reqId = createRes.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;
    const accRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${profA.token}` },
    });
    const apptId = accRes.json<{ data: { serviceRequest: { appointment: { id: string } } } }>().data
      .serviceRequest.appointment.id;

    // Cross-actor IDOR checks
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/patients/me/appointments/${apptId}`,
          headers: { authorization: `Bearer ${patientB.token}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/professionals/me/appointments/${apptId}`,
          headers: { authorization: `Bearer ${profB.token}` },
        })
      ).statusCode,
    ).toBe(403);

    // Patient B sees 0 appointments (isolation) and patientA cannot read professional calendar blocks
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/professionals/me/calendar/blocks',
          headers: { authorization: `Bearer ${patientA.token}` },
        })
      ).statusCode,
    ).toBe(403);

    // Direct appointment mutations rejected with 403
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/professionals/me/appointments/${apptId}`,
          headers: { authorization: `Bearer ${profA.token}` },
          payload: { status: 'COMPLETED' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/patients/me/appointments/${apptId}`,
          headers: { authorization: `Bearer ${patientA.token}` },
        })
      ).statusCode,
    ).toBe(403);
  });

  describe('GET /api/v1/professionals/:id/available-slots (GAP-P1-02)', () => {
    it('enforces auth (401), query validation (400), eligibility/ownership (404), and service config conflicts (409)', async () => {
      const patient = createPatientActor('pat.avail.auth@test.ao', 'Pat Avail');
      const profA = createProfessionalActor('prof.avail.a@test.ao', 'Dr. Avail A');
      const profB = createProfessionalActor('prof.avail.b@test.ao', 'Dr. Avail B');

      const monFrom = futureMondayUtc(7, 0).toISOString();
      const monTo = futureMondayUtc(11, 0).toISOString();

      // 1. Unauthenticated -> 401
      const unauth = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
      });
      expect(unauth.statusCode).toBe(401);

      // 2. Invalid JWT -> 401
      const badJwt = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
        headers: { authorization: 'Bearer invalid.jwt.token' },
      });
      expect(badJwt.statusCode).toBe(401);

      // 3. Invalid dates / missing timezone offset / malformed UUID / extra query param -> 400
      const badQueryCases = [
        `from=2026-11-23T08:00:00&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
        `from=2026-11-23&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
        `from=${encodeURIComponent(monFrom)}&serviceId=${profA.serviceId}`,
        `from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=not-a-uuid`,
        `from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}&extra=1`,
        // Inverted & equal range
        `from=${encodeURIComponent(monTo)}&to=${encodeURIComponent(monFrom)}&serviceId=${profA.serviceId}`,
        `from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monFrom)}&serviceId=${profA.serviceId}`,
        // > 14 days (14d + 1ms)
        `from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(new Date(new Date(monFrom).getTime() + 14 * 86_400_000 + 1).toISOString())}&serviceId=${profA.serviceId}`,
      ];

      for (const qs of badQueryCases) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/professionals/${profA.profileId}/available-slots?${qs}`,
          headers: { authorization: `Bearer ${patient.token}` },
        });
        expect(res.statusCode).toBe(400);
      }

      // Exact 14-day range is accepted (200)
      const exact14dRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(new Date(new Date(monFrom).getTime() + 14 * 86_400_000).toISOString())}&serviceId=${profA.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(exact14dRes.statusCode).toBe(200);

      // 4. Non-existent professional -> 404
      const missingProfRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${nextUuid()}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(missingProfRes.statusCode).toBe(404);

      // 5. Ineligible professionals -> 404 (no weekly slots; unapproved/inactive)
      store.slots = store.slots.filter((s) => s.professionalProfileId !== profB.profileId);
      const noSlotsProfRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profB.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profB.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(noSlotsProfRes.statusCode).toBe(404);

      const profRecordA = store.professionalProfiles.find((p) => p.id === profA.profileId);
      expect(profRecordA).toBeDefined();
      if (profRecordA) {
        profRecordA.verificationStatus = 'PENDING';
        const unapprovedRes = await app.inject({
          method: 'GET',
          url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profA.serviceId}`,
          headers: { authorization: `Bearer ${patient.token}` },
        });
        expect(unapprovedRes.statusCode).toBe(404);
        profRecordA.verificationStatus = 'APPROVED';
      }

      // 6. Non-existent serviceId & service belonging to another professional -> 404
      const missingServiceRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${nextUuid()}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(missingServiceRes.statusCode).toBe(404);

      const otherProfServiceRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${profB.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(otherProfServiceRes.statusCode).toBe(404);

      // 7. Own inactive / incompatible / invalid service -> 409
      const inactiveSvcId = nextUuid();
      store.services.push({
        id: inactiveSvcId,
        professionalProfileId: profA.profileId,
        categoryId: CAT_ID,
        specialtyId: SPEC_ID,
        name: 'Servico Inativo',
        normalizedName: 'servico inativo',
        description: 'Inativo',
        priceAmount: 10000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const inactiveSvcRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${inactiveSvcId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(inactiveSvcRes.statusCode).toBe(409);

      const mismatchSvcId = nextUuid();
      store.services.push({
        id: mismatchSvcId,
        professionalProfileId: profA.profileId,
        categoryId: nextUuid(),
        specialtyId: SPEC_ID,
        name: 'Servico Incompativel',
        normalizedName: 'servico incompativel',
        description: 'Outro ramo',
        priceAmount: 10000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const mismatchSvcRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${mismatchSvcId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(mismatchSvcRes.statusCode).toBe(409);
      expect(mismatchSvcRes.json<{ error: { code: string } }>().error.code).toBe(
        'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
      );

      const invalidDurationSvcId = nextUuid();
      store.services.push({
        id: invalidDurationSvcId,
        professionalProfileId: profA.profileId,
        categoryId: CAT_ID,
        specialtyId: SPEC_ID,
        name: 'Servico Duracao Invalida',
        normalizedName: 'servico duracao invalida',
        description: 'Duracao invalida',
        priceAmount: 10000,
        currency: 'AOA',
        durationMinutes: 0,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const invalidDurationRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profA.profileId}/available-slots?from=${encodeURIComponent(monFrom)}&to=${encodeURIComponent(monTo)}&serviceId=${invalidDurationSvcId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(invalidDurationRes.statusCode).toBe(409);
    });

    it('computes sorted non-PII slots by profileId & userId across PATIENT/PROFESSIONAL roles and respects occupancy rules', async () => {
      const patient = createPatientActor('pat.avail.slots@test.ao', 'Pat Avail Slots');
      const prof = createProfessionalActor('prof.avail.slots@test.ao', 'Dr. Avail Slots');
      const otherProf = createProfessionalActor('prof.avail.viewer@test.ao', 'Dr. Viewer');

      // Monday 08:00-12:00 Luanda == 07:00-11:00 UTC
      const monStartUtc = futureMondayUtc(7, 0);
      const monEndUtc = futureMondayUtc(11, 0);

      // Blockers that MUST block:
      // - SCHEDULED appointment 08:00-09:00 Luanda (07:00-08:00 UTC)
      // - IN_PROGRESS appointment 09:30-10:30 Luanda (08:30-09:30 UTC)
      // - Active block 11:00-11:30 Luanda (10:00-10:30 UTC)
      // Non-blockers that MUST NOT block:
      // - COMPLETED, CANCELLED, inactive block, PENDING ServiceRequest at 11:00-12:00 Luanda (10:00-11:00 UTC), actually put non-blockers around 09:00-10:00 / 10:30-12:00!
      // Let's keep 09:00-10:00? No: SCHEDULED 07:00-08:00 UTC blocks 07:00..07:45 UTC (08:00..08:45 Luanda).
      // Let's set:
      // - SCHEDULED at 07:00-08:00 UTC (08:00-09:00 Luanda)
      // - IN_PROGRESS at 08:30-09:30 UTC (09:30-10:30 Luanda) -> blocks 07:45..09:15 UTC (08:45..10:15 Luanda)
      //   wait: 08:00-09:00 UTC overlaps 08:30-09:30 UTC! So 08:00 UTC is blocked; 09:30 UTC (10:30 Luanda) is FREE if 10:30-11:30 Luanda is free!
      // - Active calendar block at 10:45-11:00 UTC (11:45-12:00 Luanda) -> blocks 10:00 UTC (11:00 Luanda)
      // - Non-blocking records overlapping 09:30-10:30 UTC (10:30-11:30 Luanda): COMPLETED appt, CANCELLED appt, inactive block, PENDING ServiceRequest
      // So ONLY free start in [07:00, 11:00) UTC for 60m service is 09:30 UTC (10:30-11:30 Luanda)!
      const now = new Date();
      store.appointments.push(
        {
          id: nextUuid(),
          serviceRequestId: nextUuid(),
          patientProfileId: patient.profileId,
          patientUserId: patient.userId,
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime()), // 07:00-08:00 UTC
          endAt: new Date(monStartUtc.getTime() + 60 * 60_000),
          timezone: 'Africa/Luanda',
          status: 'SCHEDULED',
          startedAt: null,
          completedAt: null,
          cancelledAt: null,
          cancellationReason: 'Motivo interno confidencial',
          cancelledByRole: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: nextUuid(),
          serviceRequestId: nextUuid(),
          patientProfileId: patient.profileId,
          patientUserId: patient.userId,
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime() + 90 * 60_000), // 08:30-09:30 UTC
          endAt: new Date(monStartUtc.getTime() + 150 * 60_000),
          timezone: 'Africa/Luanda',
          status: 'IN_PROGRESS',
          startedAt: now,
          completedAt: null,
          cancelledAt: null,
          cancellationReason: null,
          cancelledByRole: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: nextUuid(),
          serviceRequestId: nextUuid(),
          patientProfileId: patient.profileId,
          patientUserId: patient.userId,
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime() + 150 * 60_000), // 09:30-10:30 UTC (COMPLETED)
          endAt: new Date(monStartUtc.getTime() + 210 * 60_000),
          timezone: 'Africa/Luanda',
          status: 'COMPLETED',
          startedAt: now,
          completedAt: now,
          cancelledAt: null,
          cancellationReason: null,
          cancelledByRole: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: nextUuid(),
          serviceRequestId: nextUuid(),
          patientProfileId: patient.profileId,
          patientUserId: patient.userId,
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime() + 150 * 60_000), // 09:30-10:30 UTC (CANCELLED)
          endAt: new Date(monStartUtc.getTime() + 210 * 60_000),
          timezone: 'Africa/Luanda',
          status: 'CANCELLED',
          startedAt: null,
          completedAt: null,
          cancelledAt: now,
          cancellationReason: 'Paciente desistiu',
          cancelledByRole: 'PATIENT',
          createdAt: now,
          updatedAt: now,
        },
      );

      store.calendarBlocks.push(
        {
          id: nextUuid(),
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime() + 225 * 60_000), // 10:45-11:00 UTC active
          endAt: new Date(monEndUtc.getTime()),
          timezone: 'Africa/Luanda',
          type: 'UNAVAILABLE',
          reason: 'Bloqueio medico privado',
          isActive: true,
          cancelledAt: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: nextUuid(),
          professionalProfileId: prof.profileId,
          professionalUserId: prof.userId,
          startAt: new Date(monStartUtc.getTime() + 150 * 60_000), // 09:30-10:30 UTC inactive
          endAt: new Date(monStartUtc.getTime() + 210 * 60_000),
          timezone: 'Africa/Luanda',
          type: 'MANUAL_BLOCK',
          reason: 'Bloqueio desativado',
          isActive: false,
          cancelledAt: now,
          createdAt: now,
          updatedAt: now,
        },
      );

      const pendingReqRes = await app.inject({
        method: 'POST',
        url: '/api/v1/service-requests',
        headers: { authorization: `Bearer ${patient.token}` },
        payload: {
          professionalProfileId: prof.profileId,
          serviceId: prof.serviceId,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: new Date(monStartUtc.getTime() + 150 * 60_000).toISOString(),
          patientNotes: 'Notas confidenciais paciente',
        },
      });
      expect(pendingReqRes.statusCode).toBe(201);

      // PATIENT querying by ProfessionalProfile.id
      const patRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${prof.profileId}/available-slots?from=${encodeURIComponent(monStartUtc.toISOString())}&to=${encodeURIComponent(monEndUtc.toISOString())}&serviceId=${prof.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(patRes.statusCode).toBe(200);
      const parsed = AvailableSlotsResponseSchema.safeParse(patRes.json());
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;

      const expectedStart1 = new Date(monStartUtc.getTime() + 150 * 60_000); // 09:30 UTC (10:30 Luanda)
      const expectedEnd1 = new Date(monStartUtc.getTime() + 210 * 60_000);
      const expectedStart2 = new Date(monStartUtc.getTime() + 165 * 60_000); // 09:45 UTC (10:45 Luanda)
      const expectedEnd2 = new Date(monStartUtc.getTime() + 225 * 60_000);
      expect(parsed.data.data.professionalProfileId).toBe(prof.profileId);
      expect(parsed.data.data.slots).toEqual([
        {
          startAt: expectedStart1.toISOString(),
          endAt: expectedEnd1.toISOString(),
          localDate: expectedStart1.toISOString().slice(0, 10),
          localStartTime: '10:30',
          localEndTime: '11:30',
        },
        {
          startAt: expectedStart2.toISOString(),
          endAt: expectedEnd2.toISOString(),
          localDate: expectedStart2.toISOString().slice(0, 10),
          localStartTime: '10:45',
          localEndTime: '11:45',
        },
      ]);

      // Strict non-PII / no calendar-block or appointment metadata leak check
      const rawBody = patRes.json<Record<string, unknown>>();
      const rawData = rawBody['data'] as Record<string, unknown>;
      expect(Object.keys(rawData).sort()).toEqual([
        'professionalProfileId',
        'range',
        'service',
        'slots',
        'stepMinutes',
        'timezone',
      ]);
      const rawSlot = (rawData['slots'] as Record<string, unknown>[])[0];
      expect(rawSlot).toBeDefined();
      if (rawSlot) {
        expect(Object.keys(rawSlot).sort()).toEqual([
          'endAt',
          'localDate',
          'localEndTime',
          'localStartTime',
          'startAt',
        ]);
      }

      // PROFESSIONAL role querying by User.id across Monday afternoon (14:00-18:00 Luanda = 13:00-17:00 UTC)
      const afternoonStartUtc = futureMondayUtc(13, 0);
      const afternoonEndUtc = futureMondayUtc(17, 0);
      const profRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${prof.userId}/available-slots?from=${encodeURIComponent(afternoonStartUtc.toISOString())}&to=${encodeURIComponent(afternoonEndUtc.toISOString())}&serviceId=${prof.serviceId}`,
        headers: { authorization: `Bearer ${otherProf.token}` },
      });
      expect(profRes.statusCode).toBe(200);
      const profBody = AvailableSlotsResponseSchema.parse(profRes.json());
      expect(profBody.data.professionalProfileId).toBe(prof.profileId);
      // 14:00..17:00 Luanda starts every 15 min => 13 slots sorted ASC
      expect(profBody.data.slots).toHaveLength(13);
      for (let i = 1; i < profBody.data.slots.length; i += 1) {
        const prev = profBody.data.slots[i - 1];
        const curr = profBody.data.slots[i];
        if (prev && curr) {
          expect(new Date(curr.startAt).getTime()).toBeGreaterThan(
            new Date(prev.startAt).getTime(),
          );
        }
      }

      // Tuesday (day with no weekly slots) -> 200 with empty slots array
      const tueFrom = new Date(monStartUtc.getTime() + 86_400_000).toISOString();
      const tueTo = new Date(monEndUtc.getTime() + 86_400_000).toISOString();
      const emptyDayRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${prof.profileId}/available-slots?from=${encodeURIComponent(tueFrom)}&to=${encodeURIComponent(tueTo)}&serviceId=${prof.serviceId}`,
        headers: { authorization: `Bearer ${patient.token}` },
      });
      expect(emptyDayRes.statusCode).toBe(200);
      expect(emptyDayRes.json<{ data: { slots: unknown[] } }>().data.slots).toEqual([]);
    });
  });
});
