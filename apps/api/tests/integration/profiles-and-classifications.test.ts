import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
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
import {
  classificationRepository,
  type CreateCategoryData,
  type CreateSpecialtyData,
  type UpdateCategoryData,
  type UpdateSpecialtyData,
} from '../../src/modules/classifications/infrastructure/classification.repository.js';
import {
  profileRepository,
  type UpdatePatientProfileData,
  type UpdateProfessionalProfileData,
} from '../../src/modules/profiles/infrastructure/profile.repository.js';
import { auditService } from '../../src/modules/audit/audit.service.js';

// ---------------------------------------------------------------------------
// In-Memory State Store for HTTP Integration Testing of Phase 03.1
// ---------------------------------------------------------------------------

class InMemoryPhase03Store {
  users: User[] = [];
  sessions: RefreshSession[] = [];
  patientProfiles: PatientProfile[] = [];
  professionalProfiles: ProfessionalProfile[] = [];
  categories: ProfessionalCategory[] = [];
  specialties: ProfessionalSpecialty[] = [];
  services: ProfessionalService[] = [];
  slots: ProfessionalAvailabilitySlot[] = [];

  reset() {
    this.users = [];
    this.sessions = [];
    this.patientProfiles = [];
    this.professionalProfiles = [];
    this.categories = [];
    this.specialties = [];
    this.services = [];
    this.slots = [];
  }
}

const store = new InMemoryPhase03Store();
let app: FastifyInstance;

