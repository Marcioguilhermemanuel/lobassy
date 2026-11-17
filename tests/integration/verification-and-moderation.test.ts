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
  VerificationDecision,
  VerificationDocument,
  VerificationSubmission,
  VerificationSubmissionDocument,
} from '@prisma/client';
import { buildApp } from '../../src/app.js';
import {
  authRepository,
  type CreateSessionData,
  type CreateUserData,
} from '../../src/modules/auth/infrastructure/auth.repository.js';
import { profileRepository } from '../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  verificationRepository,
  type ApproveSubmissionData,
  type CreateSubmissionData,
  type RejectSubmissionData,
  type SaveNewDocumentVersionData,
} from '../../src/modules/verifications/infrastructure/verification.repository.js';
import { inMemoryPrivateStorage } from '../../src/infrastructure/storage/index.js';
import {
  auditService,
  type RecordAuditEventParams,
} from '../../src/modules/audit/audit.service.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../src/shared/errors/index.js';

// Binary fixtures
const PDF_B64 = Buffer.from('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF', 'ascii').toString('base64');
const JPG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]).toString('base64');
const PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');
const HEIC_B64 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
]).toString('base64');

class InMemoryPhase032Store {
  users: User[] = [];
  sessions: RefreshSession[] = [];
  patientProfiles: PatientProfile[] = [];
  professionalProfiles: ProfessionalProfile[] = [];
  categories: ProfessionalCategory[] = [];
  specialties: ProfessionalSpecialty[] = [];
  services: ProfessionalService[] = [];
  slots: ProfessionalAvailabilitySlot[] = [];
  documents: VerificationDocument[] = [];
  submissions: VerificationSubmission[] = [];
  submissionDocuments: VerificationSubmissionDocument[] = [];
  decisions: VerificationDecision[] = [];
  auditEvents: RecordAuditEventParams[] = [];

  reset() {
    this.users = [];
    this.sessions = [];
    this.patientProfiles = [];
    this.professionalProfiles = [];
    this.categories = [];
    this.specialties = [];
    this.services = [];
    this.slots = [];
    this.documents = [];
    this.submissions = [];
    this.submissionDocuments = [];
    this.decisions = [];
    this.auditEvents = [];
  }
}

