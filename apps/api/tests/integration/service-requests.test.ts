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
  RefreshSession,
  ServiceRequest,
  ServiceRequestEvent,
  User,
} from '@prisma/client';
import { buildApp } from '../../src/app.js';
import {
  authRepository,
  type CreateSessionData,
  type CreateUserData,
} from '../../src/modules/auth/infrastructure/auth.repository.js';
import { classificationRepository } from '../../src/modules/classifications/infrastructure/classification.repository.js';
import {
  profileRepository,
  type UpdateProfessionalProfileData,
} from '../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  offeringRepository,
  type CreateAvailabilitySlotData,
  type CreateServiceData,
  type CreateZoneData,
  type UpdateServiceData,
} from '../../src/modules/offerings/infrastructure/offering.repository.js';
import {
  serviceRequestRepository,
  type AcceptServiceRequestAndReserveAppointmentData,
  type CreateServiceRequestPersistenceData,
  type ListAdminServiceRequestsFilter,
  type ListServiceRequestsFilter,
  type PaginatedServiceRequestsResult,
  type TransitionServiceRequestPersistenceData,
} from '../../src/modules/service-requests/infrastructure/service-request.repository.js';
import type { ServiceRequestWithRelations } from '../../src/modules/service-requests/domain/service-request.types.js';
import {
  computeAppointmentEndAt,
  doDateIntervalsOverlap,
  validateIntervalAgainstWeeklyAvailability,
} from '../../src/modules/scheduling/domain/scheduling.types.js';
import { schedulingRepository } from '../../src/modules/scheduling/infrastructure/scheduling.repository.js';
import { auditService } from '../../src/modules/audit/audit.service.js';
import type { OutboxProcessor } from '../../src/modules/notifications/application/outbox-processor.js';
import { OutboxWorkerRunner } from '../../src/modules/notifications/application/outbox-worker.js';
import { buildServiceRequestOutboxKey } from '../../src/modules/notifications/domain/notification.types.js';
import type { OutboxRepository } from '../../src/modules/notifications/infrastructure/outbox.repository.js';
import { ServiceRequestExpirationScheduler } from '../../src/modules/service-requests/application/service-request-expiration.scheduler.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../src/shared/errors/index.js';

function futureMondayUtcIso(hourUtc = 9): string {
  const base = new Date(Date.now() + 7 * 86_400_000);
  const utcDay = base.getUTCDay(); // 0=Sun, 1=Mon
  const daysToMonday = (8 - utcDay) % 7;
  const target = new Date(base.getTime() + daysToMonday * 86_400_000);
  target.setUTCHours(hourUtc, 0, 0, 0);
  return target.toISOString();
}

class InMemoryPhase05Store {
  users: User[] = [];
  sessions: RefreshSession[] = [];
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
  outboxEvents: {
    id: string;
    idempotencyKey: string;
    eventType: string;
    aggregateId: string;
    recipientUserId: string;
    category: string;
  }[] = [];

  reset() {
    this.users = [];
    this.sessions = [];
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
    this.outboxEvents = [];
  }
}

const store = new InMemoryPhase05Store();
let app: FastifyInstance;

