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
  offeringRepository,
  type CreateAvailabilitySlotData,
  type CreateServiceData,
  type CreateZoneData,
  type UpdateAvailabilitySlotData,
  type UpdateServiceData,
  type UpdateZoneData,
} from '../../src/modules/offerings/infrastructure/offering.repository.js';
import {
  buildClassificationChangeServiceConflictError,
  doTimeIntervalsOverlap,
  findIncompatibleServicesForClassification,
} from '../../src/modules/offerings/domain/offering.types.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../src/shared/errors/index.js';
import { auditService } from '../../src/modules/audit/audit.service.js';

class InMemoryPhase033Store {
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

const store = new InMemoryPhase033Store();
let app: FastifyInstance;

let uuidCounter = 500;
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
  const services = store.services.filter((s) => s.professionalProfileId === prof.id && s.isActive);
  const serviceZones = store.zones.filter((z) => z.professionalProfileId === prof.id && z.isActive);
  const availabilitySlots = store.slots.filter(
    (sl) => sl.professionalProfileId === prof.id && sl.isActive,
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

  // Seed default Category & Specialty
  const now = new Date();
  const catEnf: ProfessionalCategory = {
    id: '11111111-1111-4111-8111-111111111101',
    name: 'Enfermagem',
    slug: 'enfermagem',
    description: 'Cuidados de enfermagem ao domicílio',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const specEnfGeral: ProfessionalSpecialty = {
    id: '22222222-2222-4222-8222-222222222201',
    categoryId: catEnf.id,
    name: 'Enfermagem Geral',
    slug: 'enfermagem-geral',
    description: 'Cuidados gerais de enfermagem',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const catFisio: ProfessionalCategory = {
    id: '11111111-1111-4111-8111-111111111102',
    name: 'Fisioterapia',
    slug: 'fisioterapia',
    description: 'Reabilitação física',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const specFisioMotora: ProfessionalSpecialty = {
    id: '22222222-2222-4222-8222-222222222202',
    categoryId: catFisio.id,
    name: 'Fisioterapia Motora',
    slug: 'fisioterapia-motora',
    description: 'Reabilitação motora',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  store.categories.push(catEnf, catFisio);
  store.specialties.push(specEnfGeral, specFisioMotora);

  // Wire authRepository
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

  // Wire classificationRepository
  vi.spyOn(classificationRepository, 'findCategoryById').mockImplementation((id) =>
    Promise.resolve(store.categories.find((c) => c.id === id) ?? null),
  );
  vi.spyOn(classificationRepository, 'findSpecialtyById').mockImplementation((id) =>
    Promise.resolve(store.specialties.find((s) => s.id === id) ?? null),
  );

  // Wire profileRepository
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
      const targetCategoryId = data.categoryId !== undefined ? data.categoryId : prof.categoryId;
      const targetSpecialtyId =
        data.specialtyId !== undefined ? data.specialtyId : prof.specialtyId;
      if (targetCategoryId !== prof.categoryId || targetSpecialtyId !== prof.specialtyId) {
        const incompatible = findIncompatibleServicesForClassification(
          store.services.filter((s) => s.professionalProfileId === prof.id && s.isActive),
          targetCategoryId,
          targetSpecialtyId,
          { onlyActive: true },
        );
        if (incompatible.length > 0) {
          throw buildClassificationChangeServiceConflictError(incompatible);
        }
      }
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
      if (!hydrated) throw new Error('User not found');
      return Promise.resolve(hydrated);
    },
  );

  // Wire offeringRepository
  vi.spyOn(offeringRepository, 'findServiceById').mockImplementation((id) =>
    Promise.resolve(store.services.find((s) => s.id === id) ?? null),
  );
  vi.spyOn(offeringRepository, 'findServiceByNormalizedName').mockImplementation(
    (profId, normName) =>
      Promise.resolve(
        store.services.find(
          (s) => s.professionalProfileId === profId && s.normalizedName === normName,
        ) ?? null,
      ),
  );
  vi.spyOn(offeringRepository, 'listServicesByProfessionalProfileId').mockImplementation(
    (profId, options) => {
      const list = store.services.filter(
        (s) => s.professionalProfileId === profId && (options?.onlyActive ? s.isActive : true),
      );
      return Promise.resolve(list);
    },
  );
  vi.spyOn(offeringRepository, 'createService').mockImplementation((data: CreateServiceData) => {
    const createdAt = new Date();
    const service: ProfessionalService = {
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
      createdAt,
      updatedAt: createdAt,
    };
    store.services.push(service);
    return Promise.resolve(service);
  });
  vi.spyOn(offeringRepository, 'updateService').mockImplementation(
    (id: string, data: UpdateServiceData) => {
      const service = store.services.find((s) => s.id === id);
      if (!service) throw new NotFoundError('Professional service not found');
      if (data.name !== undefined) service.name = data.name;
      if (data.normalizedName !== undefined) service.normalizedName = data.normalizedName;
      if (data.description !== undefined) service.description = data.description;
      if (data.priceAmount !== undefined) service.priceAmount = data.priceAmount;
      if (data.durationMinutes !== undefined) service.durationMinutes = data.durationMinutes;
      if (data.isActive !== undefined) service.isActive = data.isActive;
      service.updatedAt = new Date();
      return Promise.resolve(service);
    },
  );

  // Zones
  vi.spyOn(offeringRepository, 'findZoneById').mockImplementation((id) =>
    Promise.resolve(store.zones.find((z) => z.id === id) ?? null),
  );
  vi.spyOn(offeringRepository, 'findZoneByNormalizedKey').mockImplementation((profId, normKey) =>
    Promise.resolve(
      store.zones.find((z) => z.professionalProfileId === profId && z.normalizedKey === normKey) ??
        null,
    ),
  );
  vi.spyOn(offeringRepository, 'listZonesByProfessionalProfileId').mockImplementation(
    (profId, options) => {
      const list = store.zones.filter(
        (z) => z.professionalProfileId === profId && (options?.onlyActive ? z.isActive : true),
      );
      return Promise.resolve(list);
    },
  );
  vi.spyOn(offeringRepository, 'createZone').mockImplementation((data: CreateZoneData) => {
    const createdAt = new Date();
    const zone: ProfessionalServiceZone = {
      id: nextUuid(),
      professionalProfileId: data.professionalProfileId,
      municipality: data.municipality,
      zone: data.zone,
      normalizedKey: data.normalizedKey,
      isActive: data.isActive ?? true,
      createdAt,
      updatedAt: createdAt,
    };
    store.zones.push(zone);
    return Promise.resolve(zone);
  });
  vi.spyOn(offeringRepository, 'updateZone').mockImplementation(
    (id: string, data: UpdateZoneData) => {
      const zone = store.zones.find((z) => z.id === id);
      if (!zone) throw new NotFoundError('Service zone not found');
      if (data.municipality !== undefined) zone.municipality = data.municipality;
      if (data.zone !== undefined) zone.zone = data.zone;
      if (data.normalizedKey !== undefined) zone.normalizedKey = data.normalizedKey;
      if (data.isActive !== undefined) zone.isActive = data.isActive;
      zone.updatedAt = new Date();
      return Promise.resolve(zone);
    },
  );

  // Availability Slots
  vi.spyOn(offeringRepository, 'findAvailabilitySlotById').mockImplementation((id) =>
    Promise.resolve(store.slots.find((s) => s.id === id) ?? null),
  );
  vi.spyOn(offeringRepository, 'listAvailabilitySlotsByProfileId').mockImplementation(
    (profId, options) => {
      const list = store.slots.filter(
        (s) =>
          s.professionalProfileId === profId &&
          (options?.dayOfWeek ? s.dayOfWeek === options.dayOfWeek : true) &&
          (options?.onlyActive ? s.isActive : true),
      );
      return Promise.resolve(list);
    },
  );
  vi.spyOn(offeringRepository, 'createAvailabilitySlotAtomic').mockImplementation(
    (data: CreateAvailabilitySlotData) => {
      const existingDaySlots = store.slots.filter(
        (s) =>
          s.professionalProfileId === data.professionalProfileId && s.dayOfWeek === data.dayOfWeek,
      );
      const exactDup = existingDaySlots.find(
        (s) =>
          s.startMinuteOfDay === data.startMinuteOfDay && s.endMinuteOfDay === data.endMinuteOfDay,
      );
      if (exactDup) {
        return Promise.reject(new ConflictError('Duplicate availability interval'));
      }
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
          return Promise.reject(
            new ConflictError('Overlapping availability interval on the same day'),
          );
        }
      }
      const createdAt = new Date();
      const slot: ProfessionalAvailabilitySlot = {
        id: nextUuid(),
        professionalProfileId: data.professionalProfileId,
        dayOfWeek: data.dayOfWeek,
        startTime: data.startTime,
        endTime: data.endTime,
        startMinuteOfDay: data.startMinuteOfDay,
        endMinuteOfDay: data.endMinuteOfDay,
        timezone: data.timezone ?? 'Africa/Luanda',
        isActive: willBeActive,
        createdAt,
        updatedAt: createdAt,
      };
      store.slots.push(slot);
      return Promise.resolve(slot);
    },
  );
  vi.spyOn(offeringRepository, 'updateAvailabilitySlotAtomic').mockImplementation(
    (slotId: string, profId: string, data: UpdateAvailabilitySlotData) => {
      const existing = store.slots.find((s) => s.id === slotId);
      if (!existing) return Promise.reject(new NotFoundError('Availability slot not found'));
      if (existing.professionalProfileId !== profId) {
        return Promise.reject(new ForbiddenError('Access denied'));
      }

      const targetDay = data.dayOfWeek ?? existing.dayOfWeek;
      const targetStartTime = data.startTime ?? existing.startTime;
      const targetEndTime = data.endTime ?? existing.endTime;
      const targetStartMin = data.startMinuteOfDay ?? existing.startMinuteOfDay;
      const targetEndMin = data.endMinuteOfDay ?? existing.endMinuteOfDay;
      const targetIsActive = data.isActive ?? existing.isActive;

      const otherDaySlots = store.slots.filter(
        (s) => s.professionalProfileId === profId && s.dayOfWeek === targetDay && s.id !== slotId,
      );
      const exactDup = otherDaySlots.find(
        (s) => s.startMinuteOfDay === targetStartMin && s.endMinuteOfDay === targetEndMin,
      );
      if (exactDup) {
        return Promise.reject(new ConflictError('Duplicate availability interval'));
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
          return Promise.reject(new ConflictError('Overlapping availability interval'));
        }
      }

      existing.dayOfWeek = targetDay;
      existing.startTime = targetStartTime;
      existing.endTime = targetEndTime;
      existing.startMinuteOfDay = targetStartMin;
      existing.endMinuteOfDay = targetEndMin;
      existing.isActive = targetIsActive;
      existing.updatedAt = new Date();
      return Promise.resolve(existing);
    },
  );
  vi.spyOn(offeringRepository, 'replaceWeeklyAvailabilityAtomic').mockImplementation(
    (profId: string, newSlots: CreateAvailabilitySlotData[]) => {
      for (const s of store.slots) {
        if (s.professionalProfileId === profId && s.isActive) {
          s.isActive = false;
        }
      }
      const createdAt = new Date();
      for (const item of newSlots) {
        const match = store.slots.find(
          (s) =>
            s.professionalProfileId === profId &&
            s.dayOfWeek === item.dayOfWeek &&
            s.startMinuteOfDay === item.startMinuteOfDay &&
            s.endMinuteOfDay === item.endMinuteOfDay,
        );
        if (match) {
          match.startTime = item.startTime;
          match.endTime = item.endTime;
          match.isActive = item.isActive ?? true;
          match.updatedAt = createdAt;
        } else {
          store.slots.push({
            id: nextUuid(),
            professionalProfileId: profId,
            dayOfWeek: item.dayOfWeek,
            startTime: item.startTime,
            endTime: item.endTime,
            startMinuteOfDay: item.startMinuteOfDay,
            endMinuteOfDay: item.endMinuteOfDay,
            timezone: item.timezone ?? 'Africa/Luanda',
            isActive: item.isActive ?? true,
            createdAt,
            updatedAt: createdAt,
          });
        }
      }
      return Promise.resolve(store.slots.filter((s) => s.professionalProfileId === profId));
    },
  );
});