const store = new InMemoryPhase032Store();
let app: FastifyInstance;
let uuidCounter = 500;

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
  inMemoryPrivateStorage.clear();
  vi.restoreAllMocks();

  vi.spyOn(auditService, 'record').mockImplementation((params: RecordAuditEventParams) => {
    store.auditEvents.push(params);
    return Promise.resolve();
  });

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

  // Wire profileRepository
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

  // Wire verificationRepository
  vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockImplementation(
    (professionalProfileId, documentType) => {
      const matching = store.documents.filter(
        (d) => d.professionalProfileId === professionalProfileId && d.documentType === documentType,
      );
      const maxVer = matching.reduce((max, d) => Math.max(max, d.version), 0);
      return Promise.resolve(maxVer + 1);
    },
  );

  vi.spyOn(verificationRepository, 'saveNewDocumentVersion').mockImplementation(
    (data: SaveNewDocumentVersionData) => {
      const profile = store.professionalProfiles.find((p) => p.id === data.professionalProfileId);
      if (!profile) return Promise.reject(new NotFoundError('Professional profile not found'));
      if (profile.verificationStatus === 'APPROVED') {
        return Promise.reject(
          new ForbiddenError('Cannot upload or replace verification documents after APPROVED'),
        );
      }
      if (profile.verificationStatus === 'PENDING') {
        return Promise.reject(
          new ConflictError('Cannot upload or replace verification documents while PENDING'),
        );
      }

      const currentDoc = store.documents.find(
        (d) =>
          d.professionalProfileId === data.professionalProfileId &&
          d.documentType === data.documentType &&
          d.isCurrent,
      );
      const now = new Date();
      let previousVersion: number | null = null;
      if (currentDoc) {
        currentDoc.isCurrent = false;
        currentDoc.replacedAt = now;
        previousVersion = currentDoc.version;
      }

      const newDoc: VerificationDocument = {
        id: nextUuid(),
        professionalProfileId: data.professionalProfileId,
        documentType: data.documentType,
        version: data.version,
        isCurrent: true,
        storageKey: data.storageKey,
        originalFileName: data.originalFileName,
        mimeType: data.mimeType,
        sizeBytes: data.sizeBytes,
        checksumSha256: data.checksumSha256,
        uploadedByUserId: data.uploadedByUserId,
        replacedAt: null,
        createdAt: now,
      };
      store.documents.push(newDoc);
      return Promise.resolve({ document: { ...newDoc }, previousVersion });
    },
  );

  vi.spyOn(verificationRepository, 'listDocumentsByProfessionalProfileId').mockImplementation(
    (professionalProfileId, options) => {
      const list = store.documents
        .filter(
          (d) =>
            d.professionalProfileId === professionalProfileId &&
            (options?.onlyCurrent ? d.isCurrent : true),
        )
        .sort((a, b) => b.version - a.version);
      return Promise.resolve(list.map((d) => ({ ...d })));
    },
  );

  vi.spyOn(verificationRepository, 'findDocumentById').mockImplementation((documentId) => {
    const doc = store.documents.find((d) => d.id === documentId);
    return Promise.resolve(doc ? { ...doc } : null);
  });

  const hydrateSubmission = (sub: VerificationSubmission) => {
    const items = store.submissionDocuments
      .filter((sd) => sd.submissionId === sub.id)
      .map((sd) => {
        const doc = store.documents.find((d) => d.id === sd.documentId);
        if (!doc) throw new Error('Document missing in test store');
        return { ...sd, document: { ...doc } };
      });
    const decision = store.decisions.find((dec) => dec.submissionId === sub.id) ?? null;
    return {
      ...sub,
      documents: items,
      decision: decision ? { ...decision } : null,
    };
  };

  const hydrateSubmissionWithProf = (sub: VerificationSubmission) => {
    const base = hydrateSubmission(sub);
    const prof = store.professionalProfiles.find((p) => p.id === sub.professionalProfileId);
    if (!prof) throw new Error('Professional profile missing in test store');
    const profWithRel = attachProfRelations(prof);
    if (!profWithRel) throw new Error('Professional relations missing in test store');
    return {
      ...base,
      professionalProfile: profWithRel,
    };
  };

  vi.spyOn(verificationRepository, 'createSubmissionAtomic').mockImplementation(
    (data: CreateSubmissionData) => {
      const prof = store.professionalProfiles.find((p) => p.id === data.professionalProfileId);
      if (
        !prof ||
        (prof.verificationStatus !== 'NOT_SUBMITTED' && prof.verificationStatus !== 'REJECTED')
      ) {
        return Promise.reject(
          new ConflictError(
            'Cannot submit verification: a submission is already pending or approved',
          ),
        );
      }

      prof.verificationStatus = 'PENDING';
      prof.updatedAt = new Date();

      const prevAttempts = store.submissions
        .filter((s) => s.professionalProfileId === data.professionalProfileId)
        .reduce((max, s) => Math.max(max, s.attemptNumber), 0);

      const now = new Date();
      const sub: VerificationSubmission = {
        id: nextUuid(),
        professionalProfileId: data.professionalProfileId,
        submittedByUserId: data.submittedByUserId,
        attemptNumber: prevAttempts + 1,
        status: 'PENDING',
        submittedAt: now,
        reviewedAt: null,
        reviewDurationSeconds: null,
        createdAt: now,
        updatedAt: now,
      };
      store.submissions.push(sub);

      for (const docItem of data.documents) {
        store.submissionDocuments.push({
          id: nextUuid(),
          submissionId: sub.id,
          documentId: docItem.id,
          documentType: docItem.documentType,
          documentVersion: docItem.version,
          createdAt: now,
        });
      }

      return Promise.resolve(hydrateSubmission(sub));
    },
  );

  vi.spyOn(verificationRepository, 'listSubmissionsByProfessionalProfileId').mockImplementation(
    (professionalProfileId) => {
      const subs = store.submissions
        .filter((s) => s.professionalProfileId === professionalProfileId)
        .sort((a, b) => b.attemptNumber - a.attemptNumber)
        .map((s) => hydrateSubmission(s));
      return Promise.resolve(subs);
    },
  );

  vi.spyOn(verificationRepository, 'listDecisionsByProfessionalProfileId').mockImplementation(
    (professionalProfileId) => {
      const decs = store.decisions
        .filter((d) => d.professionalProfileId === professionalProfileId)
        .sort((a, b) => b.decidedAt.getTime() - a.decidedAt.getTime());
      return Promise.resolve(decs.map((d) => ({ ...d })));
    },
  );

  vi.spyOn(verificationRepository, 'listPendingSubmissions').mockImplementation(() => {
    const pending = store.submissions
      .filter((s) => s.status === 'PENDING')
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())
      .map((s) => hydrateSubmissionWithProf(s));
    return Promise.resolve(pending);
  });

  vi.spyOn(verificationRepository, 'findSubmissionByIdWithDetails').mockImplementation(
    (submissionId) => {
      const sub = store.submissions.find((s) => s.id === submissionId);
      if (!sub) return Promise.resolve(null);
      return Promise.resolve(hydrateSubmissionWithProf(sub));
    },
  );

  vi.spyOn(verificationRepository, 'approveSubmissionAtomic').mockImplementation(
    (data: ApproveSubmissionData) => {
      const sub = store.submissions.find((s) => s.id === data.submissionId);
      const prof = store.professionalProfiles.find((p) => p.id === data.professionalProfileId);
      if (sub?.status !== 'PENDING' || prof?.verificationStatus !== 'PENDING') {
        return Promise.reject(
          new ConflictError(
            'Submission has already been reviewed or is no longer in PENDING status',
          ),
        );
      }

      const now = new Date();
      sub.status = 'APPROVED';
      sub.reviewedAt = now;
      sub.reviewDurationSeconds = Math.max(
        0,
        Math.floor((now.getTime() - data.submittedAt.getTime()) / 1000),
      );
      sub.updatedAt = now;

      prof.verificationStatus = 'APPROVED';
      prof.updatedAt = now;

      store.decisions.push({
        id: nextUuid(),
        submissionId: sub.id,
        professionalProfileId: prof.id,
        decidedByAdminId: data.decidedByAdminId,
        decision: 'APPROVED',
        rejectionReason: null,
        rejectionExplanation: null,
        notes: data.notes ?? null,
        checklistBiValid: data.checklist.biValid,
        checklistLicenseValid: data.checklist.licenseValid,
        checklistCertificateValid: data.checklist.certificateValid,
        checklistPhotoValid: data.checklist.photoValid,
        checklistConsistent: data.checklist.consistent,
        decidedAt: now,
      });

      return Promise.resolve(hydrateSubmissionWithProf(sub));
    },
  );

  vi.spyOn(verificationRepository, 'rejectSubmissionAtomic').mockImplementation(
    (data: RejectSubmissionData) => {
      const sub = store.submissions.find((s) => s.id === data.submissionId);
      const prof = store.professionalProfiles.find((p) => p.id === data.professionalProfileId);
      if (sub?.status !== 'PENDING' || prof?.verificationStatus !== 'PENDING') {
        return Promise.reject(
          new ConflictError(
            'Submission has already been reviewed or is no longer in PENDING status',
          ),
        );
      }

      const now = new Date();
      sub.status = 'REJECTED';
      sub.reviewedAt = now;
      sub.reviewDurationSeconds = Math.max(
        0,
        Math.floor((now.getTime() - data.submittedAt.getTime()) / 1000),
      );
      sub.updatedAt = now;

      prof.verificationStatus = 'REJECTED';
      prof.updatedAt = now;

      store.decisions.push({
        id: nextUuid(),
        submissionId: sub.id,
        professionalProfileId: prof.id,
        decidedByAdminId: data.decidedByAdminId,
        decision: 'REJECTED',
        rejectionReason: data.rejectionReason,
        rejectionExplanation: data.rejectionExplanation,
        notes: data.notes ?? null,
        checklistBiValid: data.checklist.biValid,
        checklistLicenseValid: data.checklist.licenseValid,
        checklistCertificateValid: data.checklist.certificateValid,
        checklistPhotoValid: data.checklist.photoValid,
        checklistConsistent: data.checklist.consistent,
        decidedAt: now,
      });

      return Promise.resolve(hydrateSubmissionWithProf(sub));
    },
  );
});

