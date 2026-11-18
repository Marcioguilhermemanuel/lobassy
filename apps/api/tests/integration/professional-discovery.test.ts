import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalServiceZone,
  ProfessionalSpecialty,
  RefreshSession,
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
  discoveryRepository,
  type PaginatedProfessionalsQueryResult,
} from '../../src/modules/discovery/infrastructure/discovery.repository.js';
import { isProfessionalPubliclyEligible } from '../../src/modules/profiles/domain/profile.types.js';
import { filterCompatibleActiveServices } from '../../src/modules/offerings/domain/offering.types.js';
import type { SearchProfessionalsFilter } from '../../src/modules/discovery/domain/discovery.types.js';
import { auditService } from '../../src/modules/audit/audit.service.js';

class InMemoryPhase04Store {
  users: User[] = [];
  sessions: RefreshSession[] = [];
  patientProfiles: PatientProfile[] = [];
  professionalProfiles: ProfessionalProfile[] = [];
  categories: ProfessionalCategory[] = [];
  specialties: ProfessionalSpecialty[] = [];
  services: ProfessionalService[] = [];
  zones: ProfessionalServiceZone[] = [];
  slots: ProfessionalAvailabilitySlot[] = [];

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
  }
}

const store = new InMemoryPhase04Store();
let app: FastifyInstance;

let uuidCounter = 800;
function nextUuid(): string {
  uuidCounter += 1;
  const hex = uuidCounter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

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

const CAT_NURSING_ID = '11111111-1111-4111-8111-111111111401';
const SPEC_NURSING_GEN_ID = '22222222-2222-4222-8222-222222222401';
const CAT_PHYSIO_ID = '11111111-1111-4111-8111-111111111402';
const SPEC_PHYSIO_MOTOR_ID = '22222222-2222-4222-8222-222222222402';

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  vi.restoreAllMocks();
});

