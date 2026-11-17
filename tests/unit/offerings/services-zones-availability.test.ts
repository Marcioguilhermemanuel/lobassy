import { describe, expect, it, vi } from 'vitest';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../src/shared/errors/index.js';
import type { AuditService } from '../../../src/modules/audit/audit.service.js';
import type { ProfileRepository } from '../../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  isProfessionalProfileCompleteAndValid,
  isProfessionalPubliclyEligible,
  type ProfessionalProfileWithRelations,
} from '../../../src/modules/profiles/domain/profile.types.js';
import {
  doTimeIntervalsOverlap,
  normalizeServiceName,
  normalizeZoneKey,
  parseAndValidateTimeInterval,
  toAfricaLuandaLocalTimeInfo,
  toWeeklyAvailabilityView,
  validateServiceClassificationCompatibility,
  validateServiceDurationMinutes,
  validateServicePriceAmount,
} from '../../../src/modules/offerings/domain/offering.types.js';
import type { OfferingRepository } from '../../../src/modules/offerings/infrastructure/offering.repository.js';
import { OfferingUseCases } from '../../../src/modules/offerings/application/offering.use-cases.js';
import type {
  ProfessionalAvailabilitySlot,
  ProfessionalService,
  ProfessionalServiceZone,
} from '@prisma/client';

