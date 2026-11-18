import { describe, it, expect, beforeEach, vi } from 'vitest';
import type {
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalSpecialty,
  User,
} from '@prisma/client';
import {
  classificationUseCases,
  validateCategoryAndSpecialtyPair,
} from '../../../src/modules/classifications/application/classification.use-cases.js';
import { classificationRepository } from '../../../src/modules/classifications/infrastructure/classification.repository.js';
import { profileUseCases } from '../../../src/modules/profiles/application/profile.use-cases.js';
import { profileRepository } from '../../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  UpdatePatientProfileSchema,
  UpdateProfessionalProfileSchema,
} from '../../../src/modules/profiles/presentation/profile.schemas.js';
import {
  CreateCategorySchema,
  CreateSpecialtySchema,
} from '../../../src/modules/classifications/presentation/classification.schemas.js';
import { auditService } from '../../../src/modules/audit/audit.service.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../src/shared/errors/index.js';

const CAT_NURSING_ID = '11111111-1111-4111-8111-111111111111';
const CAT_PHYSIO_ID = '22222222-2222-4222-8222-222222222222';
const SPEC_ICU_ID = '33333333-3333-4333-8333-333333333333';
const SPEC_ORTHO_ID = '44444444-4444-4444-8444-444444444444';
const PATIENT_USER_ID = '55555555-5555-4555-8555-555555555555';
const PROF_USER_ID = '66666666-6666-4666-8666-666666666666';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: PROF_USER_ID,
    name: 'Dr. Ana Silva',
    email: 'ana@lobasy.test',
    phone: '+244923000111',
    passwordHash: '$argon2id$v=19$m=4096,t=1,p=1$hash',
    role: 'PROFESSIONAL',
    status: 'ACTIVE',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeCategory(overrides: Partial<ProfessionalCategory> = {}): ProfessionalCategory {
  return {
    id: CAT_NURSING_ID,
    name: 'Enfermagem',
    slug: 'enfermagem',
    description: 'Cuidados gerais e especializados de enfermagem',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeSpecialty(overrides: Partial<ProfessionalSpecialty> = {}): ProfessionalSpecialty {
  return {
    id: SPEC_ICU_ID,
    categoryId: CAT_NURSING_ID,
    name: 'Cuidados Intensivos',
    slug: 'enfermagem-cuidados-intensivos',
    description: 'Cuidados intensivos domiciliários',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('Phase 03.1 — Unit Tests: Classifications & Profiles', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(auditService, 'record').mockResolvedValue(undefined);
  });

  // -------------------------------------------------------------------------
  // 1. Zod Schemas & Mass-Assignment Protection
  // -------------------------------------------------------------------------
  describe('Strict Zod Schemas (Mass Assignment Prevention)', () => {
    it('rejects unknown fields (role, userId, verificationStatus) on patient profile update', () => {
      const result = UpdatePatientProfileSchema.safeParse({
        municipality: 'Luanda',
        userId: 'other-user-id',
        role: 'ADMIN',
      });
      expect(result.success).toBe(false);
    });

    it('rejects unknown fields (verificationStatus, isVerified, userId, role) on professional profile update', () => {
      const result = UpdateProfessionalProfileSchema.safeParse({
        municipality: 'Luanda',
        verificationStatus: 'APPROVED',
      });
      expect(result.success).toBe(false);
    });

    it('validates allowed fields on CreateCategorySchema and CreateSpecialtySchema', () => {
      expect(
        CreateCategorySchema.safeParse({
          name: 'Fisioterapia',
          description: 'Reabilitação motora',
        }).success,
      ).toBe(true);

      expect(
        CreateSpecialtySchema.safeParse({
          categoryId: CAT_PHYSIO_ID,
          name: 'Fisioterapia Ortopédica',
        }).success,
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Classification Use Cases
  // -------------------------------------------------------------------------
  describe('ClassificationUseCases', () => {
    it('creates a category with auto-generated normalized slug', async () => {
      vi.spyOn(classificationRepository, 'findCategoryByNameOrSlug').mockResolvedValue(null);
      const createSpy = vi
        .spyOn(classificationRepository, 'createCategory')
        .mockImplementation((data) =>
          Promise.resolve(makeCategory({ name: data.name, slug: data.slug })),
        );

      const category = await classificationUseCases.createCategory({
        name: 'Médico ao Domicílio',
        actorId: 'admin-1',
        actorType: 'ADMIN',
      });

      expect(createSpy).toHaveBeenCalledWith({
        name: 'Médico ao Domicílio',
        slug: 'medico-ao-domicilio',
        description: undefined,
      });
      expect(category.slug).toBe('medico-ao-domicilio');
    });

    it('rejects compatible specialty check when specialty belongs to a different category', async () => {
      const nursingCategory = makeCategory({ id: CAT_NURSING_ID });
      const orthoSpecialty = makeSpecialty({
        id: SPEC_ORTHO_ID,
        categoryId: CAT_PHYSIO_ID, // belongs to Physio, not Nursing!
        name: 'Ortopedia',
      });

      vi.spyOn(classificationRepository, 'findCategoryById').mockResolvedValue(nursingCategory);
      vi.spyOn(classificationRepository, 'findSpecialtyById').mockResolvedValue({
        ...orthoSpecialty,
        category: makeCategory({ id: CAT_PHYSIO_ID, name: 'Fisioterapia', slug: 'fisioterapia' }),
      });

      await expect(validateCategoryAndSpecialtyPair(CAT_NURSING_ID, SPEC_ORTHO_ID)).rejects.toThrow(
        ValidationError,
      );
    });

    it('blocks silent deactivation of a category that has associated professionals', async () => {
      vi.spyOn(classificationRepository, 'findCategoryById').mockResolvedValue(makeCategory());
      vi.spyOn(classificationRepository, 'countProfessionalsByCategory').mockResolvedValue(3);

      await expect(
        classificationUseCases.deactivateCategory({
          id: CAT_NURSING_ID,
          actorId: 'admin-1',
          actorType: 'ADMIN',
        }),
      ).rejects.toThrow(ConflictError);
    });

    it('allows deactivation of a category with associated professionals when explicit PRESERVE_EXISTING strategy is provided', async () => {
      vi.spyOn(classificationRepository, 'findCategoryById').mockResolvedValue(makeCategory());
      vi.spyOn(classificationRepository, 'countProfessionalsByCategory').mockResolvedValue(2);
      vi.spyOn(classificationRepository, 'updateCategory').mockResolvedValue(
        makeCategory({ isActive: false }),
      );

      const result = await classificationUseCases.deactivateCategory({
        id: CAT_NURSING_ID,
        strategy: 'PRESERVE_EXISTING',
        actorId: 'admin-1',
        actorType: 'ADMIN',
      });

      expect(result.category.isActive).toBe(false);
      expect(result.associatedProfessionalsCount).toBe(2);
      expect(result.preservedExistingAssociations).toBe(true);
    });

    it('blocks silent deactivation of a specialty that has associated professionals', async () => {
      vi.spyOn(classificationRepository, 'findSpecialtyById').mockResolvedValue({
        ...makeSpecialty(),
        category: makeCategory(),
      });
      vi.spyOn(classificationRepository, 'countProfessionalsBySpecialty').mockResolvedValue(1);

      await expect(
        classificationUseCases.deactivateSpecialty({
          id: SPEC_ICU_ID,
          actorId: 'admin-1',
          actorType: 'ADMIN',
        }),
      ).rejects.toThrow(ConflictError);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Profile Use Cases & Public Contact Consent Rules
  // -------------------------------------------------------------------------
  describe('ProfileUseCases', () => {
    it('returns patient profile and updates optional municipality and zone', async () => {
      const patientUser = makeUser({
        id: PATIENT_USER_ID,
        name: 'João Paciente',
        email: 'joao@lobasy.test',
        role: 'PATIENT',
      });
      const initialProfile: PatientProfile & { user: User } = {
        id: 'pat-prof-1',
        userId: PATIENT_USER_ID,
        municipality: null,
        zone: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        user: patientUser,
      };

      vi.spyOn(profileRepository, 'findPatientProfileByUserId').mockResolvedValue(initialProfile);
      vi.spyOn(profileRepository, 'updatePatientProfileByUserId').mockResolvedValue({
        ...initialProfile,
        municipality: 'Talatona',
        zone: 'Benfica',
      });

      const updated = await profileUseCases.updateMyPatientProfile({
        userId: PATIENT_USER_ID,
        municipality: 'Talatona',
        zone: 'Benfica',
      });

      expect(updated.municipality).toBe('Talatona');
      expect(updated.zone).toBe('Benfica');
      expect(updated.user.id).toBe(PATIENT_USER_ID);
    });

    it('enforces publicContactEnabled consent and keeps verificationStatus as NOT_SUBMITTED on professional profile', async () => {
      const profUser = makeUser({
        id: PROF_USER_ID,
        name: 'Dr. Ana Silva',
        phone: '+244923000111',
        role: 'PROFESSIONAL',
      });
      const cat = makeCategory();
      const spec = makeSpecialty();

      const baseProfProfile: ProfessionalProfile & {
        user: User;
        category: ProfessionalCategory | null;
        specialty: ProfessionalSpecialty | null;
        services?: ProfessionalService[];
        availabilitySlots?: ProfessionalAvailabilitySlot[];
      } = {
        id: 'prof-1',
        userId: PROF_USER_ID,
        categoryId: CAT_NURSING_ID,
        specialtyId: SPEC_ICU_ID,
        municipality: 'Luanda',
        zone: 'Maianga',
        yearsOfExperience: 8,
        publicPhotoUrl: 'https://cdn.lobasy.test/photos/ana.jpg',
        publicContactEnabled: false,
        isActive: true,
        isAdminDeactivated: false,
        verificationStatus: 'NOT_SUBMITTED',
        createdAt: new Date(),
        updatedAt: new Date(),
        user: profUser,
        category: cat,
        specialty: spec,
        services: [],
        availabilitySlots: [],
      };

      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValueOnce(
        baseProfProfile,
      );

      // 1. Own view keeps verificationStatus as NOT_SUBMITTED and hides publicPhone when publicContactEnabled is false
      const ownView = await profileUseCases.getMyProfessionalProfile(PROF_USER_ID);
      expect(ownView.publicName).toBe('Dr. Ana Silva');
      expect(ownView.publicPhone).toBeNull();
      expect(ownView.verificationStatus).toBe('NOT_SUBMITTED');
      expect(ownView.isVerified).toBe(false);
      expect(ownView.isProfileComplete).toBe(true);
      expect(ownView.isPubliclyEligible).toBe(false);

      // 2. Public lookup of an unverified (NOT_SUBMITTED) professional is rejected with NotFoundError
      vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockResolvedValueOnce(
        baseProfProfile,
      );
      await expect(profileUseCases.getPublicProfessionalProfile(PROF_USER_ID)).rejects.toThrow(
        NotFoundError,
      );

      // 2b. Even when APPROVED and complete, missing active service or missing active availability makes professional NOT publicly eligible
      const approvedWithoutOffering = {
        ...baseProfProfile,
        verificationStatus: 'APPROVED' as const,
        services: [],
        availabilitySlots: [],
      };
      vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockResolvedValueOnce(
        approvedWithoutOffering,
      );
      await expect(profileUseCases.getPublicProfessionalProfile(PROF_USER_ID)).rejects.toThrow(
        NotFoundError,
      );

      // 3. Once APPROVED, complete, and configured with valid active service + availability, public view hides publicPhone when publicContactEnabled is false
      const activeService: ProfessionalService = {
        id: 'svc-unit-1',
        professionalProfileId: 'prof-1',
        categoryId: CAT_NURSING_ID,
        specialtyId: SPEC_ICU_ID,
        name: 'Cuidados Intensivos Domiciliários',
        normalizedName: 'cuidados intensivos domiciliários',
        description: 'Assistência especializada',
        priceAmount: 18_000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const activeSlot: ProfessionalAvailabilitySlot = {
        id: 'slot-unit-1',
        professionalProfileId: 'prof-1',
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
        timezone: 'Africa/Luanda',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const approvedProfile = {
        ...baseProfProfile,
        verificationStatus: 'APPROVED' as const,
        services: [activeService],
        availabilitySlots: [activeSlot],
      };
      vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockResolvedValueOnce(
        approvedProfile,
      );
      const publicViewHidden = await profileUseCases.getPublicProfessionalProfile(PROF_USER_ID);
      expect(publicViewHidden.publicName).toBe('Dr. Ana Silva');
      expect(publicViewHidden.publicPhone).toBeNull();
      expect(publicViewHidden.isVerified).toBe(true);
      expect(publicViewHidden.isPubliclyEligible).toBe(true);

      // 4. When publicContactEnabled is true on an eligible professional, publicPhone exposes User.phone
      vi.spyOn(profileRepository, 'findProfessionalProfileByIdOrUserId').mockResolvedValueOnce({
        ...approvedProfile,
        publicContactEnabled: true,
      });

      const publicViewVisible = await profileUseCases.getPublicProfessionalProfile(PROF_USER_ID);
      expect(publicViewVisible.publicPhone).toBe('+244923000111');
      expect(publicViewVisible.isVerified).toBe(true);
    });

    it('blocks classification changes when incompatible active services exist, allows metadata-only updates, and allows change once services are deactivated', async () => {
      const profUser = makeUser({ id: PROF_USER_ID });
      const nursingCat = makeCategory({ id: CAT_NURSING_ID });
      const nursingSpec = makeSpecialty({ id: SPEC_ICU_ID, categoryId: CAT_NURSING_ID });
      const physioCat = makeCategory({
        id: CAT_PHYSIO_ID,
        name: 'Fisioterapia',
        slug: 'fisioterapia',
      });
      const orthoSpec = makeSpecialty({
        id: SPEC_ORTHO_ID,
        categoryId: CAT_PHYSIO_ID,
        name: 'Ortopedia',
        slug: 'fisioterapia-ortopedia',
      });

      const activeOldService: ProfessionalService = {
        id: '77777777-7777-4777-8777-777777777701',
        professionalProfileId: 'prof-1',
        categoryId: CAT_NURSING_ID,
        specialtyId: SPEC_ICU_ID,
        name: 'Aspiração Brônquica',
        normalizedName: 'aspiração brônquica',
        description: null,
        priceAmount: 12_000,
        currency: 'AOA',
        durationMinutes: 45,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const existingProfile = {
        id: 'prof-1',
        userId: PROF_USER_ID,
        categoryId: CAT_NURSING_ID,
        specialtyId: SPEC_ICU_ID,
        municipality: 'Luanda',
        zone: 'Maianga',
        yearsOfExperience: 5,
        publicPhotoUrl: null,
        publicContactEnabled: false,
        isActive: true,
        isAdminDeactivated: false,
        verificationStatus: 'APPROVED' as const,
        createdAt: new Date(),
        updatedAt: new Date(),
        user: profUser,
        category: nursingCat,
        specialty: nursingSpec,
        services: [activeOldService],
        availabilitySlots: [],
      };

      vi.spyOn(classificationRepository, 'findCategoryById').mockImplementation((id) =>
        Promise.resolve(
          id === CAT_NURSING_ID ? nursingCat : id === CAT_PHYSIO_ID ? physioCat : null,
        ),
      );
      vi.spyOn(classificationRepository, 'findSpecialtyById').mockImplementation((id) =>
        Promise.resolve(
          id === SPEC_ICU_ID
            ? { ...nursingSpec, category: nursingCat }
            : id === SPEC_ORTHO_ID
              ? { ...orthoSpec, category: physioCat }
              : null,
        ),
      );

      // 1. Metadata-only update (even when sending the exact same classification) MUST NOT be blocked by active services
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValueOnce(
        existingProfile,
      );
      const updateSpy = vi
        .spyOn(profileRepository, 'updateProfessionalProfileByUserId')
        .mockResolvedValueOnce({
          ...existingProfile,
          municipality: 'Belas',
        });

      const metaUpdated = await profileUseCases.updateMyProfessionalProfile({
        userId: PROF_USER_ID,
        categoryId: CAT_NURSING_ID,
        specialtyId: SPEC_ICU_ID,
        municipality: 'Belas',
      });
      expect(metaUpdated.municipality).toBe('Belas');
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // 2. Attempting to switch to Fisioterapia while active Enfermagem service exists -> 409 Conflict with details
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValueOnce(
        existingProfile,
      );
      let caughtError: unknown;
      try {
        await profileUseCases.updateMyProfessionalProfile({
          userId: PROF_USER_ID,
          categoryId: CAT_PHYSIO_ID,
          specialtyId: SPEC_ORTHO_ID,
        });
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeInstanceOf(ConflictError);
      expect((caughtError as ConflictError).code).toBe(
        'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
      );
      expect(
        (caughtError as ConflictError).details.some(
          (d) => d.field === `services.${activeOldService.id}`,
        ),
      ).toBe(true);
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // 3. Once the old service is deactivated (isActive = false), changing classification succeeds while preserving historical service
      const profileWithOnlyInactiveServices = {
        ...existingProfile,
        services: [{ ...activeOldService, isActive: false }],
      };
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValueOnce(
        profileWithOnlyInactiveServices,
      );
      vi.spyOn(profileRepository, 'updateProfessionalProfileByUserId').mockResolvedValueOnce({
        ...profileWithOnlyInactiveServices,
        categoryId: CAT_PHYSIO_ID,
        specialtyId: SPEC_ORTHO_ID,
        category: physioCat,
        specialty: orthoSpec,
      });

      const switched = await profileUseCases.updateMyProfessionalProfile({
        userId: PROF_USER_ID,
        categoryId: CAT_PHYSIO_ID,
        specialtyId: SPEC_ORTHO_ID,
      });
      expect(switched.categoryId).toBe(CAT_PHYSIO_ID);
      expect(switched.specialtyId).toBe(SPEC_ORTHO_ID);
    });

    it('throws NotFoundError when profile does not exist', async () => {
      vi.spyOn(profileRepository, 'findPatientProfileByUserId').mockResolvedValue(null);
      await expect(profileUseCases.getMyPatientProfile('non-existent')).rejects.toThrow(
        NotFoundError,
      );
    });
  });
});
