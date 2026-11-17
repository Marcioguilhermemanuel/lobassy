import { describe, expect, it, vi } from 'vitest';
import type {
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCalendarBlock,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalSpecialty,
  ServiceRequest,
  User,
} from '@prisma/client';
import type { AuditService } from '../../../src/modules/audit/audit.service.js';
import type { OfferingRepository } from '../../../src/modules/offerings/infrastructure/offering.repository.js';
import type { ProfessionalProfileWithRelations } from '../../../src/modules/profiles/domain/profile.types.js';
import type { ProfileRepository } from '../../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  computeAppointmentEndAt,
  computeAvailableSlots,
  doDateIntervalsOverlap,
  getAfricaLuandaDateTimeParts,
  getAfricaLuandaMidnightUtc,
  isAppointmentActive,
  toPatientAppointmentView,
  toProfessionalAppointmentView,
  toProfessionalCalendarBlockView,
  validateCalendarBlockInterval,
  validateIntervalAgainstWeeklyAvailability,
  type AppointmentWithRelations,
} from '../../../src/modules/scheduling/domain/scheduling.types.js';
import type { SchedulingRepository } from '../../../src/modules/scheduling/infrastructure/scheduling.repository.js';
import { SchedulingUseCases } from '../../../src/modules/scheduling/application/scheduling.use-cases.js';
import {
  CreateCalendarBlockBodySchema,
  ListAppointmentsQuerySchema,
  ListCalendarBlocksQuerySchema,
} from '../../../src/modules/scheduling/presentation/scheduling.schemas.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../src/shared/errors/index.js';

const BASE_NOW = new Date('2026-11-15T12:00:00.000Z');

function buildSlotFixture(
  overrides?: Partial<ProfessionalAvailabilitySlot>,
): ProfessionalAvailabilitySlot {
  return {
    id: '88888888-8888-4888-8888-888888888801',
    professionalProfileId: '22222222-2222-4222-8222-222222222222',
    dayOfWeek: 'MONDAY',
    startTime: '08:00',
    endTime: '12:00',
    startMinuteOfDay: 480, // 08:00
    endMinuteOfDay: 720, // 12:00
    timezone: 'Africa/Luanda',
    isActive: true,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function buildAppointmentFixture(
  overrides?: Partial<AppointmentWithRelations>,
): AppointmentWithRelations {
  const profUser: User = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Dra. Helena Mateus',
    email: 'helena@lobasy.ao',
    phone: '+244923111222',
    passwordHash: 'argon2-secret-prof',
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };

  const category: ProfessionalCategory = {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Enfermagem',
    slug: 'enfermagem',
    description: 'Cuidados domiciliários',
    isActive: true,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };

  const specialty: ProfessionalSpecialty = {
    id: '44444444-4444-4444-8444-444444444444',
    categoryId: category.id,
    name: 'Enfermagem Geral',
    slug: 'enfermagem-geral',
    description: null,
    isActive: true,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };

  const profProfile: ProfessionalProfile & {
    user: User;
    category: ProfessionalCategory;
    specialty: ProfessionalSpecialty;
  } = {
    id: '22222222-2222-4222-8222-222222222222',
    userId: profUser.id,
    categoryId: category.id,
    specialtyId: specialty.id,
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 8,
    publicPhotoUrl: 'https://cdn.lobasy.ao/helena.jpg',
    publicContactEnabled: false,
    isActive: true,
    isAdminDeactivated: false,
    verificationStatus: 'APPROVED',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    user: profUser,
    category,
    specialty,
  };

  const patUser: User = {
    id: '77777777-7777-4777-8777-777777777777',
    name: 'João Baptista',
    email: 'joao@lobasy.ao',
    phone: '+244923999888',
    passwordHash: 'argon2-secret-pat',
    role: 'PATIENT',
    status: 'ACTIVE',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };

  const patProfile: PatientProfile & { user: User } = {
    id: '66666666-6666-4666-8666-666666666666',
    userId: patUser.id,
    municipality: 'Luanda',
    zone: 'Maianga',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    user: patUser,
  };

  const service: ProfessionalService = {
    id: '55555555-5555-4555-8555-555555555501',
    professionalProfileId: profProfile.id,
    categoryId: category.id,
    specialtyId: specialty.id,
    name: 'Penso Complexo',
    normalizedName: 'penso complexo',
    description: 'Tratamento domiciliário',
    priceAmount: 18_500,
    currency: 'AOA',
    durationMinutes: 60,
    isActive: true,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };

  const serviceRequest: ServiceRequest & { service: ProfessionalService } = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    patientProfileId: patProfile.id,
    patientUserId: patUser.id,
    professionalProfileId: profProfile.id,
    professionalUserId: profUser.id,
    serviceId: service.id,
    serviceName: service.name,
    serviceDescription: service.description,
    servicePriceAmount: service.priceAmount,
    serviceCurrency: 'AOA',
    serviceDurationMinutes: 60,
    categoryId: category.id,
    specialtyId: specialty.id,
    municipality: 'Luanda',
    zone: 'Maianga',
    normalizedZoneKey: 'luanda::maianga',
    addressReference: 'Rua Comandante Gika, n.º 12',
    preferredDate: new Date('2026-11-23T08:00:00.000Z'),
    patientNotes: 'Portão azul',
    status: 'ACCEPTED',
    version: 2,
    idempotencyKey: null,
    expiresAt: new Date('2026-11-16T12:00:00.000Z'),
    acceptedAt: BASE_NOW,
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
    service,
  };

  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    serviceRequestId: serviceRequest.id,
    patientProfileId: patProfile.id,
    patientUserId: patUser.id,
    professionalProfileId: profProfile.id,
    professionalUserId: profUser.id,
    startAt: new Date('2026-11-23T08:00:00.000Z'),
    endAt: new Date('2026-11-23T09:00:00.000Z'),
    timezone: 'Africa/Luanda',
    status: 'SCHEDULED',
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    cancelledByRole: null,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    serviceRequest,
    patientProfile: patProfile,
    professionalProfile: profProfile,
    ...overrides,
  };
}