let uuidCounter = 100;
function nextUuid(): string {
  uuidCounter += 1;
  const hex = uuidCounter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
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

  // Wire authRepository
  vi.spyOn(authRepository, 'findUserByEmail').mockImplementation((email) =>
    Promise.resolve(store.users.find((u) => u.email === email.toLowerCase()) ?? null),
  );
  vi.spyOn(authRepository, 'findUserById').mockImplementation((id) =>
    Promise.resolve(store.users.find((u) => u.id === id) ?? null),
  );
  vi.spyOn(authRepository, 'createUser').mockImplementation((data: CreateUserData) => {
    const now = new Date();
    const user: User = {
      id: nextUuid(),
      name: data.name,
      email: data.email.toLowerCase(),
      phone: data.phone ?? null,
      passwordHash: data.passwordHash,
      role: data.role,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    store.users.push(user);

    if (data.role === 'PATIENT') {
      store.patientProfiles.push({
        id: nextUuid(),
        userId: user.id,
        municipality: data.patientProfile?.municipality ?? null,
        zone: data.patientProfile?.zone ?? null,
        createdAt: now,
        updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
      });
    }

    return Promise.resolve(user);
  });
  vi.spyOn(authRepository, 'createRefreshSession').mockImplementation((data: CreateSessionData) => {
    const session: RefreshSession = {
      id: nextUuid(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      revokedAt: null,
      replacedBySessionId: null,
      ipAddress: data.ipAddress ?? null,
      userAgent: data.userAgent ?? null,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    store.sessions.push(session);
    return Promise.resolve(session);
  });

  // Wire classificationRepository
  vi.spyOn(classificationRepository, 'findCategoryById').mockImplementation((id) =>
    Promise.resolve(store.categories.find((c) => c.id === id) ?? null),
  );
  vi.spyOn(classificationRepository, 'findCategoryByNameOrSlug').mockImplementation((name, slug) =>
    Promise.resolve(
      store.categories.find(
        (c) =>
          c.name.toLowerCase() === name.toLowerCase() ||
          c.slug.toLowerCase() === slug.toLowerCase(),
      ) ?? null,
    ),
  );
  vi.spyOn(classificationRepository, 'createCategory').mockImplementation(
    (data: CreateCategoryData) => {
      const cat: ProfessionalCategory = {
        id: nextUuid(),
        name: data.name,
        slug: data.slug,
        description: data.description ?? null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      store.categories.push(cat);
      return Promise.resolve(cat);
    },
  );
  vi.spyOn(classificationRepository, 'updateCategory').mockImplementation(
    (id: string, data: UpdateCategoryData) => {
      const cat = store.categories.find((c) => c.id === id);
      if (!cat) throw new Error('Category not found');
      if (data.name !== undefined) cat.name = data.name;
      if (data.slug !== undefined) cat.slug = data.slug;
      if (data.description !== undefined) cat.description = data.description;
      if (data.isActive !== undefined) cat.isActive = data.isActive;
      cat.updatedAt = new Date();
      return Promise.resolve({ ...cat });
    },
  );
  vi.spyOn(classificationRepository, 'countProfessionalsByCategory').mockImplementation(
    (categoryId) =>
      Promise.resolve(store.professionalProfiles.filter((p) => p.categoryId === categoryId).length),
  );
  vi.spyOn(classificationRepository, 'listCategories').mockImplementation((opts) => {
    const onlyActive = opts?.onlyActive ?? false;
    const includeSpecialties = opts?.includeSpecialties ?? false;
    const includeCounts = opts?.includeCounts ?? false;
    const list = store.categories
      .filter((c) => (!onlyActive ? true : c.isActive))
      .map((c) => ({
        ...c,
        ...(includeSpecialties
          ? {
              specialties: store.specialties.filter(
                (s) => s.categoryId === c.id && (!onlyActive ? true : s.isActive),
              ),
            }
          : {}),
        ...(includeCounts
          ? {
              associatedProfessionalsCount: store.professionalProfiles.filter(
                (p) => p.categoryId === c.id,
              ).length,
            }
          : {}),
      }));
    return Promise.resolve(list);
  });

  vi.spyOn(classificationRepository, 'findSpecialtyById').mockImplementation((id) => {
    const spec = store.specialties.find((s) => s.id === id);
    if (!spec) return Promise.resolve(null);
    const category = store.categories.find((c) => c.id === spec.categoryId);
    return Promise.resolve({ ...spec, ...(category ? { category } : {}) });
  });
  vi.spyOn(classificationRepository, 'findSpecialtyConflict').mockImplementation((params) => {
    const match = store.specialties.find(
      (s) =>
        (params.excludeId ? s.id !== params.excludeId : true) &&
        ((s.categoryId === params.categoryId &&
          s.name.toLowerCase() === params.name.toLowerCase()) ||
          s.slug.toLowerCase() === params.slug.toLowerCase()),
    );
    return Promise.resolve(match ?? null);
  });
  vi.spyOn(classificationRepository, 'createSpecialty').mockImplementation(
    (data: CreateSpecialtyData) => {
      const spec: ProfessionalSpecialty = {
        id: nextUuid(),
        categoryId: data.categoryId,
        name: data.name,
        slug: data.slug,
        description: data.description ?? null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      store.specialties.push(spec);
      const category = store.categories.find((c) => c.id === spec.categoryId);
      return Promise.resolve({ ...spec, ...(category ? { category } : {}) });
    },
  );
  vi.spyOn(classificationRepository, 'updateSpecialty').mockImplementation(
    (id: string, data: UpdateSpecialtyData) => {
      const spec = store.specialties.find((s) => s.id === id);
      if (!spec) throw new Error('Specialty not found');
      if (data.categoryId !== undefined) spec.categoryId = data.categoryId;
      if (data.name !== undefined) spec.name = data.name;
      if (data.slug !== undefined) spec.slug = data.slug;
      if (data.description !== undefined) spec.description = data.description;
      if (data.isActive !== undefined) spec.isActive = data.isActive;
      spec.updatedAt = new Date();
      const category = store.categories.find((c) => c.id === spec.categoryId);
      return Promise.resolve({ ...spec, ...(category ? { category } : {}) });
    },
  );
  vi.spyOn(classificationRepository, 'countProfessionalsBySpecialty').mockImplementation(
    (specialtyId) =>
      Promise.resolve(
        store.professionalProfiles.filter((p) => p.specialtyId === specialtyId).length,
      ),
  );
  vi.spyOn(classificationRepository, 'listSpecialties').mockImplementation((opts) => {
    const onlyActive = opts?.onlyActive ?? false;
    const includeCounts = opts?.includeCounts ?? false;
    const list = store.specialties
      .filter((s) => {
        if (opts?.categoryId && s.categoryId !== opts.categoryId) return false;
        if (onlyActive) {
          const cat = store.categories.find((c) => c.id === s.categoryId);
          return s.isActive && Boolean(cat?.isActive);
        }
        return true;
      })
      .map((s) => {
        const category = store.categories.find((c) => c.id === s.categoryId);
        return {
          ...s,
          ...(category ? { category } : {}),
          ...(includeCounts
            ? {
                associatedProfessionalsCount: store.professionalProfiles.filter(
                  (p) => p.specialtyId === s.id,
                ).length,
              }
            : {}),
        };
      });
    return Promise.resolve(list);
  });

  // Wire profileRepository
  vi.spyOn(profileRepository, 'findPatientProfileByUserId').mockImplementation((userId) => {
    const prof = store.patientProfiles.find((p) => p.userId === userId);
    if (!prof) return Promise.resolve(null);
    const user = store.users.find((u) => u.id === userId);
    if (!user) return Promise.resolve(null);
    return Promise.resolve({ ...prof, user });
  });
  vi.spyOn(profileRepository, 'updatePatientProfileByUserId').mockImplementation(
    (userId: string, data: UpdatePatientProfileData) => {
      const prof = store.patientProfiles.find((p) => p.userId === userId);
      const user = store.users.find((u) => u.id === userId);
      if (!prof || !user) throw new Error('Patient profile not found');
      if (data.municipality !== undefined) prof.municipality = data.municipality;
      if (data.zone !== undefined) prof.zone = data.zone;
      prof.updatedAt = new Date();
      return Promise.resolve({ ...prof, user });
    },
  );
  const attachProfRelations = (prof: ProfessionalProfile) => {
    const user = store.users.find((u) => u.id === prof.userId);
    if (!user) return null;
    const category = prof.categoryId
      ? (store.categories.find((c) => c.id === prof.categoryId) ?? null)
      : null;
    const specialty = prof.specialtyId
      ? (store.specialties.find((s) => s.id === prof.specialtyId) ?? null)
      : null;
    const services = store.services.filter(
      (s) => s.professionalProfileId === prof.id && s.isActive,
    );
    const availabilitySlots = store.slots.filter(
      (sl) => sl.professionalProfileId === prof.id && sl.isActive,
    );
    return { ...prof, user, category, specialty, services, availabilitySlots };
  };
  vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockImplementation((userId) => {
    const prof = store.professionalProfiles.find((p) => p.userId === userId);
    if (!prof) return Promise.resolve(null);
    return Promise.resolve(attachProfRelations(prof));
  });
  vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockImplementation(
    (idOrUserId) => {
      const prof = store.professionalProfiles.find(
        (p) => p.id === idOrUserId || p.userId === idOrUserId,
      );
      if (!prof) return Promise.resolve(null);
      return Promise.resolve(attachProfRelations(prof));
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
      prof.updatedAt = new Date();
      const full = attachProfRelations(prof);
      if (!full) throw new Error('Missing user');
      return Promise.resolve(full);
    },
  );
});

function createAdminToken(): string {
  const adminUser: User = {
    id: nextUuid(),
    name: 'System Admin',
    email: 'admin@lobasy.test',
    phone: null,
    passwordHash: 'unused',
    role: 'ADMIN',
    status: 'ACTIVE',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  store.users.push(adminUser);
  return app.jwt.sign({
    sub: adminUser.id,
    email: adminUser.email,
    role: 'ADMIN',
    status: 'ACTIVE',
    tokenType: 'access',
  });
}

describe('Phase 03.1 — Integration Tests (HTTP Endpoints, RBAC, Profiles & Classifications)', () => {
  // -------------------------------------------------------------------------
  // 1. Registration + 1:1 Profile Creation & Rollback
  // -------------------------------------------------------------------------
  describe('Registration & Atomic Profile Creation', () => {
    it('creates User + PatientProfile on PATIENT registration and allows querying /patients/me', async () => {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Teresa Utente',
          email: 'teresa@lobasy.test',
          password: 'Password123',
          role: 'PATIENT',
          municipality: 'Luanda',
          zone: 'Ingombota',
        },
      });
      expect(regRes.statusCode).toBe(201);
      const { tokens } = regRes.json<{ data: { tokens: { accessToken: string } } }>().data;

      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/patients/me',
        headers: { authorization: `Bearer ${tokens.accessToken}` },
      });
      expect(meRes.statusCode).toBe(200);
      const profile = meRes.json<{
        data: { profile: { municipality: string; zone: string; user: { email: string } } };
      }>().data.profile;
      expect(profile.municipality).toBe('Luanda');
      expect(profile.zone).toBe('Ingombota');
      expect(profile.user.email).toBe('teresa@lobasy.test');
    });

    it('creates User + ProfessionalProfile (verificationStatus=NOT_SUBMITTED, publicContactEnabled=false) on PROFESSIONAL registration', async () => {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Dr. Carlos Mendes',
          email: 'carlos@lobasy.test',
          phone: '+244923555666',
          password: 'Password123',
          role: 'PROFESSIONAL',
        },
      });
      expect(regRes.statusCode).toBe(201);
      const { tokens } = regRes.json<{ data: { tokens: { accessToken: string } } }>().data;

      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${tokens.accessToken}` },
      });
      expect(meRes.statusCode).toBe(200);
      const profile = meRes.json<{
        data: {
          profile: {
            verificationStatus: string;
            isVerified: boolean;
            publicContactEnabled: boolean;
            publicPhone: string | null;
          };
        };
      }>().data.profile;

      expect(profile.verificationStatus).toBe('NOT_SUBMITTED');
      expect(profile.isVerified).toBe(false);
      expect(profile.publicContactEnabled).toBe(false);
      expect(profile.publicPhone).toBeNull();
    });

    it('rejects public registration with role ADMIN', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Admin Intruder',
          email: 'intruder@lobasy.test',
          password: 'Password123',
          role: 'ADMIN',
        },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Classifications, Compatibility & Deactivation Rules
  // -------------------------------------------------------------------------
  describe('Classifications Management & Professional Profile Updates', () => {
    it('enforces category/specialty compatibility, blocks silent deactivation with associated professionals, and preserves historical relations', async () => {
      const adminToken = createAdminToken();

      // 1. Admin creates 2 categories: Enfermagem and Fisioterapia
      const cat1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { name: 'Enfermagem', description: 'Enfermagem geral e domiciliária' },
      });
      expect(cat1Res.statusCode).toBe(201);
      const nursingCat = cat1Res.json<{ data: { category: { id: string } } }>().data.category;

      const cat2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { name: 'Fisioterapia', description: 'Reabilitação física' },
      });
      expect(cat2Res.statusCode).toBe(201);
      const physioCat = cat2Res.json<{ data: { category: { id: string } } }>().data.category;

      // 2. Admin creates 1 specialty in Enfermagem and 1 in Fisioterapia
      const spec1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/specialties',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { categoryId: nursingCat.id, name: 'Enfermagem Pediátrica' },
      });
      expect(spec1Res.statusCode).toBe(201);
      const nursingSpec = spec1Res.json<{ data: { specialty: { id: string } } }>().data.specialty;

      const spec2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/specialties',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { categoryId: physioCat.id, name: 'Fisioterapia Desportiva' },
      });
      expect(spec2Res.statusCode).toBe(201);
      const physioSpec = spec2Res.json<{ data: { specialty: { id: string } } }>().data.specialty;

      // 3. Register a Professional
      const profReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Enf. Marta Costa',
          email: 'marta@lobasy.test',
          phone: '+244923888999',
          password: 'Password123',
          role: 'PROFESSIONAL',
        },
      });
      const profToken = profReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;

      // 4. Professional tries to select Enfermagem category + Fisioterapia specialty (incompatible!)
      const incompatibleRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          categoryId: nursingCat.id,
          specialtyId: physioSpec.id,
        },
      });
      expect(incompatibleRes.statusCode).toBe(400);

      // 5. Professional updates profile with compatible category + specialty + location + experience
      const validUpdateRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          categoryId: nursingCat.id,
          specialtyId: nursingSpec.id,
          municipality: 'Luanda',
          zone: 'Alvalade',
          yearsOfExperience: 6,
          publicPhotoUrl: 'https://cdn.lobasy.test/marta.jpg',
        },
      });
      expect(validUpdateRes.statusCode).toBe(200);
      const updatedProf = validUpdateRes.json<{
        data: {
          profile: {
            id: string;
            categoryId: string;
            specialtyId: string;
            verificationStatus: string;
            isVerified: boolean;
            publicContactEnabled: boolean;
            publicPhone: string | null;
          };
        };
      }>().data.profile;

      expect(updatedProf.categoryId).toBe(nursingCat.id);
      expect(updatedProf.specialtyId).toBe(nursingSpec.id);
      // Even with a complete profile, professional is NOT verified automatically
      expect(updatedProf.verificationStatus).toBe('NOT_SUBMITTED');
      expect(updatedProf.isVerified).toBe(false);

      // 6. Admin attempts silent deactivation of Enfermagem category (has 1 associated professional) -> 409 CONFLICT
      const silentDeactivateCat = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/categories/${nursingCat.id}/deactivate`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {},
      });
      expect(silentDeactivateCat.statusCode).toBe(409);

      // 7. Admin attempts silent deactivation of Enfermagem Pediátrica specialty -> 409 CONFLICT
      const silentDeactivateSpec = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/specialties/${nursingSpec.id}/deactivate`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {},
      });
      expect(silentDeactivateSpec.statusCode).toBe(409);

      // 8. Admin deactivates specialty with explicit PRESERVE_EXISTING strategy -> 200 OK
      const explicitDeactivateSpec = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/specialties/${nursingSpec.id}/deactivate`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { strategy: 'PRESERVE_EXISTING' },
      });
      expect(explicitDeactivateSpec.statusCode).toBe(200);

      // 9. Historical relation is preserved on existing professional
      const checkHistoricalRes = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(checkHistoricalRes.statusCode).toBe(200);
      const historicalProf = checkHistoricalRes.json<{
        data: {
          profile: {
            categoryId: string;
            specialtyId: string;
            specialty: { id: string; isActive: boolean };
          };
        };
      }>().data.profile;
      expect(historicalProf.specialtyId).toBe(nursingSpec.id);
      expect(historicalProf.specialty.isActive).toBe(false);

      // 10. Deactivated specialty no longer appears in public active specialties list
      const activeSpecsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/specialties',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(activeSpecsRes.statusCode).toBe(200);
      const activeSpecs = activeSpecsRes.json<{
        data: { specialties: { id: string }[] };
      }>().data.specialties;
      expect(activeSpecs.map((s) => s.id)).not.toContain(nursingSpec.id);
      expect(activeSpecs.map((s) => s.id)).toContain(physioSpec.id);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Security: IDOR, Mass Assignment, Public Contact Consent & RBAC
  // -------------------------------------------------------------------------
  describe('Security: IDOR, Mass Assignment, Contact Consent & RBAC', () => {
    it('prevents IDOR access to another patient profile and blocks modifying profiles by ID', async () => {
      const p1 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Paciente Um',
          email: 'p1@lobasy.test',
          password: 'Password123',
          role: 'PATIENT',
        },
      });
      const p2 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Paciente Dois',
          email: 'p2@lobasy.test',
          password: 'Password123',
          role: 'PATIENT',
        },
      });

      const p1Token = p1.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;
      const p2UserId = p2.json<{ data: { user: { id: string } } }>().data.user.id;

      // Patient 1 tries to GET Patient 2's profile by ID -> 403 FORBIDDEN
      const getOtherRes = await app.inject({
        method: 'GET',
        url: `/api/v1/patients/${p2UserId}`,
        headers: { authorization: `Bearer ${p1Token}` },
      });
      expect(getOtherRes.statusCode).toBe(403);

      // Patient 1 tries to PATCH Patient 2's profile by ID -> 403 FORBIDDEN
      const patchOtherRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/patients/${p2UserId}`,
        headers: { authorization: `Bearer ${p1Token}` },
        payload: { municipality: 'Hacked' },
      });
      expect(patchOtherRes.statusCode).toBe(403);
    });

    it('blocks mass assignment of verificationStatus, role, or userId on profile update endpoints', async () => {
      const profReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Dr. Mass Assign',
          email: 'mass@lobasy.test',
          password: 'Password123',
          role: 'PROFESSIONAL',
        },
      });
      const profToken = profReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          municipality: 'Luanda',
          verificationStatus: 'APPROVED',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it('hides professional phone in public profile until publicContactEnabled is explicitly enabled', async () => {
      const adminToken = createAdminToken();
      const catRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { name: 'Enfermagem Consentimento', description: 'Enfermagem geral' },
      });
      const catId = catRes.json<{ data: { category: { id: string } } }>().data.category.id;

      const specRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/specialties',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { categoryId: catId, name: 'Enfermagem Geral Consentimento' },
      });
      const specId = specRes.json<{ data: { specialty: { id: string } } }>().data.specialty.id;

      const profReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Dra. Helena Sousa',
          email: 'helena@lobasy.test',
          phone: '+244923111999',
          password: 'Password123',
          role: 'PROFESSIONAL',
          categoryId: catId,
          specialtyId: specId,
          municipality: 'Luanda',
          zone: 'Maianga',
        },
      });
      const profBody = profReg.json<{
        data: { user: { id: string }; tokens: { accessToken: string } };
      }>().data;
      const profToken = profBody.tokens.accessToken;
      const profUserId = profBody.user.id;

      // Mark professional as APPROVED — still NOT publicly eligible until active service and weekly availability exist
      const storedProf = store.professionalProfiles.find((p) => p.userId === profUserId);
      if (storedProf) {
        storedProf.verificationStatus = 'APPROVED';
      }

      const notYetEligible = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profUserId}`,
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(notYetEligible.statusCode).toBe(404);

      if (storedProf) {
        const now = new Date();
        store.services.push({
          id: nextUuid(),
          professionalProfileId: storedProf.id,
          categoryId: catId,
          specialtyId: specId,
          name: 'Consulta Domiciliar',
          normalizedName: 'consulta domiciliar',
          description: 'Atendimento geral',
          priceAmount: 10_000,
          currency: 'AOA',
          durationMinutes: 45,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
        store.slots.push({
          id: nextUuid(),
          professionalProfileId: storedProf.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '12:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 720,
          timezone: 'Africa/Luanda',
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
      }

      // Public query before consent -> publicPhone is null and email is not present
      const pubBefore = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profUserId}`,
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(pubBefore.statusCode).toBe(200);
      const beforeProfile = pubBefore.json<{
        data: { profile: { publicName: string; publicPhone: string | null; email?: string } };
      }>().data.profile;
      expect(beforeProfile.publicName).toBe('Dra. Helena Sousa');
      expect(beforeProfile.publicPhone).toBeNull();
      expect(beforeProfile.email).toBeUndefined();

      // Enable consent
      const enableConsent = await app.inject({
        method: 'PATCH',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${profToken}` },
        payload: { publicContactEnabled: true },
      });
      expect(enableConsent.statusCode).toBe(200);

      // Public query after consent -> publicPhone is exposed
      const pubAfter = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${profUserId}`,
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(pubAfter.statusCode).toBe(200);
      const afterProfile = pubAfter.json<{
        data: { profile: { publicPhone: string | null } };
      }>().data.profile;
      expect(afterProfile.publicPhone).toBe('+244923111999');
    });

    it('enforces RBAC: PATIENT and PROFESSIONAL cannot access /api/v1/admin/* classification routes', async () => {
      const patReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Paciente RBAC',
          email: 'pat-rbac@lobasy.test',
          password: 'Password123',
          role: 'PATIENT',
        },
      });
      const profReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Profissional RBAC',
          email: 'prof-rbac@lobasy.test',
          password: 'Password123',
          role: 'PROFESSIONAL',
        },
      });

      const patToken = patReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;
      const profToken = profReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;

      // PATIENT -> Admin route -> 403
      const patAdminRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: { authorization: `Bearer ${patToken}` },
        payload: { name: 'Unauthorized Cat' },
      });
      expect(patAdminRes.statusCode).toBe(403);

      // PROFESSIONAL -> Admin route -> 403
      const profAdminRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: { authorization: `Bearer ${profToken}` },
        payload: { name: 'Unauthorized Cat' },
      });
      expect(profAdminRes.statusCode).toBe(403);

      // PATIENT -> /professionals/me -> 403
      const patOnProfMe = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me',
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(patOnProfMe.statusCode).toBe(403);

      // PROFESSIONAL -> /patients/me -> 403
      const profOnPatMe = await app.inject({
        method: 'GET',
        url: '/api/v1/patients/me',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(profOnPatMe.statusCode).toBe(403);
    });
  });
});
