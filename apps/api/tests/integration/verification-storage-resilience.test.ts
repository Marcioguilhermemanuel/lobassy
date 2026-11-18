import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import type { ProfessionalProfile, User, VerificationDocument } from '@prisma/client';
import { buildApp } from '../../src/app.js';
import {
  inMemoryPrivateStorage,
  StorageProviderError,
} from '../../src/infrastructure/storage/index.js';
import { authRepository } from '../../src/modules/auth/infrastructure/auth.repository.js';
import { profileRepository } from '../../src/modules/profiles/infrastructure/profile.repository.js';
import { verificationRepository } from '../../src/modules/verifications/infrastructure/verification.repository.js';
import { auditService } from '../../src/modules/audit/audit.service.js';

const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF', 'ascii');
const PDF_B64 = PDF_BYTES.toString('base64');

describe('GAP-P0-02 — HTTP Integration: Storage Failure Mapping, Compensation & SHA-256 Integrity', () => {
  let app: FastifyInstance;
  let seq = 0;

  const profUserId = '10000000-0000-4000-8000-000000000001';
  const profProfileId = '20000000-0000-4000-8000-000000000001';
  const adminUserId = '30000000-0000-4000-8000-000000000001';

  let profProfile: ProfessionalProfile;
  let docsStore: VerificationDocument[];
  let auditEvents: { eventType: string; entityId?: string | null | undefined }[];
  let profToken: string;
  let adminToken: string;

  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    inMemoryPrivateStorage.clear();
    seq = 0;
    docsStore = [];
    auditEvents = [];

    const now = new Date();
    const profUser: User = {
      id: profUserId,
      name: 'Prof Resilience',
      email: 'prof-resilience@lobasy.test',
      phone: null,
      passwordHash: 'hash',
      role: 'PROFESSIONAL',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    const adminUser: User = {
      id: adminUserId,
      name: 'Admin Resilience',
      email: 'admin-resilience@lobasy.test',
      phone: null,
      passwordHash: 'hash',
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    profProfile = {
      id: profProfileId,
      userId: profUserId,
      categoryId: null,
      specialtyId: null,
      municipality: 'Luanda',
      zone: 'Talatona',
      yearsOfExperience: 5,
      publicPhotoUrl: null,
      publicContactEnabled: false,
      isActive: true,
      isAdminDeactivated: false,
      verificationStatus: 'NOT_SUBMITTED',
      createdAt: now,
      updatedAt: now,
    };

    profToken = app.jwt.sign({
      sub: profUser.id,
      email: profUser.email,
      role: profUser.role,
      status: profUser.status,
      tokenType: 'access',
    });
    adminToken = app.jwt.sign({
      sub: adminUser.id,
      email: adminUser.email,
      role: adminUser.role,
      status: adminUser.status,
      tokenType: 'access',
    });

    vi.spyOn(authRepository, 'findUserById').mockImplementation((id) => {
      if (id === profUserId) return Promise.resolve(profUser);
      if (id === adminUserId) return Promise.resolve(adminUser);
      return Promise.resolve(null);
    });
    vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValue({
      ...profProfile,
      user: profUser,
      category: null,
      specialty: null,
    });
    vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockImplementation(
      (_profileId, docType) => {
        const max = docsStore
          .filter((d) => d.documentType === docType)
          .reduce((m, d) => Math.max(m, d.version), 0);
        return Promise.resolve(max + 1);
      },
    );
    vi.spyOn(verificationRepository, 'saveNewDocumentVersion').mockImplementation((data) => {
      seq += 1;
      const doc: VerificationDocument = {
        id: `40000000-0000-4000-8000-${seq.toString().padStart(12, '0')}`,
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
        createdAt: new Date(),
      };
      docsStore.push(doc);
      return Promise.resolve({ document: doc, previousVersion: null });
    });
    vi.spyOn(verificationRepository, 'listDocumentsByProfessionalProfileId').mockImplementation(
      () => Promise.resolve(docsStore),
    );
    vi.spyOn(verificationRepository, 'findDocumentById').mockImplementation((docId) =>
      Promise.resolve(docsStore.find((d) => d.id === docId) ?? null),
    );
    vi.spyOn(auditService, 'record').mockImplementation((params) => {
      auditEvents.push({ eventType: params.eventType, entityId: params.entityId });
      return Promise.resolve();
    });
  });

  it('returns HTTP 503 STORAGE_UNAVAILABLE on upload/submit/download outages without mutating verification state', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    // 1. Storage timeout during upload -> HTTP 503 STORAGE_UNAVAILABLE, no DB document created
    vi.spyOn(inMemoryPrivateStorage, 'putObject').mockRejectedValueOnce(
      new StorageProviderError('TIMEOUT', 'Storage putObject timed out'),
    );
    const uploadFail = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/verification/documents',
      headers: { authorization: `Bearer ${profToken}` },
      payload: {
        documentType: 'IDENTITY_CARD',
        fileName: 'bi.pdf',
        mimeType: 'application/pdf',
        contentBase64: PDF_B64,
      },
    });
    expect(uploadFail.statusCode).toBe(503);
    expect(uploadFail.json<{ error: { code: string } }>().error.code).toBe('STORAGE_UNAVAILABLE');
    expect(docsStore).toHaveLength(0);

    // 2. Upload all 4 docs normally, then simulate storage outage during submit -> HTTP 503
    for (const docType of [
      'IDENTITY_CARD',
      'PROFESSIONAL_LICENSE',
      'TRAINING_CERTIFICATE',
      'PASSPORT_PHOTO',
    ] as const) {
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/professionals/me/verification/documents',
        headers: { authorization: `Bearer ${profToken}` },
        payload: {
          documentType: docType,
          fileName: `${docType.toLowerCase()}.pdf`,
          mimeType: 'application/pdf',
          contentBase64: PDF_B64,
        },
      });
      expect(ok.statusCode).toBe(201);
    }

    vi.spyOn(inMemoryPrivateStorage, 'exists').mockRejectedValueOnce(
      new StorageProviderError('UNAVAILABLE', 'Storage exists temporarily unavailable'),
    );
    const submitFail = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/verification/submit',
      headers: { authorization: `Bearer ${profToken}` },
    });
    expect(submitFail.statusCode).toBe(503);
    expect(submitFail.json<{ error: { code: string } }>().error.code).toBe('STORAGE_UNAVAILABLE');
    expect(profProfile.verificationStatus).toBe('NOT_SUBMITTED');

    // 3. Admin requests grant, then storage fails on getObject -> HTTP 503 STORAGE_UNAVAILABLE
    const targetDocId = docsStore[0]?.id ?? '';
    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/verifications/documents/${targetDocId}/access`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { mode: 'view' },
    });
    expect(grantRes.statusCode).toBe(200);
    const accessPath = grantRes.json<{ data: { access: { temporaryAccessPath: string } } }>().data
      .access.temporaryAccessPath;

    vi.spyOn(inMemoryPrivateStorage, 'getObject').mockRejectedValueOnce(
      new StorageProviderError('UNAVAILABLE', 'Storage getObject temporarily unavailable'),
    );
    const contentOutage = await app.inject({
      method: 'GET',
      url: accessPath,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(contentOutage.statusCode).toBe(503);
    expect(contentOutage.json<{ error: { code: string } }>().error.code).toBe(
      'STORAGE_UNAVAILABLE',
    );
    stderrSpy.mockRestore();
  });

  it('rejects corrupted binary content with HTTP 500 and audits VERIFICATION_DOCUMENT_INTEGRITY_FAILED', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const uploadOk = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/verification/documents',
      headers: { authorization: `Bearer ${profToken}` },
      payload: {
        documentType: 'IDENTITY_CARD',
        fileName: 'bi.pdf',
        mimeType: 'application/pdf',
        contentBase64: PDF_B64,
      },
    });
    expect(uploadOk.statusCode).toBe(201);
    const docId = uploadOk.json<{ data: { document: { id: string } } }>().data.document.id;

    // Corrupt bytes directly inside storage while leaving DB checksum untouched
    const storedDoc = docsStore[0];
    expect(storedDoc).toBeDefined();
    if (storedDoc) {
      await inMemoryPrivateStorage.putObject({
        storageKey: storedDoc.storageKey,
        content: Buffer.from('%PDF-1.7\nCORRUPTED_DATA', 'ascii'),
        mimeType: 'application/pdf',
        checksumSha256: crypto.createHash('sha256').update(PDF_BYTES).digest('hex'),
      });
    }

    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/verifications/documents/${docId}/access`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { mode: 'download' },
    });
    const accessPath = grantRes.json<{ data: { access: { temporaryAccessPath: string } } }>().data
      .access.temporaryAccessPath;

    const downloadRes = await app.inject({
      method: 'GET',
      url: accessPath,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(downloadRes.statusCode).toBe(500);
    expect(downloadRes.body).not.toContain('CORRUPTED_DATA');
    expect(auditEvents.some((e) => e.eventType === 'VERIFICATION_DOCUMENT_INTEGRITY_FAILED')).toBe(
      true,
    );
    expect(
      auditEvents.some((e) => e.eventType === 'VERIFICATION_DOCUMENT_DOWNLOADED_BY_ADMIN'),
    ).toBe(false);
    stderrSpy.mockRestore();
  });

  it('compensates by deleting uploaded storage object when DB save rejects', async () => {
    vi.spyOn(verificationRepository, 'saveNewDocumentVersion').mockRejectedValueOnce(
      new Error('Simulated DB error'),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/professionals/me/verification/documents',
      headers: { authorization: `Bearer ${profToken}` },
      payload: {
        documentType: 'IDENTITY_CARD',
        fileName: 'bi.pdf',
        mimeType: 'application/pdf',
        contentBase64: PDF_B64,
      },
    });
    expect(res.statusCode).toBe(500);
    expect(inMemoryPrivateStorage.size()).toBe(0);
  });
});