async function registerAndLoginProfessional(params: {
  name: string;
  email: string;
  configureClassification?: boolean;
  approved?: boolean;
}) {
  const regRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      name: params.name,
      email: params.email,
      phone: '+244923111222',
      password: 'PasswordStrong123!',
      role: 'PROFESSIONAL',
      ...(params.configureClassification !== false
        ? {
            categoryId: '11111111-1111-4111-8111-111111111101',
            specialtyId: '22222222-2222-4222-8222-222222222201',
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 5,
          }
        : {}),
    },
  });
  expect(regRes.statusCode).toBe(201);
  const body = regRes.json<{
    data: { user: { id: string }; tokens: { accessToken: string } };
  }>();
  const userId = body.data.user.id;
  const token = body.data.tokens.accessToken;
  const prof = store.professionalProfiles.find((p) => p.userId === userId);
  if (!prof) throw new Error('Expected professional profile');
  if (params.approved) {
    prof.verificationStatus = 'APPROVED';
  }
  return { userId, profileId: prof.id, token };
}

async function registerAndLoginPatient(email: string) {
  const regRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      name: 'Paciente João',
      email,
      phone: '+244923999888',
      password: 'PasswordStrong123!',
      role: 'PATIENT',
    },
  });
  expect(regRes.statusCode).toBe(201);
  const body = regRes.json<{ data: { user: { id: string }; tokens: { accessToken: string } } }>();
  return { userId: body.data.user.id, token: body.data.tokens.accessToken };
}

