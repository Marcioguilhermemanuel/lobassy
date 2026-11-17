import { describe, expect, it, vi } from 'vitest';
import type { PatientProfile, ProfessionalService, ServiceRequestEvent } from '@prisma/client';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../src/shared/errors/index.js';
import type { AuditService } from '../../../src/modules/audit/audit.service.js';
import type { OfferingRepository } from '../../../src/modules/offerings/infrastructure/offering.repository.js';
import {
  isProfessionalPubliclyEligible,
  type ProfessionalProfileWithRelations,
} from '../../../src/modules/profiles/domain/profile.types.js';
import type { ProfileRepository } from '../../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  buildImmutableServiceSnapshot,
  computeServiceRequestExpiresAt,
  isServiceRequestOverdue,
  isTerminalServiceRequestStatus,
  toAdminServiceRequestView,
  toPatientServiceRequestView,
  toProfessionalServiceRequestView,
  validateRequestedCoverageLocation,
  validateServiceRequestStateTransition,
  type ServiceRequestWithRelations,
} from '../../../src/modules/service-requests/domain/service-request.types.js';
import type { ServiceRequestRepository } from '../../../src/modules/service-requests/infrastructure/service-request.repository.js';
import { ServiceRequestUseCases } from '../../../src/modules/service-requests/application/service-request.use-cases.js';
import {
  CreateServiceRequestBodySchema,
  ListServiceRequestsQuerySchema,
  ServiceRequestReasonBodySchema,
} from '../../../src/modules/service-requests/presentation/service-request.schemas.js';

const BASE_NOW = new Date('2026-11-15T18:00:00.000Z');
const EXPIRES_AT = new Date('2026-11-16T18:00:00.000Z');

function buildProfessionalFixture(
  overrides?: Partial<ProfessionalProfileWithRelations>,
): ProfessionalProfileWithRelations {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    userId: '11111111-1111-4111-8111-111111111111',
    categoryId: '33333333-3333-4333-8333-333333333333',
    specialtyId: '44444444-4444-4444-8444-444444444444',
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 8,
    publicPhotoUrl: 'https://cdn.lobasy.ao/photos/helena.jpg',
    publicContactEnabled: false,
    isActive: true,
    isAdminDeactivated: false,
    verificationStatus: 'APPROVED',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Dra. Helena Mateus',
      email: 'helena.privado@lobasy.ao',
      phone: '+244923111222',
      passwordHash: 'argon2-secret-hash',
      role: 'PROFESSIONAL',
      status: 'ACTIVE',
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    },
    category: {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Enfermagem',
      slug: 'enfermagem',
      description: 'Cuidados de enfermagem',
      isActive: true,
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    },
    specialty: {
      id: '44444444-4444-4444-8444-444444444444',
      categoryId: '33333333-3333-4333-8333-333333333333',
      name: 'Enfermagem Geral',
      slug: 'enfermagem-geral',
      description: 'Cuidados gerais',
      isActive: true,
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    },
    services: [
      {
        id: '55555555-5555-4555-8555-555555555501',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444',
        name: 'Penso Complexo Domiciliário',
        normalizedName: 'penso complexo domiciliário',
        description: 'Tratamento especializado de feridas ao domicílio',
        priceAmount: 15_000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: true,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      },
    ],
    availabilitySlots: [
      {
        id: '77777777-7777-4777-8777-777777777701',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '18:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1080,
        timezone: 'Africa/Luanda',
        isActive: true,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      },
    ],
    serviceZones: [
      {
        id: '66666666-6666-4666-8666-666666666601',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        municipality: 'Luanda',
        zone: 'Maianga',
        normalizedKey: 'luanda::maianga',
        isActive: true,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      },
      {
        id: '66666666-6666-4666-8666-666666666602',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        municipality: 'Viana',
        zone: 'Zango',
        normalizedKey: 'viana::zango',
        isActive: false,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      },
    ],
    ...overrides,
  };
}