beforeEach(() => {
  store.reset();
  vi.restoreAllMocks();
  vi.spyOn(auditService, 'record').mockResolvedValue(undefined);

  const now = new Date();
  store.categories.push(
    {
      id: CAT_NURSING_ID,
      name: 'Enfermagem',
      slug: 'enfermagem',
      description: 'Cuidados de enfermagem ao domicílio',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: CAT_PHYSIO_ID,
      name: 'Fisioterapia',
      slug: 'fisioterapia',
      description: 'Reabilitação motora',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  );
  store.specialties.push(
    {
      id: SPEC_NURSING_GEN_ID,
      categoryId: CAT_NURSING_ID,
      name: 'Enfermagem Geral',
      slug: 'enfermagem-geral',
      description: 'Cuidados gerais de enfermagem',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: SPEC_PHYSIO_MOTOR_ID,
      categoryId: CAT_PHYSIO_ID,
      name: 'Fisioterapia Motora',
      slug: 'fisioterapia-motora',
      description: 'Reabilitação física e motora',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  );

  vi.spyOn(authRepository, 'findUserByEmail').mockImplementation((email) =>
    Promise.resolve(store.users.find((u) => u.email === email.toLowerCase()) ?? null),
  );
  vi.spyOn(authRepository, 'findUserById').mockImplementation((id) =>
    Promise.resolve(store.users.find((u) => u.id === id) ?? null),
  );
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
    const createdAt = new Date();
    const session: RefreshSession = {
      id: nextUuid(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      userAgent: data.userAgent ?? null,
      ipAddress: data.ipAddress ?? null,
      expiresAt: data.expiresAt,
      revokedAt: null,
      replacedBySessionId: null,
      lastUsedAt: createdAt,
      createdAt,
    };
    store.sessions.push(session);
    return Promise.resolve(session);
  });

  vi.spyOn(classificationRepository, 'findCategoryById').mockImplementation((id) =>
    Promise.resolve(store.categories.find((c) => c.id === id) ?? null),
  );
  vi.spyOn(classificationRepository, 'findSpecialtyById').mockImplementation((id) =>
    Promise.resolve(store.specialties.find((s) => s.id === id) ?? null),
  );

  vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockImplementation((userId) => {
    const prof = store.professionalProfiles.find((p) => p.userId === userId);
    return Promise.resolve(prof ? hydrateProfessionalProfile(prof) : null);
  });
  vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockImplementation(
    (idOrUserId) => {
      const prof = store.professionalProfiles.find(
        (p) => p.id === idOrUserId || p.userId === idOrUserId,
      );
      return Promise.resolve(prof ? hydrateProfessionalProfile(prof) : null);
    },
  );
  vi.spyOn(profileRepository, 'updateProfessionalProfileByUserId').mockImplementation(
    (userId: string, data: UpdateProfessionalProfileData) => {
      const prof = store.professionalProfiles.find((p) => p.userId === userId);
      if (!prof) throw new Error('Profile not found');
      if (data.categoryId !== undefined) prof.categoryId = data.categoryId;
      if (data.specialtyId !== undefined) prof.specialtyId = data.specialtyId;
      if (data.municipality !== undefined) prof.municipality = data.municipality;
      if (data.zone !== undefined) prof.zone = data.zone;
      if (data.yearsOfExperience !== undefined) prof.yearsOfExperience = data.yearsOfExperience;
      if (data.publicPhotoUrl !== undefined) prof.publicPhotoUrl = data.publicPhotoUrl;
      if (data.publicContactEnabled !== undefined)
        prof.publicContactEnabled = data.publicContactEnabled;
      if (data.isActive !== undefined) prof.isActive = data.isActive;
      prof.updatedAt = new Date();
      const hydrated = hydrateProfessionalProfile(prof);
      if (!hydrated) throw new Error('Missing user');
      return Promise.resolve(hydrated);
    },
  );

  // Wire discoveryRepository to faithfully execute the exact filter, sort, and pagination rules over the in-memory store
  vi.spyOn(discoveryRepository, 'searchPublicProfessionals').mockImplementation(
    (filter: SearchProfessionalsFilter): Promise<PaginatedProfessionalsQueryResult> => {
      const hydrated = store.professionalProfiles
        .map((p) => hydrateProfessionalProfile(p))
        .filter((p): p is NonNullable<typeof p> => p !== null);

      const matched = hydrated.filter((prof) => {
        if (!isProfessionalPubliclyEligible(prof)) return false;

        // 1. Public name search (only searches user.name)
        if (filter.q !== undefined) {
          const tokens = filter.q.toLowerCase().split(' ').filter(Boolean);
          const lowerName = prof.user.name.toLowerCase();
          if (!tokens.every((t) => lowerName.includes(t))) return false;
        }

        // 2. Category & Specialty
        if (filter.categoryId !== undefined && prof.categoryId !== filter.categoryId) return false;
        if (filter.specialtyId !== undefined && prof.specialtyId !== filter.specialtyId)
          return false;

        // 3. Location (primary OR active serviceZones)
        const activeZones = store.zones.filter(
          (z) => z.professionalProfileId === prof.id && z.isActive,
        );
        if (filter.municipality !== undefined && filter.zone !== undefined) {
          const targetMun = filter.municipality.toLowerCase();
          const targetZone = filter.zone.toLowerCase();
          const matchesPrimary =
            prof.municipality?.toLowerCase() === targetMun &&
            prof.zone?.toLowerCase() === targetZone;
          const matchesCoverage = activeZones.some(
            (z) =>
              z.municipality.toLowerCase() === targetMun && z.zone.toLowerCase() === targetZone,
          );
          if (!matchesPrimary && !matchesCoverage) return false;
        } else if (filter.municipality !== undefined) {
          const targetMun = filter.municipality.toLowerCase();
          const matchesPrimary = prof.municipality?.toLowerCase() === targetMun;
          const matchesCoverage = activeZones.some(
            (z) => z.municipality.toLowerCase() === targetMun,
          );
          if (!matchesPrimary && !matchesCoverage) return false;
        } else if (filter.zone !== undefined) {
          const targetZone = filter.zone.toLowerCase();
          const matchesPrimary = prof.zone?.toLowerCase() === targetZone;
          const matchesCoverage = activeZones.some((z) => z.zone.toLowerCase() === targetZone);
          if (!matchesPrimary && !matchesCoverage) return false;
        }

        // 4. Service filters (only active, classification-compatible services)
        const compatibleActiveServices = filterCompatibleActiveServices(
          store.services.filter((s) => s.professionalProfileId === prof.id),
          prof.categoryId,
          prof.specialtyId,
        );
        if (filter.serviceId !== undefined) {
          if (!compatibleActiveServices.some((s) => s.id === filter.serviceId)) return false;
        }
        if (filter.service !== undefined) {
          if (
            !compatibleActiveServices.some((s) => s.normalizedName.includes(filter.service ?? ''))
          ) {
            return false;
          }
        }

        return true;
      });

      // Deterministic sorting with secondary tie-breaker by id ASC
      matched.sort((a, b) => {
        if (filter.sortBy === 'createdAt') {
          const diff = a.createdAt.getTime() - b.createdAt.getTime();
          if (diff !== 0) return filter.sortOrder === 'asc' ? diff : -diff;
        } else {
          const cmp = a.user.name.localeCompare(b.user.name);
          if (cmp !== 0) return filter.sortOrder === 'asc' ? cmp : -cmp;
        }
        return a.id.localeCompare(b.id);
      });

      const total = matched.length;
      const start = (filter.page - 1) * filter.limit;
      const items = matched.slice(start, start + filter.limit).map((prof) => ({
        ...prof,
        services: filterCompatibleActiveServices(prof.services, prof.categoryId, prof.specialtyId),
      }));
      return Promise.resolve({ items, total });
    },
  );
});

async function createPatientToken(email = 'patient.discovery@lobasy.ao'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      name: 'Paciente Explorador',
      email,
      phone: '+244923000999',
      password: 'PasswordStrong123!',
      role: 'PATIENT',
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ data: { tokens: { accessToken: string } } }>().data.tokens.accessToken;
}

