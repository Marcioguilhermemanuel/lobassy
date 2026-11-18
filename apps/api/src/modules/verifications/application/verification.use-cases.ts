import crypto from 'node:crypto';
import {
  generatePrivateStorageKey,
  isStorageProviderError,
  privateDocumentStorage,
  sanitizeStorageErrorMessage,
  signedDocumentAccessService,
  validateAndInspectDocumentFile,
  type DocumentAccessMode,
  type IPrivateDocumentStorageProvider,
} from '../../../infrastructure/storage/index.js';
import {
  ConflictError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { auditService } from '../../audit/audit.service.js';
import { profileRepository } from '../../profiles/infrastructure/profile.repository.js';
import {
  REQUIRED_DOCUMENT_TYPES,
  toAdminSubmissionDetailView,
  toVerificationDecisionView,
  toVerificationDocumentView,
  toVerificationSubmissionView,
  type AdminSubmissionDetailView,
  type ProfessionalVerificationOverview,
  type VerificationChecklist,
  type VerificationDecisionView,
  type VerificationDocumentType,
  type VerificationDocumentView,
  type VerificationRejectionReason,
  type VerificationSubmissionView,
} from '../domain/verification.types.js';
import { verificationRepository } from '../infrastructure/verification.repository.js';

export interface UploadVerificationDocumentInput {
  userId: string;
  documentType: VerificationDocumentType;
  fileName: string;
  mimeType?: string | undefined;
  content: Buffer | string;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface SubmitVerificationInput {
  userId: string;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface RequestAdminDocumentAccessInput {
  adminUserId: string;
  documentId: string;
  mode: DocumentAccessMode;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface AccessAdminDocumentContentInput {
  adminUserId: string;
  documentId: string;
  mode: DocumentAccessMode;
  expiresEpochMs: number;
  signature: string;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface ApproveVerificationInput {
  adminUserId: string;
  submissionId: string;
  checklist: VerificationChecklist;
  notes?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface RejectVerificationInput {
  adminUserId: string;
  submissionId: string;
  reason: VerificationRejectionReason;
  explanation: string;
  checklist?:
    | {
        biValid?: boolean | undefined;
        licenseValid?: boolean | undefined;
        certificateValid?: boolean | undefined;
        photoValid?: boolean | undefined;
        consistent?: boolean | undefined;
      }
    | undefined;
  notes?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

function emitStorageStructuredLog(
  level: 'warn' | 'error',
  payload: Record<string, unknown>,
  msg: string,
): void {
  process.stderr.write(
    JSON.stringify({
      level,
      time: Date.now(),
      name: 'verification-storage',
      msg,
      ...payload,
    }) + '\n',
  );
}

function mapStorageOperationError(
  err: unknown,
  unavailableMessage: string,
  context: Record<string, unknown>,
): Error {
  const errorReason = isStorageProviderError(err) ? err.reason : 'UNAVAILABLE';
  emitStorageStructuredLog(
    'error',
    {
      ...context,
      errorReason,
      errorMessage: sanitizeStorageErrorMessage(err),
    },
    unavailableMessage,
  );

  if (errorReason === 'CONFIGURATION') {
    return new InternalServerError('Private document storage configuration error');
  }

  return new ServiceUnavailableError(unavailableMessage, 'STORAGE_UNAVAILABLE');
}

export class VerificationUseCases {
  private readonly storage: IPrivateDocumentStorageProvider;

  constructor(storageProvider: IPrivateDocumentStorageProvider = privateDocumentStorage) {
    this.storage = storageProvider;
  }

  // ===========================================================================
  // ETAPA A — Professional Document Management & Submission
  // ===========================================================================

  async uploadOrReplaceDocument(
    input: UploadVerificationDocumentInput,
  ): Promise<VerificationDocumentView> {
    const profile = await profileRepository.findProfessionalProfileByUserId(input.userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    if (profile.verificationStatus === 'APPROVED') {
      throw new ForbiddenError(
        'Cannot upload or replace verification documents after verification is APPROVED',
      );
    }

    if (profile.verificationStatus === 'PENDING') {
      throw new ConflictError(
        'Cannot upload or replace verification documents while a submission is PENDING review',
      );
    }

    // 1. Validate binary content, magic bytes, size <= 10MB, non-HEIC, and anti-spoofing
    const validatedFile = validateAndInspectDocumentFile({
      content: input.content,
      originalFileName: input.fileName,
      declaredMimeType: input.mimeType,
    });

    // 2. Determine next version and generate internal non-guessable private storage key
    const nextVersion = await verificationRepository.getNextDocumentVersionNumber(
      profile.id,
      input.documentType,
    );

    const storageKey = generatePrivateStorageKey({
      professionalProfileId: profile.id,
      documentType: input.documentType,
      version: nextVersion,
      extension: validatedFile.extension,
    });

    // 3. Store in private storage FIRST
    try {
      await this.storage.putObject({
        storageKey,
        content: validatedFile.buffer,
        mimeType: validatedFile.mimeType,
        checksumSha256: validatedFile.checksumSha256,
      });
    } catch (storageErr: unknown) {
      throw mapStorageOperationError(
        storageErr,
        'Failed to store verification document in private storage',
        {
          eventType: 'STORAGE_UPLOAD_FAILED',
          professionalProfileId: profile.id,
          documentType: input.documentType,
          version: nextVersion,
          requestId: input.requestId ?? null,
        },
      );
    }

    // 4. Persist versioned metadata in PostgreSQL; compensate by deleting the new storage object if DB fails
    let saved: {
      document: Awaited<
        ReturnType<typeof verificationRepository.saveNewDocumentVersion>
      >['document'];
      previousVersion: number | null;
    };
    try {
      saved = await verificationRepository.saveNewDocumentVersion({
        professionalProfileId: profile.id,
        uploadedByUserId: input.userId,
        documentType: input.documentType,
        version: nextVersion,
        storageKey,
        originalFileName: validatedFile.sanitizedOriginalName,
        mimeType: validatedFile.mimeType,
        sizeBytes: validatedFile.sizeBytes,
        checksumSha256: validatedFile.checksumSha256,
      });
    } catch (dbErr: unknown) {
      // Compensation: remove the newly uploaded orphan object from private storage.
      // Previous versions remain completely untouched.
      try {
        await this.storage.deleteObject(storageKey);
      } catch (cleanupErr: unknown) {
        // Never swallow compensation failures silently — emit structured, sanitized log
        // for future orphan reconciliation without masking the original DB error.
        emitStorageStructuredLog(
          'error',
          {
            eventType: 'STORAGE_ORPHAN_COMPENSATION_FAILED',
            professionalProfileId: profile.id,
            documentType: input.documentType,
            version: nextVersion,
            requestId: input.requestId ?? null,
            errorReason: isStorageProviderError(cleanupErr) ? cleanupErr.reason : 'UNAVAILABLE',
            errorMessage: sanitizeStorageErrorMessage(cleanupErr),
          },
          'Compensatory storage object deletion failed after database transaction error',
        );
      }
      throw dbErr;
    }

    // 5. Record audit event (never logging storageKey or file content)
    const isReplacement = saved.previousVersion !== null;
    await auditService.record({
      eventType: isReplacement
        ? 'VERIFICATION_DOCUMENT_REPLACED'
        : 'VERIFICATION_DOCUMENT_UPLOADED',
      entityType: 'VerificationDocument',
      entityId: saved.document.id,
      actorId: input.userId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: profile.id,
        documentType: saved.document.documentType,
        version: saved.document.version,
        previousVersion: saved.previousVersion,
        mimeType: saved.document.mimeType,
        sizeBytes: saved.document.sizeBytes,
        checksumSha256: saved.document.checksumSha256,
      },
    });

    return toVerificationDocumentView(saved.document);
  }

  async listMyDocuments(
    userId: string,
    options?: { includeHistory?: boolean | undefined },
  ): Promise<{
    currentDocuments: VerificationDocumentView[];
    history?: VerificationDocumentView[] | undefined;
  }> {
    const profile = await profileRepository.findProfessionalProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    const allDocs = await verificationRepository.listDocumentsByProfessionalProfileId(profile.id, {
      onlyCurrent: !options?.includeHistory,
    });

    const currentDocuments = allDocs
      .filter((d) => d.isCurrent)
      .map((d) => toVerificationDocumentView(d));

    return {
      currentDocuments,
      ...(options?.includeHistory
        ? { history: allDocs.map((d) => toVerificationDocumentView(d)) }
        : {}),
    };
  }

  async getMyVerificationOverview(userId: string): Promise<ProfessionalVerificationOverview> {
    const profile = await profileRepository.findProfessionalProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    const [currentDocs, submissions] = await Promise.all([
      verificationRepository.listDocumentsByProfessionalProfileId(profile.id, {
        onlyCurrent: true,
      }),
      verificationRepository.listSubmissionsByProfessionalProfileId(profile.id),
    ]);

    const currentDocTypes = new Set(currentDocs.map((d) => d.documentType));
    const missingDocumentTypes = REQUIRED_DOCUMENT_TYPES.filter(
      (reqType) => !currentDocTypes.has(reqType),
    );

    const canUploadOrReplaceDocuments =
      profile.verificationStatus === 'NOT_SUBMITTED' || profile.verificationStatus === 'REJECTED';

    const canSubmit = canUploadOrReplaceDocuments && missingDocumentTypes.length === 0;

    const submissionViews = submissions.map((s) => toVerificationSubmissionView(s));
    const latestSubmission = submissionViews[0] ?? null;
    const latestWithDecision = submissionViews.find((s) => s.decision !== null);
    const latestDecision = latestWithDecision?.decision ?? null;

    return {
      professionalProfileId: profile.id,
      verificationStatus: profile.verificationStatus,
      isVerified: profile.verificationStatus === 'APPROVED',
      canUploadOrReplaceDocuments,
      canSubmit,
      missingDocumentTypes,
      currentDocuments: currentDocs.map((d) => toVerificationDocumentView(d)),
      latestSubmission,
      latestDecision,
      submissionsHistory: submissionViews,
    };
  }

  async submitMyVerification(input: SubmitVerificationInput): Promise<VerificationSubmissionView> {
    const profile = await profileRepository.findProfessionalProfileByUserId(input.userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    if (profile.verificationStatus === 'PENDING') {
      throw new ConflictError('A verification submission is already pending review');
    }

    if (profile.verificationStatus === 'APPROVED') {
      throw new ConflictError('Professional verification is already approved');
    }

    const currentDocs = await verificationRepository.listDocumentsByProfessionalProfileId(
      profile.id,
      { onlyCurrent: true },
    );

    const docsByType = new Map(currentDocs.map((d) => [d.documentType, d]));
    const missingTypes = REQUIRED_DOCUMENT_TYPES.filter((t) => !docsByType.has(t));

    if (missingTypes.length > 0) {
      throw new ValidationError(
        'Cannot submit verification: all 4 mandatory documents must be uploaded before submission',
        missingTypes.map((missingType) => ({
          field: 'documents',
          message: `Missing required document: ${missingType}`,
        })),
      );
    }

    // Verify all 4 current documents exist in private storage and collect them
    const verifiedSubmissionDocuments: {
      id: string;
      documentType: VerificationDocumentType;
      version: number;
    }[] = [];

    for (const reqType of REQUIRED_DOCUMENT_TYPES) {
      const doc = docsByType.get(reqType);
      if (!doc) {
        throw new ValidationError(`Missing required document: ${reqType}`);
      }
      let existsInStorage: boolean;
      try {
        existsInStorage = await this.storage.exists(doc.storageKey);
      } catch (storageErr: unknown) {
        throw mapStorageOperationError(
          storageErr,
          'Private document storage is temporarily unavailable; please retry verification submission',
          {
            eventType: 'STORAGE_EXISTS_CHECK_FAILED',
            professionalProfileId: profile.id,
            documentType: reqType,
            documentId: doc.id,
            requestId: input.requestId ?? null,
          },
        );
      }
      if (!existsInStorage) {
        throw new ValidationError(
          `Document ${reqType} file is missing from storage; please re-upload it before submitting`,
          [{ field: reqType, message: 'Stored file not found; please re-upload' }],
        );
      }
      verifiedSubmissionDocuments.push({
        id: doc.id,
        documentType: doc.documentType,
        version: doc.version,
      });
    }

    const submission = await verificationRepository.createSubmissionAtomic({
      professionalProfileId: profile.id,
      submittedByUserId: input.userId,
      documents: verifiedSubmissionDocuments,
    });

    await auditService.record({
      eventType: 'VERIFICATION_SUBMITTED',
      entityType: 'VerificationSubmission',
      entityId: submission.id,
      actorId: input.userId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: profile.id,
        attemptNumber: submission.attemptNumber,
        documents: submission.documents.map((d) => ({
          documentId: d.documentId,
          documentType: d.documentType,
          version: d.documentVersion,
        })),
      },
    });

    return toVerificationSubmissionView(submission);
  }

  // ===========================================================================
  // ETAPA B — Administrative Moderation
  // ===========================================================================

  async listPendingSubmissionsForAdmin(): Promise<AdminSubmissionDetailView[]> {
    const pending = await verificationRepository.listPendingSubmissions();
    return pending.map((s) => toAdminSubmissionDetailView(s));
  }

  async getSubmissionForAdmin(submissionId: string): Promise<AdminSubmissionDetailView> {
    const submission = await verificationRepository.findSubmissionByIdWithDetails(submissionId);
    if (!submission) {
      throw new NotFoundError('Verification submission not found');
    }
    return toAdminSubmissionDetailView(submission);
  }

  async getProfessionalVerificationHistoryForAdmin(professionalIdOrUserId: string): Promise<{
    professionalProfileId: string;
    userId: string;
    verificationStatus: string;
    isVerified: boolean;
    documentsHistory: VerificationDocumentView[];
    submissionsHistory: VerificationSubmissionView[];
    decisionsHistory: VerificationDecisionView[];
  }> {
    const profile =
      await profileRepository.findProfessionalProfileByIdOrUserId(professionalIdOrUserId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    const [docs, submissions, decisions] = await Promise.all([
      verificationRepository.listDocumentsByProfessionalProfileId(profile.id, {
        onlyCurrent: false,
      }),
      verificationRepository.listSubmissionsByProfessionalProfileId(profile.id),
      verificationRepository.listDecisionsByProfessionalProfileId(profile.id),
    ]);

    return {
      professionalProfileId: profile.id,
      userId: profile.userId,
      verificationStatus: profile.verificationStatus,
      isVerified: profile.verificationStatus === 'APPROVED',
      documentsHistory: docs.map((d) => toVerificationDocumentView(d)),
      submissionsHistory: submissions.map((s) => toVerificationSubmissionView(s)),
      decisionsHistory: decisions.map((d) => toVerificationDecisionView(d)),
    };
  }

  async requestAdminDocumentAccess(input: RequestAdminDocumentAccessInput): Promise<{
    document: VerificationDocumentView;
    access: {
      mode: DocumentAccessMode;
      expiresAt: Date;
      expiresInSeconds: number;
      temporaryAccessPath: string;
    };
  }> {
    const doc = await verificationRepository.findDocumentById(input.documentId);
    if (!doc) {
      throw new NotFoundError('Verification document not found');
    }

    const grant = signedDocumentAccessService.createGrant({
      documentId: doc.id,
      actorAdminId: input.adminUserId,
      mode: input.mode,
    });

    await auditService.record({
      eventType:
        input.mode === 'download'
          ? 'VERIFICATION_DOCUMENT_DOWNLOAD_GRANTED'
          : 'VERIFICATION_DOCUMENT_VIEW_GRANTED',
      entityType: 'VerificationDocument',
      entityId: doc.id,
      actorId: input.adminUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: doc.professionalProfileId,
        documentType: doc.documentType,
        version: doc.version,
        mode: input.mode,
        expiresInSeconds: grant.expiresInSeconds,
      },
    });

    return {
      document: toVerificationDocumentView(doc),
      access: {
        mode: grant.mode,
        expiresAt: grant.expiresAt,
        expiresInSeconds: grant.expiresInSeconds,
        temporaryAccessPath: grant.temporaryAccessPath,
      },
    };
  }

  async accessAdminDocumentContent(input: AccessAdminDocumentContentInput): Promise<{
    content: Buffer;
    mimeType: string;
    originalFileName: string;
    mode: DocumentAccessMode;
  }> {
    // 1. Validate HMAC signature and expiration bound to this admin and document
    signedDocumentAccessService.verifyGrant({
      documentId: input.documentId,
      actorAdminId: input.adminUserId,
      mode: input.mode,
      expiresEpochMs: input.expiresEpochMs,
      signature: input.signature,
    });

    const doc = await verificationRepository.findDocumentById(input.documentId);
    if (!doc) {
      throw new NotFoundError('Verification document not found');
    }

    let stored: Awaited<ReturnType<IPrivateDocumentStorageProvider['getObject']>>;
    try {
      stored = await this.storage.getObject(doc.storageKey);
    } catch (storageErr: unknown) {
      throw mapStorageOperationError(
        storageErr,
        'Private document storage is temporarily unavailable; unable to retrieve document',
        {
          eventType: 'STORAGE_DOWNLOAD_FAILED',
          documentId: doc.id,
          professionalProfileId: doc.professionalProfileId,
          documentType: doc.documentType,
          version: doc.version,
          requestId: input.requestId ?? null,
        },
      );
    }

    if (!stored) {
      throw new NotFoundError('Verification document binary content not found in private storage');
    }

    // Verify cryptographic SHA-256 integrity over the actual retrieved bytes
    // rather than trusting bucket metadata alone.
    const actualChecksumSha256 = crypto.createHash('sha256').update(stored.content).digest('hex');
    if (actualChecksumSha256 !== doc.checksumSha256) {
      emitStorageStructuredLog(
        'error',
        {
          eventType: 'STORAGE_INTEGRITY_MISMATCH',
          documentId: doc.id,
          professionalProfileId: doc.professionalProfileId,
          documentType: doc.documentType,
          version: doc.version,
          expectedChecksumSha256: doc.checksumSha256,
          actualChecksumSha256,
          requestId: input.requestId ?? null,
        },
        'Verification document SHA-256 checksum mismatch — refusing to serve corrupted file',
      );

      await auditService.record({
        eventType: 'VERIFICATION_DOCUMENT_INTEGRITY_FAILED',
        entityType: 'VerificationDocument',
        entityId: doc.id,
        actorId: input.adminUserId,
        actorType: 'ADMIN',
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: {
          professionalProfileId: doc.professionalProfileId,
          documentType: doc.documentType,
          version: doc.version,
          expectedChecksumSha256: doc.checksumSha256,
          actualChecksumSha256,
        },
      });

      throw new InternalServerError('Verification document integrity check failed');
    }

    // Audit actual document view/download access
    await auditService.record({
      eventType:
        input.mode === 'download'
          ? 'VERIFICATION_DOCUMENT_DOWNLOADED_BY_ADMIN'
          : 'VERIFICATION_DOCUMENT_VIEWED_BY_ADMIN',
      entityType: 'VerificationDocument',
      entityId: doc.id,
      actorId: input.adminUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: doc.professionalProfileId,
        documentType: doc.documentType,
        version: doc.version,
        mode: input.mode,
      },
    });

    return {
      content: stored.content,
      mimeType: doc.mimeType,
      originalFileName: doc.originalFileName,
      mode: input.mode,
    };
  }

  async approveSubmission(input: ApproveVerificationInput): Promise<AdminSubmissionDetailView> {
    const existing = await verificationRepository.findSubmissionByIdWithDetails(input.submissionId);
    if (!existing) {
      throw new NotFoundError('Verification submission not found');
    }

    if (existing.status !== 'PENDING') {
      throw new ConflictError(
        `Cannot approve submission: current status is ${existing.status} (must be PENDING)`,
      );
    }

    const { biValid, licenseValid, certificateValid, photoValid, consistent } = input.checklist;
    if (!biValid || !licenseValid || !certificateValid || !photoValid || !consistent) {
      throw new ValidationError(
        'Cannot approve verification submission unless all 5 administrative checklist criteria are satisfied',
        [
          {
            field: 'checklist',
            message:
              'All checklist items (biValid, licenseValid, certificateValid, photoValid, consistent) must be true for approval',
          },
        ],
      );
    }

    const approved = await verificationRepository.approveSubmissionAtomic({
      submissionId: existing.id,
      professionalProfileId: existing.professionalProfileId,
      submittedAt: existing.submittedAt,
      decidedByAdminId: input.adminUserId,
      checklist: input.checklist,
      notes: input.notes,
    });

    await auditService.record({
      eventType: 'VERIFICATION_APPROVED',
      entityType: 'VerificationSubmission',
      entityId: approved.id,
      actorId: input.adminUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: approved.professionalProfileId,
        attemptNumber: approved.attemptNumber,
        reviewDurationSeconds: approved.reviewDurationSeconds,
        checklist: input.checklist,
      },
    });

    return toAdminSubmissionDetailView(approved);
  }

  async rejectSubmission(input: RejectVerificationInput): Promise<AdminSubmissionDetailView> {
    const existing = await verificationRepository.findSubmissionByIdWithDetails(input.submissionId);
    if (!existing) {
      throw new NotFoundError('Verification submission not found');
    }

    if (existing.status !== 'PENDING') {
      throw new ConflictError(
        `Cannot reject submission: current status is ${existing.status} (must be PENDING)`,
      );
    }

    const trimmedExplanation = input.explanation.trim();
    if (!trimmedExplanation) {
      throw new ValidationError('Rejection explanation is required', [
        { field: 'explanation', message: 'Rejection explanation cannot be empty' },
      ]);
    }

    const checklist: VerificationChecklist = {
      biValid: input.checklist?.biValid ?? false,
      licenseValid: input.checklist?.licenseValid ?? false,
      certificateValid: input.checklist?.certificateValid ?? false,
      photoValid: input.checklist?.photoValid ?? false,
      consistent: input.checklist?.consistent ?? false,
    };

    const rejected = await verificationRepository.rejectSubmissionAtomic({
      submissionId: existing.id,
      professionalProfileId: existing.professionalProfileId,
      submittedAt: existing.submittedAt,
      decidedByAdminId: input.adminUserId,
      rejectionReason: input.reason,
      rejectionExplanation: trimmedExplanation,
      checklist,
      notes: input.notes,
    });

    await auditService.record({
      eventType: 'VERIFICATION_REJECTED',
      entityType: 'VerificationSubmission',
      entityId: rejected.id,
      actorId: input.adminUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: rejected.professionalProfileId,
        attemptNumber: rejected.attemptNumber,
        rejectionReason: input.reason,
        reviewDurationSeconds: rejected.reviewDurationSeconds,
        checklist,
      },
    });

    return toAdminSubmissionDetailView(rejected);
  }
}

export const verificationUseCases = new VerificationUseCases();
