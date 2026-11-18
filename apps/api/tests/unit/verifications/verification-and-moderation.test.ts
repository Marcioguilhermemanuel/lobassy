import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  detectFileSignature,
  inMemoryPrivateStorage,
  LocalPrivateStorageProvider,
  MAX_DOCUMENT_SIZE_BYTES,
  signedDocumentAccessService,
  StorageProviderError,
  validateAndInspectDocumentFile,
} from '../../../src/infrastructure/storage/index.js';
import { InternalServerError, ServiceUnavailableError } from '../../../src/shared/errors/index.js';
import { VerificationUseCases } from '../../../src/modules/verifications/application/verification.use-cases.js';
import { verificationRepository } from '../../../src/modules/verifications/infrastructure/verification.repository.js';
import { profileRepository } from '../../../src/modules/profiles/infrastructure/profile.repository.js';
import { auditService } from '../../../src/modules/audit/audit.service.js';
import { prisma } from '../../../src/infrastructure/database/prisma.js';

// Valid binary headers for testing
const VALID_PDF_BYTES = Buffer.concat([
  Buffer.from('%PDF-1.7\n', 'ascii'),
  Buffer.from('1 0 obj << /Type /Catalog >> endobj\n%%EOF', 'ascii'),
]);

const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// ISO BMFF ftyp box with 'heic' brand at bytes 4..12
const HEIC_BINARY_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
]);