function seedProfessional(params: {
  name: string;
  email: string;
  phone?: string;
  userStatus?: 'ACTIVE' | 'SUSPENDED';
  verificationStatus?: 'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED';
  isActive?: boolean;
  categoryId?: string | null;
  specialtyId?: string | null;
  municipality?: string | null;
  zone?: string | null;
  publicContactEnabled?: boolean;
  yearsOfExperience?: number;
  createdAt?: Date;
  services?: {
    id?: string;
    categoryId?: string;
    specialtyId?: string;
    name: string;
    priceAmount: number;
    durationMinutes: number;
    isActive?: boolean;
  }[];
  zones?: {
    municipality: string;
    zone: string;
    isActive?: boolean;
  }[];
  slots?: {
    dayOfWeek: 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY';
    startTime: string;
    endTime: string;
    startMinuteOfDay: number;
    endMinuteOfDay: number;
    isActive?: boolean;
  }[];
}) {
  const now = params.createdAt ?? new Date();
  const userId = nextUuid();
  const profileId = nextUuid();

  store.users.push({
    id: userId,
    name: params.name,
    email: params.email.toLowerCase(),
    phone: params.phone ?? '+244923111000',
    passwordHash: 'argon2-hash',
    role: 'PROFESSIONAL',
    status: params.userStatus ?? 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });

  store.professionalProfiles.push({
    id: profileId,
    userId,
    categoryId: params.categoryId !== undefined ? params.categoryId : CAT_NURSING_ID,
    specialtyId: params.specialtyId !== undefined ? params.specialtyId : SPEC_NURSING_GEN_ID,
    municipality: params.municipality !== undefined ? params.municipality : 'Belas',
    zone: params.zone !== undefined ? params.zone : 'Talatona',
    yearsOfExperience: params.yearsOfExperience ?? 5,
    publicPhotoUrl: 'https://cdn.lobasy.ao/photos/prof.jpg',
    publicContactEnabled: params.publicContactEnabled ?? false,
    isActive: params.isActive ?? true,
    isAdminDeactivated: false,
    verificationStatus: params.verificationStatus ?? 'APPROVED',
    createdAt: now,
    updatedAt: now,
  });

  const catId = params.categoryId ?? CAT_NURSING_ID;
  const specId = params.specialtyId ?? SPEC_NURSING_GEN_ID;

  const defaultServices = params.services ?? [
    {
      name: `Serviço Padrão ${params.name}`,
      priceAmount: 10_000,
      durationMinutes: 45,
      isActive: true,
    },
  ];

  for (const svc of defaultServices) {
    store.services.push({
      id: svc.id ?? nextUuid(),
      professionalProfileId: profileId,
      categoryId: svc.categoryId ?? catId,
      specialtyId: svc.specialtyId ?? specId,
      name: svc.name,
      normalizedName: svc.name.trim().replace(/\s+/g, ' ').toLowerCase(),
      description: `${svc.name} ao domicílio`,
      priceAmount: svc.priceAmount,
      currency: 'AOA',
      durationMinutes: svc.durationMinutes,
      isActive: svc.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    });
  }

  for (const z of params.zones ?? []) {
    store.zones.push({
      id: nextUuid(),
      professionalProfileId: profileId,
      municipality: z.municipality,
      zone: z.zone,
      normalizedKey: `${z.municipality.toLowerCase()}::${z.zone.toLowerCase()}`,
      isActive: z.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    });
  }

  const defaultSlots = params.slots ?? [
    {
      dayOfWeek: 'MONDAY' as const,
      startTime: '08:00',
      endTime: '12:00',
      startMinuteOfDay: 480,
      endMinuteOfDay: 720,
      isActive: true,
    },
  ];

  for (const sl of defaultSlots) {
    store.slots.push({
      id: nextUuid(),
      professionalProfileId: profileId,
      dayOfWeek: sl.dayOfWeek,
      startTime: sl.startTime,
      endTime: sl.endTime,
      startMinuteOfDay: sl.startMinuteOfDay,
      endMinuteOfDay: sl.endMinuteOfDay,
      timezone: 'Africa/Luanda',
      isActive: sl.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    });
  }

  return { userId, profileId };
}