describe('Phase 06 Unit Tests — Scheduling, Temporal Rules, Privacy & Validation', () => {
  describe('Appointment End Timestamp & Half-Open Interval Overlap Rules', () => {
    it('computes exact endAt from startAt and snapshot durationMinutes', () => {
      const start = new Date('2026-11-23T08:00:00.000Z');
      expect(computeAppointmentEndAt(start, 60).toISOString()).toBe('2026-11-23T09:00:00.000Z');
      expect(computeAppointmentEndAt(start, 90).toISOString()).toBe('2026-11-23T09:30:00.000Z');
      expect(() => computeAppointmentEndAt(start, 0)).toThrow(ValidationError);
      expect(() => computeAppointmentEndAt(start, 5000)).toThrow(ValidationError);
    });

    it('detects overlaps accurately and treats touching half-open boundaries [a, b) & [b, c) as non-overlapping', () => {
      const a1 = new Date('2026-11-23T08:00:00.000Z');
      const a2 = new Date('2026-11-23T09:00:00.000Z');
      const b1 = new Date('2026-11-23T09:00:00.000Z');
      const b2 = new Date('2026-11-23T10:00:00.000Z');

      // Touching boundary does NOT overlap
      expect(doDateIntervalsOverlap(a1, a2, b1, b2)).toBe(false);
      expect(doDateIntervalsOverlap(b1, b2, a1, a2)).toBe(false);

      // Partial, contained, and identical intervals DO overlap
      expect(
        doDateIntervalsOverlap(
          a1,
          a2,
          new Date('2026-11-23T08:30:00.000Z'),
          new Date('2026-11-23T09:30:00.000Z'),
        ),
      ).toBe(true);
      expect(
        doDateIntervalsOverlap(
          a1,
          a2,
          new Date('2026-11-23T08:15:00.000Z'),
          new Date('2026-11-23T08:45:00.000Z'),
        ),
      ).toBe(true);
      expect(doDateIntervalsOverlap(a1, a2, a1, a2)).toBe(true);
    });

    it('identifies active vs historical appointment statuses cleanly', () => {
      expect(isAppointmentActive('SCHEDULED')).toBe(true);
      expect(isAppointmentActive('IN_PROGRESS')).toBe(true);
      expect(isAppointmentActive('COMPLETED')).toBe(false);
      expect(isAppointmentActive('CANCELLED')).toBe(false);
    });
  });

  describe('Africa/Luanda Timezone & Weekly Availability Containment', () => {
    it('extracts deterministic Africa/Luanda local components including UTC->Luanda day-of-week shift', () => {
      // 2026-11-22 is Sunday 23:30 UTC -> Monday 00:30 Africa/Luanda (+01:00)
      const sundayLateUtc = new Date('2026-11-22T23:30:00.000Z');
      const parts = getAfricaLuandaDateTimeParts(sundayLateUtc);
      expect(parts.timezone).toBe('Africa/Luanda');
      expect(parts.dayOfWeek).toBe('MONDAY');
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(11);
      expect(parts.day).toBe(23);
      expect(parts.hour).toBe(0);
      expect(parts.minute).toBe(30);
      expect(parts.minuteOfDay).toBe(30);
    });

    it('validates intervals strictly inside active Africa/Luanda availability slots including multi-slot days', () => {
      const morningSlot = buildSlotFixture({
        id: 'slot-morning',
        dayOfWeek: 'MONDAY',
        startMinuteOfDay: 480, // 08:00 Luanda = 07:00 UTC
        endMinuteOfDay: 720, // 12:00 Luanda = 11:00 UTC
      });
      const afternoonSlot = buildSlotFixture({
        id: 'slot-afternoon',
        dayOfWeek: 'MONDAY',
        startMinuteOfDay: 840, // 14:00 Luanda = 13:00 UTC
        endMinuteOfDay: 1080, // 18:00 Luanda = 17:00 UTC
      });
      const inactiveTuesdaySlot = buildSlotFixture({
        id: 'slot-tuesday-inactive',
        dayOfWeek: 'TUESDAY',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
        isActive: false,
      });

      const slots = [morningSlot, afternoonSlot, inactiveTuesdaySlot];

      // 08:00 UTC = 09:00 Luanda -> 10:00 Luanda (fits morningSlot)
      const res1 = validateIntervalAgainstWeeklyAvailability({
        startAt: new Date('2026-11-23T08:00:00.000Z'),
        endAt: new Date('2026-11-23T09:00:00.000Z'),
        slots,
      });
      expect(res1).toEqual({ coveredBySlotId: 'slot-morning', dayOfWeek: 'MONDAY' });

      // Exact end boundary: 11:00-12:00 Luanda (10:00-11:00 UTC) -> fits morningSlot
      const resEdge = validateIntervalAgainstWeeklyAvailability({
        startAt: new Date('2026-11-23T10:00:00.000Z'),
        endAt: new Date('2026-11-23T11:00:00.000Z'),
        slots,
      });
      expect(resEdge.coveredBySlotId).toBe('slot-morning');

      // Lunch gap 12:00-13:00 Luanda (11:00-12:00 UTC) -> outside availability
      expect(() =>
        validateIntervalAgainstWeeklyAvailability({
          startAt: new Date('2026-11-23T11:00:00.000Z'),
          endAt: new Date('2026-11-23T12:00:00.000Z'),
          slots,
        }),
      ).toThrowError(ConflictError);

      // Partial overshoot 11:30-12:30 Luanda (10:30-11:30 UTC) -> rejected
      try {
        validateIntervalAgainstWeeklyAvailability({
          startAt: new Date('2026-11-23T10:30:00.000Z'),
          endAt: new Date('2026-11-23T11:30:00.000Z'),
          slots,
        });
        expect.fail('Expected OUTSIDE_AVAILABILITY_SCHEDULE');
      } catch (err) {
        expect(err).toBeInstanceOf(ConflictError);
        expect((err as ConflictError).code).toBe('OUTSIDE_AVAILABILITY_SCHEDULE');
      }

      // Inactive slot on Tuesday -> rejected
      expect(() =>
        validateIntervalAgainstWeeklyAvailability({
          startAt: new Date('2026-11-24T08:00:00.000Z'),
          endAt: new Date('2026-11-24T09:00:00.000Z'),
          slots,
        }),
      ).toThrow(ConflictError);
    });

    it('handles midnight boundary (23:00-24:00 Luanda passes, 23:30-00:30 Luanda crossing midnight fails)', () => {
      const lateSlot = buildSlotFixture({
        id: 'slot-late',
        dayOfWeek: 'MONDAY',
        startMinuteOfDay: 1200, // 20:00 Luanda
        endMinuteOfDay: 1440, // 24:00 Luanda
      });

      // 2026-11-23T22:00:00Z = 23:00 Luanda -> ends 24:00 Luanda (exactly 1440 min)
      const fitsMidnight = validateIntervalAgainstWeeklyAvailability({
        startAt: new Date('2026-11-23T22:00:00.000Z'),
        endAt: new Date('2026-11-23T23:00:00.000Z'),
        slots: [lateSlot],
      });
      expect(fitsMidnight.coveredBySlotId).toBe('slot-late');

      // 2026-11-23T22:30:00Z = 23:30 Luanda -> crosses past 24:00 into Tuesday
      expect(() =>
        validateIntervalAgainstWeeklyAvailability({
          startAt: new Date('2026-11-23T22:30:00.000Z'),
          endAt: new Date('2026-11-23T23:30:00.000Z'),
          slots: [lateSlot],
        }),
      ).toThrow(ConflictError);
    });

    it('validates calendar block intervals strictly (startAt < endAt and Africa/Luanda)', () => {
      const start = new Date('2026-11-23T08:00:00.000Z');
      const end = new Date('2026-11-23T10:00:00.000Z');
      expect(validateCalendarBlockInterval({ startAt: start, endAt: end })).toEqual({
        startAt: start,
        endAt: end,
        timezone: 'Africa/Luanda',
      });

      expect(() => validateCalendarBlockInterval({ startAt: start, endAt: start })).toThrow(
        ValidationError,
      );
      expect(() => validateCalendarBlockInterval({ startAt: end, endAt: start })).toThrow(
        ValidationError,
      );
      expect(() =>
        validateCalendarBlockInterval({ startAt: start, endAt: end, timezone: 'Europe/Lisbon' }),
      ).toThrow(ValidationError);
    });
  });

  describe('Strict Zod Schemas for Scheduling Endpoints', () => {
    it('enforces strict fields, valid intervals, offsets, and query range limits', () => {
      // Accepts +01:00 offset as well as UTC Z
      expect(
        CreateCalendarBlockBodySchema.safeParse({
          startAt: '2026-11-23T09:00:00+01:00',
          endAt: '2026-11-23T12:00:00+01:00',
          type: 'EXTERNAL_APPOINTMENT',
          reason: 'Atendimento externo em clínica parceira',
        }).success,
      ).toBe(true);

      // Rejects unknown fields (mass assignment)
      expect(
        CreateCalendarBlockBodySchema.safeParse({
          startAt: '2026-11-23T08:00:00.000Z',
          endAt: '2026-11-23T09:00:00.000Z',
          professionalProfileId: '22222222-2222-4222-8222-222222222222',
        }).success,
      ).toBe(false);

      // Rejects startAt >= endAt
      expect(
        CreateCalendarBlockBodySchema.safeParse({
          startAt: '2026-11-23T10:00:00.000Z',
          endAt: '2026-11-23T09:00:00.000Z',
        }).success,
      ).toBe(false);

      // Rejects control chars in reason
      expect(
        CreateCalendarBlockBodySchema.safeParse({
          startAt: '2026-11-23T08:00:00.000Z',
          endAt: '2026-11-23T09:00:00.000Z',
          reason: 'Pausa\u0000técnica',
        }).success,
      ).toBe(false);

      // Rejects inverted query range and > 180 day range
      expect(
        ListAppointmentsQuerySchema.safeParse({
          from: '2026-12-10T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
        }).success,
      ).toBe(false);
      expect(
        ListCalendarBlocksQuerySchema.safeParse({
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
        }).success,
      ).toBe(false);
      expect(
        ListAppointmentsQuerySchema.safeParse({
          limit: '100',
        }).success,
      ).toBe(false);
    });
  });

  describe('Role-Segregated DTO Privacy & UseCase Authorization', () => {
    it('exposes patient phone to professional ONLY while appointment is active (SCHEDULED/IN_PROGRESS)', () => {
      const scheduled = buildAppointmentFixture({ status: 'SCHEDULED' });
      const inProgress = buildAppointmentFixture({ status: 'IN_PROGRESS' });
      const completed = buildAppointmentFixture({ status: 'COMPLETED' });
      const cancelled = buildAppointmentFixture({ status: 'CANCELLED' });

      expect(toProfessionalAppointmentView(scheduled).patient.phone).toBe('+244923999888');
      expect(toProfessionalAppointmentView(inProgress).patient.phone).toBe('+244923999888');
      expect(toProfessionalAppointmentView(completed).patient.phone).toBeNull();
      expect(toProfessionalAppointmentView(cancelled).patient.phone).toBeNull();

      // Patient view never leaks private email, passwordHash, or professional internal calendar blocks
      const patientView = toPatientAppointmentView(scheduled);
      expect(patientView.professional.publicPhone).toBeNull(); // publicContactEnabled === false
      expect('email' in patientView.professional).toBe(false);
      expect('passwordHash' in patientView.professional).toBe(false);

      const blockView = toProfessionalCalendarBlockView({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        professionalUserId: '11111111-1111-4111-8111-111111111111',
        startAt: new Date('2026-11-23T13:00:00.000Z'),
        endAt: new Date('2026-11-23T15:00:00.000Z'),
        timezone: 'Africa/Luanda',
        type: 'MANUAL_BLOCK',
        reason: 'Consulta particular',
        isActive: true,
        cancelledAt: null,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      } satisfies ProfessionalCalendarBlock);
      expect(blockView.isActive).toBe(true);
      expect('professionalUserId' in blockView).toBe(false);
    });

    it('enforces cross-role guards, IDOR checks, and suspension blocks in SchedulingUseCases', async () => {
      const fixture = buildAppointmentFixture();

      const mockSchedulingRepo = {
        findAppointmentByIdWithRelations: vi.fn().mockResolvedValue(fixture),
        createCalendarBlockAtomic: vi.fn(),
        findCalendarBlockById: vi.fn(),
      } as unknown as SchedulingRepository;

      const mockProfiles = {
        findProfessionalProfileByUserId: vi.fn().mockResolvedValue(fixture.professionalProfile),
        findPatientProfileByUserId: vi.fn().mockResolvedValue(fixture.patientProfile),
      } as unknown as ProfileRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      const mockOfferings = {
        findServiceById: vi.fn(),
        listAvailabilitySlotsByProfileId: vi.fn(),
      } as unknown as OfferingRepository;

      const useCases = new SchedulingUseCases(
        mockSchedulingRepo,
        mockProfiles,
        mockAudit,
        mockOfferings,
      );

      // Patient cannot access professional agenda or create calendar blocks
      await expect(
        useCases.listMyProfessionalAppointments({
          actorUserId: fixture.patientUserId,
          actorRole: 'PATIENT',
        }),
      ).rejects.toThrow(ForbiddenError);

      await expect(
        useCases.createCalendarBlock({
          actorUserId: fixture.patientUserId,
          actorRole: 'PATIENT',
          startAt: new Date('2026-11-23T10:00:00.000Z'),
          endAt: new Date('2026-11-23T11:00:00.000Z'),
        }),
      ).rejects.toThrow(ForbiddenError);

      // Professional cannot access patient agenda
      await expect(
        useCases.listMyPatientAppointments({
          actorUserId: fixture.professionalUserId,
          actorRole: 'PROFESSIONAL',
        }),
      ).rejects.toThrow(ForbiddenError);

      // IDOR: different patient trying to read fixture appointment
      const otherPatientProfiles = {
        findPatientProfileByUserId: vi.fn().mockResolvedValue({
          ...fixture.patientProfile,
          id: '99999999-9999-4999-8999-999999999991',
          userId: '99999999-9999-4999-8999-999999999992',
        }),
      } as unknown as ProfileRepository;
      const otherUseCases = new SchedulingUseCases(
        mockSchedulingRepo,
        otherPatientProfiles,
        mockAudit,
        mockOfferings,
      );

      await expect(
        otherUseCases.getMyPatientAppointmentById({
          actorUserId: '99999999-9999-4999-8999-999999999992',
          actorRole: 'PATIENT',
          appointmentId: fixture.id,
        }),
      ).rejects.toThrow(ForbiddenError);

      // Suspended professional cannot create calendar block
      const suspendedUseCases = new SchedulingUseCases(
        mockSchedulingRepo,
        {
          findProfessionalProfileByUserId: vi.fn().mockResolvedValue({
            ...fixture.professionalProfile,
            user: { ...fixture.professionalProfile.user, status: 'SUSPENDED' },
          }),
        } as unknown as ProfileRepository,
        mockAudit,
        mockOfferings,
      );

      await expect(
        suspendedUseCases.createCalendarBlock({
          actorUserId: fixture.professionalUserId,
          actorRole: 'PROFESSIONAL',
          startAt: new Date('2026-11-23T10:00:00.000Z'),
          endAt: new Date('2026-11-23T11:00:00.000Z'),
        }),
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe('Available Slots Pure Domain Engine (computeAvailableSlots & Africa/Luanda Calendar)', () => {
    // 2026-11-23 is Monday in Africa/Luanda; 00:00 Luanda (+01:00) = 2026-11-22T23:00:00.000Z
    const MON_DAY_START = new Date('2026-11-22T23:00:00.000Z');
    const MON_DAY_END = new Date('2026-11-23T23:00:00.000Z');
    const PAST_NOW = new Date('2026-11-20T00:00:00.000Z');

    it('1-2. resolves Africa/Luanda local midnight deterministically and independent of process.env.TZ', () => {
      const prevTz = process.env['TZ'];
      try {
        process.env['TZ'] = 'America/New_York';
        const nyRes = getAfricaLuandaMidnightUtc(2026, 11, 23);
        expect(nyRes.midnightUtc.toISOString()).toBe('2026-11-22T23:00:00.000Z');
        expect(nyRes.localDate).toBe('2026-11-23');
        expect(nyRes.dayOfWeek).toBe('MONDAY');

        process.env['TZ'] = 'Asia/Tokyo';
        const jpRes = getAfricaLuandaMidnightUtc(2026, 11, 23);
        expect(jpRes.midnightUtc.toISOString()).toBe('2026-11-22T23:00:00.000Z');
        expect(jpRes.dayOfWeek).toBe('MONDAY');
      } finally {
        if (prevTz === undefined) {
          delete process.env['TZ'];
        } else {
          process.env['TZ'] = prevTz;
        }
      }
    });

    it('3-6, 10. enforces 15-min fixed midnight-anchored grid for 08:10-12:00 window and handles 15m, 45m, 60m, 720m, and non-fitting durations', () => {
      // Availability 08:10-12:00 Luanda (minutes 490..720)
      const oddStartSlot = buildSlotFixture({
        dayOfWeek: 'MONDAY',
        startTime: '08:10',
        endTime: '12:00',
        startMinuteOfDay: 490,
        endMinuteOfDay: 720,
      });

      // 60m service -> first grid point >= 08:10 is 08:15; last possible ending <= 12:00 is 11:00
      const slots60 = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [oddStartSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(slots60[0]?.localStartTime).toBe('08:15');
      expect(slots60[0]?.localEndTime).toBe('09:15');
      expect(slots60[0]?.startAt.toISOString()).toBe('2026-11-23T07:15:00.000Z');
      expect(slots60[slots60.length - 1]?.localStartTime).toBe('11:00');
      expect(slots60[slots60.length - 1]?.localEndTime).toBe('12:00');
      // Never rounds backward before 08:10 (08:00 is never emitted)
      expect(slots60.some((s) => s.localStartTime === '08:00')).toBe(false);
      // Times strictly aligned at :00, :15, :30, :45 (08:15..11:00 = 12 candidates)
      expect(slots60).toHaveLength(12);

      // 15m service in 08:10-12:00 -> 08:15 to 11:45 (15 candidates)
      const slots15 = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 15,
        availabilitySlots: [oddStartSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(slots15[0]?.localStartTime).toBe('08:15');
      expect(slots15[slots15.length - 1]?.localStartTime).toBe('11:45');
      expect(slots15[slots15.length - 1]?.localEndTime).toBe('12:00');
      expect(slots15).toHaveLength(15);

      // 45m service in 08:10-12:00 -> 08:15 to 11:15 (13 candidates)
      const slots45 = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 45,
        availabilitySlots: [oddStartSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(slots45[0]?.localStartTime).toBe('08:15');
      expect(slots45[slots45.length - 1]?.localStartTime).toBe('11:15');
      expect(slots45).toHaveLength(13);

      // 720m (12h) service fits ONLY when window >= 12h
      const full12hSlot = buildSlotFixture({
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '20:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1200,
      });
      const slots720Fit = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 720,
        availabilitySlots: [full12hSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(slots720Fit).toHaveLength(1);
      expect(slots720Fit[0]?.localStartTime).toBe('08:00');
      expect(slots720Fit[0]?.localEndTime).toBe('20:00');

      // 720m service does NOT fit in 08:10-12:00 -> empty
      const slots720NoFit = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 720,
        availabilitySlots: [oddStartSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(slots720NoFit).toEqual([]);
    });

    it('11-14. enforces [from, to) half-open start boundaries and strict candidateStart > now', () => {
      const slot = buildSlotFixture({
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
      });

      // Exact boundary: from = 09:00 Luanda (08:00Z), to = 10:00 Luanda (09:00Z) -> 09:00..09:45 inclusive/exclusive
      const exactRange = computeAvailableSlots({
        from: new Date('2026-11-23T08:00:00.000Z'), // 09:00 Luanda (included)
        to: new Date('2026-11-23T09:00:00.000Z'), // 10:00 Luanda (excluded!)
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [slot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(exactRange.map((s) => s.localStartTime)).toEqual(['09:00', '09:15', '09:30', '09:45']);
      // Notice 09:45 -> 10:45 finishes past `to` (10:00) while fitting inside 08:00-12:00!
      expect(exactRange[3]?.localEndTime).toBe('10:45');
      // 10:00 (`to`) is strictly excluded
      expect(exactRange.some((s) => s.localStartTime === '10:00')).toBe(false);

      // Strict candidateStart > now: when now === 09:00 Luanda (08:00Z), 09:00 is excluded, 09:15 is first
      const exactNow = computeAvailableSlots({
        from: new Date('2026-11-23T07:00:00.000Z'), // 08:00 Luanda
        to: new Date('2026-11-23T09:00:00.000Z'), // 10:00 Luanda
        now: new Date('2026-11-23T08:00:00.000Z'), // 09:00 Luanda
        durationMinutes: 60,
        availabilitySlots: [slot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(exactNow.map((s) => s.localStartTime)).toEqual(['09:15', '09:30', '09:45']);
    });

    it('15-19. subtracts appointments, calendar blocks (including pre-from blocks & post-to appointments), and keeps contiguous free borders without buffer', () => {
      const slot = buildSlotFixture({
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '14:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 840,
      });

      const slots = computeAvailableSlots({
        from: new Date('2026-11-23T07:00:00.000Z'), // 08:00 Luanda
        to: new Date('2026-11-23T11:30:00.000Z'), // 12:30 Luanda
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [slot],
        appointments: [
          // 10:00-11:00 Luanda (09:00-10:00 UTC)
          {
            startAt: new Date('2026-11-23T09:00:00.000Z'),
            endAt: new Date('2026-11-23T10:00:00.000Z'),
          },
          // Starts AFTER `to` (12:45 Luanda = 11:45Z), intersects 12:00-13:00 & 12:15-13:15 candidates!
          {
            startAt: new Date('2026-11-23T11:45:00.000Z'),
            endAt: new Date('2026-11-23T12:45:00.000Z'),
          },
        ],
        calendarBlocks: [
          // Multi-day block started BEFORE `from` (Sunday -> Monday 09:00 Luanda = 08:00 UTC)
          {
            startAt: new Date('2026-11-22T18:00:00.000Z'),
            endAt: new Date('2026-11-23T08:00:00.000Z'),
          },
        ],
      });

      // Expected:
      // - 08:00-09:00 Luanda blocked by pre-from block
      // - 09:00-10:00 Luanda FREE (contiguous with both 09:00 block end and 10:00 appointment start, zero buffer!)
      // - 10:00-11:00 Luanda blocked by appointment #1
      // - 11:00-12:45 Luanda FREE -> valid 60m slots ending <= 12:45 are 11:00..11:45 (12:00-13:00 collides with post-to appointment at 12:45!)
      expect(slots.map((s) => s.localStartTime)).toEqual([
        '09:00',
        '11:00',
        '11:15',
        '11:30',
        '11:45',
      ]);
    });

    it('20-21. never merges contiguous weekly slots and safely handles overlapping input weekly slots', () => {
      const morning = buildSlotFixture({
        id: 'slot-morning',
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
      });
      const afternoon = buildSlotFixture({
        id: 'slot-afternoon',
        dayOfWeek: 'MONDAY',
        startTime: '12:00',
        endTime: '16:00',
        startMinuteOfDay: 720,
        endMinuteOfDay: 960,
      });

      // Contiguous 08:00-12:00 and 12:00-16:00 with 60m service -> must NOT emit 11:15, 11:30, 11:45!
      const contiguousResult = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [morning, afternoon],
        appointments: [],
        calendarBlocks: [],
      });
      const starts = contiguousResult.map((s) => s.localStartTime);
      expect(starts).toContain('11:00');
      expect(starts).not.toContain('11:15');
      expect(starts).not.toContain('11:30');
      expect(starts).not.toContain('11:45');
      expect(starts).toContain('12:00');
      expect(starts).toContain('15:00');

      // Overlapping input weekly slots (08:00-12:00 & 10:00-14:00) deduplicated and sorted
      const overlapSlot = buildSlotFixture({
        id: 'slot-overlap',
        dayOfWeek: 'MONDAY',
        startTime: '10:00',
        endTime: '14:00',
        startMinuteOfDay: 600,
        endMinuteOfDay: 840,
      });
      const overlapResult = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [morning, overlapSlot],
        appointments: [],
        calendarBlocks: [],
      });
      const overlapStarts = overlapResult.map((s) => s.localStartTime);
      // 11:30 fits inside `slot-overlap` (10:00-14:00), and 10:00 appears once cleanly
      expect(overlapStarts.filter((t) => t === '10:00')).toHaveLength(1);
      expect(overlapStarts).toContain('11:30');
      expect(overlapStarts[0]).toBe('08:00');
      expect(overlapStarts[overlapStarts.length - 1]).toBe('13:00');
    });

    it('22-25. supports 24:00 local end boundary without midnight crossing and returns empty on non-matching days, full occupancy, or past intervals', () => {
      const lateSlot = buildSlotFixture({
        dayOfWeek: 'MONDAY',
        startTime: '22:00',
        endTime: '24:00',
        startMinuteOfDay: 1320,
        endMinuteOfDay: 1440,
      });

      const lateSlots = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [lateSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(lateSlots.map((s) => `${s.localStartTime}-${s.localEndTime}`)).toEqual([
        '22:00-23:00',
        '22:15-23:15',
        '22:30-23:30',
        '22:45-23:45',
        '23:00-24:00',
      ]);
      // Cross-midnight (23:15..00:15) is strictly impossible
      expect(lateSlots.some((s) => s.localStartTime === '23:15')).toBe(false);

      // No weekly slots on Tuesday -> empty []
      const tuesdayEmpty = computeAvailableSlots({
        from: new Date('2026-11-23T23:00:00.000Z'), // 2026-11-24 00:00 Luanda (Tuesday)
        to: new Date('2026-11-24T23:00:00.000Z'),
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [lateSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(tuesdayEmpty).toEqual([]);

      // Fully blocked interval -> empty []
      const fullyOccupied = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: PAST_NOW,
        durationMinutes: 60,
        availabilitySlots: [lateSlot],
        appointments: [],
        calendarBlocks: [{ startAt: MON_DAY_START, endAt: MON_DAY_END }],
      });
      expect(fullyOccupied).toEqual([]);

      // Entire query range in the past -> empty []
      const allPast = computeAvailableSlots({
        from: MON_DAY_START,
        to: MON_DAY_END,
        now: new Date('2026-12-01T00:00:00.000Z'),
        durationMinutes: 60,
        availabilitySlots: [lateSlot],
        appointments: [],
        calendarBlocks: [],
      });
      expect(allPast).toEqual([]);
    });
  });

  describe('SchedulingUseCases — getProfessionalAvailableSlots (Service Validation, Eligibility & Repository Coordination)', () => {
    function buildEligibleWithRelations(
      overrides?: Partial<ProfessionalProfileWithRelations>,
    ): ProfessionalProfileWithRelations {
      const apptFixture = buildAppointmentFixture();
      const service = apptFixture.serviceRequest.service;
      if (!service) {
        throw new Error('Expected service fixture in buildAppointmentFixture');
      }
      return {
        ...apptFixture.professionalProfile,
        category: apptFixture.professionalProfile.category ?? null,
        specialty: apptFixture.professionalProfile.specialty ?? null,
        services: [service],
        availabilitySlots: [
          buildSlotFixture({
            dayOfWeek: 'MONDAY',
            startTime: '08:00',
            endTime: '12:00',
            startMinuteOfDay: 480,
            endMinuteOfDay: 720,
          }),
        ],
        ...overrides,
      };
    }

    const QUERY_FROM = new Date('2026-11-22T23:00:00.000Z'); // Monday 00:00 Luanda
    const QUERY_TO = new Date('2026-11-23T23:00:00.000Z'); // Tuesday 00:00 Luanda
    const FIXED_NOW = new Date('2026-11-20T00:00:00.000Z');

    function setupUseCasesForSlots(params?: {
      profile?: ProfessionalProfileWithRelations | null;
      service?: ProfessionalService | null;
      weeklySlots?: ProfessionalAvailabilitySlot[];
      appointments?: { startAt: Date; endAt: Date }[];
      calendarBlocks?: { startAt: Date; endAt: Date }[];
      repoError?: Error;
    }) {
      const profile = params?.profile !== undefined ? params.profile : buildEligibleWithRelations();
      const defaultSvc = profile?.services?.[0] ?? null;
      const service = params?.service !== undefined ? params.service : defaultSvc;

      const findActiveAppointmentsInRangeMock = params?.repoError
        ? vi.fn().mockRejectedValue(params.repoError)
        : vi.fn().mockResolvedValue(params?.appointments ?? []);
      const findActiveCalendarBlocksInRangeMock = vi
        .fn()
        .mockResolvedValue(params?.calendarBlocks ?? []);

      const mockSchedulingRepo = {
        findActiveAppointmentsInRange: findActiveAppointmentsInRangeMock,
        findActiveCalendarBlocksInRange: findActiveCalendarBlocksInRangeMock,
      } as unknown as SchedulingRepository;

      const mockProfileRepo = {
        findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(profile),
      } as unknown as ProfileRepository;

      const mockOfferingRepo = {
        findServiceById: vi.fn().mockResolvedValue(service),
        listAvailabilitySlotsByProfileId: vi
          .fn()
          .mockResolvedValue(params?.weeklySlots ?? profile?.availabilitySlots ?? []),
      } as unknown as OfferingRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      return {
        useCases: new SchedulingUseCases(
          mockSchedulingRepo,
          mockProfileRepo,
          mockAudit,
          mockOfferingRepo,
        ),
        profile,
        service,
        mockSchedulingRepo,
        mockOfferingRepo,
        findActiveAppointmentsInRangeMock,
        findActiveCalendarBlocksInRangeMock,
      };
    }

    it('rejects non-existent or globally ineligible professionals with NotFoundError (404)', async () => {
      const { useCases: ucMissing } = setupUseCasesForSlots({ profile: null });
      await expect(
        ucMissing.getProfessionalAvailableSlots({
          professionalIdOrUserId: '22222222-2222-4222-8222-222222222222',
          serviceId: '55555555-5555-4555-8555-555555555501',
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(NotFoundError);

      // Pending verification
      const { useCases: ucPending } = setupUseCasesForSlots({
        profile: buildEligibleWithRelations({ verificationStatus: 'PENDING' }),
      });
      await expect(
        ucPending.getProfessionalAvailableSlots({
          professionalIdOrUserId: '22222222-2222-4222-8222-222222222222',
          serviceId: '55555555-5555-4555-8555-555555555501',
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(NotFoundError);

      // No active weekly availability at all
      const { useCases: ucNoWeekly } = setupUseCasesForSlots({
        profile: buildEligibleWithRelations({ availabilitySlots: [] }),
      });
      await expect(
        ucNoWeekly.getProfessionalAvailableSlots({
          professionalIdOrUserId: '22222222-2222-4222-8222-222222222222',
          serviceId: '55555555-5555-4555-8555-555555555501',
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(NotFoundError);
    });

    it('rejects non-existent or other-professional services with NotFoundError (404)', async () => {
      const base = buildEligibleWithRelations();
      const compatSvc = base.services?.[0];
      if (!compatSvc) throw new Error('Expected service fixture');

      const { useCases: ucMissingSvc } = setupUseCasesForSlots({
        profile: base,
        service: null,
      });
      await expect(
        ucMissingSvc.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(NotFoundError);

      const { useCases: ucOtherProfSvc } = setupUseCasesForSlots({
        profile: base,
        service: {
          ...compatSvc,
          professionalProfileId: '99999999-9999-4999-8999-999999999999',
        },
      });
      await expect(
        ucOtherProfSvc.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(NotFoundError);
    });

    it('rejects inactive, classification-incompatible, or invalid-config own services with ConflictError (409)', async () => {
      const base = buildEligibleWithRelations();
      const compatSvc = base.services?.[0];
      if (!compatSvc) throw new Error('Expected service fixture');

      // Inactive service -> 409
      const { useCases: ucInactive } = setupUseCasesForSlots({
        profile: base,
        service: { ...compatSvc, isActive: false },
      });
      await expect(
        ucInactive.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(ConflictError);

      // Incompatible category/specialty -> 409 PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT
      const { useCases: ucIncompat } = setupUseCasesForSlots({
        profile: base,
        service: {
          ...compatSvc,
          specialtyId: '88888888-8888-4888-8888-888888888888',
        },
      });
      try {
        await ucIncompat.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        });
        expect.fail('Expected ConflictError');
      } catch (err) {
        expect(err).toBeInstanceOf(ConflictError);
        expect((err as ConflictError).code).toBe('PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT');
      }

      // Invalid price -> 409
      const { useCases: ucBadPrice } = setupUseCasesForSlots({
        profile: base,
        service: { ...compatSvc, priceAmount: 0 },
      });
      await expect(
        ucBadPrice.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(ConflictError);

      // Invalid duration -> 409
      const { useCases: ucBadDuration } = setupUseCasesForSlots({
        profile: base,
        service: { ...compatSvc, durationMinutes: 10 },
      });
      await expect(
        ucBadDuration.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(ConflictError);

      // Invalid currency -> 409
      const { useCases: ucBadCurrency } = setupUseCasesForSlots({
        profile: base,
        service: { ...compatSvc, currency: 'USD' },
      });
      await expect(
        ucBadCurrency.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(ConflictError);
    });

    it('returns empty slots when eligible professional has no free openings, returns calculated slots with extended occupancy upper bound, and propagates repository errors', async () => {
      const base = buildEligibleWithRelations();
      const compatSvc = base.services?.[0];
      if (!compatSvc) throw new Error('Expected service fixture');

      // Tuesday query when prof only works Monday -> slots: []
      const { useCases: ucEmpty } = setupUseCasesForSlots({ profile: base, service: compatSvc });
      const emptyRes = await ucEmpty.getProfessionalAvailableSlots({
        professionalIdOrUserId: base.id,
        serviceId: compatSvc.id,
        from: new Date('2026-11-23T23:00:00.000Z'), // Tuesday 00:00 Luanda
        to: new Date('2026-11-24T23:00:00.000Z'),
        now: FIXED_NOW,
      });
      expect(emptyRes.professionalProfileId).toBe(base.id);
      expect(emptyRes.slots).toEqual([]);
      expect(emptyRes.stepMinutes).toBe(15);
      expect(emptyRes.timezone).toBe('Africa/Luanda');

      // Available slots query passes [effectiveFrom, to + durationMs) to occupancy queries
      const {
        useCases: ucOk,
        findActiveAppointmentsInRangeMock,
        findActiveCalendarBlocksInRangeMock,
      } = setupUseCasesForSlots({
        profile: base,
        service: compatSvc,
        appointments: [
          {
            startAt: new Date('2026-11-23T08:00:00.000Z'), // 09:00-10:00 Luanda
            endAt: new Date('2026-11-23T09:00:00.000Z'),
          },
        ],
      });
      const res = await ucOk.getProfessionalAvailableSlots({
        professionalIdOrUserId: base.id,
        serviceId: compatSvc.id,
        from: QUERY_FROM,
        to: QUERY_TO,
        now: FIXED_NOW,
      });
      expect(res.slots.map((s) => s.localStartTime)).toEqual([
        '08:00',
        '10:00',
        '10:15',
        '10:30',
        '10:45',
        '11:00',
      ]);

      const expectedQueryEnd = new Date(QUERY_TO.getTime() + 60 * 60_000);
      expect(findActiveAppointmentsInRangeMock).toHaveBeenCalledWith({
        professionalProfileId: base.id,
        startAt: QUERY_FROM,
        endAt: expectedQueryEnd,
      });
      expect(findActiveCalendarBlocksInRangeMock).toHaveBeenCalledWith({
        professionalProfileId: base.id,
        startAt: QUERY_FROM,
        endAt: expectedQueryEnd,
      });

      // Repository failure propagates cleanly
      const { useCases: ucErr } = setupUseCasesForSlots({
        profile: base,
        service: compatSvc,
        repoError: new Error('Database timeout'),
      });
      await expect(
        ucErr.getProfessionalAvailableSlots({
          professionalIdOrUserId: base.id,
          serviceId: compatSvc.id,
          from: QUERY_FROM,
          to: QUERY_TO,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('Database timeout');
    });
  });
});