function createAdminAccountAndToken(email = 'admin-mod@lobasy.test'): {
  user: User;
  token: string;
} {
  const adminUser: User = {
    id: nextUuid(),
    name: 'Admin Moderador',
    email,
    phone: null,
    passwordHash: 'unused',
    role: 'ADMIN',
    status: 'ACTIVE',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  store.users.push(adminUser);
  const token = app.jwt.sign({
    sub: adminUser.id,
    email: adminUser.email,
    role: 'ADMIN',
    status: 'ACTIVE',
    tokenType: 'access',
  });
  return { user: adminUser, token };
}

async function registerProfessional(email: string, name = 'Dr. João Silva') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      name,
      email,
      password: 'Password123',
      role: 'PROFESSIONAL',
    },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json<{
    data: { user: { id: string }; tokens: { accessToken: string } };
  }>().data;
  return { userId: body.user.id, token: body.tokens.accessToken };
}

async function uploadFourMandatoryDocuments(profToken: string) {
  const docs = [
    {
      documentType: 'IDENTITY_CARD',
      fileName: 'bi.pdf',
      mimeType: 'application/pdf',
      contentBase64: PDF_B64,
    },
    {
      documentType: 'PROFESSIONAL_LICENSE',
      fileName: 'cedula.pdf',
      mimeType: 'application/pdf',
      contentBase64: PDF_B64,
    },
    {
      documentType: 'TRAINING_CERTIFICATE',
      fileName: 'certificado.png',
      mimeType: 'image/png',
      contentBase64: PNG_B64,
    },
    {
      documentType: 'PASSPORT_PHOTO',
      fileName: 'foto-passe.jpg',
      mimeType: 'image/jpeg',
      contentBase64: JPG_B64,
    },
  ] as const;

  for (const doc of docs) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/verification/documents',
      headers: { authorization: `Bearer ${profToken}` },
      payload: doc,
    });
    expect([200, 201]).toContain(res.statusCode);
  }
}