describe('Phase 04 HTTP Integration Tests — Professional Search & Discovery', () => {
  it('enforces public eligibility rules: returns ONLY approved, active, non-suspended professionals with complete profile and active classification', async () => {
    const token = await createPatientToken();

    // 1. Eligible professional (should appear)
    const eligible = seedProfessional({
      name: 'Enf. Carla Elegível',
      email: 'carla.elegivel@lobasy.ao',
      verificationStatus: 'APPROVED',
      isActive: true,
    });

    // 2. Pending verification (must NOT appear)
    const pending = seedProfessional({
      name: 'Enf. Pedro Pendente',
      email: 'pedro.pendente@lobasy.ao',
      verificationStatus: 'PENDING',
    });

    // 3. Rejected verification (must NOT appear)
    const rejected = seedProfessional({
      name: 'Enf. Rita Rejeitada',
      email: 'rita.rejeitada@lobasy.ao',
      verificationStatus: 'REJECTED',
    });

    // 4. Not submitted verification (must NOT appear)
    const notSubmitted = seedProfessional({
      name: 'Enf. Nuno Não Submetido',
      email: 'nuno@lobasy.ao',
      verificationStatus: 'NOT_SUBMITTED',
    });

    // 5. Suspended user (must NOT appear)
    const suspended = seedProfessional({
      name: 'Enf. Sofia Suspensa',
      email: 'sofia.suspensa@lobasy.ao',
      userStatus: 'SUSPENDED',
      verificationStatus: 'APPROVED',
    });

    // 6. Voluntarily inactive professional (must NOT appear)
    const inactive = seedProfessional({
      name: 'Enf. Ivo Inativo',
      email: 'ivo.inativo@lobasy.ao',
      verificationStatus: 'APPROVED',
      isActive: false,
    });

    // 7. Missing classification (must NOT appear)
    const noClass = seedProfessional({
      name: 'Enf. Sem Categoria',
      email: 'semcat@lobasy.ao',
      verificationStatus: 'APPROVED',
      categoryId: null,
      specialtyId: null,
    });

    // 8. Missing primary location (must NOT appear)
    const noLoc = seedProfessional({
      name: 'Enf. Sem Localização',
      email: 'semloc@lobasy.ao',
      verificationStatus: 'APPROVED',
      municipality: null,
      zone: null,
    });

    // 9. Complete & APPROVED, but no services configured (must NOT appear)
    const noServices = seedProfessional({
      name: 'Enf. Sem Serviços',
      email: 'semservicos@lobasy.ao',
      verificationStatus: 'APPROVED',
      services: [],
    });

    // 10. Complete & APPROVED, but all services deactivated (must NOT appear)
    const allServicesInactive = seedProfessional({
      name: 'Enf. Serviços Inativos',
      email: 'servicosinativos@lobasy.ao',
      verificationStatus: 'APPROVED',
      services: [
        {
          name: 'Curativo Desativado',
          priceAmount: 8000,
          durationMinutes: 30,
          isActive: false,
        },
      ],
    });

    // 11. Complete & APPROVED, active service, but no availability configured (must NOT appear)
    const noAvailability = seedProfessional({
      name: 'Enf. Sem Agenda',
      email: 'semagenda@lobasy.ao',
      verificationStatus: 'APPROVED',
      slots: [],
    });

    // 12. Complete & APPROVED, active service, but all availability slots deactivated (must NOT appear)
    const allSlotsInactive = seedProfessional({
      name: 'Enf. Agenda Desativada',
      email: 'agendainativa@lobasy.ao',
      verificationStatus: 'APPROVED',
      slots: [
        {
          dayOfWeek: 'TUESDAY',
          startTime: '08:00',
          endTime: '12:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 720,
          isActive: false,
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      data: {
        professionals: { id: string; publicName: string }[];
        pagination: { total: number; page: number; limit: number; totalPages: number };
      };
    }>().data;

    expect(body.pagination.total).toBe(1);
    expect(body.professionals).toHaveLength(1);
    expect(body.professionals[0]?.id).toBe(eligible.profileId);
    expect(body.professionals[0]?.publicName).toBe('Enf. Carla Elegível');

    // Direct lookup by ID of any ineligible professional MUST return 404
    for (const ineligible of [
      pending,
      rejected,
      notSubmitted,
      suspended,
      inactive,
      noClass,
      noLoc,
      noServices,
      allServicesInactive,
      noAvailability,
      allSlotsInactive,
    ]) {
      const directRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${ineligible.profileId}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(directRes.statusCode).toBe(404);
    }
  });

  it('supports full-name, partial, case-insensitive, and whitespace-normalized search, and never searches private email or phone', async () => {
    const token = await createPatientToken();

    seedProfessional({
      name: 'Dra. Helena Cristina Mateus',
      email: 'segredo.privado.helena@lobasy.ao',
      phone: '+244999888777',
    });
    seedProfessional({
      name: 'Dr. António Baptista',
      email: 'antonio@lobasy.ao',
    });

    // Full name search
    const fullRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?q=Dra.%20Helena%20Cristina%20Mateus',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json<{ data: { professionals: unknown[] } }>().data.professionals).toHaveLength(
      1,
    );

    // Partial, case-insensitive, extra spaces
    const partialRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?q=%20%20hElEnA%20%20%20mAtEuS%20%20',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(partialRes.statusCode).toBe(200);
    expect(
      partialRes.json<{ data: { professionals: { publicName: string }[] } }>().data.professionals[0]
        ?.publicName,
    ).toBe('Dra. Helena Cristina Mateus');

    // Searching by private email or phone returns 0 results
    const emailSearchRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?q=segredo.privado.helena',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(emailSearchRes.statusCode).toBe(200);
    expect(
      emailSearchRes.json<{ data: { professionals: unknown[]; pagination: { total: number } } }>()
        .data.pagination.total,
    ).toBe(0);

    // Invalid search terms (whitespace only, symbols only, >120 chars) -> 400
    const emptyTermRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?q=%20%20%20',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(emptyTermRes.statusCode).toBe(400);

    const symbolsTermRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?q=%25%25%25___',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(symbolsTermRes.statusCode).toBe(400);

    const longTermRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals?q=${'a'.repeat(121)}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(longTermRes.statusCode).toBe(400);
  });

  it('filters by primary location, active coverage zones, category, specialty, and active services while ignoring inactive zones/services', async () => {
    const token = await createPatientToken();
    const activeServiceId = '55555555-5555-4555-8555-555555555599';
    const inactiveServiceId = '55555555-5555-4555-8555-555555555598';

    // Prof 1: Primary in Belas/Talatona, active coverage zone in Luanda/Maianga, inactive coverage zone in Viana/Zango
    const prof1 = seedProfessional({
      name: 'Enf. Beatriz Cobertura',
      email: 'beatriz@lobasy.ao',
      categoryId: CAT_NURSING_ID,
      specialtyId: SPEC_NURSING_GEN_ID,
      municipality: 'Belas',
      zone: 'Talatona',
      services: [
        {
          id: activeServiceId,
          name: 'Penso Pós-Operatório',
          priceAmount: 15000,
          durationMinutes: 60,
          isActive: true,
        },
        {
          id: inactiveServiceId,
          name: 'Algália Antiga',
          priceAmount: 10000,
          durationMinutes: 45,
          isActive: false,
        },
      ],
      zones: [
        { municipality: 'Luanda', zone: 'Maianga', isActive: true },
        { municipality: 'Viana', zone: 'Zango', isActive: false },
      ],
    });

    // Prof 2: Fisioterapia in Cazenga/Hoji-ya-Henda
    seedProfessional({
      name: 'Dr. Carlos Fisio',
      email: 'carlos.fisio@lobasy.ao',
      categoryId: CAT_PHYSIO_ID,
      specialtyId: SPEC_PHYSIO_MOTOR_ID,
      municipality: 'Cazenga',
      zone: 'Hoji-ya-Henda',
      services: [
        {
          name: 'Reabilitação Motora Domiciliar',
          priceAmount: 20000,
          durationMinutes: 90,
          isActive: true,
        },
      ],
    });

    // 1. Filter by primary municipality & zone (Belas / Talatona) -> finds Prof 1
    const primaryLocRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?municipality=Belas&zone=Talatona',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(primaryLocRes.statusCode).toBe(200);
    expect(
      primaryLocRes
        .json<{ data: { professionals: { id: string }[] } }>()
        .data.professionals.map((p) => p.id),
    ).toEqual([prof1.profileId]);

    // 2. Filter by active coverage zone (Luanda / Maianga) -> finds Prof 1 even though primary is Belas/Talatona!
    const coverageLocRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?municipality=Luanda&zone=Maianga',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(coverageLocRes.statusCode).toBe(200);
    expect(
      coverageLocRes
        .json<{ data: { professionals: { id: string }[] } }>()
        .data.professionals.map((p) => p.id),
    ).toEqual([prof1.profileId]);

    // 3. Filter by inactive coverage zone (Viana / Zango) -> returns 0 professionals
    const inactiveZoneRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?municipality=Viana&zone=Zango',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(inactiveZoneRes.statusCode).toBe(200);
    expect(
      inactiveZoneRes.json<{ data: { professionals: unknown[] } }>().data.professionals,
    ).toHaveLength(0);

    // 4. Filter by active serviceId and service name -> finds Prof 1
    const serviceFilterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals?serviceId=${activeServiceId}&service=penso`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(serviceFilterRes.statusCode).toBe(200);
    expect(
      serviceFilterRes
        .json<{ data: { professionals: { id: string }[] } }>()
        .data.professionals.map((p) => p.id),
    ).toEqual([prof1.profileId]);

    // 5. Filter by inactive serviceId or inactive service name -> returns 0 professionals
    const inactiveSvcRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals?serviceId=${inactiveServiceId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(inactiveSvcRes.statusCode).toBe(200);
    expect(
      inactiveSvcRes.json<{ data: { professionals: unknown[] } }>().data.professionals,
    ).toHaveLength(0);

    // 6. Combined filters (categoryId + specialtyId + municipality + zone + service + q)
    const combinedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals?q=Beatriz&categoryId=${CAT_NURSING_ID}&specialtyId=${SPEC_NURSING_GEN_ID}&municipality=Luanda&zone=Maianga&service=penso`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(combinedRes.statusCode).toBe(200);
    expect(
      combinedRes.json<{ data: { professionals: { id: string }[] } }>().data.professionals,
    ).toHaveLength(1);
  });

  it('enforces privacy, contact consent, active services/availability, and deterministic pagination & sorting', async () => {
    const token = await createPatientToken();

    const p1 = seedProfessional({
      name: 'Ana enfermeira',
      email: 'ana.privada@lobasy.ao',
      phone: '+244923000001',
      publicContactEnabled: false,
      createdAt: new Date('2026-11-10T10:00:00.000Z'),
      services: [
        { name: 'Injetável', priceAmount: 6000, durationMinutes: 30, isActive: true },
        { name: 'Injetável Inativo', priceAmount: 4000, durationMinutes: 30, isActive: false },
      ],
      slots: [
        {
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '12:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 720,
          isActive: true,
        },
        {
          dayOfWeek: 'TUESDAY',
          startTime: '14:00',
          endTime: '18:00',
          startMinuteOfDay: 840,
          endMinuteOfDay: 1080,
          isActive: false,
        },
      ],
    });

    const p2 = seedProfessional({
      name: 'Bruno enfermeiro',
      email: 'bruno.privado@lobasy.ao',
      phone: '+244923000002',
      publicContactEnabled: true,
      createdAt: new Date('2026-11-12T10:00:00.000Z'),
    });

    const p3 = seedProfessional({
      name: 'Daniela enfermeira',
      email: 'daniela.privada@lobasy.ao',
      phone: '+244923000003',
      publicContactEnabled: false,
      createdAt: new Date('2026-11-14T10:00:00.000Z'),
    });

    // Paginate with limit=2, sortBy=name, sortOrder=asc
    const page1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?page=1&limit=2&sortBy=name&sortOrder=asc',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json<{
      data: {
        professionals: { id: string; publicName: string; publicPhone: string | null }[];
        pagination: {
          total: number;
          page: number;
          limit: number;
          totalPages: number;
          hasNextPage: boolean;
          hasPreviousPage: boolean;
        };
      };
    }>().data;

    expect(page1.pagination).toEqual({
      total: 3,
      page: 1,
      limit: 2,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });
    expect(page1.professionals.map((p) => p.id)).toEqual([p1.profileId, p2.profileId]);
    expect(page1.professionals[0]?.publicPhone).toBeNull(); // consent=false
    expect(page1.professionals[1]?.publicPhone).toBe('+244923000002'); // consent=true

    const page2Res = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?page=2&limit=2&sortBy=name&sortOrder=asc',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = page2Res.json<{
      data: {
        professionals: { id: string }[];
        pagination: { hasNextPage: boolean; hasPreviousPage: boolean };
      };
    }>().data;
    expect(page2.professionals.map((p) => p.id)).toEqual([p3.profileId]);
    expect(page2.pagination.hasNextPage).toBe(false);
    expect(page2.pagination.hasPreviousPage).toBe(true);

    // Sort by createdAt desc -> Daniela, Bruno, Ana
    const createdDescRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?sortBy=createdAt&sortOrder=desc',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(createdDescRes.statusCode).toBe(200);
    expect(
      createdDescRes
        .json<{ data: { professionals: { id: string }[] } }>()
        .data.professionals.map((p) => p.id),
    ).toEqual([p3.profileId, p2.profileId, p1.profileId]);

    // Open public profile detail of p1 via GET /api/v1/professionals/:id
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${p1.profileId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json<{
      data: {
        profile: Record<string, unknown> & {
          services: {
            name: string;
            priceAmount: number;
            currency: string;
            durationMinutes: number;
          }[];
          weeklyAvailability: {
            timezone: string;
            scheduleType: string;
            scheduleNote: string;
            slots: { dayOfWeek: string; startTime: string; endTime: string }[];
          };
        };
      };
    }>().data.profile;

    // Verify only active services & active slots appear and no private fields leak
    expect(detail.services).toHaveLength(1);
    expect(detail.services[0]?.name).toBe('Injetável');
    expect(detail.services[0]?.priceAmount).toBe(6000);
    expect(detail.services[0]?.currency).toBe('AOA');
    expect(detail.weeklyAvailability.timezone).toBe('Africa/Luanda');
    expect(detail.weeklyAvailability.scheduleType).toBe('RECURRING_WEEKLY');
    expect(detail.weeklyAvailability.slots).toHaveLength(1);
    expect(detail['email']).toBeUndefined();
    expect(detail['passwordHash']).toBeUndefined();
    expect(detail['verificationStatus']).toBeUndefined();
    expect(detail['verificationDocuments']).toBeUndefined();

    // Unauthenticated request -> 401
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals',
    });
    expect(unauthRes.statusCode).toBe(401);
  });

  it('excludes legacy classification-incompatible active services across GET /professionals, GET /professionals/:id, and pagination', async () => {
    const token = await createPatientToken('patient.legacy.incompat@lobasy.ao');

    const otherCatId = nextUuid();
    const otherSpecId = nextUuid();
    store.categories.push({
      id: otherCatId,
      name: 'Fisioterapia Legado',
      slug: 'fisioterapia-legado',
      description: 'Categoria legada',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    store.specialties.push({
      id: otherSpecId,
      categoryId: otherCatId,
      name: 'Ortopedia Legada',
      slug: 'ortopedia-legada',
      description: 'Especialidade legada',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const compatSvcId = nextUuid();
    const mixedCompatSvcId = nextUuid();
    const mixedLegacyIncompatSvcId = nextUuid();
    const onlyIncompatSvcId = nextUuid();

    const profCompat = seedProfessional({
      name: '01 Dra. Clara Compatível',
      email: 'clara.compat@lobasy.ao',
      services: [
        {
          id: compatSvcId,
          name: 'Curativo Pós-Operatório Compatível',
          priceAmount: 12_000,
          durationMinutes: 45,
          isActive: true,
        },
      ],
    });

    const profMixed = seedProfessional({
      name: '02 Dr. Duarte Misto',
      email: 'duarte.misto@lobasy.ao',
      services: [
        {
          id: mixedCompatSvcId,
          name: 'Consulta Domiciliar Atual',
          priceAmount: 15_000,
          durationMinutes: 60,
          isActive: true,
        },
        {
          id: mixedLegacyIncompatSvcId,
          categoryId: otherCatId,
          specialtyId: otherSpecId,
          name: 'Sessão Legada Incompatível',
          priceAmount: 9000,
          durationMinutes: 30,
          isActive: true,
        },
      ],
    });

    const profIncompatOnly = seedProfessional({
      name: '03 Dra. Ester Só Incompatível',
      email: 'ester.incompat@lobasy.ao',
      services: [
        {
          id: onlyIncompatSvcId,
          categoryId: otherCatId,
          specialtyId: otherSpecId,
          name: 'Terapia Antiga Exclusiva',
          priceAmount: 11_000,
          durationMinutes: 45,
          isActive: true,
        },
      ],
    });

    const profIncompatDeactivated = seedProfessional({
      name: '04 Dr. Fábio Desativado',
      email: 'fabio.deact@lobasy.ao',
      services: [
        {
          id: nextUuid(),
          categoryId: otherCatId,
          specialtyId: otherSpecId,
          name: 'Terapia Desativada',
          priceAmount: 10_000,
          durationMinutes: 30,
          isActive: false,
        },
      ],
    });

    // Pagination & total count only reflect truly compatible eligible professionals (2 of 4)
    const p1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?page=1&limit=1&sortBy=name&sortOrder=asc',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(p1Res.statusCode).toBe(200);
    const p1Body = p1Res.json<{
      data: {
        professionals: { id: string; services: { id: string }[] }[];
        pagination: { total: number; totalPages: number; hasNextPage: boolean };
      };
    }>().data;
    expect(p1Body.pagination.total).toBe(2);
    expect(p1Body.pagination.totalPages).toBe(2);
    expect(p1Body.pagination.hasNextPage).toBe(true);
    expect(p1Body.professionals.map((p) => p.id)).toEqual([profCompat.profileId]);

    const p2Res = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals?page=2&limit=1&sortBy=name&sortOrder=asc',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(p2Res.statusCode).toBe(200);
    const p2Body = p2Res.json<{
      data: {
        professionals: { id: string; services: { id: string }[] }[];
        pagination: { total: number; hasNextPage: boolean };
      };
    }>().data;
    expect(p2Body.pagination.total).toBe(2);
    expect(p2Body.pagination.hasNextPage).toBe(false);
    expect(p2Body.professionals.map((p) => p.id)).toEqual([profMixed.profileId]);
    // Compatible + incompatible professional ONLY exposes compatible active service in Discovery
    expect(p2Body.professionals[0]?.services.map((s) => s.id)).toEqual([mixedCompatSvcId]);

    // Filtering by legacy incompatible serviceId or name yields 0 results
    const byIncompatSvcRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals?serviceId=${mixedLegacyIncompatSvcId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(byIncompatSvcRes.statusCode).toBe(200);
    expect(
      byIncompatSvcRes.json<{ data: { pagination: { total: number } } }>().data.pagination.total,
    ).toBe(0);

    // Consistency with GET /professionals/:id
    const detailIncompatRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${profIncompatOnly.profileId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailIncompatRes.statusCode).toBe(404);

    const detailDeactRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${profIncompatDeactivated.profileId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailDeactRes.statusCode).toBe(404);

    const detailMixedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${profMixed.profileId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailMixedRes.statusCode).toBe(200);
    const detailMixed = detailMixedRes.json<{
      data: { profile: { id: string; services: { id: string }[] } };
    }>().data.profile;
    expect(detailMixed.services.map((s) => s.id)).toEqual([mixedCompatSvcId]);
  });
});