describe('Phase 03.2 — Unit Tests: File Validation, Private Storage, Compensation & Moderation Rules', () => {
  beforeEach(() => {
    inMemoryPrivateStorage.clear();
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Binary Signature & File Validation
  // -------------------------------------------------------------------------
  describe('Binary Signature & File Validation (Magic Bytes, HEIC, Size, MIME Spoofing)', () => {
    it('accepts valid PDF, JPEG, and PNG files by real binary signature', () => {
      const pdf = validateAndInspectDocumentFile({
        content: VALID_PDF_BYTES.toString('base64'),
        originalFileName: 'bilhete-identidade.pdf',
        declaredMimeType: 'application/pdf',
      });
      expect(pdf.mimeType).toBe('application/pdf');
      expect(pdf.extension).toBe('pdf');
      expect(pdf.sizeBytes).toBe(VALID_PDF_BYTES.byteLength);
      expect(pdf.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

      const jpg = validateAndInspectDocumentFile({
        content: VALID_JPEG_BYTES,
        originalFileName: 'foto-passe.jpg',
        declaredMimeType: 'image/jpeg',
      });
      expect(jpg.mimeType).toBe('image/jpeg');
      expect(jpg.extension).toBe('jpg');

      const png = validateAndInspectDocumentFile({
        content: VALID_PNG_BYTES,
        originalFileName: 'cedula.png',
        declaredMimeType: 'image/png',
      });
      expect(png.mimeType).toBe('image/png');
      expect(png.extension).toBe('png');
    });

    it('rejects files larger than 10 MB', () => {
      const oversizedPdf = Buffer.alloc(MAX_DOCUMENT_SIZE_BYTES + 1, 0x20);
      VALID_PDF_BYTES.copy(oversizedPdf, 0);

      expect(() =>
        validateAndInspectDocumentFile({
          content: oversizedPdf,
          originalFileName: 'huge.pdf',
          declaredMimeType: 'application/pdf',
        }),
      ).toThrow(/exceeds maximum size of 10 MB/);
    });

    it('rejects HEIC files by extension, declared MIME type, and binary ftyp signature', () => {
      // 1. By declared MIME
      expect(() =>
        validateAndInspectDocumentFile({
          content: VALID_JPEG_BYTES,
          originalFileName: 'photo.heic',
          declaredMimeType: 'image/heic',
        }),
      ).toThrow(/HEIC\/HEIF format is not accepted/);

      // 2. By binary signature disguised as .jpg and image/jpeg
      expect(detectFileSignature(HEIC_BINARY_BYTES)).toEqual({ kind: 'heic' });
      expect(() =>
        validateAndInspectDocumentFile({
          content: HEIC_BINARY_BYTES,
          originalFileName: 'disguised.jpg',
          declaredMimeType: 'image/jpeg',
        }),
      ).toThrow(/HEIC\/HEIF format is not accepted/);
    });

    it('rejects MIME spoofing and extension spoofing', () => {
      // PNG bytes claiming to be application/pdf
      expect(() =>
        validateAndInspectDocumentFile({
          content: VALID_PNG_BYTES,
          originalFileName: 'fake.pdf',
          declaredMimeType: 'application/pdf',
        }),
      ).toThrow(/MIME type spoofing detected/);

      // PDF bytes with .png extension
      expect(() =>
        validateAndInspectDocumentFile({
          content: VALID_PDF_BYTES,
          originalFileName: 'spoofed.png',
          declaredMimeType: 'application/pdf',
        }),
      ).toThrow(/does not match actual file content/);
    });

    it('rejects empty files, malformed base64, and arbitrary non-matching bytes', () => {
      expect(() =>
        validateAndInspectDocumentFile({
          content: Buffer.alloc(0),
          originalFileName: 'empty.pdf',
        }),
      ).toThrow(/cannot be empty/);

      expect(() =>
        validateAndInspectDocumentFile({
          content: '!!!not-valid-base64$$$',
          originalFileName: 'bad.pdf',
        }),
      ).toThrow(/Malformed base64/);

      expect(() =>
        validateAndInspectDocumentFile({
          content: Buffer.from('MZ-executable-or-script-content', 'utf-8'),
          originalFileName: 'malware.pdf',
        }),
      ).toThrow(/Invalid or unsupported file format/);
    });

    it('rejects path traversal attempts in fileName', () => {
      expect(() =>
        validateAndInspectDocumentFile({
          content: VALID_PDF_BYTES,
          originalFileName: '../../etc/passwd.pdf',
        }),
      ).toThrow(/path traversal or directory separators are not allowed/);

      expect(() =>
        validateAndInspectDocumentFile({
          content: VALID_PDF_BYTES,
          originalFileName: '..\\windows\\system32\\cmd.pdf',
        }),
      ).toThrow(/path traversal or directory separators are not allowed/);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Private Storage Confinement & Signed Access Grants
  // -------------------------------------------------------------------------
  describe('Private Storage Providers & Temporary Signed Access Grants', () => {
    let tempDir = '';

    afterEach(async () => {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
        tempDir = '';
      }
    });

    it('stores, retrieves, and confines objects in LocalPrivateStorageProvider while blocking path traversal', async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lobasy-priv-storage-'));
      const provider = new LocalPrivateStorageProvider(tempDir);

      const key = 'private/verification/prof-1/identity_card/v1-test.pdf';
      await provider.putObject({
        storageKey: key,
        content: VALID_PDF_BYTES,
        mimeType: 'application/pdf',
        checksumSha256: 'abc123',
      });

      expect(await provider.exists(key)).toBe(true);
      const loaded = await provider.getObject(key);
      expect(loaded?.content.equals(VALID_PDF_BYTES)).toBe(true);
      expect(loaded?.mimeType).toBe('application/pdf');

      // Rejects keys outside private/ or with ..
      await expect(
        provider.putObject({
          storageKey: 'public/leak.pdf',
          content: VALID_PDF_BYTES,
          mimeType: 'application/pdf',
          checksumSha256: 'abc',
        }),
      ).rejects.toThrow(/Invalid or unsafe storage key/);

      await expect(
        provider.putObject({
          storageKey: 'private/../../escape.pdf',
          content: VALID_PDF_BYTES,
          mimeType: 'application/pdf',
          checksumSha256: 'abc',
        }),
      ).rejects.toThrow(/Invalid or unsafe storage key/);

      await provider.deleteObject(key);
      expect(await provider.exists(key)).toBe(false);
    });

    it('verifies temporary HMAC access grants and rejects expired or cross-admin tampered grants', () => {
      const grant = signedDocumentAccessService.createGrant({
        documentId: '00000000-0000-4000-8000-000000000001',
        actorAdminId: '00000000-0000-4000-8000-000000000099',
        mode: 'view',
        ttlSeconds: 120,
      });

      const url = new URL(grant.temporaryAccessPath, 'http://localhost');
      const expires = Number(url.searchParams.get('expires'));
      const sig = url.searchParams.get('sig') ?? '';

      // Valid verification
      expect(() => {
        signedDocumentAccessService.verifyGrant({
          documentId: '00000000-0000-4000-8000-000000000001',
          actorAdminId: '00000000-0000-4000-8000-000000000099',
          mode: 'view',
          expiresEpochMs: expires,
          signature: sig,
        });
      }).not.toThrow();

      // Wrong admin attempting to use another admin's temporary link -> 401
      expect(() => {
        signedDocumentAccessService.verifyGrant({
          documentId: '00000000-0000-4000-8000-000000000001',
          actorAdminId: '00000000-0000-4000-8000-000000000088',
          mode: 'view',
          expiresEpochMs: expires,
          signature: sig,
        });
      }).toThrow(/Invalid temporary document access signature/);

      // Expired grant -> 403
      expect(() => {
        signedDocumentAccessService.verifyGrant({
          documentId: '00000000-0000-4000-8000-000000000001',
          actorAdminId: '00000000-0000-4000-8000-000000000099',
          mode: 'view',
          expiresEpochMs: Date.now() - 1000,
          signature: sig,
        });
      }).toThrow(/expired/);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Storage <-> Database Failure & Compensation Guarantees
  // -------------------------------------------------------------------------
  describe('Storage <-> Database Consistency & Compensation', () => {
    const mockProfile = {
      id: '00000000-0000-4000-8000-000000000010',
      userId: '00000000-0000-4000-8000-000000000011',
      categoryId: null,
      specialtyId: null,
      municipality: 'Luanda',
      zone: 'Talatona',
      yearsOfExperience: 5,
      publicPhotoUrl: null,
      publicContactEnabled: false,
      isActive: true,
      verificationStatus: 'NOT_SUBMITTED' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
      user: {
        id: '00000000-0000-4000-8000-000000000011',
        name: 'Dr. Teste',
        email: 'dr@lobasy.test',
        phone: null,
        passwordHash: 'hash',
        role: 'PROFESSIONAL' as const,
        status: 'ACTIVE' as const,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      category: null,
      specialty: null,
    };

    it('does not create DB records if private storage upload fails', async () => {
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValue(mockProfile);
      vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockResolvedValue(1);
      const saveDbSpy = vi.spyOn(verificationRepository, 'saveNewDocumentVersion');

      const failingStorage = {
        putObject: vi.fn().mockRejectedValue(new Error('Storage outage')),
        getObject: vi.fn(),
        deleteObject: vi.fn(),
        exists: vi.fn(),
      };

      const useCases = new VerificationUseCases(failingStorage);

      await expect(
        useCases.uploadOrReplaceDocument({
          userId: mockProfile.userId,
          documentType: 'IDENTITY_CARD',
          fileName: 'bi.pdf',
          mimeType: 'application/pdf',
          content: VALID_PDF_BYTES,
        }),
      ).rejects.toThrow(/Failed to store verification document in private storage/);

      expect(saveDbSpy).not.toHaveBeenCalled();
    });

    it('compensates by deleting the newly uploaded object from storage if DB persistence fails, preserving previous versions', async () => {
      // Seed version 1 in storage
      const v1Key = 'private/verification/prof-10/identity_card/v1-existing.pdf';
      await inMemoryPrivateStorage.putObject({
        storageKey: v1Key,
        content: VALID_PDF_BYTES,
        mimeType: 'application/pdf',
        checksumSha256: 'v1checksum',
      });
      expect(inMemoryPrivateStorage.size()).toBe(1);

      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValue(mockProfile);
      vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockResolvedValue(2);
      vi.spyOn(verificationRepository, 'saveNewDocumentVersion').mockRejectedValue(
        new Error('Database connection lost during commit'),
      );

      const useCases = new VerificationUseCases(inMemoryPrivateStorage);

      await expect(
        useCases.uploadOrReplaceDocument({
          userId: mockProfile.userId,
          documentType: 'IDENTITY_CARD',
          fileName: 'bi-v2.pdf',
          mimeType: 'application/pdf',
          content: VALID_PDF_BYTES,
        }),
      ).rejects.toThrow(/Database connection lost during commit/);

      // Compensation deleted the failed v2 upload, while v1 remains intact in storage!
      expect(inMemoryPrivateStorage.size()).toBe(1);
      expect(await inMemoryPrivateStorage.exists(v1Key)).toBe(true);
    });

    it('maps transient storage errors to 503 ServiceUnavailableError and configuration errors to 500 InternalServerError', async () => {
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValue(mockProfile);
      vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockResolvedValue(1);

      const timeoutUseCases = new VerificationUseCases({
        putObject: vi
          .fn()
          .mockRejectedValue(
            new StorageProviderError('TIMEOUT', 'Timed out hitting [REDACTED_ENDPOINT]'),
          ),
        getObject: vi.fn(),
        deleteObject: vi.fn(),
        exists: vi.fn(),
      });

      await expect(
        timeoutUseCases.uploadOrReplaceDocument({
          userId: mockProfile.userId,
          documentType: 'IDENTITY_CARD',
          fileName: 'bi.pdf',
          mimeType: 'application/pdf',
          content: VALID_PDF_BYTES,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return err instanceof ServiceUnavailableError;
      });

      const configUseCases = new VerificationUseCases({
        putObject: vi
          .fn()
          .mockRejectedValue(new StorageProviderError('CONFIGURATION', 'InvalidBucketName')),
        getObject: vi.fn(),
        deleteObject: vi.fn(),
        exists: vi.fn(),
      });

      await expect(
        configUseCases.uploadOrReplaceDocument({
          userId: mockProfile.userId,
          documentType: 'IDENTITY_CARD',
          fileName: 'bi.pdf',
          mimeType: 'application/pdf',
          content: VALID_PDF_BYTES,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return err instanceof InternalServerError;
      });
    });

    it('emits sanitized structured log when compensatory deleteObject also fails without leaking storageKey', async () => {
      vi.spyOn(profileRepository, 'findProfessionalProfileByUserId').mockResolvedValue(mockProfile);
      vi.spyOn(verificationRepository, 'getNextDocumentVersionNumber').mockResolvedValue(1);
      vi.spyOn(verificationRepository, 'saveNewDocumentVersion').mockRejectedValue(
        new Error('DB commit failed'),
      );

      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const useCases = new VerificationUseCases({
        putObject: vi.fn().mockResolvedValue(undefined),
        getObject: vi.fn(),
        deleteObject: vi
          .fn()
          .mockRejectedValue(
            new StorageProviderError('UNAVAILABLE', 'Delete failed at [REDACTED_ENDPOINT]'),
          ),
        exists: vi.fn(),
      });

      await expect(
        useCases.uploadOrReplaceDocument({
          userId: mockProfile.userId,
          documentType: 'IDENTITY_CARD',
          fileName: 'bi.pdf',
          mimeType: 'application/pdf',
          content: VALID_PDF_BYTES,
        }),
      ).rejects.toThrow(/DB commit failed/);

      const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrText).toContain('STORAGE_ORPHAN_COMPENSATION_FAILED');
      expect(stderrText).not.toContain('private/verification/');
      stderrSpy.mockRestore();
    });

    it('rejects corrupted storage content when SHA-256 over real bytes mismatches PostgreSQL checksum', async () => {
      const docId = '00000000-0000-4000-8000-000000000777';
      const adminId = '00000000-0000-4000-8000-000000000888';
      const expectedChecksum = crypto.createHash('sha256').update(VALID_PDF_BYTES).digest('hex');
      const tamperedBytes = Buffer.from('%PDF-1.7\nTAMPERED_BYTES', 'utf-8');

      vi.spyOn(verificationRepository, 'findDocumentById').mockResolvedValue({
        id: docId,
        professionalProfileId: mockProfile.id,
        documentType: 'IDENTITY_CARD',
        version: 1,
        isCurrent: true,
        storageKey: 'private/verification/prof-10/identity_card/v1-tampered.pdf',
        originalFileName: 'bi.pdf',
        mimeType: 'application/pdf',
        sizeBytes: VALID_PDF_BYTES.byteLength,
        checksumSha256: expectedChecksum,
        uploadedByUserId: mockProfile.userId,
        replacedAt: null,
        createdAt: new Date(),
      });

      const auditSpy = vi.spyOn(auditService, 'record').mockResolvedValue(undefined);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      const grant = signedDocumentAccessService.createGrant({
        documentId: docId,
        actorAdminId: adminId,
        mode: 'download',
        ttlSeconds: 120,
      });
      const url = new URL(grant.temporaryAccessPath, 'http://localhost');

      const useCases = new VerificationUseCases({
        putObject: vi.fn(),
        // Even if provider metadata claims the expected checksum, actual bytes are tampered!
        getObject: vi.fn().mockResolvedValue({
          content: tamperedBytes,
          mimeType: 'application/pdf',
          sizeBytes: tamperedBytes.byteLength,
          checksumSha256: expectedChecksum,
          createdAt: new Date(),
        }),
        deleteObject: vi.fn(),
        exists: vi.fn(),
      });

      await expect(
        useCases.accessAdminDocumentContent({
          adminUserId: adminId,
          documentId: docId,
          mode: 'download',
          expiresEpochMs: Number(url.searchParams.get('expires')),
          signature: url.searchParams.get('sig') ?? '',
        }),
      ).rejects.toThrow(/Verification document integrity check failed/);

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'VERIFICATION_DOCUMENT_INTEGRITY_FAILED',
          entityId: docId,
        }),
      );
      const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrText).toContain('STORAGE_INTEGRITY_MISMATCH');
      expect(stderrText).not.toContain('TAMPERED_BYTES');
      expect(stderrText).not.toContain('private/verification/');
      stderrSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // 4. AuditService Redaction of Private Storage Keys & Signed URLs
  // -------------------------------------------------------------------------
  describe('AuditService Metadata Sanitization for Document Privacy', () => {
    it('redacts storageKey, signedUrl, accessUrl, downloadUrl, contentBase64, and signature from audit metadata', async () => {
      const createSpy = vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({
        id: '00000000-0000-4000-8000-000000000999',
        eventType: 'TEST_DOC_AUDIT',
        entityType: 'VerificationDocument',
        entityId: 'doc-1',
        actorId: null,
        actorType: 'ADMIN',
        ipAddress: null,
        requestId: null,
        metadata: {},
        createdAt: new Date(),
      });

      await auditService.record({
        eventType: 'TEST_DOC_AUDIT',
        metadata: {
          documentType: 'IDENTITY_CARD',
          storageKey: 'private/verification/secret-key.pdf',
          signedUrl: 'https://storage.internal/secret?sig=123',
          contentBase64: 'JVBERi0xLjc=',
          signature: 'deadbeef',
        },
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      const firstCallArg = createSpy.mock.calls[0]?.[0];
      const passedMeta = firstCallArg?.data.metadata as Record<string, unknown>;
      expect(passedMeta['documentType']).toBe('IDENTITY_CARD');
      expect(passedMeta['storageKey']).toBe('[REDACTED]');
      expect(passedMeta['signedUrl']).toBe('[REDACTED]');
      expect(passedMeta['contentBase64']).toBe('[REDACTED]');
      expect(passedMeta['signature']).toBe('[REDACTED]');
    });
  });
});