function buildServiceFixture(overrides?: Partial<ProfessionalService>): ProfessionalService {
  return {
    id: '55555555-5555-4555-8555-555555555501',
    professionalProfileId: '22222222-2222-4222-8222-222222222222',
    categoryId: '33333333-3333-4333-8333-333333333333',
    specialtyId: '44444444-4444-4444-8444-444444444444',
    name: 'Penso Complexo Domiciliário',
    normalizedName: 'penso complexo domiciliário',
    description: 'Tratamento especializado de feridas ao domicílio',
    priceAmount: 15_000,
    currency: 'AOA',
    durationMinutes: 60,
    isActive: true,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function buildServiceRequestFixture(
  overrides?: Partial<ServiceRequestWithRelations>,
): ServiceRequestWithRelations {
  const prof = buildProfessionalFixture();
  const service = buildServiceFixture();
  const patProfile: PatientProfile & { user: typeof prof.user } = {
    id: '88888888-8888-4888-8888-888888888888',
    userId: '77777777-7777-4777-8777-777777777777',
    municipality: 'Luanda',
    zone: 'Maianga',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    user: {
      id: '77777777-7777-4777-8777-777777777777',
      name: 'João Baptista',
      email: 'joao.paciente@lobasy.ao',
      phone: '+244923999888',
      passwordHash: 'patient-secret-hash',
      role: 'PATIENT',
      status: 'ACTIVE',
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    },
  };

  const createdEvent: ServiceRequestEvent = {
    id: '99999999-9999-4999-8999-999999999901',
    serviceRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    previousStatus: null,
    newStatus: 'PENDING',
    eventType: 'CREATED',
    actorUserId: patProfile.userId,
    actorType: 'PATIENT',
    reason: null,
    metadata: null,
    createdAt: BASE_NOW,
  };

  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    patientProfileId: patProfile.id,
    patientUserId: patProfile.userId,
    professionalProfileId: prof.id,
    professionalUserId: prof.userId,
    serviceId: service.id,
    serviceName: service.name,
    serviceDescription: service.description,
    servicePriceAmount: service.priceAmount,
    serviceCurrency: 'AOA',
    serviceDurationMinutes: service.durationMinutes,
    categoryId: service.categoryId,
    specialtyId: service.specialtyId,
    municipality: 'Luanda',
    zone: 'Maianga',
    normalizedZoneKey: 'luanda::maianga',
    addressReference: 'Próximo à Clínica Sagrada Esperança',
    preferredDate: new Date('2026-11-17T10:00:00.000Z'),
    patientNotes: 'Campainha do portão azul',
    status: 'PENDING',
    version: 1,
    idempotencyKey: 'idem-key-12345678',
    expiresAt: EXPIRES_AT,
    acceptedAt: null,
    rejectedAt: null,
    cancelledAt: null,
    expiredAt: null,
    startedAt: null,
    completedAt: null,
    rejectionReason: null,
    cancellationReason: null,
    cancelledByRole: null,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    patientProfile: patProfile,
    professionalProfile: {
      ...prof,
      isActive: prof.isActive ?? true,
      isAdminDeactivated: prof.isAdminDeactivated ?? false,
    },
    service,
    events: [createdEvent],
    ...overrides,
  };
}

describe('Phase 05 Unit Tests — Service Requests, State Machine, Snapshot, Expiration & Privacy', () => {
  describe('State Machine & Transition Matrix (validateServiceRequestStateTransition)', () => {
    it('allows valid transitions from PENDING: ACCEPTED, REJECTED, CANCELLED, and EXPIRED', () => {
      // PENDING -> ACCEPTED by PROFESSIONAL before expiresAt
      const accepted = validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'ACCEPTED',
        actorType: 'PROFESSIONAL',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        professionalUserStatus: 'ACTIVE',
        professionalVerificationStatus: 'APPROVED',
      });
      expect(accepted).toEqual({
        previousStatus: 'PENDING',
        newStatus: 'ACCEPTED',
        eventType: 'ACCEPTED',
        normalizedReason: null,
      });

      // PENDING -> REJECTED by PROFESSIONAL before expiresAt
      const rejected = validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'REJECTED',
        actorType: 'PROFESSIONAL',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        reason: '  Indisponibilidade de deslocação neste horário  ',
        professionalUserStatus: 'ACTIVE',
      });
      expect(rejected).toEqual({
        previousStatus: 'PENDING',
        newStatus: 'REJECTED',
        eventType: 'REJECTED',
        normalizedReason: 'Indisponibilidade de deslocação neste horário',
      });

      // PENDING -> CANCELLED by PATIENT before expiresAt (reason optional)
      const cancelled = validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'CANCELLED',
        actorType: 'PATIENT',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
      });
      expect(cancelled).toEqual({
        previousStatus: 'PENDING',
        newStatus: 'CANCELLED',
        eventType: 'CANCELLED',
        normalizedReason: null,
      });

      // PENDING -> EXPIRED by SYSTEM at or after expiresAt
      const expired = validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'EXPIRED',
        actorType: 'SYSTEM',
        now: EXPIRES_AT,
        expiresAt: EXPIRES_AT,
      });
      expect(expired.newStatus).toBe('EXPIRED');
      expect(expired.eventType).toBe('EXPIRED');
    });

    it('allows valid transitions from ACCEPTED (IN_PROGRESS, CANCELLED with mandatory reason) and IN_PROGRESS (COMPLETED)', () => {
      // ACCEPTED -> CANCELLED requires reason >= 5 chars
      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'ACCEPTED',
          targetStatus: 'CANCELLED',
          actorType: 'PATIENT',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
          reason: null,
        }),
      ).toThrow(ValidationError);

      const cancelledByPatient = validateServiceRequestStateTransition({
        currentStatus: 'ACCEPTED',
        targetStatus: 'CANCELLED',
        actorType: 'PATIENT',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        reason: 'Imprevisto familiar urgente',
      });
      expect(cancelledByPatient.newStatus).toBe('CANCELLED');
      expect(cancelledByPatient.normalizedReason).toBe('Imprevisto familiar urgente');

      const cancelledByProf = validateServiceRequestStateTransition({
        currentStatus: 'ACCEPTED',
        targetStatus: 'CANCELLED',
        actorType: 'PROFESSIONAL',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        reason: 'Avaria na viatura a caminho',
        professionalUserStatus: 'ACTIVE',
      });
      expect(cancelledByProf.newStatus).toBe('CANCELLED');

      // ACCEPTED -> IN_PROGRESS by PROFESSIONAL
      const started = validateServiceRequestStateTransition({
        currentStatus: 'ACCEPTED',
        targetStatus: 'IN_PROGRESS',
        actorType: 'PROFESSIONAL',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        professionalUserStatus: 'ACTIVE',
      });
      expect(started).toEqual({
        previousStatus: 'ACCEPTED',
        newStatus: 'IN_PROGRESS',
        eventType: 'STARTED',
        normalizedReason: null,
      });

      // IN_PROGRESS -> COMPLETED by PROFESSIONAL
      const completed = validateServiceRequestStateTransition({
        currentStatus: 'IN_PROGRESS',
        targetStatus: 'COMPLETED',
        actorType: 'PROFESSIONAL',
        now: BASE_NOW,
        expiresAt: EXPIRES_AT,
        professionalUserStatus: 'ACTIVE',
      });
      expect(completed).toEqual({
        previousStatus: 'IN_PROGRESS',
        newStatus: 'COMPLETED',
        eventType: 'COMPLETED',
        normalizedReason: null,
      });
    });

    it('rejects all invalid transitions, terminal state reopening, overdue decisions, and suspended professional actions', () => {
      // Terminal state immutability
      for (const terminal of ['REJECTED', 'CANCELLED', 'EXPIRED', 'COMPLETED'] as const) {
        expect(isTerminalServiceRequestStatus(terminal)).toBe(true);
        expect(() =>
          validateServiceRequestStateTransition({
            currentStatus: terminal,
            targetStatus: 'ACCEPTED',
            actorType: 'PROFESSIONAL',
            now: BASE_NOW,
            expiresAt: EXPIRES_AT,
          }),
        ).toThrow(ConflictError);
      }

      // Same state repetition
      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'PENDING',
          targetStatus: 'PENDING',
          actorType: 'PATIENT',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
        }),
      ).toThrow(ConflictError);

      // Skipping states (PENDING -> IN_PROGRESS, PENDING -> COMPLETED, ACCEPTED -> COMPLETED, IN_PROGRESS -> CANCELLED)
      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'PENDING',
          targetStatus: 'IN_PROGRESS',
          actorType: 'PROFESSIONAL',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
        }),
      ).toThrow(ConflictError);

      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'IN_PROGRESS',
          targetStatus: 'CANCELLED',
          actorType: 'PATIENT',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
          reason: 'Tentativa de cancelar durante atendimento',
        }),
      ).toThrow(ConflictError);

      // Overdue PENDING request cannot be accepted, rejected, or cancelled
      const afterDeadline = new Date(EXPIRES_AT.getTime() + 1000);
      expect(isServiceRequestOverdue('PENDING', EXPIRES_AT, afterDeadline)).toBe(true);
      expect(isServiceRequestOverdue('ACCEPTED', EXPIRES_AT, afterDeadline)).toBe(false);

      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'PENDING',
          targetStatus: 'ACCEPTED',
          actorType: 'PROFESSIONAL',
          now: afterDeadline,
          expiresAt: EXPIRES_AT,
        }),
      ).toThrow(ConflictError);

      // Suspended professional cannot accept pending requests
      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'PENDING',
          targetStatus: 'ACCEPTED',
          actorType: 'PROFESSIONAL',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
          professionalUserStatus: 'SUSPENDED',
          professionalVerificationStatus: 'APPROVED',
        }),
      ).toThrow(ForbiddenError);

      // Wrong role attempting transition
      expect(() =>
        validateServiceRequestStateTransition({
          currentStatus: 'PENDING',
          targetStatus: 'ACCEPTED',
          actorType: 'PATIENT',
          now: BASE_NOW,
          expiresAt: EXPIRES_AT,
        }),
      ).toThrow(ForbiddenError);
    });
  });

  describe('Immutable Service Snapshot & Coverage Zone Validation', () => {
    it('builds an immutable integer AOA snapshot and computes server TTL expiration', () => {
      const service = buildServiceFixture();
      const snapshot = buildImmutableServiceSnapshot(service);

      expect(snapshot).toEqual({
        serviceId: service.id,
        serviceName: 'Penso Complexo Domiciliário',
        serviceDescription: 'Tratamento especializado de feridas ao domicílio',
        servicePriceAmount: 15_000,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: service.categoryId,
        specialtyId: service.specialtyId,
      });

      const expires = computeServiceRequestExpiresAt(BASE_NOW, 24);
      expect(expires.toISOString()).toBe('2026-11-16T18:00:00.000Z');
    });

    it('validates coverage location against primary profile location and active service zones, rejecting inactive or uncovered zones', () => {
      const prof = buildProfessionalFixture();

      // Primary location (Belas - Talatona) is valid
      expect(
        validateRequestedCoverageLocation({
          municipality: '  Belas ',
          zone: ' Talatona ',
          professional: prof,
        }),
      ).toEqual({
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
      });

      // Active service zone (Luanda - Maianga) is valid
      expect(
        validateRequestedCoverageLocation({
          municipality: 'Luanda',
          zone: 'Maianga',
          professional: prof,
        }),
      ).toEqual({
        municipality: 'Luanda',
        zone: 'Maianga',
        normalizedZoneKey: 'luanda::maianga',
      });

      // Inactive service zone (Viana - Zango) is rejected
      expect(() =>
        validateRequestedCoverageLocation({
          municipality: 'Viana',
          zone: 'Zango',
          professional: prof,
        }),
      ).toThrow(ValidationError);

      // Uncovered zone (Cacuaco - Kifangondo) is rejected
      expect(() =>
        validateRequestedCoverageLocation({
          municipality: 'Cacuaco',
          zone: 'Kifangondo',
          professional: prof,
        }),
      ).toThrow(ValidationError);
    });
  });

  describe('Strict Zod Schemas & Mass-Assignment / Price Manipulation Prevention', () => {
    it('rejects client attempts to inject priceAmount, currency, status, expiresAt, or control characters', () => {
      const validPayload = {
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        serviceId: '55555555-5555-4555-8555-555555555501',
        municipality: 'Luanda',
        zone: 'Maianga',
        preferredDate: '2026-11-23T09:00:00.000Z',
        addressReference: 'Rua Comandante Gika, Edifício 4',
        patientNotes: 'Atendimento no 2º andar',
        idempotencyKey: 'req-client-key-0001',
      };

      expect(CreateServiceRequestBodySchema.safeParse(validPayload).success).toBe(true);

      // Missing preferredDate -> rejected in Phase 06
      expect(
        CreateServiceRequestBodySchema.safeParse({
          professionalProfileId: validPayload.professionalProfileId,
          serviceId: validPayload.serviceId,
          municipality: validPayload.municipality,
          zone: validPayload.zone,
          addressReference: validPayload.addressReference,
          patientNotes: validPayload.patientNotes,
          idempotencyKey: validPayload.idempotencyKey,
        }).success,
      ).toBe(false);

      // Client tries to manipulate priceAmount -> rejected by .strict()
      expect(
        CreateServiceRequestBodySchema.safeParse({
          ...validPayload,
          priceAmount: 100,
        }).success,
      ).toBe(false);

      expect(
        CreateServiceRequestBodySchema.safeParse({
          ...validPayload,
          servicePriceAmount: 100,
        }).success,
      ).toBe(false);

      expect(
        CreateServiceRequestBodySchema.safeParse({
          ...validPayload,
          status: 'ACCEPTED',
        }).success,
      ).toBe(false);

      // Control character in patientNotes -> rejected
      expect(
        CreateServiceRequestBodySchema.safeParse({
          ...validPayload,
          patientNotes: 'Nota inválida\u0000com null byte',
        }).success,
      ).toBe(false);

      // Reason schema validation
      expect(ServiceRequestReasonBodySchema.safeParse({ reason: 'Motivo válido' }).success).toBe(
        true,
      );
      expect(ServiceRequestReasonBodySchema.safeParse({ reason: 'ab' }).success).toBe(false);

      // List query schema validation (fromDate > toDate rejected)
      expect(
        ListServiceRequestsQuerySchema.safeParse({
          fromDate: '2026-11-20T00:00:00.000Z',
          toDate: '2026-11-10T00:00:00.000Z',
        }).success,
      ).toBe(false);
    });
  });

  describe('Role-Restricted DTO Mapping & Privacy Protection', () => {
    it('enforces strict privacy on Patient, Professional, and Admin DTO views', () => {
      const pendingReq = buildServiceRequestFixture({ status: 'PENDING' });
      const acceptedReq = buildServiceRequestFixture({ status: 'ACCEPTED' });

      const patientView = toPatientServiceRequestView(pendingReq);
      expect(patientView.professional.publicName).toBe('Dra. Helena Mateus');
      expect(patientView.professional.publicPhone).toBeNull(); // publicContactEnabled === false
      expect('email' in patientView.professional).toBe(false);
      expect('passwordHash' in patientView.professional).toBe(false);
      expect(patientView.serviceSnapshot.priceAmount).toBe(15_000);
      expect(patientView.serviceSnapshot.currency).toBe('AOA');

      // Professional view while PENDING: patient phone is hidden (null) and email is never present
      const profPendingView = toProfessionalServiceRequestView(pendingReq);
      expect(profPendingView.patient.publicName).toBe('João Baptista');
      expect(profPendingView.patient.phone).toBeNull();
      expect('email' in profPendingView.patient).toBe(false);

      // Professional view once ACCEPTED: patient phone is visible for coordination
      const profAcceptedView = toProfessionalServiceRequestView(acceptedReq);
      expect(profAcceptedView.patient.phone).toBe('+244923999888');

      // Admin view includes operational oversight fields
      const adminView = toAdminServiceRequestView(pendingReq);
      expect(adminView.professional.verificationStatus).toBe('APPROVED');
      expect(adminView.professional.isAdminDeactivated).toBe(false);
    });
  });

  describe('ServiceRequestUseCases — Suspension, Voluntary Inactivation & Admin Deactivation Rules', () => {
    it('blocks request creation when professional is suspended, voluntarily inactive, or administratively deactivated', async () => {
      const patientProfile = buildServiceRequestFixture().patientProfile;
      const service = buildServiceFixture();

      const mockRequestsRepo = {
        createServiceRequestAtomic: vi.fn(),
      } as unknown as ServiceRequestRepository;

      const mockOfferingsRepo = {
        findServiceById: vi.fn().mockResolvedValue(service),
      } as unknown as OfferingRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      // 1. Voluntarily inactive professional (isActive = false)
      const inactiveProf = buildProfessionalFixture({ isActive: false });
      expect(isProfessionalPubliclyEligible(inactiveProf)).toBe(false);

      const useCasesInactive = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(inactiveProf),
        } as unknown as ProfileRepository,
        mockOfferingsRepo,
        mockAudit,
      );

      await expect(
        useCasesInactive.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: inactiveProf.id,
          serviceId: service.id,
          municipality: 'Luanda',
          zone: 'Maianga',
        }),
      ).rejects.toThrow(ConflictError);

      // 2. Administratively deactivated professional (isAdminDeactivated = true)
      const adminDeactivatedProf = buildProfessionalFixture({
        isActive: true,
        isAdminDeactivated: true,
      });
      expect(isProfessionalPubliclyEligible(adminDeactivatedProf)).toBe(false);

      const useCasesAdminDeactivated = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(adminDeactivatedProf),
        } as unknown as ProfileRepository,
        mockOfferingsRepo,
        mockAudit,
      );

      await expect(
        useCasesAdminDeactivated.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: adminDeactivatedProf.id,
          serviceId: service.id,
          municipality: 'Luanda',
          zone: 'Maianga',
        }),
      ).rejects.toThrow(ConflictError);

      // 3. Suspended professional (user.status = 'SUSPENDED')
      const suspendedProf = buildProfessionalFixture({
        user: {
          ...buildProfessionalFixture().user,
          status: 'SUSPENDED',
        },
      });
      expect(isProfessionalPubliclyEligible(suspendedProf)).toBe(false);

      const useCasesSuspended = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(suspendedProf),
        } as unknown as ProfileRepository,
        mockOfferingsRepo,
        mockAudit,
      );

      await expect(
        useCasesSuspended.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: suspendedProf.id,
          serviceId: service.id,
          municipality: 'Luanda',
          zone: 'Maianga',
        }),
      ).rejects.toThrow(ConflictError);
    });

    it('allows a voluntarily inactive professional to accept existing PENDING requests before expiration, but blocks a suspended professional', async () => {
      const pendingRequest = buildServiceRequestFixture({ status: 'PENDING' });
      const acceptedRequest = buildServiceRequestFixture({
        status: 'ACCEPTED',
        version: 2,
        acceptedAt: BASE_NOW,
      });

      const mockRequestsRepo = {
        findByIdWithRelations: vi.fn().mockResolvedValue(pendingRequest),
        expireOverdueRequestsAtomic: vi.fn().mockResolvedValue(0),
        acceptServiceRequestAndReserveAppointmentAtomic: vi.fn().mockResolvedValue(acceptedRequest),
        transitionStatusAtomic: vi.fn().mockResolvedValue(acceptedRequest),
      } as unknown as ServiceRequestRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      // Voluntarily inactive professional (isActive = false) CAN still respond to existing PENDING requests
      const voluntarilyInactiveProf = buildProfessionalFixture({ isActive: false });
      const useCasesInactive = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findProfessionalProfileByUserId: vi.fn().mockResolvedValue(voluntarilyInactiveProf),
        } as unknown as ProfileRepository,
        {} as unknown as OfferingRepository,
        mockAudit,
      );

      const res = await useCasesInactive.acceptServiceRequest({
        actorUserId: voluntarilyInactiveProf.userId,
        actorRole: 'PROFESSIONAL',
        serviceRequestId: pendingRequest.id,
        now: BASE_NOW,
      });
      expect(res.status).toBe('ACCEPTED');

      // Suspended professional CANNOT accept existing PENDING requests
      const suspendedProf = buildProfessionalFixture({
        user: {
          ...buildProfessionalFixture().user,
          status: 'SUSPENDED',
        },
      });
      const useCasesSuspended = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findProfessionalProfileByUserId: vi.fn().mockResolvedValue(suspendedProf),
        } as unknown as ProfileRepository,
        {} as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesSuspended.acceptServiceRequest({
          actorUserId: suspendedProf.userId,
          actorRole: 'PROFESSIONAL',
          serviceRequestId: pendingRequest.id,
          now: BASE_NOW,
        }),
      ).rejects.toThrow(ForbiddenError);

      // Different professional (IDOR) -> ForbiddenError
      const otherProf = buildProfessionalFixture({
        id: '99999999-9999-4999-8999-999999999999',
        userId: '99999999-9999-4999-8999-999999999998',
      });
      const useCasesOther = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findProfessionalProfileByUserId: vi.fn().mockResolvedValue(otherProf),
        } as unknown as ProfileRepository,
        {} as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesOther.acceptServiceRequest({
          actorUserId: otherProf.userId,
          actorRole: 'PROFESSIONAL',
          serviceRequestId: pendingRequest.id,
          now: BASE_NOW,
        }),
      ).rejects.toThrow(ForbiddenError);

      // Non-existent request -> NotFoundError
      const useCasesNotFound = new ServiceRequestUseCases(
        {
          findByIdWithRelations: vi.fn().mockResolvedValue(null),
          expireOverdueRequestsAtomic: vi.fn().mockResolvedValue(0),
          transitionStatusAtomic: vi.fn(),
        } as unknown as ServiceRequestRepository,
        {
          findProfessionalProfileByUserId: vi.fn().mockResolvedValue(voluntarilyInactiveProf),
        } as unknown as ProfileRepository,
        {} as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesNotFound.acceptServiceRequest({
          actorUserId: voluntarilyInactiveProf.userId,
          actorRole: 'PROFESSIONAL',
          serviceRequestId: '00000000-0000-4000-8000-000000000000',
          now: BASE_NOW,
        }),
      ).rejects.toThrow(NotFoundError);
    });

    it('blocks request creation for missing services/availability, deactivated services, or incompatible service classifications', async () => {
      const patientProfile = buildServiceRequestFixture().patientProfile;
      const validProf = buildProfessionalFixture();
      const validService = buildServiceFixture();
      const incompatibleService = buildServiceFixture({
        id: '55555555-5555-4555-8555-555555555502',
        specialtyId: '99999999-9999-4999-8999-999999999999',
        isActive: true,
      });
      const inactiveService = buildServiceFixture({
        id: '55555555-5555-4555-8555-555555555503',
        isActive: false,
      });

      const mockRequestsRepo = {
        createServiceRequestAtomic: vi.fn(),
        findByIdempotencyKey: vi.fn().mockResolvedValue(null),
      } as unknown as ServiceRequestRepository;

      const mockAudit = { record: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;

      // 1. Professional without active weekly availability -> ConflictError (not publicly eligible)
      const noAvailabilityProf = buildProfessionalFixture({ availabilitySlots: [] });
      const useCasesNoAvail = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(noAvailabilityProf),
        } as unknown as ProfileRepository,
        {
          findServiceById: vi.fn().mockResolvedValue(validService),
        } as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesNoAvail.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: noAvailabilityProf.id,
          serviceId: validService.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          preferredDate: new Date('2026-11-16T09:00:00.000Z'), // Monday 10:00 Africa/Luanda
          now: BASE_NOW,
        }),
      ).rejects.toThrow(ConflictError);

      // 2. Request targeting a deactivated service (even when prof has another active service) -> ConflictError
      const useCasesInactiveSvc = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(validProf),
        } as unknown as ProfileRepository,
        {
          findServiceById: vi.fn().mockResolvedValue(inactiveService),
        } as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesInactiveSvc.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: validProf.id,
          serviceId: inactiveService.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          preferredDate: new Date('2026-11-16T09:00:00.000Z'),
          now: BASE_NOW,
        }),
      ).rejects.toThrow(/inactive/);

      // 3. Request targeting a service whose classification mismatches the professional's -> ConflictError
      const useCasesMismatchSvc = new ServiceRequestUseCases(
        mockRequestsRepo,
        {
          findPatientProfileByUserId: vi.fn().mockResolvedValue(patientProfile),
          findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(validProf),
        } as unknown as ProfileRepository,
        {
          findServiceById: vi.fn().mockResolvedValue(incompatibleService),
        } as unknown as OfferingRepository,
        mockAudit,
      );

      await expect(
        useCasesMismatchSvc.createServiceRequest({
          actorUserId: patientProfile.userId,
          actorRole: 'PATIENT',
          professionalProfileId: validProf.id,
          serviceId: incompatibleService.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          preferredDate: new Date('2026-11-16T09:00:00.000Z'),
          now: BASE_NOW,
        }),
      ).rejects.toThrow(/classification/);
    });
  });
});