let uuidCounter = 1500;
function nextUuid(): string {
  uuidCounter += 1;
  const hex = uuidCounter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

const CAT_NURSING_ID = '11111111-1111-4111-8111-111111111501';
const SPEC_NURSING_GEN_ID = '22222222-2222-4222-8222-222222222501';

function hydrateProfessionalProfile(prof: ProfessionalProfile) {
  const user = store.users.find((u) => u.id === prof.userId);
  if (!user) return null;
  const category = prof.categoryId
    ? (store.categories.find((c) => c.id === prof.categoryId) ?? null)
    : null;
  const specialty = prof.specialtyId
    ? (store.specialties.find((s) => s.id === prof.specialtyId) ?? null)
    : null;
  const services = store.services
    .filter((s) => s.professionalProfileId === prof.id && s.isActive)
    .sort((a, b) => a.name.localeCompare(b.name));
  const serviceZones = store.zones
    .filter((z) => z.professionalProfileId === prof.id && z.isActive)
    .sort((a, b) => a.municipality.localeCompare(b.municipality));
  const availabilitySlots = store.slots
    .filter((s) => s.professionalProfileId === prof.id && s.isActive)
    .sort((a, b) => a.startMinuteOfDay - b.startMinuteOfDay);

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
  const patProfile = store.patientProfiles.find((p) => p.id === req.patientProfileId);
  if (!patProfile) return null;
  const patUser = store.users.find((u) => u.id === patProfile.userId);
  if (!patUser) return null;

  const profProfile = store.professionalProfiles.find((p) => p.id === req.professionalProfileId);
  if (!profProfile) return null;
  const profHydrated = hydrateProfessionalProfile(profProfile);
  if (!profHydrated) return null;

  const service = store.services.find((s) => s.id === req.serviceId);
  if (!service) return null;

  const events = store.serviceRequestEvents
    .filter((e) => e.serviceRequestId === req.id)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  const appointment = store.appointments.find((a) => a.serviceRequestId === req.id) ?? null;

  return {
    ...req,
    patientProfile: {
      ...patProfile,
      user: patUser,
    },
    professionalProfile: profHydrated,
    service,
    appointment,
    events,
  };
}

function setupRepositorySpies() {
  vi.restoreAllMocks();
  vi.spyOn(auditService, 'record').mockResolvedValue(undefined);

  // Auth Repository Spies
  vi.spyOn(authRepository, 'findUserByEmail').mockImplementation((email: string) => {
    const found = store.users.find((u) => u.email.toLowerCase() === email.toLowerCase());
    return Promise.resolve(found ?? null);
  });

  vi.spyOn(authRepository, 'findUserById').mockImplementation((id: string) => {
    const found = store.users.find((u) => u.id === id);
    return Promise.resolve(found ?? null);
  });

  vi.spyOn(authRepository, 'createUser').mockImplementation((data: CreateUserData) => {
    const createdAt = new Date();
    const user: User = {
      id: nextUuid(),
      name: data.name,
      email: data.email.toLowerCase(),
      phone: data.phone ?? null,
      passwordHash: data.passwordHash,
      role: data.role,
      status: 'ACTIVE',
      createdAt,
      updatedAt: createdAt,
    };
    store.users.push(user);

    if (data.role === 'PATIENT') {
      store.patientProfiles.push({
        id: nextUuid(),
        userId: user.id,
        municipality: data.patientProfile?.municipality ?? null,
        zone: data.patientProfile?.zone ?? null,
        createdAt,
        updatedAt: createdAt,
      });
    } else if (data.role === 'PROFESSIONAL') {
      store.professionalProfiles.push({
        id: nextUuid(),
        userId: user.id,
        categoryId: data.professionalProfile?.categoryId ?? null,
        specialtyId: data.professionalProfile?.specialtyId ?? null,
        municipality: data.professionalProfile?.municipality ?? null,
        zone: data.professionalProfile?.zone ?? null,
        yearsOfExperience: data.professionalProfile?.yearsOfExperience ?? null,
        publicPhotoUrl: data.professionalProfile?.publicPhotoUrl ?? null,
        publicContactEnabled: data.professionalProfile?.publicContactEnabled ?? false,
        isActive: true,
        isAdminDeactivated: false,
        verificationStatus: 'NOT_SUBMITTED',
        createdAt,
        updatedAt: createdAt,
      });
    }

    return Promise.resolve(user);
  });

  vi.spyOn(authRepository, 'createRefreshSession').mockImplementation((data: CreateSessionData) => {
    const now = new Date();
    const session: RefreshSession = {
      id: nextUuid(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      revokedAt: null,
      replacedBySessionId: null,
      ipAddress: data.ipAddress ?? null,
      userAgent: data.userAgent ?? null,
      createdAt: now,
      lastUsedAt: now,
    };
    store.sessions.push(session);
    return Promise.resolve(session);
  });

  // Classification Spies
  vi.spyOn(classificationRepository, 'findCategoryById').mockImplementation((id: string) => {
    return Promise.resolve(store.categories.find((c) => c.id === id) ?? null);
  });

  vi.spyOn(classificationRepository, 'findSpecialtyById').mockImplementation((id: string) => {
    const spec = store.specialties.find((s) => s.id === id);
    if (!spec) return Promise.resolve(null);
    const cat = store.categories.find((c) => c.id === spec.categoryId);
    if (!cat) return Promise.resolve(null);
    return Promise.resolve({ ...spec, category: cat });
  });

  // Profile Spies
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
      if (!prof) return Promise.resolve(null);
      return Promise.resolve(hydrateProfessionalProfile(prof));
    },
  );

  vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockImplementation(
    (idOrUserId: string) => {
      const prof = store.professionalProfiles.find(
        (p) => p.id === idOrUserId || p.userId === idOrUserId,
      );
      if (!prof) return Promise.resolve(null);
      return Promise.resolve(hydrateProfessionalProfile(prof));
    },
  );

  vi.spyOn(profileRepository, 'updateProfessionalProfileByUserId').mockImplementation(
    (userId: string, data: UpdateProfessionalProfileData) => {
      const prof = store.professionalProfiles.find((p) => p.userId === userId);
      if (!prof) throw new Error('Professional profile not found');
      if (data.categoryId !== undefined) prof.categoryId = data.categoryId;
      if (data.specialtyId !== undefined) prof.specialtyId = data.specialtyId;
      if (data.municipality !== undefined) prof.municipality = data.municipality;
      if (data.zone !== undefined) prof.zone = data.zone;
      if (data.yearsOfExperience !== undefined) prof.yearsOfExperience = data.yearsOfExperience;
      if (data.publicPhotoUrl !== undefined) prof.publicPhotoUrl = data.publicPhotoUrl;
      if (data.publicContactEnabled !== undefined)
        prof.publicContactEnabled = data.publicContactEnabled;
      if (data.isActive !== undefined) prof.isActive = data.isActive;
      if (data.isAdminDeactivated !== undefined) prof.isAdminDeactivated = data.isAdminDeactivated;
      prof.updatedAt = new Date();
      const hydrated = hydrateProfessionalProfile(prof);
      if (!hydrated) throw new Error('Failed to hydrate professional profile');
      return Promise.resolve(hydrated);
    },
  );

  vi.spyOn(profileRepository, 'setProfessionalAdminDeactivationById').mockImplementation(
    (profileId: string, isAdminDeactivated: boolean) => {
      const prof = store.professionalProfiles.find((p) => p.id === profileId);
      if (!prof) throw new NotFoundError('Professional profile not found');
      prof.isAdminDeactivated = isAdminDeactivated;
      prof.updatedAt = new Date();
      const hydrated = hydrateProfessionalProfile(prof);
      if (!hydrated) throw new Error('Failed to hydrate professional profile');
      return Promise.resolve(hydrated);
    },
  );

  vi.spyOn(profileRepository, 'setProfessionalUserStatusByProfileId').mockImplementation(
    (profileId: string, userId: string, status: 'ACTIVE' | 'SUSPENDED') => {
      const user = store.users.find((u) => u.id === userId);
      if (!user) throw new NotFoundError('User not found');
      user.status = status;
      user.updatedAt = new Date();
      const prof = store.professionalProfiles.find((p) => p.id === profileId);
      if (!prof) throw new NotFoundError('Professional profile not found');
      const hydrated = hydrateProfessionalProfile(prof);
      if (!hydrated) throw new Error('Failed to hydrate professional profile');
      return Promise.resolve(hydrated);
    },
  );

  // Offering Spies
  vi.spyOn(offeringRepository, 'findServiceById').mockImplementation((serviceId: string) => {
    return Promise.resolve(store.services.find((s) => s.id === serviceId) ?? null);
  });

  vi.spyOn(offeringRepository, 'findServiceByNormalizedName').mockImplementation(
    (professionalProfileId: string, normalizedName: string) => {
      return Promise.resolve(
        store.services.find(
          (s) =>
            s.professionalProfileId === professionalProfileId &&
            s.normalizedName === normalizedName,
        ) ?? null,
      );
    },
  );

  vi.spyOn(offeringRepository, 'createService').mockImplementation((data: CreateServiceData) => {
    const now = new Date();
    const created: ProfessionalService = {
      id: nextUuid(),
      professionalProfileId: data.professionalProfileId,
      categoryId: data.categoryId,
      specialtyId: data.specialtyId,
      name: data.name,
      normalizedName: data.normalizedName,
      description: data.description ?? null,
      priceAmount: data.priceAmount,
      currency: data.currency ?? 'AOA',
      durationMinutes: data.durationMinutes,
      isActive: data.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };
    store.services.push(created);
    return Promise.resolve(created);
  });

  vi.spyOn(offeringRepository, 'updateService').mockImplementation(
    (serviceId: string, data: UpdateServiceData) => {
      const svc = store.services.find((s) => s.id === serviceId);
      if (!svc) throw new NotFoundError('Service not found');
      if (data.name !== undefined) svc.name = data.name;
      if (data.normalizedName !== undefined) svc.normalizedName = data.normalizedName;
      if (data.description !== undefined) svc.description = data.description;
      if (data.priceAmount !== undefined) svc.priceAmount = data.priceAmount;
      if (data.durationMinutes !== undefined) svc.durationMinutes = data.durationMinutes;
      if (data.isActive !== undefined) svc.isActive = data.isActive;
      svc.updatedAt = new Date();
      return Promise.resolve(svc);
    },
  );

  vi.spyOn(offeringRepository, 'findZoneByNormalizedKey').mockImplementation(
    (professionalProfileId: string, normalizedKey: string) => {
      return Promise.resolve(
        store.zones.find(
          (z) =>
            z.professionalProfileId === professionalProfileId && z.normalizedKey === normalizedKey,
        ) ?? null,
      );
    },
  );

  vi.spyOn(offeringRepository, 'findZoneById').mockImplementation((zoneId: string) => {
    return Promise.resolve(store.zones.find((z) => z.id === zoneId) ?? null);
  });

  vi.spyOn(offeringRepository, 'createZone').mockImplementation((data: CreateZoneData) => {
    const now = new Date();
    const zone: ProfessionalServiceZone = {
      id: nextUuid(),
      professionalProfileId: data.professionalProfileId,
      municipality: data.municipality,
      zone: data.zone,
      normalizedKey: data.normalizedKey,
      isActive: data.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };
    store.zones.push(zone);
    return Promise.resolve(zone);
  });

  vi.spyOn(offeringRepository, 'listAvailabilitySlotsByProfileId').mockImplementation(
    (professionalProfileId: string) => {
      return Promise.resolve(
        store.slots.filter((s) => s.professionalProfileId === professionalProfileId),
      );
    },
  );

  vi.spyOn(offeringRepository, 'createAvailabilitySlotAtomic').mockImplementation(
    (data: CreateAvailabilitySlotData) => {
      const now = new Date();
      const slot: ProfessionalAvailabilitySlot = {
        id: nextUuid(),
        professionalProfileId: data.professionalProfileId,
        dayOfWeek: data.dayOfWeek,
        startTime: data.startTime,
        endTime: data.endTime,
        startMinuteOfDay: data.startMinuteOfDay,
        endMinuteOfDay: data.endMinuteOfDay,
        timezone: data.timezone ?? 'Africa/Luanda',
        isActive: data.isActive ?? true,
        createdAt: now,
        updatedAt: now,
      };
      store.slots.push(slot);
      return Promise.resolve(slot);
    },
  );

  vi.spyOn(offeringRepository, 'replaceWeeklyAvailabilityAtomic').mockImplementation(
    (professionalProfileId: string, slots: CreateAvailabilitySlotData[]) => {
      const now = new Date();
      for (const existing of store.slots) {
        if (existing.professionalProfileId === professionalProfileId && existing.isActive) {
          existing.isActive = false;
          existing.updatedAt = now;
        }
      }
      for (const s of slots) {
        const match = store.slots.find(
          (ex) =>
            ex.professionalProfileId === professionalProfileId &&
            ex.dayOfWeek === s.dayOfWeek &&
            ex.startMinuteOfDay === s.startMinuteOfDay &&
            ex.endMinuteOfDay === s.endMinuteOfDay,
        );
        if (match) {
          match.isActive = s.isActive ?? true;
          match.updatedAt = now;
        } else {
          store.slots.push({
            id: nextUuid(),
            professionalProfileId,
            dayOfWeek: s.dayOfWeek,
            startTime: s.startTime,
            endTime: s.endTime,
            startMinuteOfDay: s.startMinuteOfDay,
            endMinuteOfDay: s.endMinuteOfDay,
            timezone: s.timezone ?? 'Africa/Luanda',
            isActive: s.isActive ?? true,
            createdAt: now,
            updatedAt: now,
          });
        }
      }
      return Promise.resolve(
        store.slots.filter((s) => s.professionalProfileId === professionalProfileId),
      );
    },
  );

  // SchedulingRepository Spies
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

  // ServiceRequestRepository Spies (simulating atomic CAS & append-only events)
  vi.spyOn(serviceRequestRepository, 'findByIdWithRelations').mockImplementation((id: string) => {
    const found = store.serviceRequests.find((r) => r.id === id);
    if (!found) return Promise.resolve(null);
    return Promise.resolve(hydrateServiceRequest(found));
  });

  vi.spyOn(serviceRequestRepository, 'findByIdempotencyKey').mockImplementation(
    (patientUserId: string, idempotencyKey: string) => {
      const found = store.serviceRequests.find(
        (r) => r.patientUserId === patientUserId && r.idempotencyKey === idempotencyKey,
      );
      if (!found) return Promise.resolve(null);
      return Promise.resolve(hydrateServiceRequest(found));
    },
  );

  vi.spyOn(serviceRequestRepository, 'createServiceRequestAtomic').mockImplementation(
    (data: CreateServiceRequestPersistenceData) => {
      if (data.idempotencyKey) {
        const existingByKey = store.serviceRequests.find(
          (r) => r.patientUserId === data.patientUserId && r.idempotencyKey === data.idempotencyKey,
        );
        if (existingByKey) {
          const hydrated = hydrateServiceRequest(existingByKey);
          if (!hydrated) throw new Error('Failed to hydrate service request');
          return Promise.resolve({
            request: hydrated,
            idempotentReplay: true,
          });
        }
      }

      const activeDuplicate = store.serviceRequests.find(
        (r) =>
          r.patientProfileId === data.patientProfileId &&
          r.professionalProfileId === data.professionalProfileId &&
          r.serviceId === data.serviceId &&
          r.status === 'PENDING' &&
          r.expiresAt.getTime() > data.now.getTime(),
      );
      if (activeDuplicate) {
        return Promise.reject(
          new ConflictError(
            'An active pending service request already exists for this professional and service',
          ),
        );
      }

      const reqId = nextUuid();
      const created: ServiceRequest = {
        id: reqId,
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

      const event: ServiceRequestEvent = {
        id: nextUuid(),
        serviceRequestId: reqId,
        previousStatus: null,
        newStatus: 'PENDING',
        eventType: 'CREATED',
        actorUserId: data.patientUserId,
        actorType: 'PATIENT',
        reason: null,
        metadata: {
          serviceId: data.serviceId,
          servicePriceAmount: data.servicePriceAmount,
          serviceCurrency: data.serviceCurrency,
        },
        createdAt: data.now,
      };

      store.serviceRequests.push(created);
      store.serviceRequestEvents.push(event);

      const hydrated = hydrateServiceRequest(created);
      if (!hydrated) throw new Error('Failed to hydrate service request');

      return Promise.resolve({
        request: hydrated,
        idempotentReplay: false,
      });
    },
  );

  vi.spyOn(
    serviceRequestRepository,
    'acceptServiceRequestAndReserveAppointmentAtomic',
  ).mockImplementation((data: AcceptServiceRequestAndReserveAppointmentData) => {
    const profUser = store.users.find((u) => u.id === data.actorUserId);
    if (!profUser || profUser.status === 'SUSPENDED') {
      return Promise.reject(
        new ForbiddenError('Suspended professionals cannot accept or modify service requests'),
      );
    }

    const target = store.serviceRequests.find((r) => r.id === data.requestId);
    if (!target) {
      return Promise.reject(new NotFoundError('Service request not found'));
    }

    if (
      target.status !== 'PENDING' ||
      target.version !== data.expectedVersion ||
      target.expiresAt.getTime() <= data.now.getTime()
    ) {
      return Promise.reject(
        new ConflictError(
          'Service request acceptance failed due to concurrent state modification or expiration',
        ),
      );
    }

    if (!target.preferredDate) {
      return Promise.reject(
        new ConflictError(
          'Service request has no scheduled preferredDate and cannot create an appointment',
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
        new ConflictError('Calendar block conflict', [], 'CALENDAR_BLOCK_CONFLICT'),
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
        new ConflictError('Overlapping active appointment', [], 'APPOINTMENT_CONFLICT'),
      );
    }

    target.status = 'ACCEPTED';
    target.version += 1;
    target.acceptedAt = data.now;
    target.updatedAt = data.now;

    const appt: Appointment = {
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
    };
    store.appointments.push(appt);

    store.serviceRequestEvents.push({
      id: nextUuid(),
      serviceRequestId: target.id,
      previousStatus: 'PENDING',
      newStatus: 'ACCEPTED',
      eventType: 'ACCEPTED',
      actorUserId: data.actorUserId,
      actorType: 'PROFESSIONAL',
      reason: data.reason ?? null,
      metadata: {
        appointmentId: appt.id,
      },
      createdAt: data.now,
    });

    const hydrated = hydrateServiceRequest(target);
    if (!hydrated) throw new Error('Failed to hydrate service request');
    return Promise.resolve(hydrated);
  });

  vi.spyOn(serviceRequestRepository, 'transitionStatusAtomic').mockImplementation(
    (data: TransitionServiceRequestPersistenceData) => {
      if (data.actorType === 'PROFESSIONAL' && data.actorUserId) {
        const profUser = store.users.find((u) => u.id === data.actorUserId);
        if (!profUser || profUser.status === 'SUSPENDED') {
          return Promise.reject(
            new ForbiddenError('Suspended professionals cannot accept or modify service requests'),
          );
        }
      }

      const target = store.serviceRequests.find((r) => r.id === data.requestId);
      if (!target) {
        return Promise.reject(new NotFoundError('Service request not found'));
      }

      // Atomic Compare-And-Swap check
      if (target.status !== data.expectedCurrentStatus || target.version !== data.expectedVersion) {
        return Promise.reject(
          new ConflictError(
            `Service request transition from ${data.expectedCurrentStatus} to ${data.newStatus} failed due to concurrent state modification`,
          ),
        );
      }

      if (
        data.expectedCurrentStatus === 'PENDING' &&
        data.newStatus !== 'EXPIRED' &&
        target.expiresAt.getTime() <= data.now.getTime()
      ) {
        return Promise.reject(
          new ConflictError('Service request has expired before the transition could complete'),
        );
      }

      target.status = data.newStatus;
      target.version += 1;
      target.updatedAt = data.now;

      if (data.newStatus === 'ACCEPTED') target.acceptedAt = data.now;
      if (data.newStatus === 'REJECTED') {
        target.rejectedAt = data.now;
        target.rejectionReason = data.reason ?? null;
      }
      if (data.newStatus === 'CANCELLED') {
        target.cancelledAt = data.now;
        target.cancellationReason = data.reason ?? null;
        target.cancelledByRole = data.cancelledByRole ?? null;
      }
      if (data.newStatus === 'EXPIRED') target.expiredAt = data.now;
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

      store.serviceRequestEvents.push({
        id: nextUuid(),
        serviceRequestId: target.id,
        previousStatus: data.expectedCurrentStatus,
        newStatus: data.newStatus,
        eventType: data.eventType,
        actorUserId: data.actorUserId,
        actorType: data.actorType,
        reason: data.reason ?? null,
        metadata: null,
        createdAt: data.now,
      });

      const hydrated = hydrateServiceRequest(target);
      if (!hydrated) throw new Error('Failed to hydrate service request');
      return Promise.resolve(hydrated);
    },
  );

  vi.spyOn(serviceRequestRepository, 'expireOverdueRequestsAtomic').mockImplementation((params) => {
    const now = params?.now ?? new Date();
    const batchSize = params?.requestId ? 1 : (params?.batchSize ?? 25);
    const maxRequests = params?.requestId ? 1 : (params?.maxRequests ?? 100);
    let remaining = maxRequests;
    let totalCount = 0;

    while (remaining > 0) {
      if (params?.shouldContinue && !params.shouldContinue()) {
        break;
      }
      const limit = Math.min(batchSize, remaining);
      const matching = store.serviceRequests
        .filter((req) => {
          if (req.status !== 'PENDING') return false;
          if (req.expiresAt.getTime() > now.getTime()) return false;
          if (params?.requestId && req.id !== params.requestId) return false;
          if (params?.patientProfileId && req.patientProfileId !== params.patientProfileId) {
            return false;
          }
          if (
            params?.professionalProfileId &&
            req.professionalProfileId !== params.professionalProfileId
          ) {
            return false;
          }
          return true;
        })
        .slice(0, limit);

      let expiredInBatch = 0;
      let outboxInBatch = 0;

      for (const req of matching) {
        req.status = 'EXPIRED';
        req.version += 1;
        req.expiredAt = now;
        req.updatedAt = now;

        const eventId = nextUuid();
        store.serviceRequestEvents.push({
          id: eventId,
          serviceRequestId: req.id,
          previousStatus: 'PENDING',
          newStatus: 'EXPIRED',
          eventType: 'EXPIRED',
          actorUserId: null,
          actorType: 'SYSTEM',
          reason: 'Service request expired after reaching TTL deadline',
          metadata: null,
          createdAt: now,
        });

        if (req.patientUserId !== req.professionalUserId) {
          const targets = [
            { recipientUserId: req.patientUserId, category: 'BOOKING_CRITICAL' },
            { recipientUserId: req.professionalUserId, category: 'EXPIRATION_NOTICES' },
          ] as const;
          for (const target of targets) {
            const key = buildServiceRequestOutboxKey({
              serviceRequestId: req.id,
              serviceRequestEventId: eventId,
              version: req.version,
              recipientUserId: target.recipientUserId,
              eventType: 'SERVICE_REQUEST_EXPIRED',
            });
            if (!store.outboxEvents.some((o) => o.idempotencyKey === key)) {
              store.outboxEvents.push({
                id: nextUuid(),
                idempotencyKey: key,
                eventType: 'SERVICE_REQUEST_EXPIRED',
                aggregateId: req.id,
                recipientUserId: target.recipientUserId,
                category: target.category,
              });
              outboxInBatch += 1;
            }
          }
        }

        expiredInBatch += 1;
      }

      params?.onBatch?.({
        acquiredCount: matching.length,
        expiredCount: expiredInBatch,
        outboxEventsCreatedCount: outboxInBatch,
      });
      totalCount += expiredInBatch;

      if (matching.length === 0 || matching.length < limit) {
        break;
      }
      remaining -= matching.length;
    }

    return Promise.resolve(totalCount);
  });

  vi.spyOn(serviceRequestRepository, 'listByPatientProfile').mockImplementation(
    (patientProfileId: string, filter: ListServiceRequestsFilter) => {
      const filtered = store.serviceRequests
        .filter((r) => {
          if (r.patientProfileId !== patientProfileId) return false;
          if (filter.status && r.status !== filter.status) return false;
          if (filter.fromDate && r.createdAt.getTime() < filter.fromDate.getTime()) return false;
          if (filter.toDate && r.createdAt.getTime() > filter.toDate.getTime()) return false;
          return true;
        })
        .sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          if (timeDiff !== 0) return timeDiff;
          return a.id.localeCompare(b.id);
        });

      const skip = (filter.page - 1) * filter.limit;
      const items = filtered
        .slice(skip, skip + filter.limit)
        .map((r) => hydrateServiceRequest(r))
        .filter((r): r is ServiceRequestWithRelations => r !== null);

      return Promise.resolve<PaginatedServiceRequestsResult>({
        items,
        total: filtered.length,
      });
    },
  );

  vi.spyOn(serviceRequestRepository, 'listByProfessionalProfile').mockImplementation(
    (professionalProfileId: string, filter: ListServiceRequestsFilter) => {
      const filtered = store.serviceRequests
        .filter((r) => {
          if (r.professionalProfileId !== professionalProfileId) return false;
          if (filter.status && r.status !== filter.status) return false;
          if (filter.fromDate && r.createdAt.getTime() < filter.fromDate.getTime()) return false;
          if (filter.toDate && r.createdAt.getTime() > filter.toDate.getTime()) return false;
          return true;
        })
        .sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          if (timeDiff !== 0) return timeDiff;
          return a.id.localeCompare(b.id);
        });

      const skip = (filter.page - 1) * filter.limit;
      const items = filtered
        .slice(skip, skip + filter.limit)
        .map((r) => hydrateServiceRequest(r))
        .filter((r): r is ServiceRequestWithRelations => r !== null);

      return Promise.resolve<PaginatedServiceRequestsResult>({
        items,
        total: filtered.length,
      });
    },
  );

  vi.spyOn(serviceRequestRepository, 'listAllForAdmin').mockImplementation(
    (filter: ListAdminServiceRequestsFilter) => {
      const filtered = store.serviceRequests
        .filter((r) => {
          if (filter.status && r.status !== filter.status) return false;
          if (filter.patientProfileId && r.patientProfileId !== filter.patientProfileId)
            return false;
          if (
            filter.professionalProfileId &&
            r.professionalProfileId !== filter.professionalProfileId
          )
            return false;
          if (filter.fromDate && r.createdAt.getTime() < filter.fromDate.getTime()) return false;
          if (filter.toDate && r.createdAt.getTime() > filter.toDate.getTime()) return false;
          return true;
        })
        .sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          if (timeDiff !== 0) return timeDiff;
          return a.id.localeCompare(b.id);
        });

      const skip = (filter.page - 1) * filter.limit;
      const items = filtered
        .slice(skip, skip + filter.limit)
        .map((r) => hydrateServiceRequest(r))
        .filter((r): r is ServiceRequestWithRelations => r !== null);

      return Promise.resolve<PaginatedServiceRequestsResult>({
        items,
        total: filtered.length,
      });
    },
  );
}

