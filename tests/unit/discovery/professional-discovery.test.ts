import { describe, expect, it, vi } from 'vitest';
import { NotFoundError, ValidationError } from '../../../src/shared/errors/index.js';
import {
  buildPaginationMetadata,
  MAX_DISCOVERY_LIMIT,
  MAX_SEARCH_QUERY_LENGTH,
  normalizeAndValidateLocationFilter,
  normalizeAndValidateSearchTerm,
  normalizeAndValidateServiceFilter,
} from '../../../src/modules/discovery/domain/discovery.types.js';
import {
  buildDiscoveryOrderByClause,
  buildDiscoverySqlWhereClause,
  buildDiscoveryWhereClause,
  buildPublicEligibilitySqlWhereClause,
  type DiscoveryRepository,
} from '../../../src/modules/discovery/infrastructure/discovery.repository.js';
import { DiscoveryUseCases } from '../../../src/modules/discovery/application/discovery.use-cases.js';
import type { ProfileUseCases } from '../../../src/modules/profiles/application/profile.use-cases.js';
import {
  toProfessionalProfilePublicView,
  type ProfessionalProfileWithRelations,
} from '../../../src/modules/profiles/domain/profile.types.js';
import { SearchProfessionalsQuerySchema } from '../../../src/modules/discovery/presentation/discovery.schemas.js';