function buildProfileFixture(
  overrides?: Partial<ProfessionalProfileWithRelations>,
): ProfessionalProfileWithRelations {
  const now = new Date();
  return {
    id: '22222222-2222-4222-8222-222222222222',
    userId: '11111111-1111-4111-8111-111111111111',
    categoryId: '33333333-3333-4333-8333-333333333333',
    specialtyId: '44444444-4444-4444-8444-444444444444',
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 7,
    publicPhotoUrl: null,
    publicContactEnabled: false,
    isActive: true,
    verificationStatus: 'APPROVED',
    createdAt: now,
    updatedAt: now,
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Dra. Helena Mateus',
      email: 'helena@lobasy.ao',
      phone: '+244923000111',
      passwordHash: 'hash',
      role: 'PROFESSIONAL',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    },
    category: {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Enfermagem',
      slug: 'enfermagem',
      description: 'Cuidados de enfermagem ao domicílio',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    specialty: {
      id: '44444444-4444-4444-8444-444444444444',
      categoryId: '33333333-3333-4333-8333-333333333333',
      name: 'Enfermagem Geral',
      slug: 'enfermagem-geral',
      description: 'Cuidados gerais',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    services: [
      {
        id: '55555555-5555-4555-8555-555555555501',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444',
        name: 'Penso Simples ao Domicílio',
        normalizedName: 'penso simples ao domicílio',
        description: 'Tratamento básico',
        priceAmount: 10_000,
        currency: 'AOA',
        durationMinutes: 45,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
    availabilitySlots: [
      {
        id: '77777777-7777-4777-8777-777777777701',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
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
    ],
    ...overrides,
  };
}

describe('Phase 03.3 Unit Tests — Services, Zones, Availability & Eligibility', () => {
  describe('Monetary & Duration Domain Rules (Kwanza AOA & Minutes)', () => {
    it('accepts valid integer prices in Kwanza (AOA)', () => {
      expect(validateServicePriceAmount(1)).toBe(1);
      expect(validateServicePriceAmount(15_000)).toBe(15_000);
      expect(validateServicePriceAmount(100_000_000)).toBe(100_000_000);
    });

    it('rejects zero, negative, floating-point, or excessive prices', () => {
      expect(() => validateServicePriceAmount(0)).toThrow(ValidationError);
      expect(() => validateServicePriceAmount(-5000)).toThrow(ValidationError);
      expect(() => validateServicePriceAmount(1500.5)).toThrow(ValidationError);
      expect(() => validateServicePriceAmount(100_000_001)).toThrow(ValidationError);
    });

    it('accepts valid estimated durations between 15 and 720 minutes', () => {
      expect(validateServiceDurationMinutes(15)).toBe(15);
      expect(validateServiceDurationMinutes(60)).toBe(60);
      expect(validateServiceDurationMinutes(720)).toBe(720);
    });

    it('rejects durations below 15, above 720, or with decimals', () => {
      expect(() => validateServiceDurationMinutes(14)).toThrow(ValidationError);
      expect(() => validateServiceDurationMinutes(0)).toThrow(ValidationError);
      expect(() => validateServiceDurationMinutes(-30)).toThrow(ValidationError);
      expect(() => validateServiceDurationMinutes(45.5)).toThrow(ValidationError);
      expect(() => validateServiceDurationMinutes(721)).toThrow(ValidationError);
    });
  });

  describe('Service Classification Compatibility', () => {
    it('inherits categoryId and specialtyId from the professional profile when compatible', () => {
      const profile = buildProfileFixture();
      const result = validateServiceClassificationCompatibility({
        profile,
        serviceName: 'Penso Simples ao Domicílio',
      });
      expect(result).toEqual({
        categoryId: profile.categoryId,
        specialtyId: profile.specialtyId,
      });
    });

    it('rejects service creation when the professional profile has no category or specialty', () => {
      const profile = buildProfileFixture({
        categoryId: null,
        specialtyId: null,
        category: null,
        specialty: null,
      });
      expect(() =>
        validateServiceClassificationCompatibility({
          profile,
          serviceName: 'Curativo',
        }),
      ).toThrow(ValidationError);
    });

    it('rejects service when requested categoryId or specialtyId differs from the professional profile', () => {
      const profile = buildProfileFixture();
      expect(() =>
        validateServiceClassificationCompatibility({
          profile,
          requestedCategoryId: '99999999-9999-4999-8999-999999999999',
          serviceName: 'Fisioterapia Motora',
        }),
      ).toThrow(ValidationError);

      expect(() =>
        validateServiceClassificationCompatibility({
          profile,
          requestedSpecialtyId: '88888888-8888-4888-8888-888888888888',
          serviceName: 'Cirurgia Cardíaca',
        }),
      ).toThrow(ValidationError);
    });
  });

  describe('Time Intervals, Overlaps & Africa/Luanda Timezone', () => {
    it('parses valid HH:MM intervals in Africa/Luanda timezone', () => {
      const parsed = parseAndValidateTimeInterval({
        startTime: '08:00',
        endTime: '12:30',
      });
      expect(parsed).toEqual({
        startTime: '08:00',
        endTime: '12:30',
        startMinuteOfDay: 480,
        endMinuteOfDay: 750,
        timezone: 'Africa/Luanda',
      });
    });

    it('supports 24:00 as end of day (minute 1440)', () => {
      const parsed = parseAndValidateTimeInterval({
        startTime: '18:00',
        endTime: '24:00',
      });
      expect(parsed.startMinuteOfDay).toBe(1080);
      expect(parsed.endMinuteOfDay).toBe(1440);
    });

    it('rejects startTime >= endTime, invalid HH:MM formats, and unsupported timezones', () => {
      expect(() => parseAndValidateTimeInterval({ startTime: '14:00', endTime: '14:00' })).toThrow(
        ValidationError,
      );
      expect(() => parseAndValidateTimeInterval({ startTime: '16:00', endTime: '12:00' })).toThrow(
        ValidationError,
      );
      expect(() => parseAndValidateTimeInterval({ startTime: '8:00', endTime: '12:00' })).toThrow(
        ValidationError,
      );
      expect(() => parseAndValidateTimeInterval({ startTime: '25:00', endTime: '26:00' })).toThrow(
        ValidationError,
      );
      expect(() =>
        parseAndValidateTimeInterval({
          startTime: '08:00',
          endTime: '12:00',
          timezone: 'Europe/Lisbon',
        }),
      ).toThrow(ValidationError);
    });

    it('accurately detects overlapping intervals and allows adjacent intervals', () => {
      // 08:00-12:00 (480..720) and 12:00-16:00 (720..960) are adjacent -> NOT overlapping
      expect(doTimeIntervalsOverlap(480, 720, 720, 960)).toBe(false);
      // 08:00-12:00 (480..720) and 10:00-14:00 (600..840) overlap
      expect(doTimeIntervalsOverlap(480, 720, 600, 840)).toBe(true);
      // Contained interval 09:00-11:00 inside 08:00-12:00 overlaps
      expect(doTimeIntervalsOverlap(480, 720, 540, 660)).toBe(true);
    });

    it('formats UTC dates into Africa/Luanda local time info without shifting recurring schedules', () => {
      // 2026-11-16T08:30:00.000Z is Monday 09:30 in Africa/Luanda (UTC+1)
      const info = toAfricaLuandaLocalTimeInfo(new Date('2026-11-16T08:30:00.000Z'));
      expect(info.timezone).toBe('Africa/Luanda');
      expect(info.dayOfWeek).toBe('MONDAY');
      expect(info.localTimeHHMM).toBe('09:30');
    });
  });

  describe('Duplicate Normalization & Professional Public Eligibility Rules', () => {
    it('normalizes service names and zone keys consistently', () => {
      expect(normalizeServiceName('  Penso   Simples  ')).toBe('penso simples');
      expect(normalizeZoneKey(' Belas ', ' Talatona  Sul ')).toBe('belas::talatona sul');
    });

    it('evaluates professional public eligibility across all state combinations', () => {
      const eligible = buildProfileFixture();
      expect(isProfessionalProfileCompleteAndValid(eligible)).toBe(true);
      expect(isProfessionalPubliclyEligible(eligible)).toBe(true);

      // Unverified (NOT_SUBMITTED, PENDING, REJECTED) -> NOT publicly eligible
      expect(
        isProfessionalPubliclyEligible(
          buildProfileFixture({ verificationStatus: 'NOT_SUBMITTED' }),
        ),
      ).toBe(false);
      expect(
        isProfessionalPubliclyEligible(buildProfileFixture({ verificationStatus: 'PENDING' })),
      ).toBe(false);
      expect(
        isProfessionalPubliclyEligible(buildProfileFixture({ verificationStatus: 'REJECTED' })),
      ).toBe(false);

      // Voluntarily inactive (isActive = false) -> NOT publicly eligible
      expect(isProfessionalPubliclyEligible(buildProfileFixture({ isActive: false }))).toBe(false);

      // Suspended account (user.status = 'SUSPENDED') -> NOT publicly eligible
      const base = buildProfileFixture();
      expect(
        isProfessionalPubliclyEligible(
          buildProfileFixture({
            user: { ...base.user, status: 'SUSPENDED' },
          }),
        ),
      ).toBe(false);

      // Incomplete profile (missing municipality) -> NOT publicly eligible
      expect(isProfessionalPubliclyEligible(buildProfileFixture({ municipality: null }))).toBe(
        false,
      );

      // Inactive category or specialty -> NOT publicly eligible
      expect(
        isProfessionalPubliclyEligible(
          buildProfileFixture({
            category: base.category ? { ...base.category, isActive: false } : null,
          }),
        ),
      ).toBe(false);

      // No services or all services deactivated -> NOT publicly eligible (profile stays complete)
      const noServices = buildProfileFixture({ services: [] });
      expect(isProfessionalProfileCompleteAndValid(noServices)).toBe(true);
      expect(isProfessionalPubliclyEligible(noServices)).toBe(false);

      const allServicesInactive = buildProfileFixture({
        services: (base.services ?? []).map((s) => ({ ...s, isActive: false })),
      });
      expect(isProfessionalPubliclyEligible(allServicesInactive)).toBe(false);

      // Mismatched service classification -> NOT publicly eligible
      const mismatchedService = buildProfileFixture({
        services: (base.services ?? []).map((s) => ({
          ...s,
          specialtyId: '99999999-9999-4999-8999-999999999999',
        })),
      });
      expect(isProfessionalPubliclyEligible(mismatchedService)).toBe(false);

      // No availability slots or all slots deactivated -> NOT publicly eligible (profile stays complete)
      const noAvailability = buildProfileFixture({ availabilitySlots: [] });
      expect(isProfessionalProfileCompleteAndValid(noAvailability)).toBe(true);
      expect(isProfessionalPubliclyEligible(noAvailability)).toBe(false);

      const allAvailabilityInactive = buildProfileFixture({
        availabilitySlots: (base.availabilitySlots ?? []).map((sl) => ({ ...sl, isActive: false })),
      });
      expect(isProfessionalPubliclyEligible(allAvailabilityInactive)).toBe(false);
    });
  });

  describe('OfferingUseCases — Business Rules & Ownership Enforcement', () => {
    it('prevents duplicate service names, blocks cross-professional IDOR, and preserves history on deactivation', async () => {
      const profile = buildProfileFixture();
      const now = new Date();
      const storedServices: ProfessionalService[] = [];

      const mockOfferingRepo = {
        findServiceByNormalizedName: vi.fn((profId: string, normName: string) =>
          Promise.resolve(
            storedServices.find(
              (s) => s.professionalProfileId === profId && s.normalizedName === normName,
            ) ?? null,
          ),
        ),
        createService: vi.fn(
          (data: {
            professionalProfileId: string;
            categoryId: string;
            specialtyId: string;
            name: string;
            normalizedName: string;
            description?: string | null;
            priceAmount: number;
            durationMinutes: number;
            isActive?: boolean;
          }) => {
            const created: ProfessionalService = {
              id: '55555555-5555-4555-8555-555555555555',
              professionalProfileId: data.professionalProfileId,
              categoryId: data.categoryId,
              specialtyId: data.specialtyId,
              name: data.name,
              normalizedName: data.normalizedName,
              description: data.description ?? null,
              priceAmount: data.priceAmount,
              currency: 'AOA',
              durationMinutes: data.durationMinutes,
              isActive: data.isActive ?? true,
              createdAt: now,
              updatedAt: now,
            };
            storedServices.push(created);
            return Promise.resolve(created);
          },
        ),
        findServiceById: vi.fn((id: string) =>
          Promise.resolve(storedServices.find((s) => s.id === id) ?? null),
        ),
        updateService: vi.fn((id: string, data: Partial<ProfessionalService>) => {
          const idx = storedServices.findIndex((s) => s.id === id);
          const existing = storedServices[idx];
          if (!existing) throw new Error('Not found');
          const updated: ProfessionalService = {
            ...existing,
            ...data,
            updatedAt: new Date(),
          };
          storedServices[idx] = updated;
          return Promise.resolve(updated);
        }),
      } as unknown as OfferingRepository;

      const mockProfileRepo = {
        findProfessionalProfileByUserId: vi.fn((userId: string) => {
          if (userId === profile.userId) return Promise.resolve(profile);
          return Promise.resolve(
            buildProfileFixture({
              id: '99999999-9999-4999-8999-999999999999',
              userId,
            }),
          );
        }),
      } as unknown as ProfileRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      const useCases = new OfferingUseCases(mockOfferingRepo, mockProfileRepo, mockAudit);

      const created = await useCases.createMyService(
        { userId: profile.userId, role: 'PROFESSIONAL' },
        {
          name: 'Administração de Injetáveis',
          description: 'Aplicação intramuscular ou subcutânea ao domicílio',
          priceAmount: 8500,
          durationMinutes: 45,
        },
        { requestId: 'req-1' },
      );

      expect(created.priceAmount).toBe(8500);
      expect(created.currency).toBe('AOA');
      expect(created.isActive).toBe(true);

      // Duplicate name for the same professional must fail with ConflictError
      await expect(
        useCases.createMyService(
          { userId: profile.userId, role: 'PROFESSIONAL' },
          {
            name: '  administração   de injetáveis ',
            priceAmount: 9000,
            durationMinutes: 45,
          },
          { requestId: 'req-2' },
        ),
      ).rejects.toThrow(ConflictError);

      // Another professional attempting to update or deactivate this service -> ForbiddenError
      await expect(
        useCases.updateMyService(
          { userId: '77777777-7777-4777-8777-777777777777', role: 'PROFESSIONAL' },
          created.id,
          { priceAmount: 10000 },
          { requestId: 'req-3' },
        ),
      ).rejects.toThrow(ForbiddenError);

      // Deactivating preserves history and sets isActive = false
      const deactivated = await useCases.setMyServiceActiveStatus(
        { userId: profile.userId, role: 'PROFESSIONAL' },
        created.id,
        false,
        { requestId: 'req-4' },
      );
      expect(deactivated.id).toBe(created.id);
      expect(deactivated.isActive).toBe(false);
    });

    it('blocks reactivating or modifying a historical service whose classification differs from current profile, while permitting deactivation', async () => {
      const profileWithNewSpecialty = buildProfileFixture({
        specialtyId: '88888888-8888-4888-8888-888888888888',
        specialty: {
          id: '88888888-8888-4888-8888-888888888888',
          categoryId: '33333333-3333-4333-8333-333333333333',
          name: 'Cuidados Intensivos',
          slug: 'enfermagem-cuidados-intensivos',
          description: 'UTI',
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });

      const oldInactiveService: ProfessionalService = {
        id: '55555555-5555-4555-8555-555555555599',
        professionalProfileId: profileWithNewSpecialty.id,
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444', // old specialty!
        name: 'Penso Antigo',
        normalizedName: 'penso antigo',
        description: null,
        priceAmount: 9000,
        currency: 'AOA',
        durationMinutes: 45,
        isActive: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const oldActiveService: ProfessionalService = {
        ...oldInactiveService,
        id: '55555555-5555-4555-8555-555555555598',
        isActive: true,
      };

      const servicesMap = new Map<string, ProfessionalService>([
        [oldInactiveService.id, oldInactiveService],
        [oldActiveService.id, oldActiveService],
      ]);

      const mockOfferingRepo = {
        findServiceById: vi.fn((id: string) => Promise.resolve(servicesMap.get(id) ?? null)),
        updateService: vi.fn((id: string, data: Partial<ProfessionalService>) => {
          const svc = servicesMap.get(id);
          if (!svc) throw new NotFoundError('Not found');
          const updated = { ...svc, ...data, updatedAt: new Date() };
          servicesMap.set(id, updated);
          return Promise.resolve(updated);
        }),
      } as unknown as OfferingRepository;

      const mockProfileRepo = {
        findProfessionalProfileByUserId: vi.fn().mockResolvedValue(profileWithNewSpecialty),
      } as unknown as ProfileRepository;

      const mockAudit = { record: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;

      const useCases = new OfferingUseCases(mockOfferingRepo, mockProfileRepo, mockAudit);

      // 1. Reactivating an old incompatible service MUST be blocked with ConflictError
      await expect(
        useCases.setMyServiceActiveStatus(
          { userId: profileWithNewSpecialty.userId, role: 'PROFESSIONAL' },
          oldInactiveService.id,
          true,
          { requestId: 'req-reactivate-old' },
        ),
      ).rejects.toThrow(ConflictError);

      // 2. Modifying fields on an old incompatible service MUST be blocked
      await expect(
        useCases.updateMyService(
          { userId: profileWithNewSpecialty.userId, role: 'PROFESSIONAL' },
          oldInactiveService.id,
          { priceAmount: 15_000 },
          { requestId: 'req-patch-old' },
        ),
      ).rejects.toThrow(ConflictError);

      // 3. Explicitly deactivating an incompatible service IS allowed (resolves legacy conflicts)
      const deactViaToggle = await useCases.setMyServiceActiveStatus(
        { userId: profileWithNewSpecialty.userId, role: 'PROFESSIONAL' },
        oldActiveService.id,
        false,
        { requestId: 'req-deact-old' },
      );
      expect(deactViaToggle.isActive).toBe(false);
    });

    it('rejects overlapping availability slots in weekly replacement and blocks public access when professional is unverified or inactive', async () => {
      const unverifiedProfile = buildProfileFixture({ verificationStatus: 'PENDING' });
      const activeApprovedProfile = buildProfileFixture({ verificationStatus: 'APPROVED' });

      const mockOfferingRepo = {
        replaceWeeklyAvailabilityAtomic: vi.fn(
          (profId: string, slots: ProfessionalAvailabilitySlot[]) =>
            Promise.resolve(
              slots.map((s, idx) => ({
                ...s,
                id: `00000000-0000-4000-8000-00000000000${(idx + 1).toString()}`,
                professionalProfileId: profId,
                createdAt: new Date(),
                updatedAt: new Date(),
              })),
            ),
        ),
        listServicesByProfessionalProfileId: vi.fn().mockResolvedValue([] as ProfessionalService[]),
        listZonesByProfessionalProfileId: vi
          .fn()
          .mockResolvedValue([] as ProfessionalServiceZone[]),
        listAvailabilitySlotsByProfileId: vi
          .fn()
          .mockResolvedValue([] as ProfessionalAvailabilitySlot[]),
      } as unknown as OfferingRepository;

      let currentPublicProfile = unverifiedProfile;
      const mockProfileRepo = {
        findProfessionalProfileByUserId: vi.fn().mockResolvedValue(unverifiedProfile),
        findProfessionalProfileByIdOrUserId: vi.fn(() => Promise.resolve(currentPublicProfile)),
      } as unknown as ProfileRepository;

      const mockAudit = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as AuditService;

      const useCases = new OfferingUseCases(mockOfferingRepo, mockProfileRepo, mockAudit);

      // Unverified professional CAN configure their own availability
      const weekly = await useCases.replaceMyWeeklyAvailability(
        { userId: unverifiedProfile.userId, role: 'PROFESSIONAL' },
        {
          slots: [
            { dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '12:00' },
            { dayOfWeek: 'MONDAY', startTime: '12:00', endTime: '16:00' },
          ],
        },
        { requestId: 'req-5' },
      );
      expect(weekly.days).toHaveLength(7);
      expect(weekly.slots).toHaveLength(2);

      // Overlapping intervals in replacement payload must fail with ConflictError
      await expect(
        useCases.replaceMyWeeklyAvailability(
          { userId: unverifiedProfile.userId, role: 'PROFESSIONAL' },
          {
            slots: [
              { dayOfWeek: 'WEDNESDAY', startTime: '08:00', endTime: '13:00' },
              { dayOfWeek: 'WEDNESDAY', startTime: '11:00', endTime: '15:00' },
            ],
          },
          { requestId: 'req-6' },
        ),
      ).rejects.toThrow(ConflictError);

      // Public query for unverified professional MUST throw NotFoundError
      await expect(useCases.getPublicProfessionalOffering(unverifiedProfile.id)).rejects.toThrow(
        NotFoundError,
      );

      // Once approved and active, public query succeeds
      currentPublicProfile = activeApprovedProfile;
      const publicOffering = await useCases.getPublicProfessionalOffering(activeApprovedProfile.id);
      expect(publicOffering.professional.isPubliclyEligible).toBe(true);
      expect(toWeeklyAvailabilityView(activeApprovedProfile.id, []).days).toHaveLength(7);
    });

    it('filters out legacy incompatible active services from getPublicProfessionalServices and getPublicProfessionalOffering', async () => {
      const profile = buildProfileFixture();
      const compatSvc = profile.services?.[0];
      if (!compatSvc) throw new Error('Expected compatible service fixture');
      const legacyIncompatSvc: ProfessionalService = {
        ...compatSvc,
        id: '66666666-6666-4666-8666-666666666688',
        categoryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        specialtyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: 'Serviço Legado Incompatível',
        normalizedName: 'serviço legado incompatível',
        isActive: true,
      };

      const mockOfferingRepo = {
        listServicesByProfessionalProfileId: vi
          .fn()
          .mockResolvedValue([compatSvc, legacyIncompatSvc]),
        listZonesByProfessionalProfileId: vi.fn().mockResolvedValue([]),
        listAvailabilitySlotsByProfileId: vi
          .fn()
          .mockResolvedValue(profile.availabilitySlots ?? []),
      } as unknown as OfferingRepository;

      const mockProfileRepo = {
        findProfessionalProfileByIdOrUserId: vi.fn().mockResolvedValue(profile),
      } as unknown as ProfileRepository;

      const mockAudit = { record: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService;
      const useCases = new OfferingUseCases(mockOfferingRepo, mockProfileRepo, mockAudit);

      const services = await useCases.getPublicProfessionalServices(profile.id);
      expect(services.map((s) => s.id)).toEqual([compatSvc.id]);

      const offering = await useCases.getPublicProfessionalOffering(profile.id);
      expect(offering.services.map((s) => s.id)).toEqual([compatSvc.id]);
      expect(offering.professional.services.map((s) => s.id)).toEqual([compatSvc.id]);
    });
  });
});