describe('Phase 03.3 HTTP Integration Tests — Professional Services, Zones & Weekly Availability', () => {
  it('allows a professional to create, list, view, update, deactivate, and reactivate services in Kwanza (AOA)', async () => {
    const prof = await registerAndLoginProfessional({
      name: 'Enf. Carla Silva',
      email: 'carla.silva@lobasy.ao',
    });

    // 1. Create service
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        name: 'Penso Complexo ao Domicílio',
        description: 'Tratamento de feridas cirúrgicas ou crónicas no domicílio',
        priceAmount: 12500,
        durationMinutes: 60,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdService = createRes.json<{
      data: {
        service: {
          id: string;
          name: string;
          priceAmount: number;
          currency: string;
          durationMinutes: number;
          categoryId: string;
          specialtyId: string;
          isActive: boolean;
        };
      };
    }>().data.service;

    expect(createdService.name).toBe('Penso Complexo ao Domicílio');
    expect(createdService.priceAmount).toBe(12500);
    expect(createdService.currency).toBe('AOA');
    expect(createdService.durationMinutes).toBe(60);
    expect(createdService.categoryId).toBe('11111111-1111-4111-8111-111111111101');
    expect(createdService.specialtyId).toBe('22222222-2222-4222-8222-222222222201');
    expect(createdService.isActive).toBe(true);

    // 2. Duplicate service name is rejected with 409 CONFLICT
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        name: '  penso complexo   ao domicílio ',
        priceAmount: 15000,
        durationMinutes: 45,
      },
    });
    expect(dupRes.statusCode).toBe(409);

    // 3. Update price and duration
    const updateRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/services/${createdService.id}`,
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        priceAmount: 14000,
        durationMinutes: 75,
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const updatedService = updateRes.json<{
      data: { service: { priceAmount: number; durationMinutes: number } };
    }>().data.service;
    expect(updatedService.priceAmount).toBe(14000);
    expect(updatedService.durationMinutes).toBe(75);

    // 4. Deactivate and verify history is preserved
    const deactRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${createdService.id}/deactivate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(deactRes.statusCode).toBe(200);
    expect(
      deactRes.json<{ data: { service: { isActive: boolean } } }>().data.service.isActive,
    ).toBe(false);

    // List all vs onlyActive=true
    const listAllRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(listAllRes.statusCode).toBe(200);
    expect(listAllRes.json<{ data: { services: unknown[] } }>().data.services).toHaveLength(1);

    const listActiveRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/services?onlyActive=true',
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(listActiveRes.statusCode).toBe(200);
    expect(listActiveRes.json<{ data: { services: unknown[] } }>().data.services).toHaveLength(0);

    // 5. Reactivate service
    const actRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${createdService.id}/activate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(actRes.statusCode).toBe(200);
    expect(actRes.json<{ data: { service: { isActive: boolean } } }>().data.service.isActive).toBe(
      true,
    );
  });

  it('rejects incompatible category/specialty, missing profile classification, and invalid price or duration', async () => {
    const profWithClass = await registerAndLoginProfessional({
      name: 'Enf. Mário',
      email: 'mario@lobasy.ao',
      configureClassification: true,
    });

    // Attempting to create a Fisioterapia service when profile is Enfermagem -> 400
    const badCatRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profWithClass.token}` },
      payload: {
        name: 'Sessão de Fisioterapia',
        priceAmount: 15000,
        durationMinutes: 60,
        categoryId: '11111111-1111-4111-8111-111111111102',
        specialtyId: '22222222-2222-4222-8222-222222222202',
      },
    });
    expect(badCatRes.statusCode).toBe(400);

    // Floating-point price -> 400
    const floatPriceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profWithClass.token}` },
      payload: {
        name: 'Injetável',
        priceAmount: 5500.75,
        durationMinutes: 30,
      },
    });
    expect(floatPriceRes.statusCode).toBe(400);

    // Zero or negative price -> 400
    const zeroPriceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profWithClass.token}` },
      payload: {
        name: 'Injetável',
        priceAmount: 0,
        durationMinutes: 30,
      },
    });
    expect(zeroPriceRes.statusCode).toBe(400);

    // Duration < 15 or > 720 -> 400
    const shortDurRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profWithClass.token}` },
      payload: {
        name: 'Injetável Rápido',
        priceAmount: 5000,
        durationMinutes: 10,
      },
    });
    expect(shortDurRes.statusCode).toBe(400);

    // Professional without configured classification cannot create services -> 400
    const profNoClass = await registerAndLoginProfessional({
      name: 'Prof. Sem Categoria',
      email: 'semcat@lobasy.ao',
      configureClassification: false,
    });
    const noClassRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profNoClass.token}` },
      payload: {
        name: 'Curativo Básico',
        priceAmount: 7000,
        durationMinutes: 30,
      },
    });
    expect(noClassRes.statusCode).toBe(400);
  });

  it('enforces RBAC and prevents cross-professional IDOR on services, zones, and availability', async () => {
    const profA = await registerAndLoginProfessional({
      name: 'Prof. A',
      email: 'profa@lobasy.ao',
    });
    const profB = await registerAndLoginProfessional({
      name: 'Prof. B',
      email: 'profb@lobasy.ao',
    });
    const patient = await registerAndLoginPatient('paciente.idor@lobasy.ao');

    // Prof A creates a service, zone, and availability slot
    const svcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${profA.token}` },
      payload: {
        name: 'Algália ao Domicílio',
        priceAmount: 18000,
        durationMinutes: 45,
      },
    });
    const serviceId = svcRes.json<{ data: { service: { id: string } } }>().data.service.id;

    const zoneRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/zones',
      headers: { authorization: `Bearer ${profA.token}` },
      payload: { municipality: 'Luanda', zone: 'Maianga' },
    });
    const zoneId = zoneRes.json<{ data: { zone: { id: string } } }>().data.zone.id;

    const slotRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${profA.token}` },
      payload: { dayOfWeek: 'TUESDAY', startTime: '08:00', endTime: '12:00' },
    });
    const slotId = slotRes.json<{ data: { slot: { id: string } } }>().data.slot.id;

    // Prof B attempts to read or modify Prof A's service, zone, or slot -> 403 FORBIDDEN
    const bGetSvc = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/me/services/${serviceId}`,
      headers: { authorization: `Bearer ${profB.token}` },
    });
    expect(bGetSvc.statusCode).toBe(403);

    const bPatchSvc = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/services/${serviceId}`,
      headers: { authorization: `Bearer ${profB.token}` },
      payload: { priceAmount: 1000 },
    });
    expect(bPatchSvc.statusCode).toBe(403);

    const bPatchZone = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/zones/${zoneId}`,
      headers: { authorization: `Bearer ${profB.token}` },
      payload: { zone: 'Ingombota' },
    });
    expect(bPatchZone.statusCode).toBe(403);

    const bPatchSlot = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/availability/slots/${slotId}`,
      headers: { authorization: `Bearer ${profB.token}` },
      payload: { startTime: '09:00' },
    });
    expect(bPatchSlot.statusCode).toBe(403);

    // Explicit IDOR route guards on /professionals/:id/*
    const idorPostSvc = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/${profA.profileId}/services`,
      headers: { authorization: `Bearer ${profB.token}` },
      payload: { name: 'Hack', priceAmount: 1000, durationMinutes: 30 },
    });
    expect(idorPostSvc.statusCode).toBe(403);

    // Patient attempting to access /professionals/me/services -> 403 FORBIDDEN
    const patientMeRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(patientMeRes.statusCode).toBe(403);
  });

  it('manages coverage zones and weekly availability with overlap prevention and atomic weekly replacement', async () => {
    const prof = await registerAndLoginProfessional({
      name: 'Enf. Domingos',
      email: 'domingos@lobasy.ao',
    });

    // Create zone
    const z1 = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/zones',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { municipality: 'Belas', zone: 'Talatona' },
    });
    expect(z1.statusCode).toBe(201);

    // Duplicate zone -> 409 CONFLICT
    const zDup = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/zones',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { municipality: ' belas ', zone: ' TALATONA ' },
    });
    expect(zDup.statusCode).toBe(409);

    // Create availability slot 08:00-12:00 on MONDAY
    const s1 = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '12:00' },
    });
    expect(s1.statusCode).toBe(201);

    // Adjacent interval 12:00-16:00 on MONDAY is allowed -> 201
    const s2 = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'MONDAY', startTime: '12:00', endTime: '16:00' },
    });
    expect(s2.statusCode).toBe(201);

    // Overlapping interval 10:00-14:00 on MONDAY -> 409 CONFLICT
    const sOverlap = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'MONDAY', startTime: '10:00', endTime: '14:00' },
    });
    expect(sOverlap.statusCode).toBe(409);

    // Invalid interval startTime >= endTime -> 400 BAD REQUEST
    const sInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'FRIDAY', startTime: '15:00', endTime: '11:00' },
    });
    expect(sInvalid.statusCode).toBe(400);

    // Replace weekly schedule atomically via PUT /professionals/me/availability
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/professionals/me/availability',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        timezone: 'Africa/Luanda',
        slots: [
          { dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '17:00' },
          { dayOfWeek: 'THURSDAY', startTime: '08:30', endTime: '13:30' },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);
    const weekly = putRes.json<{
      data: {
        availability: {
          timezone: string;
          days: { dayOfWeek: string; hasActiveAvailability: boolean; intervals: unknown[] }[];
        };
      };
    }>().data.availability;

    expect(weekly.timezone).toBe('Africa/Luanda');
    expect(weekly.days).toHaveLength(7);
    const mon = weekly.days.find((d) => d.dayOfWeek === 'MONDAY');
    const thu = weekly.days.find((d) => d.dayOfWeek === 'THURSDAY');
    const sun = weekly.days.find((d) => d.dayOfWeek === 'SUNDAY');
    expect(mon?.hasActiveAvailability).toBe(true);
    expect(mon?.intervals).toHaveLength(1);
    expect(thu?.hasActiveAvailability).toBe(true);
    expect(sun?.hasActiveAvailability).toBe(false);
  });

  it('enforces public eligibility: hides offerings of unverified, voluntarily inactive, or suspended professionals', async () => {
    const prof = await registerAndLoginProfessional({
      name: 'Enf. Teresa',
      email: 'teresa@lobasy.ao',
      approved: false, // Starts NOT_SUBMITTED
    });
    const patient = await registerAndLoginPatient('paciente.consulta@lobasy.ao');

    // Professional configures 2 services (1 active, 1 inactive), 1 zone, and 1 availability slot
    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { name: 'Penso Simples', priceAmount: 7500, durationMinutes: 30, isActive: true },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        name: 'Serviço Antigo Inativo',
        priceAmount: 5000,
        durationMinutes: 30,
        isActive: false,
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/zones',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { municipality: 'Belas', zone: 'Talatona' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'WEDNESDAY', startTime: '08:00', endTime: '14:00' },
    });

    // 1. While NOT_SUBMITTED -> public endpoints return 404
    const unverifiedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/offering`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(unverifiedRes.statusCode).toBe(404);

    // 2. Approve professional -> public endpoints return 200 and ONLY active items
    const storedProf = store.professionalProfiles.find((p) => p.id === prof.profileId);
    if (!storedProf) throw new Error('Expected stored profile');
    storedProf.verificationStatus = 'APPROVED';

    const approvedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/offering`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(approvedRes.statusCode).toBe(200);
    const offering = approvedRes.json<{
      data: {
        offering: {
          professional: { isPubliclyEligible: boolean };
          services: { name: string; isActive: boolean }[];
          zones: { municipality: string }[];
          weeklyAvailability: { days: { dayOfWeek: string; hasActiveAvailability: boolean }[] };
        };
      };
    }>().data.offering;

    expect(offering.professional.isPubliclyEligible).toBe(true);
    expect(offering.services).toHaveLength(1);
    expect(offering.services[0]?.name).toBe('Penso Simples');
    expect(offering.zones).toHaveLength(1);
    expect(
      offering.weeklyAvailability.days.find((d) => d.dayOfWeek === 'WEDNESDAY')
        ?.hasActiveAvailability,
    ).toBe(true);

    // 3. Professional sets voluntary inactivity (isActive: false) via PATCH /professionals/me
    const patchInactive = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { isActive: false },
    });
    expect(patchInactive.statusCode).toBe(200);
    expect(
      patchInactive.json<{
        data: { profile: { isActive: boolean; isPubliclyEligible: boolean } };
      }>().data.profile.isPubliclyEligible,
    ).toBe(false);

    const inactivePublicRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/services`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(inactivePublicRes.statusCode).toBe(404);

    // 4. Reactivate professional -> publicly visible again
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { isActive: true },
    });
    const reactivatedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/services`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(reactivatedRes.statusCode).toBe(200);

    // 5. Suspend account -> public offering immediately returns 404 and professional cannot access /me
    const storedUser = store.users.find((u) => u.id === prof.userId);
    if (!storedUser) throw new Error('Expected stored user');
    storedUser.status = 'SUSPENDED';

    const suspendedPublicRes = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/offering`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(suspendedPublicRes.statusCode).toBe(404);
  });

  it('prevents classification change while incompatible active services exist, preserves history after deactivation, blocks reactivation of outdated services, and updates public eligibility accurately', async () => {
    const prof = await registerAndLoginProfessional({
      name: 'Enf. Duarte Mudança',
      email: 'duarte.mudanca@lobasy.ao',
      approved: true,
    });
    const patient = await registerAndLoginPatient('pat.mudanca@lobasy.ao');

    // 1. Add active service in Enfermagem Geral and availability slot -> now publicly eligible
    const createSvcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { name: 'Curativo Enfermagem', priceAmount: 9000, durationMinutes: 45 },
    });
    expect(createSvcRes.statusCode).toBe(201);
    const oldServiceId = createSvcRes.json<{ data: { service: { id: string } } }>().data.service.id;

    await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/availability/slots',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { dayOfWeek: 'MONDAY', startTime: '08:00', endTime: '12:00' },
    });

    const eligibleBefore = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(eligibleBefore.statusCode).toBe(200);

    // 2. Metadata update (municipality) while active services exist MUST succeed
    const metaPatch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { municipality: 'Luanda', zone: 'Maianga' },
    });
    expect(metaPatch.statusCode).toBe(200);

    // 3. Attempting to switch to Fisioterapia Motora while active Enfermagem service exists -> 409 CONFLICT
    const blockedSwitch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        categoryId: '11111111-1111-4111-8111-111111111102',
        specialtyId: '22222222-2222-4222-8222-222222222202',
      },
    });
    expect(blockedSwitch.statusCode).toBe(409);
    const conflictBody = blockedSwitch.json<{
      error: { code: string; details: { field: string }[] };
    }>().error;
    expect(conflictBody.code).toBe('PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT');
    expect(conflictBody.details.some((d) => d.field === `services.${oldServiceId}`)).toBe(true);

    // 4. Deactivate old service (history preserved) -> now switching classification succeeds
    const deactRes = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${oldServiceId}/deactivate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(deactRes.statusCode).toBe(200);

    const allowedSwitch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/professionals/me',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: {
        categoryId: '11111111-1111-4111-8111-111111111102',
        specialtyId: '22222222-2222-4222-8222-222222222202',
      },
    });
    expect(allowedSwitch.statusCode).toBe(200);
    // Without any active Fisioterapia service, professional is no longer publicly eligible
    expect(
      allowedSwitch.json<{ data: { profile: { isPubliclyEligible: boolean } } }>().data.profile
        .isPubliclyEligible,
    ).toBe(false);

    const hiddenAfterSwitch = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(hiddenAfterSwitch.statusCode).toBe(404);

    // 5. Attempting to reactivate or edit the historical Enfermagem service under Fisioterapia -> 409 CONFLICT
    const reactivateOld = await app.inject({
      method: 'POST',
      url: `/api/v1/professionals/me/services/${oldServiceId}/activate`,
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(reactivateOld.statusCode).toBe(409);

    const patchOldViaBody = await app.inject({
      method: 'PATCH',
      url: `/api/v1/professionals/me/services/${oldServiceId}`,
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { isActive: true },
    });
    expect(patchOldViaBody.statusCode).toBe(409);

    // 6. Create new Fisioterapia service -> historical service still preserved inactive, professional becomes publicly eligible again
    const newSvcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
      payload: { name: 'Fisioterapia Motora Domiciliar', priceAmount: 18_000, durationMinutes: 60 },
    });
    expect(newSvcRes.statusCode).toBe(201);

    const myServicesRes = await app.inject({
      method: 'GET',
      url: '/api/v1/professionals/me/services',
      headers: { authorization: `Bearer ${prof.token}` },
    });
    expect(
      myServicesRes.json<{ data: { services: { id: string; isActive: boolean }[] } }>().data
        .services,
    ).toHaveLength(2);

    const eligibleAgain = await app.inject({
      method: 'GET',
      url: `/api/v1/professionals/${prof.profileId}/offering`,
      headers: { authorization: `Bearer ${patient.token}` },
    });
    expect(eligibleAgain.statusCode).toBe(200);
    expect(
      eligibleAgain.json<{ data: { offering: { services: { name: string }[] } } }>().data.offering
        .services,
    ).toHaveLength(1);
  });
});