function seedClassifications() {
  const now = new Date();
  store.categories.push({
    id: CAT_NURSING_ID,
    name: 'Enfermagem',
    slug: 'enfermagem',
    description: 'Cuidados de enfermagem ao domicílio',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  store.specialties.push({
    id: SPEC_NURSING_GEN_ID,
    categoryId: CAT_NURSING_ID,
    name: 'Enfermagem Geral',
    slug: 'enfermagem-geral',
    description: 'Cuidados gerais de enfermagem',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
}

function registerAndLoginPatient(email: string, name = 'Paciente Teste') {
  const now = new Date();
  const userId = nextUuid();
  const profileId = nextUuid();
  const normalizedEmail = email.toLowerCase();

  store.users.push({
    id: userId,
    name,
    email: normalizedEmail,
    phone: `+244923${Math.floor(100000 + Math.random() * 899999).toString()}`,
    passwordHash: 'argon2-hash',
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

  const accessToken = app.jwt.sign({
    sub: userId,
    email: normalizedEmail,
    role: 'PATIENT',
    status: 'ACTIVE',
    tokenType: 'access',
  });

  return Promise.resolve({
    userId,
    profileId,
    accessToken,
  });
}

function registerAndApproveProfessional(params: {
  email: string;
  name?: string;
  verificationStatus?: 'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED';
  isActive?: boolean;
}) {
  const now = new Date();
  const userId = nextUuid();
  const profileId = nextUuid();
  const serviceId = nextUuid();
  const zoneId = nextUuid();
  const normalizedEmail = params.email.toLowerCase();

  store.users.push({
    id: userId,
    name: params.name ?? 'Dra. Helena Mateus',
    email: normalizedEmail,
    phone: `+244924${Math.floor(100000 + Math.random() * 899999).toString()}`,
    passwordHash: 'argon2-hash',
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });

  store.professionalProfiles.push({
    id: profileId,
    userId,
    categoryId: CAT_NURSING_ID,
    specialtyId: SPEC_NURSING_GEN_ID,
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 8,
    publicPhotoUrl: null,
    publicContactEnabled: false,
    isActive: params.isActive ?? true,
    isAdminDeactivated: false,
    verificationStatus: params.verificationStatus ?? 'APPROVED',
    createdAt: now,
    updatedAt: now,
  });

  store.services.push({
    id: serviceId,
    professionalProfileId: profileId,
    categoryId: CAT_NURSING_ID,
    specialtyId: SPEC_NURSING_GEN_ID,
    name: 'Penso Complexo Domiciliário',
    normalizedName: 'penso complexo domiciliário',
    description: 'Tratamento de feridas ao domicílio',
    priceAmount: 18_500,
    currency: 'AOA',
    durationMinutes: 60,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  store.zones.push({
    id: zoneId,
    professionalProfileId: profileId,
    municipality: 'Luanda',
    zone: 'Maianga',
    normalizedKey: 'luanda::maianga',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  store.slots.push({
    id: nextUuid(),
    professionalProfileId: profileId,
    dayOfWeek: 'MONDAY',
    startTime: '08:00',
    endTime: '20:00',
    startMinuteOfDay: 480, // 08:00 Africa/Luanda
    endMinuteOfDay: 1200, // 20:00 Africa/Luanda
    timezone: 'Africa/Luanda',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  const accessToken = app.jwt.sign({
    sub: userId,
    email: normalizedEmail,
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    tokenType: 'access',
  });

  return Promise.resolve({
    userId,
    profileId,
    serviceId,
    accessToken,
  });
}

function createAdminToken(email = 'admin.phase05@lobasy.ao'): Promise<string> {
  const now = new Date();
  const userId = nextUuid();
  const normalizedEmail = email.toLowerCase();

  store.users.push({
    id: userId,
    name: 'Admin Operacional',
    email: normalizedEmail,
    phone: null,
    passwordHash: 'argon2-hash',
    role: 'ADMIN',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });

  return Promise.resolve(
    app.jwt.sign({
      sub: userId,
      email: normalizedEmail,
      role: 'ADMIN',
      status: 'ACTIVE',
      tokenType: 'access',
    }),
  );
}

describe('Phase 05 HTTP Integration Tests — Service Requests, Lifecycle, Concurrency, Snapshot & IDOR', () => {
  beforeAll(async () => {
    app = await buildApp();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.reset();
    setupRepositorySpies();
    seedClassifications();
  });

  // =========================================================================
  // 1. Creation Validations, Snapshot & Idempotency
  // =========================================================================

  it('creates a valid service request with an immutable service snapshot, initial CREATED event, and supports idempotent replay', async () => {
    const patient = await registerAndLoginPatient('pat1@lobasy.ao', 'Maria Fernandes');
    const prof = await registerAndApproveProfessional({ email: 'prof1@lobasy.ao' });

    const preferredDate = futureMondayUtcIso(9);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: {
        authorization: `Bearer ${patient.accessToken}`,
        'idempotency-key': 'idem-key-create-0001',
      },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate,
        addressReference: 'Rua Rei Katyavala, prédio 12',
        patientNotes: 'Portão lateral junto à farmácia',
      },
    });

    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json<{
      success: boolean;
      data: {
        serviceRequest: {
          id: string;
          status: string;
          version: number;
          serviceSnapshot: {
            serviceId: string;
            name: string;
            priceAmount: number;
            currency: string;
            durationMinutes: number;
          };
          events: { eventType: string; previousStatus: string | null; newStatus: string }[];
        };
        idempotentReplay: boolean;
      };
    }>();

    expect(createdBody.success).toBe(true);
    expect(createdBody.data.idempotentReplay).toBe(false);
    expect(createdBody.data.serviceRequest.status).toBe('PENDING');
    expect(createdBody.data.serviceRequest.version).toBe(1);
    expect(createdBody.data.serviceRequest.serviceSnapshot).toMatchObject({
      serviceId: prof.serviceId,
      name: 'Penso Complexo Domiciliário',
      priceAmount: 18_500,
      currency: 'AOA',
      durationMinutes: 60,
    });
    expect(createdBody.data.serviceRequest.events).toHaveLength(1);
    expect(createdBody.data.serviceRequest.events[0]).toMatchObject({
      eventType: 'CREATED',
      previousStatus: null,
      newStatus: 'PENDING',
    });

    // Idempotent replay with the same idempotencyKey returns 200 and does NOT create a duplicate
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: {
        authorization: `Bearer ${patient.accessToken}`,
        'idempotency-key': 'idem-key-create-0001',
      },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate,
      },
    });

    expect(replayRes.statusCode).toBe(200);
    const replayBody = replayRes.json<{
      data: { serviceRequest: { id: string }; idempotentReplay: boolean };
    }>();
    expect(replayBody.data.idempotentReplay).toBe(true);
    expect(replayBody.data.serviceRequest.id).toBe(createdBody.data.serviceRequest.id);
    expect(store.serviceRequests).toHaveLength(1);

    // Duplicate active PENDING request without idempotency key for same (patient, professional, service) is rejected with 409
    const duplicateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate,
      },
    });
    expect(duplicateRes.statusCode).toBe(409);
  });

  it('rejects creation by non-patients (PROFESSIONAL/ADMIN), missing PatientProfile, ineligible/inactive/suspended professionals, foreign/inactive services, uncovered zones, and manipulated prices', async () => {
    const patient = await registerAndLoginPatient('pat2@lobasy.ao');
    const profA = await registerAndApproveProfessional({ email: 'profa@lobasy.ao' });
    const profB = await registerAndApproveProfessional({ email: 'profb@lobasy.ao' });
    const profUnverified = await registerAndApproveProfessional({
      email: 'profunv@lobasy.ao',
      verificationStatus: 'PENDING',
    });
    const adminToken = await createAdminToken();

    const validPreferredDate = futureMondayUtcIso(9);

    // 1. Professional cannot create request as patient -> 403
    const profCreateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${profA.accessToken}` },
      payload: {
        professionalProfileId: profB.profileId,
        serviceId: profB.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(profCreateRes.statusCode).toBe(403);

    // 2. Admin cannot create request as patient -> 403
    const adminCreateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(adminCreateRes.statusCode).toBe(403);

    // 3. Unverified (PENDING) professional cannot receive requests -> 409
    const unverifiedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profUnverified.profileId,
        serviceId: profUnverified.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(unverifiedRes.statusCode).toBe(409);

    // 4. Service belonging to another professional -> 400
    const foreignServiceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profB.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(foreignServiceRes.statusCode).toBe(400);

    // 5. Uncovered geographic zone -> 400
    const uncoveredZoneRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Cacuaco',
        zone: 'Sequele',
        preferredDate: validPreferredDate,
      },
    });
    expect(uncoveredZoneRes.statusCode).toBe(400);

    // 6. Client attempting to manipulate priceAmount or status -> 400
    const manipulatedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
        priceAmount: 500,
      },
    });
    expect(manipulatedRes.statusCode).toBe(400);

    // 7. Inactive service -> 409
    const deactSvcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${profB.serviceId}/deactivate`,
      headers: { authorization: `Bearer ${profB.accessToken}` },
    });
    expect(deactSvcRes.statusCode).toBe(200);
    const inactiveServiceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profB.profileId,
        serviceId: profB.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(inactiveServiceRes.statusCode).toBe(409);

    // 8. Patient without valid PatientProfile -> 404
    store.patientProfiles = store.patientProfiles.filter((p) => p.id !== patient.profileId);
    const noPatientProfileRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: validPreferredDate,
      },
    });
    expect(noPatientProfileRes.statusCode).toBe(404);
  });

  // =========================================================================
  // 2. Snapshot Immutability
  // =========================================================================

  it('preserves the original service snapshot when the professional later updates service name, price, or duration', async () => {
    const patient = await registerAndLoginPatient('patsnap@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'profsnap@lobasy.ao' });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(createRes.statusCode).toBe(201);
    const reqId = createRes.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;

    // Professional updates the service price from 18,500 AOA to 35,000 AOA and changes name & duration
    const updateSvcRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/services/${prof.serviceId}`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: {
        name: 'Penso Pós-Cirúrgico Premium',
        priceAmount: 35_000,
        durationMinutes: 90,
      },
    });
    expect(updateSvcRes.statusCode).toBe(200);

    // Querying the existing service request still returns the exact snapshot from creation time
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/service-requests/${reqId}`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
    });
    expect(getRes.statusCode).toBe(200);
    const snapshot = getRes.json<{
      data: {
        serviceRequest: {
          serviceSnapshot: {
            name: string;
            priceAmount: number;
            currency: string;
            durationMinutes: number;
          };
        };
      };
    }>().data.serviceRequest.serviceSnapshot;

    expect(snapshot).toEqual({
      serviceId: prof.serviceId,
      name: 'Penso Complexo Domiciliário',
      description: 'Tratamento de feridas ao domicílio',
      priceAmount: 18_500,
      currency: 'AOA',
      durationMinutes: 60,
      categoryId: CAT_NURSING_ID,
      specialtyId: SPEC_NURSING_GEN_ID,
    });
  });

  // =========================================================================
  // 3. Full Lifecycle Transitions & Append-Only Event History
  // =========================================================================

  it('executes full lifecycle (PENDING -> ACCEPTED -> IN_PROGRESS -> COMPLETED) and enforces append-only event history', async () => {
    const patient = await registerAndLoginPatient('patlife@lobasy.ao', 'Carlos Mendes');
    const prof = await registerAndApproveProfessional({ email: 'proflife@lobasy.ao' });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const reqId = createRes.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;

    // Before acceptance, professional sees patient name but NOT patient phone or email
    const profGetPending = await app.inject({
      method: 'GET',
      url: `/api/v1/professional/service-requests/${reqId}`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(profGetPending.statusCode).toBe(200);
    const pendingProfDto = profGetPending.json<{
      data: {
        serviceRequest: {
          patient: { publicName: string; phone: string | null; email?: string };
        };
      };
    }>().data.serviceRequest;
    expect(pendingProfDto.patient.publicName).toBe('Carlos Mendes');
    expect(pendingProfDto.patient.phone).toBeNull();
    expect('email' in pendingProfDto.patient).toBe(false);

    // 1. Professional accepts (PENDING -> ACCEPTED)
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { reason: 'Confirmado para atendimento domiciliar' },
    });
    expect(acceptRes.statusCode).toBe(200);
    const acceptedDto = acceptRes.json<{
      data: {
        serviceRequest: {
          status: string;
          version: number;
          patient: { phone: string | null };
        };
      };
    }>().data.serviceRequest;
    expect(acceptedDto.status).toBe('ACCEPTED');
    expect(acceptedDto.version).toBe(2);
    expect(acceptedDto.patient.phone).not.toBeNull(); // Now phone is exposed for attendance coordination

    // Repeating accept on an already ACCEPTED request fails with 409
    const repeatAccept = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(repeatAccept.statusCode).toBe(409);

    // 2. Professional starts attendance (ACCEPTED -> IN_PROGRESS)
    const startRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/start`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(startRes.statusCode).toBe(200);
    expect(
      startRes.json<{ data: { serviceRequest: { status: string } } }>().data.serviceRequest.status,
    ).toBe('IN_PROGRESS');

    // Once IN_PROGRESS, patient cannot cancel -> 409
    const cancelDuringAttendance = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${reqId}/cancel`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: { reason: 'Tentativa de cancelar em andamento' },
    });
    expect(cancelDuringAttendance.statusCode).toBe(409);

    // 3. Professional completes attendance (IN_PROGRESS -> COMPLETED)
    const completeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/complete`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(completeRes.statusCode).toBe(200);
    const completedDto = completeRes.json<{
      data: {
        serviceRequest: {
          status: string;
          version: number;
          events: { eventType: string; previousStatus: string | null; newStatus: string }[];
        };
      };
    }>().data.serviceRequest;

    expect(completedDto.status).toBe('COMPLETED');
    expect(completedDto.version).toBe(4);
    expect(completedDto.events.map((e) => e.eventType)).toEqual([
      'CREATED',
      'ACCEPTED',
      'STARTED',
      'COMPLETED',
    ]);

    // Attempting to cancel or reopen a COMPLETED request fails with 409
    const cancelAfterComplete = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${reqId}/cancel`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: { reason: 'Já terminou' },
    });
    expect(cancelAfterComplete.statusCode).toBe(409);

    // Direct status mutation or event deletion endpoints are strictly forbidden (403)
    const directMutation = await app.inject({
      method: 'PATCH',
      url: `/api/v1/service-requests/${reqId}/status`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: { status: 'PENDING' },
    });
    expect(directMutation.statusCode).toBe(403);

    const deleteEvent = await app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${reqId}/events/00000000-0000-4000-8000-000000000001`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
    });
    expect(deleteEvent.statusCode).toBe(403);
  });

  // =========================================================================
  // 4. Cancellation Policy (PENDING vs ACCEPTED) & Rejection
  // =========================================================================

  it('enforces cancellation rules (free in PENDING, mandatory reason in ACCEPTED) and rejection rules', async () => {
    const patient = await registerAndLoginPatient('patcancel@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'profcancel@lobasy.ao' });

    // Request 1: Patient cancels while PENDING without reason -> 200 OK
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const req1Id = r1.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;

    const cancelR1 = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${req1Id}/cancel`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
    });
    expect(cancelR1.statusCode).toBe(200);
    expect(
      cancelR1.json<{ data: { serviceRequest: { status: string } } }>().data.serviceRequest.status,
    ).toBe('CANCELLED');

    // Request 2: Professional accepts, then cancellation without reason fails (400), and with valid reason succeeds (200)
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const req2Id = r2.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;

    await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req2Id}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });

    const cancelAcceptedNoReason = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${req2Id}/cancel`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
    });
    expect(cancelAcceptedNoReason.statusCode).toBe(400);

    const cancelAcceptedWithReason = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${req2Id}/cancel`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: { reason: 'Paciente precisou viajar de urgência' },
    });
    expect(cancelAcceptedWithReason.statusCode).toBe(200);
    expect(
      cancelAcceptedWithReason.json<{
        data: { serviceRequest: { status: string; cancelledByRole: string } };
      }>().data.serviceRequest,
    ).toMatchObject({
      status: 'CANCELLED',
      cancelledByRole: 'PATIENT',
    });

    // Request 3: Professional rejects while PENDING -> 200 OK
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const req3Id = r3.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;

    const rejectR3 = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req3Id}/reject`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { reason: 'Agenda preenchida neste turno' },
    });
    expect(rejectR3.statusCode).toBe(200);
    expect(
      rejectR3.json<{ data: { serviceRequest: { status: string } } }>().data.serviceRequest.status,
    ).toBe('REJECTED');
  });

  // =========================================================================
  // 5. Suspension, Voluntary Inactivation & Administrative Deactivation Rules
  // =========================================================================

  it('enforces suspension, voluntary inactivation, and administrative deactivation rules accurately', async () => {
    const patient1 = await registerAndLoginPatient('patmod1@lobasy.ao');
    const patient2 = await registerAndLoginPatient('patmod2@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'profmod@lobasy.ao' });
    const adminToken = await createAdminToken();

    // Patient 1 creates a PENDING request while professional is active and eligible
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient1.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(createRes.statusCode).toBe(201);
    const pendingReqId = createRes.json<{ data: { serviceRequest: { id: string } } }>().data
      .serviceRequest.id;

    // A. Voluntary Inactivation (isActive = false):
    // 1. Professional sets isActive: false
    const volInactivateRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { isActive: false },
    });
    expect(volInactivateRes.statusCode).toBe(200);

    // 2. Patient 2 cannot create a NEW request while professional is voluntarily inactive -> 409
    const blockedNewReq = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient2.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(12),
      },
    });
    expect(blockedNewReq.statusCode).toBe(409);

    // 3. Voluntarily inactive professional CAN still list and accept the existing PENDING request!
    const acceptWhileInactive = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${pendingReqId}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(acceptWhileInactive.statusCode).toBe(200);
    expect(
      acceptWhileInactive.json<{ data: { serviceRequest: { status: string } } }>().data
        .serviceRequest.status,
    ).toBe('ACCEPTED');

    // Professional reactivates voluntarily
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { isActive: true },
    });

    // B. Administrative Deactivation (isAdminDeactivated = true):
    const adminDeactRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/professionals/${prof.profileId}/deactivate`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: 'Revisão periódica de conformidade' },
    });
    expect(adminDeactRes.statusCode).toBe(200);
    expect(
      adminDeactRes.json<{
        data: { profile: { isAdminDeactivated: boolean; isPubliclyEligible: boolean } };
      }>().data.profile,
    ).toMatchObject({
      isAdminDeactivated: true,
      isPubliclyEligible: false,
    });

    // Professional cannot bypass administrative deactivation via PATCH /professionals/me
    const bypassAttempt = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { isActive: true },
    });
    expect(bypassAttempt.statusCode).toBe(403);

    // Only Admin can reactivate
    const adminReactRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/professionals/${prof.profileId}/reactivate`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: 'Conformidade validada' },
    });
    expect(adminReactRes.statusCode).toBe(200);
    expect(
      adminReactRes.json<{
        data: { profile: { isAdminDeactivated: boolean; isPubliclyEligible: boolean } };
      }>().data.profile,
    ).toMatchObject({
      isAdminDeactivated: false,
      isPubliclyEligible: true,
    });

    // C. Administrative Suspension (user.status = 'SUSPENDED'):
    // Patient 2 creates a PENDING request while professional is eligible
    const p2Req = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient2.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(12),
      },
    });
    expect(p2Req.statusCode).toBe(201);
    const p2ReqId = p2Req.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;

    // Admin suspends professional
    const suspendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/professionals/${prof.profileId}/suspend`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: 'Suspensão preventiva' },
    });
    expect(suspendRes.statusCode).toBe(200);

    // Suspended professional cannot accept the pending request -> 403
    const acceptWhileSuspended = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${p2ReqId}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(acceptWhileSuspended.statusCode).toBe(403);

    // Previously accepted request (pendingReqId) and its history remain intact!
    const adminInspectAccepted = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/service-requests/${pendingReqId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminInspectAccepted.statusCode).toBe(200);
    expect(
      adminInspectAccepted.json<{ data: { serviceRequest: { status: string } } }>().data
        .serviceRequest.status,
    ).toBe('ACCEPTED');
  });

  // =========================================================================
  // 6. Authorization & Cross-Actor IDOR Protection
  // =========================================================================

  it('prevents cross-patient and cross-professional IDOR on details and state transitions', async () => {
    const patientA = await registerAndLoginPatient('pata@lobasy.ao');
    const patientB = await registerAndLoginPatient('patb@lobasy.ao');
    const profA = await registerAndApproveProfessional({ email: 'profa.idor@lobasy.ao' });
    const profB = await registerAndApproveProfessional({ email: 'profb.idor@lobasy.ao' });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patientA.accessToken}` },
      payload: {
        professionalProfileId: profA.profileId,
        serviceId: profA.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const reqId = createRes.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest
      .id;

    // Patient B cannot view or cancel Patient A's request -> 403
    const patBGet = await app.inject({
      method: 'GET',
      url: `/api/v1/service-requests/${reqId}`,
      headers: { authorization: `Bearer ${patientB.accessToken}` },
    });
    expect(patBGet.statusCode).toBe(403);

    const patBCancel = await app.inject({
      method: 'POST',
      url: `/api/v1/service-requests/${reqId}/cancel`,
      headers: { authorization: `Bearer ${patientB.accessToken}` },
    });
    expect(patBCancel.statusCode).toBe(403);

    // Professional B cannot view, accept, or reject Professional A's request -> 403
    const profBGet = await app.inject({
      method: 'GET',
      url: `/api/v1/professional/service-requests/${reqId}`,
      headers: { authorization: `Bearer ${profB.accessToken}` },
    });
    expect(profBGet.statusCode).toBe(403);

    const profBAccept = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/accept`,
      headers: { authorization: `Bearer ${profB.accessToken}` },
    });
    expect(profBAccept.statusCode).toBe(403);

    const profBReject = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${reqId}/reject`,
      headers: { authorization: `Bearer ${profB.accessToken}` },
    });
    expect(profBReject.statusCode).toBe(403);
  });

  // =========================================================================
  // 7. Expiration & Concurrency Race Conditions
  // =========================================================================

  it('materializes expiration idempotently for overdue PENDING requests and prevents concurrent conflicting transitions', async () => {
    const patient = await registerAndLoginPatient('patexp@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'profexp@lobasy.ao' });

    // 1. Overdue PENDING request expires automatically and cannot be accepted
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    const req1Id = r1.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;

    // Move expiresAt to the past on the stored record
    const storedR1 = store.serviceRequests.find((r) => r.id === req1Id);
    if (!storedR1) throw new Error('Stored request not found');
    storedR1.expiresAt = new Date(Date.now() - 60_000);

    // Attempting to accept an expired request fails with 409 and transitions it to EXPIRED
    const acceptExpired = await app.inject({
      method: 'POST',
      url: `/api/v1/professional/service-requests/${req1Id}/accept`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });
    expect(acceptExpired.statusCode).toBe(409);

    // Repeated expiration checks are idempotent (still only 1 EXPIRED event)
    await serviceRequestRepository.expireOverdueRequestsAtomic({ requestId: req1Id });
    await serviceRequestRepository.expireOverdueRequestsAtomic({ requestId: req1Id });

    const getExpired = await app.inject({
      method: 'GET',
      url: `/api/v1/service-requests/${req1Id}`,
      headers: { authorization: `Bearer ${patient.accessToken}` },
    });
    const expiredDto = getExpired.json<{
      data: {
        serviceRequest: {
          status: string;
          events: { eventType: string }[];
        };
      };
    }>().data.serviceRequest;
    expect(expiredDto.status).toBe('EXPIRED');
    expect(expiredDto.events.filter((e) => e.eventType === 'EXPIRED')).toHaveLength(1);

    // 2. Concurrent Accept + Cancel race on a valid PENDING request: exactly 1 succeeds (200), 1 fails (409)
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(11),
      },
    });
    const req2Id = r2.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;

    const [acceptRaceRes, cancelRaceRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/professional/service-requests/${req2Id}/accept`,
        headers: { authorization: `Bearer ${prof.accessToken}` },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/service-requests/${req2Id}/cancel`,
        headers: { authorization: `Bearer ${patient.accessToken}` },
      }),
    ]);

    const statusCodes = [acceptRaceRes.statusCode, cancelRaceRes.statusCode].sort();
    expect(statusCodes).toEqual([200, 409]);

    const finalR2Events = store.serviceRequestEvents.filter((e) => e.serviceRequestId === req2Id);
    // Exactly 2 events: CREATED + the single winning transition (either ACCEPTED or CANCELLED)
    expect(finalR2Events).toHaveLength(2);
  });

  it('rejects service requests for professionals lacking active availability or targeting incompatible/inactive services (GAP-P1-07)', async () => {
    const patient = await registerAndLoginPatient('pat.gap107@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'prof.gap107@lobasy.ao' });

    // Create a second active service first so deactivating service #1 leaves >=1 active service
    const extraSvcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { name: 'Aferição Sinais Vitais', priceAmount: 7000, durationMinutes: 30 },
    });
    expect(extraSvcRes.statusCode).toBe(201);
    const extraServiceId = extraSvcRes.json<{ data: { service: { id: string } } }>().data.service
      .id;

    // 1. Deactivate extra service -> requesting it while prof still has active prof.serviceId returns 409
    await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${extraServiceId}/deactivate`,
      headers: { authorization: `Bearer ${prof.accessToken}` },
    });

    const reqInactiveSvc = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: extraServiceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(reqInactiveSvc.statusCode).toBe(409);

    // 2. Replace availability with empty slots -> professional loses public eligibility and request returns 409
    const clearAvailRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/professionals/me/availability',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { slots: [] },
    });
    expect(clearAvailRes.statusCode).toBe(200);

    const reqNoAvail = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(reqNoAvail.statusCode).toBe(409);

    // 3. Re-add availability slot -> valid request succeeds again (201)
    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.accessToken}` },
      payload: { dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '18:00' },
    });

    const validReqAgain = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: prof.serviceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(validReqAgain.statusCode).toBe(201);

    // 4. Directly inject a legacy active incompatible service belonging to a different classification
    //    and confirm HTTP POST /service-requests rejects it with 409 Conflict
    const incompatibleLegacyServiceId = nextUuid();
    store.services.push({
      id: incompatibleLegacyServiceId,
      professionalProfileId: prof.profileId,
      categoryId: nextUuid(),
      specialtyId: nextUuid(),
      name: 'Serviço Legado Incompatível',
      normalizedName: 'serviço legado incompatível',
      description: 'Pertencia a outra especialidade',
      priceAmount: 8500,
      currency: 'AOA',
      durationMinutes: 45,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const reqIncompatibleSvc = await app.inject({
      method: 'POST',
      url: '/api/v1/service-requests',
      headers: { authorization: `Bearer ${patient.accessToken}` },
      payload: {
        professionalProfileId: prof.profileId,
        serviceId: incompatibleLegacyServiceId,
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: futureMondayUtcIso(9),
      },
    });
    expect(reqIncompatibleSvc.statusCode).toBe(409);
  });

  it('automatically expires overdue PENDING requests via worker scheduler without HTTP calls, persists EXPIRED + OutboxEvents idempotently, and blocks stale accept/cancel races (GAP-P0-06)', async () => {
    const patient = await registerAndLoginPatient('pat.gap06@lobasy.ao');
    const prof = await registerAndApproveProfessional({ email: 'prof.gap06@lobasy.ao' });

    const createAt = async (hour: number) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/service-requests',
        headers: { authorization: `Bearer ${patient.accessToken}` },
        payload: {
          professionalProfileId: prof.profileId,
          serviceId: prof.serviceId,
          municipality: 'Luanda',
          zone: 'Maianga',
          preferredDate: futureMondayUtcIso(hour),
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json<{ data: { serviceRequest: { id: string } } }>().data.serviceRequest.id;
    };

    const reqOverdue1 = await createAt(9);
    const pastDeadline = new Date(Date.now() - 120_000);
    const stored1 = store.serviceRequests.find((r) => r.id === reqOverdue1);
    if (!stored1) throw new Error('Stored request 1 not found');
    stored1.expiresAt = pastDeadline;

    const reqOverdue2 = await createAt(11);
    const stored2 = store.serviceRequests.find((r) => r.id === reqOverdue2);
    if (!stored2) throw new Error('Stored request 2 not found');
    stored2.expiresAt = pastDeadline;

    const reqActiveFuture = await createAt(14);

    // Run unified OutboxWorkerRunner with ServiceRequestExpirationScheduler (batchSize=1, maxPerCycle=5)
    // WITHOUT issuing any HTTP GET/list/expire calls!
    const scheduler = new ServiceRequestExpirationScheduler({
      requests: serviceRequestRepository,
      workerId: 'w-gap06-int',
      intervalMs: 1_000,
      batchSize: 1,
      maxPerCycle: 5,
    });
    const outboxBatchMock = vi.fn().mockResolvedValue({
      workerId: 'w-gap06-int',
      acquiredCount: 0,
      deliveredCount: 0,
      alreadyFinalizedCount: 0,
      skippedCount: 0,
      retriedCount: 0,
      deadCount: 0,
      leasesRecoveredCount: 0,
      leasesRenewedCount: 0,
    });
    const worker = new OutboxWorkerRunner({
      processor: {
        getWorkerId: () => 'w-gap06-int',
        processBatch: outboxBatchMock,
      } as unknown as OutboxProcessor,
      outbox: { getOutboxMetrics: vi.fn() } as unknown as OutboxRepository,
      pollIntervalMs: 25,
      expirationScheduler: scheduler,
    });

    worker.start();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && scheduler.getMetrics().totalCyclesRun < 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await worker.stop({ timeoutMs: 2_000 });

    // Exactly 2 overdue requests expired automatically; future request stayed PENDING
    expect(store.serviceRequests.find((r) => r.id === reqOverdue1)?.status).toBe('EXPIRED');
    expect(store.serviceRequests.find((r) => r.id === reqOverdue2)?.status).toBe('EXPIRED');
    expect(store.serviceRequests.find((r) => r.id === reqActiveFuture)?.status).toBe('PENDING');

    // Domain events + 2 OutboxEvents per expired request (PATIENT + PROFESSIONAL)
    for (const id of [reqOverdue1, reqOverdue2]) {
      const evs = store.serviceRequestEvents.filter(
        (e) => e.serviceRequestId === id && e.eventType === 'EXPIRED',
      );
      expect(evs).toHaveLength(1);
      const ob = store.outboxEvents.filter(
        (o) => o.aggregateId === id && o.eventType === 'SERVICE_REQUEST_EXPIRED',
      );
      expect(ob).toHaveLength(2);
    }

    // Re-running forced cycle is 100% idempotent (zero duplicate events/outbox)
    const secondCycle = await scheduler.runCycle({ force: true });
    expect(secondCycle.expiredCount).toBe(0);
    expect(store.outboxEvents).toHaveLength(4);

    // Racing accept/cancel after expiration rejects cleanly with 409 without creating appointments
    const [acceptRes, cancelRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/professional/service-requests/${reqOverdue1}/accept`,
        headers: { authorization: `Bearer ${prof.accessToken}` },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/service-requests/${reqOverdue2}/cancel`,
        headers: { authorization: `Bearer ${patient.accessToken}` },
      }),
    ]);
    expect(acceptRes.statusCode).toBe(409);
    expect(cancelRes.statusCode).toBe(409);
    expect(store.appointments).toHaveLength(0);
  });
});