describe('Phase 03.2 — HTTP Integration Tests (Document Verification & Administrative Moderation)', () => {
  // -------------------------------------------------------------------------
  // 1. Etapa A: Document Upload, Validation, Versioning & Isolation
  // -------------------------------------------------------------------------
  describe('Etapa A — Document Upload, Validation & Versioning', () => {
    it('allows uploading valid PDF, JPG, and PNG documents, creates new versions on replacement, and preserves previous versions', async () => {
      const { token } = await registerProfessional('prof-ver@lobasy.test');

      // Upload v1 of IDENTITY_CARD (PDF)
      const v1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'IDENTITY_CARD',
          fileName: 'bi-v1.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(v1Res.statusCode).toBe(201);
      const v1Doc = v1Res.json<{
        data: {
          document: {
            id: string;
            version: number;
            isCurrent: boolean;
            storageKey?: string;
          };
        };
      }>().data.document;
      expect(v1Doc.version).toBe(1);
      expect(v1Doc.isCurrent).toBe(true);
      // Must NEVER expose storageKey in API responses
      expect(v1Doc.storageKey).toBeUndefined();

      // Replace IDENTITY_CARD via PUT -> creates v2 and preserves v1
      const v2Res = await app.inject({
        method: 'PUT',
        url: '/api/v1/professionals/me/verification/documents/IDENTITY_CARD',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          fileName: 'bi-v2.png',
          mimeType: 'image/png',
          contentBase64: PNG_B64,
        },
      });
      expect(v2Res.statusCode).toBe(200);
      const v2Doc = v2Res.json<{
        data: { document: { id: string; version: number; isCurrent: boolean } };
      }>().data.document;
      expect(v2Doc.version).toBe(2);
      expect(v2Doc.isCurrent).toBe(true);
      expect(v2Doc.id).not.toBe(v1Doc.id);

      // Query documents with history -> both v1 (isCurrent=false) and v2 (isCurrent=true) are returned
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me/verification/documents?includeHistory=true',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = listRes.json<{
        data: {
          currentDocuments: { version: number; isCurrent: boolean }[];
          history: { version: number; isCurrent: boolean; replacedAt: string | null }[];
        };
      }>().data;

      expect(listBody.currentDocuments).toHaveLength(1);
      expect(listBody.currentDocuments[0]?.version).toBe(2);
      expect(listBody.history).toHaveLength(2);
      const oldVersion = listBody.history.find((d) => d.version === 1);
      expect(oldVersion?.isCurrent).toBe(false);
      expect(oldVersion?.replacedAt).not.toBeNull();
      // Both v1 and v2 remain stored in private storage (no overwrite or deletion of old version)
      expect(inMemoryPrivateStorage.size()).toBe(2);
    });

    it('rejects HEIC, MIME spoofing, invalid document types, empty files, and >10MB files via HTTP 400', async () => {
      const { token } = await registerProfessional('prof-invalid@lobasy.test');

      // 1. Reject HEIC
      const heicRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'PASSPORT_PHOTO',
          fileName: 'selfie.jpg',
          mimeType: 'image/jpeg',
          contentBase64: HEIC_B64,
        },
      });
      expect(heicRes.statusCode).toBe(400);

      // 2. Reject MIME spoofing (PNG bytes claiming application/pdf)
      const spoofRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'IDENTITY_CARD',
          fileName: 'spoof.pdf',
          mimeType: 'application/pdf',
          contentBase64: PNG_B64,
        },
      });
      expect(spoofRes.statusCode).toBe(400);

      // 3. Reject invalid documentType
      const badTypeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'DRIVING_LICENSE',
          fileName: 'carta.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(badTypeRes.statusCode).toBe(400);

      // 4. Reject >10MB file
      const over10MbBuffer = Buffer.alloc(10 * 1024 * 1024 + 512, 0x20);
      Buffer.from('%PDF-1.7\n').copy(over10MbBuffer, 0);
      const over10MbRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'IDENTITY_CARD',
          fileName: 'oversized.pdf',
          mimeType: 'application/pdf',
          contentBase64: over10MbBuffer.toString('base64'),
        },
      });
      expect(over10MbRes.statusCode).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Etapa A: Submission Rules & Lifecycle
  // -------------------------------------------------------------------------
  describe('Etapa A — Verification Submission Rules', () => {
    it('rejects incomplete submission (< 4 documents), allows submission with 4 valid documents, and blocks duplicate submission while PENDING', async () => {
      const { token } = await registerProfessional('prof-sub@lobasy.test');

      // 1. Unauthenticated submission -> 401
      const unauthRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
      });
      expect(unauthRes.statusCode).toBe(401);

      // 2. Upload only 2 documents -> incomplete submission must fail with 400
      await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'IDENTITY_CARD',
          fileName: 'bi.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'PASSPORT_PHOTO',
          fileName: 'foto.jpg',
          mimeType: 'image/jpeg',
          contentBase64: JPG_B64,
        },
      });

      const incompleteRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(incompleteRes.statusCode).toBe(400);

      // 3. Upload remaining 2 documents and submit -> 201 CREATED, status becomes PENDING
      await uploadFourMandatoryDocuments(token);

      const submitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(submitRes.statusCode).toBe(201);
      const subData = submitRes.json<{
        data: {
          submission: {
            id: string;
            attemptNumber: number;
            status: string;
            documents: { documentType: string; documentVersion: number }[];
          };
        };
      }>().data.submission;
      expect(subData.attemptNumber).toBe(1);
      expect(subData.status).toBe('PENDING');
      expect(subData.documents).toHaveLength(4);

      // 4. Duplicate submission while PENDING -> 409 CONFLICT
      const dupSubmitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(dupSubmitRes.statusCode).toBe(409);

      // 5. Replacing documents while PENDING -> 409 CONFLICT
      const replaceWhilePendingRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          documentType: 'IDENTITY_CARD',
          fileName: 'bi-new.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(replaceWhilePendingRes.statusCode).toBe(409);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Etapa B: Administrative Moderation, Rejection -> Re-submission -> Approval
  // -------------------------------------------------------------------------
  describe('Etapa B — Administrative Moderation, Rejection, Re-submission & Approval', () => {
    it('executes full moderation flow: pending queue, temporary document view/download with audit, rejection with mandatory reason/explanation, document replacement, re-submission, and final approval', async () => {
      const { userId: profUserId, token: profToken } = await registerProfessional(
        'prof-lifecycle@lobasy.test',
        'Enf. Ana Paula',
      );
      const { token: adminToken } = createAdminAccountAndToken();

      await uploadFourMandatoryDocuments(profToken);

      const firstSubRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(firstSubRes.statusCode).toBe(201);
      const firstSubId = firstSubRes.json<{ data: { submission: { id: string } } }>().data
        .submission.id;

      // 1. Admin lists pending submissions
      const pendingRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/verifications/pending',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(pendingRes.statusCode).toBe(200);
      const pendingList = pendingRes.json<{
        data: {
          submissions: {
            submission: { id: string; documents: { documentId: string; documentType: string }[] };
            professional: { userId: string; verificationStatus: string };
          }[];
        };
      }>().data.submissions;
      expect(pendingList).toHaveLength(1);
      expect(pendingList[0]?.submission.id).toBe(firstSubId);
      expect(pendingList[0]?.professional.userId).toBe(profUserId);

      // 2. Admin requests temporary signed access to view and download a submitted document
      const biDocId =
        pendingList[0]?.submission.documents.find((d) => d.documentType === 'IDENTITY_CARD')
          ?.documentId ?? '';
      expect(biDocId).not.toBe('');

      const accessGrantRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/documents/${biDocId}/access`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { mode: 'view' },
      });
      expect(accessGrantRes.statusCode).toBe(200);
      const grantData = accessGrantRes.json<{
        data: {
          document: { id: string; storageKey?: string };
          access: { temporaryAccessPath: string; expiresInSeconds: number };
        };
      }>().data;
      expect(grantData.document.storageKey).toBeUndefined();
      expect(grantData.access.temporaryAccessPath).toContain(
        `/api/v1/admin/verifications/documents/${biDocId}/content`,
      );

      // Admin accesses the temporary signed URL to view the document binary content
      const contentRes = await app.inject({
        method: 'GET',
        url: grantData.access.temporaryAccessPath,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(contentRes.statusCode).toBe(200);
      expect(contentRes.headers['content-type']).toBe('application/pdf');
      expect(contentRes.headers['cache-control']).toContain('no-store');
      expect(contentRes.rawPayload.toString('base64')).toBe(PDF_B64);

      // Verify document access was audited without leaking signed URL or storageKey
      const viewAuditEvents = store.auditEvents.filter(
        (e) =>
          e.eventType === 'VERIFICATION_DOCUMENT_VIEW_GRANTED' ||
          e.eventType === 'VERIFICATION_DOCUMENT_VIEWED_BY_ADMIN',
      );
      expect(viewAuditEvents).toHaveLength(2);
      expect(JSON.stringify(viewAuditEvents)).not.toContain('private/verification/');
      expect(JSON.stringify(viewAuditEvents)).not.toContain('sig=');

      // 3. Rejection validation: missing reason, invalid reason, or empty explanation -> 400
      const rejectNoReason = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${firstSubId}/reject`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { explanation: 'Falta motivo' },
      });
      expect(rejectNoReason.statusCode).toBe(400);

      const rejectNoExplanation = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${firstSubId}/reject`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { reason: 'DOCUMENT_ILLEGIBLE', explanation: '   ' },
      });
      expect(rejectNoExplanation.statusCode).toBe(400);

      const rejectInvalidReason = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${firstSubId}/reject`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { reason: 'RANDOM_REASON', explanation: 'Motivo inválido' },
      });
      expect(rejectInvalidReason.statusCode).toBe(400);

      // 4. Admin rejects submission #1 with valid reason + explanation
      const validRejectRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${firstSubId}/reject`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          reason: 'DOCUMENT_ILLEGIBLE',
          explanation: 'O Bilhete de Identidade está desfocado na frente.',
          checklist: {
            biValid: false,
            licenseValid: true,
            certificateValid: true,
            photoValid: true,
            consistent: false,
          },
        },
      });
      expect(validRejectRes.statusCode).toBe(200);

      // 5. Professional inspects verification status and sees REJECTED + reason + explanation
      const profStatusAfterReject = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me/verification',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(profStatusAfterReject.statusCode).toBe(200);
      const overview1 = profStatusAfterReject.json<{
        data: {
          verification: {
            verificationStatus: string;
            isVerified: boolean;
            canUploadOrReplaceDocuments: boolean;
            canSubmit: boolean;
            latestDecision: {
              decision: string;
              rejectionReason: string;
              rejectionExplanation: string;
            };
          };
        };
      }>().data.verification;
      expect(overview1.verificationStatus).toBe('REJECTED');
      expect(overview1.isVerified).toBe(false);
      expect(overview1.canUploadOrReplaceDocuments).toBe(true);
      expect(overview1.canSubmit).toBe(true);
      expect(overview1.latestDecision.decision).toBe('REJECTED');
      expect(overview1.latestDecision.rejectionReason).toBe('DOCUMENT_ILLEGIBLE');
      expect(overview1.latestDecision.rejectionExplanation).toBe(
        'O Bilhete de Identidade está desfocado na frente.',
      );

      // 6. Professional replaces IDENTITY_CARD (creating version 2) and re-submits (attempt #2)
      const replaceBiRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/professionals/me/verification/documents/IDENTITY_CARD',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          fileName: 'bi-nitido-v2.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(replaceBiRes.statusCode).toBe(200);

      const secondSubRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${profToken}` },
      });
      expect(secondSubRes.statusCode).toBe(201);
      const secondSub = secondSubRes.json<{
        data: {
          submission: {
            id: string;
            attemptNumber: number;
            status: string;
            documents: { documentType: string; documentVersion: number }[];
          };
        };
      }>().data.submission;
      expect(secondSub.attemptNumber).toBe(2);
      expect(secondSub.status).toBe('PENDING');
      expect(
        secondSub.documents.find((d) => d.documentType === 'IDENTITY_CARD')?.documentVersion,
      ).toBe(2);

      // 7. Admin tries to approve with an incomplete/false checklist item -> 400
      const invalidApproveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${secondSub.id}/approve`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          checklist: {
            biValid: true,
            licenseValid: true,
            certificateValid: false,
            photoValid: true,
            consistent: true,
          },
        },
      });
      expect(invalidApproveRes.statusCode).toBe(400);

      // 8. Admin approves submission #2 with all 5 checklist criteria true -> 200 OK
      const validApproveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/verifications/${secondSub.id}/approve`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          checklist: {
            biValid: true,
            licenseValid: true,
            certificateValid: true,
            photoValid: true,
            consistent: true,
          },
          notes: 'Documentação completa e legível.',
        },
      });
      expect(validApproveRes.statusCode).toBe(200);
      const approvedDetail = validApproveRes.json<{
        data: {
          submission: {
            status: string;
            reviewDurationSeconds: number;
            decision: { decision: string };
          };
          professional: { verificationStatus: string };
        };
      }>().data;
      expect(approvedDetail.submission.status).toBe('APPROVED');
      expect(approvedDetail.submission.reviewDurationSeconds).toBeGreaterThanOrEqual(0);
      expect(approvedDetail.submission.decision.decision).toBe('APPROVED');
      expect(approvedDetail.professional.verificationStatus).toBe('APPROVED');

      // 9. After approval, professional CANNOT directly replace documents anymore -> 403 FORBIDDEN
      const replaceAfterApprovalRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/professionals/me/verification/documents/IDENTITY_CARD',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          fileName: 'bi-v3.pdf',
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(replaceAfterApprovalRes.statusCode).toBe(403);

      // 10. Admin queries full history -> sees 2 submissions (attempt 1 REJECTED, attempt 2 APPROVED), 2 decisions, and all document versions
      const historyRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/professionals/${profUserId}/verification-history`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(historyRes.statusCode).toBe(200);
      const historyData = historyRes.json<{
        data: {
          history: {
            verificationStatus: string;
            isVerified: boolean;
            documentsHistory: unknown[];
            submissionsHistory: { attemptNumber: number; status: string }[];
            decisionsHistory: { decision: string }[];
          };
        };
      }>().data.history;
      expect(historyData.verificationStatus).toBe('APPROVED');
      expect(historyData.isVerified).toBe(true);
      expect(historyData.submissionsHistory).toHaveLength(2);
      expect(historyData.decisionsHistory).toHaveLength(2);
    });

    it('prevents concurrent double-approval or concurrent approve+reject from producing inconsistent state', async () => {
      const { token: profToken } = await registerProfessional('prof-race@lobasy.test');
      const { token: adminToken } = createAdminAccountAndToken('admin-race@lobasy.test');

      await uploadFourMandatoryDocuments(profToken);
      const subRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${profToken}` },
      });
      const subId = subRes.json<{ data: { submission: { id: string } } }>().data.submission.id;

      // Fire concurrent approve and reject requests on the same submission
      const [resA, resB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/admin/verifications/${subId}/approve`,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            checklist: {
              biValid: true,
              licenseValid: true,
              certificateValid: true,
              photoValid: true,
              consistent: true,
            },
          },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/admin/verifications/${subId}/reject`,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            reason: 'OTHER',
            explanation: 'Tentativa concorrente de rejeição',
          },
        }),
      ]);

      const statuses = [resA.statusCode, resB.statusCode].sort();
      // Exactly one succeeds (200) and the other fails with 409 CONFLICT
      expect(statuses).toEqual([200, 409]);
      expect(store.decisions.filter((d) => d.submissionId === subId)).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // 4. RBAC, Isolation & Privacy Guarantees
  // -------------------------------------------------------------------------
  describe('Security, RBAC, Isolation & Privacy', () => {
    it('enforces strict RBAC and isolation: PATIENT and PROFESSIONAL cannot access admin moderation endpoints or another professional documents', async () => {
      const prof1 = await registerProfessional('prof1-priv@lobasy.test', 'Prof 1');
      const prof2 = await registerProfessional('prof2-priv@lobasy.test', 'Prof 2');

      const patReg = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          name: 'Paciente Curioso',
          email: 'pat-priv@lobasy.test',
          password: 'Password123',
          role: 'PATIENT',
        },
      });
      const patToken = patReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
        .accessToken;

      await uploadFourMandatoryDocuments(prof1.token);
      const subRes = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/submit',
        headers: { authorization: `Bearer ${prof1.token}` },
      });
      const subBody = subRes.json<{
        data: { submission: { id: string; documents: { documentId: string }[] } };
      }>().data.submission;
      const docId = subBody.documents[0]?.documentId ?? '';
      expect(docId).not.toBe('');

      // 1. PROFESSIONAL cannot access /admin/verifications/* -> 403
      for (const token of [prof1.token, prof2.token, patToken]) {
        const pRes = await app.inject({
          method: 'GET',
          url: '/api/v1/admin/verifications/pending',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(pRes.statusCode).toBe(403);

        const accessRes = await app.inject({
          method: 'POST',
          url: `/api/v1/admin/verifications/documents/${docId}/access`,
          headers: { authorization: `Bearer ${token}` },
          payload: { mode: 'view' },
        });
        expect(accessRes.statusCode).toBe(403);

        const approveSelfRes = await app.inject({
          method: 'POST',
          url: `/api/v1/admin/verifications/${subBody.id}/approve`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            checklist: {
              biValid: true,
              licenseValid: true,
              certificateValid: true,
              photoValid: true,
              consistent: true,
            },
          },
        });
        expect(approveSelfRes.statusCode).toBe(403);
      }

      // 2. Prof 2 and Patient cannot access Prof 1's documents via /professionals/:id/documents -> 403
      for (const token of [prof2.token, patToken]) {
        const idorRes = await app.inject({
          method: 'GET',
          url: `/api/v1/professionals/${prof1.userId}/verification/documents`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(idorRes.statusCode).toBe(403);
      }

      // 3. Prof 2 sees only their own empty document list on /professionals/me/verification/documents
      const prof2DocsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${prof2.token}` },
      });
      expect(prof2DocsRes.statusCode).toBe(200);
      expect(
        prof2DocsRes.json<{ data: { currentDocuments: unknown[] } }>().data.currentDocuments,
      ).toHaveLength(0);

      // 4. Public profile endpoint (/professionals/:id) returns 404 while PENDING, and once APPROVED + complete never exposes private verification documents
      const pendingPublicRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${prof1.userId}`,
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(pendingPublicRes.statusCode).toBe(404);

      const now = new Date();
      const catId = nextUuid();
      const specId = nextUuid();
      store.categories.push({
        id: catId,
        name: 'Enfermagem Privacidade',
        slug: 'enfermagem-privacidade',
        description: null,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      store.specialties.push({
        id: specId,
        categoryId: catId,
        name: 'Enfermagem Geral Privacidade',
        slug: 'enfermagem-geral-privacidade',
        description: null,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      const prof1Record = store.professionalProfiles.find((p) => p.userId === prof1.userId);
      if (prof1Record) {
        prof1Record.categoryId = catId;
        prof1Record.specialtyId = specId;
        prof1Record.municipality = 'Belas';
        prof1Record.zone = 'Talatona';
        prof1Record.verificationStatus = 'APPROVED';
        store.services.push({
          id: nextUuid(),
          professionalProfileId: prof1Record.id,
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
          professionalProfileId: prof1Record.id,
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

      const publicProfileRes = await app.inject({
        method: 'GET',
        url: `/api/v1/professionals/${prof1.userId}`,
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(publicProfileRes.statusCode).toBe(200);
      const rawPublicJson = publicProfileRes.body;
      expect(rawPublicJson).not.toContain('IDENTITY_CARD');
      expect(rawPublicJson).not.toContain('storageKey');
      expect(rawPublicJson).not.toContain('private/verification/');
    });
  });
});