function buildEligibleProfileFixture(
  overrides?: Partial<ProfessionalProfileWithRelations>,
): ProfessionalProfileWithRelations {
  const now = new Date('2026-11-15T12:00:00.000Z');
  return {
    id: '22222222-2222-4222-8222-222222222222',
    userId: '11111111-1111-4111-8111-111111111111',
    categoryId: '33333333-3333-4333-8333-333333333333',
    specialtyId: '44444444-4444-4444-8444-444444444444',
    municipality: 'Belas',
    zone: 'Talatona',
    yearsOfExperience: 9,
    publicPhotoUrl: 'https://cdn.lobasy.ao/photos/helena.jpg',
    publicContactEnabled: false,
    isActive: true,
    verificationStatus: 'APPROVED',
    createdAt: now,
    updatedAt: now,
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Dra. Helena Mateus',
      email: 'helena.privado@lobasy.ao',
      phone: '+244923111222',
      passwordHash: 'secret-argon2-hash',
      role: 'PROFESSIONAL',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    },
    category: {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Enfermagem',
      slug: 'enfermagem',
      description: 'Cuidados de enfermagem',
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
        name: 'Penso Complexo',
        normalizedName: 'penso complexo',
        description: 'Tratamento de feridas ao domicílio',
        priceAmount: 12000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '55555555-5555-4555-8555-555555555502',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444',
        name: 'Serviço Desativado',
        normalizedName: 'serviço desativado',
        description: null,
        priceAmount: 8000,
        currency: 'AOA',
        durationMinutes: 30,
        isActive: false,
        createdAt: now,
        updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '66666666-6666-4666-8666-666666666602',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        municipality: 'Viana',
        zone: 'Zango',
        normalizedKey: 'viana::zango',
        isActive: false,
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
      {
        id: '77777777-7777-4777-8777-777777777702',
        professionalProfileId: '22222222-2222-4222-8222-222222222222',
        dayOfWeek: 'FRIDAY',
        startTime: '14:00',
        endTime: '18:00',
        startMinuteOfDay: 840,
        endMinuteOfDay: 1080,
        timezone: 'Africa/Luanda',
        isActive: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    ...overrides,
  };
}

describe('Phase 04 Unit Tests — Professional Search & Discovery', () => {
  describe('Search Normalization, Validation & Strict Query Schema', () => {
    it('normalizes valid search queries and collapses redundant whitespace', () => {
      expect(normalizeAndValidateSearchTerm('  Dra.   Helena   Mateus  ')).toBe(
        'Dra. Helena Mateus',
      );
      expect(normalizeAndValidateSearchTerm('António')).toBe('António');
    });

    it('rejects empty, whitespace-only, symbol-only, control-char, or oversized search queries', () => {
      expect(() => normalizeAndValidateSearchTerm('')).toThrow(ValidationError);
      expect(() => normalizeAndValidateSearchTerm('    ')).toThrow(ValidationError);
      expect(() => normalizeAndValidateSearchTerm('%%%___---')).toThrow(ValidationError);
      expect(() => normalizeAndValidateSearchTerm('Helena\u0000Mateus')).toThrow(ValidationError);
      expect(() => normalizeAndValidateSearchTerm('a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1))).toThrow(
        ValidationError,
      );
    });

    it('normalizes location and service filters and rejects invalid inputs', () => {
      expect(normalizeAndValidateLocationFilter('  Belas  ', 'municipality')).toBe('Belas');
      expect(normalizeAndValidateLocationFilter(' Talatona  Sul ', 'zone')).toBe('Talatona Sul');
      expect(normalizeAndValidateServiceFilter('  Penso   Complexo ')).toBe('penso complexo');

      expect(() => normalizeAndValidateLocationFilter('A', 'municipality')).toThrow(
        ValidationError,
      );
      expect(() => normalizeAndValidateLocationFilter('---', 'zone')).toThrow(ValidationError);
      expect(() => normalizeAndValidateServiceFilter('x')).toThrow(ValidationError);
    });

    it('enforces strict query schema: rejects unknown filter manipulation and invalid pagination/sorting', () => {
      // Default values
      const defaultParsed = SearchProfessionalsQuerySchema.safeParse({});
      expect(defaultParsed.success).toBe(true);
      if (defaultParsed.success) {
        expect(defaultParsed.data.page).toBe(1);
        expect(defaultParsed.data.limit).toBe(10);
        expect(defaultParsed.data.sortBy).toBe('name');
        expect(defaultParsed.data.sortOrder).toBe('asc');
      }

      // Attempt to bypass eligibility via query params -> rejected by .strict()
      expect(
        SearchProfessionalsQuerySchema.safeParse({
          verificationStatus: 'PENDING',
        }).success,
      ).toBe(false);

      expect(
        SearchProfessionalsQuerySchema.safeParse({
          isActive: 'false',
        }).success,
      ).toBe(false);

      // Invalid sortBy (e.g. rating, distance, popularity do not exist)
      expect(
        SearchProfessionalsQuerySchema.safeParse({
          sortBy: 'rating',
        }).success,
      ).toBe(false);

      // Limit above maximum (50) or page < 1
      expect(
        SearchProfessionalsQuerySchema.safeParse({
          limit: (MAX_DISCOVERY_LIMIT + 1).toString(),
        }).success,
      ).toBe(false);

      expect(
        SearchProfessionalsQuerySchema.safeParse({
          page: '0',
        }).success,
      ).toBe(false);
    });
  });

  describe('Pagination Metadata & Deterministic Ordering', () => {
    it('calculates pagination metadata accurately for empty, first, middle, and out-of-range pages', () => {
      expect(buildPaginationMetadata({ total: 0, page: 1, limit: 10 })).toEqual({
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 0,
        hasNextPage: false,
        hasPreviousPage: false,
      });

      expect(buildPaginationMetadata({ total: 25, page: 1, limit: 10 })).toEqual({
        total: 25,
        page: 1,
        limit: 10,
        totalPages: 3,
        hasNextPage: true,
        hasPreviousPage: false,
      });

      expect(buildPaginationMetadata({ total: 25, page: 3, limit: 10 })).toEqual({
        total: 25,
        page: 3,
        limit: 10,
        totalPages: 3,
        hasNextPage: false,
        hasPreviousPage: true,
      });

      // Out-of-range page (e.g., page 5 when totalPages is 3)
      expect(buildPaginationMetadata({ total: 25, page: 5, limit: 10 })).toEqual({
        total: 25,
        page: 5,
        limit: 10,
        totalPages: 3,
        hasNextPage: false,
        hasPreviousPage: true,
      });
    });

    it('builds deterministic Prisma ORDER BY clauses with secondary id tie-breaker', () => {
      expect(buildDiscoveryOrderByClause({ sortBy: 'name', sortOrder: 'asc' })).toEqual([
        { user: { name: 'asc' } },
        { id: 'asc' },
      ]);
      expect(buildDiscoveryOrderByClause({ sortBy: 'createdAt', sortOrder: 'desc' })).toEqual([
        { createdAt: 'desc' },
        { id: 'asc' },
      ]);
    });

    it('builds parameterized Prisma WHERE clauses combining eligibility, name tokens, location, and active services', () => {
      const where = buildDiscoveryWhereClause({
        q: 'Dra. Helena',
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444',
        municipality: 'Luanda',
        zone: 'Maianga',
        service: 'penso',
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });

      expect(Array.isArray(where.AND)).toBe(true);
      const conditions = where.AND as Record<string, unknown>[];
      // Eligibility condition + 2 name tokens + categoryId + specialtyId + location (municipality+zone) + service
      expect(conditions).toHaveLength(7);

      expect(conditions[0]?.['services']).toBeDefined();
      expect(conditions[0]?.['availabilitySlots']).toBeDefined();
    });

    it('builds parameterized SQL eligibility and discovery clauses requiring compatible active services', () => {
      const eligibilitySql = buildPublicEligibilitySqlWhereClause();
      const eligibilityText = eligibilitySql.strings.join('?');

      expect(eligibilityText).toContain('svc."category_id" = pp."category_id"');
      expect(eligibilityText).toContain('svc."specialty_id" = pp."specialty_id"');
      expect(eligibilityText).toContain('ps_spec."category_id" = pp."category_id"');

      const serviceId = '55555555-5555-4555-8555-555555555555';
      const fullSql = buildDiscoverySqlWhereClause({
        q: 'Dra. Helena',
        categoryId: '33333333-3333-4333-8333-333333333333',
        specialtyId: '44444444-4444-4444-8444-444444444444',
        municipality: 'Luanda',
        zone: 'Maianga',
        serviceId,
        service: 'penso',
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });

      const fullText = fullSql.strings.join('?');
      // Correlated compatibility check appears in base eligibility + serviceId + service filters
      expect(fullText.match(/svc\."category_id" = pp\."category_id"/g)?.length).toBe(3);
      expect(fullText.match(/svc\."specialty_id" = pp\."specialty_id"/g)?.length).toBe(3);
      // User inputs are bound strictly as SQL parameters, never interpolated directly into SQL text
      expect(fullText).not.toContain('Dra.');
      expect(fullText).not.toContain(serviceId);
      expect(fullSql.values).toContain('%Dra.%');
      expect(fullSql.values).toContain(serviceId);
      expect(fullSql.values).toContain('%penso%');
    });
  });

  describe('DiscoveryUseCases — Privacy, Eligibility & Active Offerings Mapping', () => {
    it('strips private data, filters out inactive services/zones/slots, and enforces defense-in-depth eligibility', async () => {
      const eligibleProf = buildEligibleProfileFixture({ publicContactEnabled: false });
      const ineligibleProf = buildEligibleProfileFixture({
        id: '99999999-9999-4999-8999-999999999999',
        verificationStatus: 'PENDING',
      });
      const noActiveServiceProf = buildEligibleProfileFixture({
        id: '99999999-9999-4999-8999-999999999998',
        services: [],
      });
      const noActiveSlotProf = buildEligibleProfileFixture({
        id: '99999999-9999-4999-8999-999999999997',
        availabilitySlots: [],
      });

      const mockDiscoveryRepo = {
        searchPublicProfessionals: vi.fn().mockResolvedValue({
          items: [eligibleProf, ineligibleProf, noActiveServiceProf, noActiveSlotProf],
          total: 1,
        }),
      } as unknown as DiscoveryRepository;

      const mockProfileUseCases = {
        getPublicProfessionalProfile: vi.fn().mockRejectedValue(new NotFoundError('Not found')),
      } as unknown as ProfileUseCases;

      const useCases = new DiscoveryUseCases(mockDiscoveryRepo, mockProfileUseCases);

      const res = await useCases.searchPublicProfessionals({
        q: '  Helena  ',
        municipality: 'Luanda',
        zone: 'Maianga',
        page: 1,
        limit: 10,
      });

      // Defense-in-depth filtered out the PENDING profile
      expect(res.professionals).toHaveLength(1);
      const item = res.professionals[0];
      expect(item).toBeDefined();
      if (!item) return;

      // Public identity & privacy checks
      expect(item.publicName).toBe('Dra. Helena Mateus');
      expect(item.publicPhone).toBeNull(); // publicContactEnabled is false
      expect('email' in item).toBe(false);
      expect('passwordHash' in item).toBe(false);
      expect('verificationStatus' in item).toBe(false);
      expect('user' in item).toBe(false);

      // Only active services, active zones, and active availability slots are exposed
      expect(item.services).toHaveLength(1);
      expect(item.services[0]?.name).toBe('Penso Complexo');
      expect(item.services[0]?.priceAmount).toBe(12000);
      expect(item.services[0]?.currency).toBe('AOA');

      expect(item.zones).toHaveLength(1);
      expect(item.zones[0]?.municipality).toBe('Luanda');
      expect(item.zones[0]?.zone).toBe('Maianga');

      expect(item.weeklyAvailability.timezone).toBe('Africa/Luanda');
      expect(item.weeklyAvailability.scheduleType).toBe('RECURRING_WEEKLY');
      expect(item.weeklyAvailability.slots).toHaveLength(1);
      expect(item.weeklyAvailability.slots[0]?.dayOfWeek).toBe('MONDAY');
    });

    it('hides incompatible legacy active services in public views while preserving compatible ones', () => {
      const base = buildEligibleProfileFixture();
      const compatSvc = base.services?.[0];
      if (!compatSvc) throw new Error('Expected compatible service fixture');
      const legacyIncompatSvc = {
        ...compatSvc,
        id: '66666666-6666-4666-8666-666666666699',
        categoryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        specialtyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: 'Serviço Antigo Incompatível',
        normalizedName: 'serviço antigo incompatível',
        isActive: true,
      };

      const mixedProfile = buildEligibleProfileFixture({
        services: [compatSvc, legacyIncompatSvc],
      });
      const mixedView = toProfessionalProfilePublicView(mixedProfile);
      expect(mixedView.isPubliclyEligible).toBe(true);
      expect(mixedView.services.map((s) => s.id)).toEqual([compatSvc.id]);

      const incompatOnlyProfile = buildEligibleProfileFixture({
        services: [legacyIncompatSvc],
      });
      const incompatOnlyView = toProfessionalProfilePublicView(incompatOnlyProfile);
      expect(incompatOnlyView.isPubliclyEligible).toBe(false);
      expect(incompatOnlyView.services).toEqual([]);
    });
  });
});
