import {
  Prisma,
  type PrismaClient,
  type VerificationDecision,
  type VerificationDocument,
  type VerificationDocumentType,
  type VerificationRejectionReason,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';
import {
  buildVerificationOutboxKey,
  CURRENT_OUTBOX_SCHEMA_VERSION,
} from '../../notifications/domain/notification.types.js';
import { enqueueOutboxEventInTx } from '../../notifications/infrastructure/outbox.repository.js';
import type {
  SubmissionWithProfessionalAndRelations,
  SubmissionWithRelations,
  VerificationChecklist,
} from '../domain/verification.types.js';

export interface SaveNewDocumentVersionData {
  professionalProfileId: string;
  uploadedByUserId: string;
  documentType: VerificationDocumentType;
  version: number;
  storageKey: string;
  originalFileName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
}

export interface CreateSubmissionData {
  professionalProfileId: string;
  submittedByUserId: string;
  documents: {
    id: string;
    documentType: VerificationDocumentType;
    version: number;
  }[];
}

export interface ApproveSubmissionData {
  submissionId: string;
  professionalProfileId: string;
  submittedAt: Date;
  decidedByAdminId: string;
  checklist: VerificationChecklist;
  notes?: string | null | undefined;
}

export interface RejectSubmissionData {
  submissionId: string;
  professionalProfileId: string;
  submittedAt: Date;
  decidedByAdminId: string;
  rejectionReason: VerificationRejectionReason;
  rejectionExplanation: string;
  checklist: VerificationChecklist;
  notes?: string | null | undefined;
}

const submissionInclude = {
  documents: {
    include: {
      document: true,
    },
    orderBy: {
      documentType: 'asc' as const,
    },
  },
  decision: true,
};

const submissionWithProfessionalInclude = {
  ...submissionInclude,
  professionalProfile: {
    include: {
      user: true,
      category: true,
      specialty: true,
    },
  },
};

function isSerializationOrUniqueConflict(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2002' || err.code === 'P2034';
  }
  if (err instanceof Error) {
    return err.message.includes('40001') || err.message.includes('could not serialize access');
  }
  return false;
}

export class VerificationRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async getNextDocumentVersionNumber(
    professionalProfileId: string,
    documentType: VerificationDocumentType,
  ): Promise<number> {
    const latest = await this.db.verificationDocument.findFirst({
      where: {
        professionalProfileId,
        documentType,
      },
      orderBy: {
        version: 'desc',
      },
      select: {
        version: true,
      },
    });

    return (latest?.version ?? 0) + 1;
  }

  async saveNewDocumentVersion(
    data: SaveNewDocumentVersionData,
  ): Promise<{ document: VerificationDocument; previousVersion: number | null }> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          const [profile, currentDoc, latestDoc] = await Promise.all([
            tx.professionalProfile.findUnique({
              where: { id: data.professionalProfileId },
              select: { id: true, verificationStatus: true },
            }),
            tx.verificationDocument.findFirst({
              where: {
                professionalProfileId: data.professionalProfileId,
                documentType: data.documentType,
                isCurrent: true,
              },
            }),
            tx.verificationDocument.findFirst({
              where: {
                professionalProfileId: data.professionalProfileId,
                documentType: data.documentType,
              },
              orderBy: { version: 'desc' },
            }),
          ]);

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

          // Strict consistency guarantee: the DB row version MUST match the version
          // encoded inside data.storageKey (never silently bump version out of sync).
          const expectedNextVersion = (latestDoc?.version ?? 0) + 1;
          if (expectedNextVersion !== data.version) {
            throw new ConflictError(
              'Concurrent verification document upload detected; please retry upload',
            );
          }

          const now = new Date();

          if (currentDoc) {
            await tx.verificationDocument.update({
              where: { id: currentDoc.id },
              data: {
                isCurrent: false,
                replacedAt: now,
              },
            });
          }

          const created = await tx.verificationDocument.create({
            data: {
              professionalProfileId: data.professionalProfileId,
              uploadedByUserId: data.uploadedByUserId,
              documentType: data.documentType,
              version: data.version,
              isCurrent: true,
              storageKey: data.storageKey,
              originalFileName: data.originalFileName,
              mimeType: data.mimeType,
              sizeBytes: data.sizeBytes,
              checksumSha256: data.checksumSha256,
            },
          });

          return {
            document: created,
            previousVersion: currentDoc?.version ?? null,
          };
        },
        {
          maxWait: 10_000,
          timeout: 20_000,
        },
      );
    } catch (err: unknown) {
      if (
        err instanceof ConflictError ||
        err instanceof ForbiddenError ||
        err instanceof NotFoundError
      ) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError(
          'Concurrent verification document upload detected; please retry upload',
        );
      }
      throw err;
    }
  }

  async listDocumentsByProfessionalProfileId(
    professionalProfileId: string,
    options?: { onlyCurrent?: boolean | undefined },
  ): Promise<VerificationDocument[]> {
    return this.db.verificationDocument.findMany({
      where: {
        professionalProfileId,
        ...(options?.onlyCurrent ? { isCurrent: true } : {}),
      },
      orderBy: [{ documentType: 'asc' }, { version: 'desc' }],
    });
  }

  async findDocumentById(documentId: string): Promise<VerificationDocument | null> {
    return this.db.verificationDocument.findUnique({
      where: { id: documentId },
    });
  }

  async createSubmissionAtomic(data: CreateSubmissionData): Promise<SubmissionWithRelations> {
    try {
      const createdId = await this.db.$transaction(
        async (tx) => {
          // Conditional state transition: only allow NOT_SUBMITTED or REJECTED -> PENDING
          const [updatedProfile, lastSub] = await Promise.all([
            tx.professionalProfile.updateMany({
              where: {
                id: data.professionalProfileId,
                verificationStatus: {
                  in: ['NOT_SUBMITTED', 'REJECTED'],
                },
              },
              data: {
                verificationStatus: 'PENDING',
              },
            }),
            tx.verificationSubmission.findFirst({
              where: { professionalProfileId: data.professionalProfileId },
              orderBy: { attemptNumber: 'desc' },
              select: { attemptNumber: true },
            }),
          ]);

          if (updatedProfile.count === 0) {
            throw new ConflictError(
              'Cannot submit verification: a submission is already pending or the profile is already approved',
            );
          }

          const nextAttempt = (lastSub?.attemptNumber ?? 0) + 1;

          const submission = await tx.verificationSubmission.create({
            data: {
              professionalProfileId: data.professionalProfileId,
              submittedByUserId: data.submittedByUserId,
              attemptNumber: nextAttempt,
              status: 'PENDING',
              documents: {
                create: data.documents.map((doc) => ({
                  documentId: doc.id,
                  documentType: doc.documentType,
                  documentVersion: doc.version,
                })),
              },
            },
            select: { id: true },
          });

          return submission.id;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const hydrated = await this.db.verificationSubmission.findUnique({
        where: { id: createdId },
        include: submissionInclude,
      });

      if (!hydrated) {
        throw new NotFoundError('Verification submission not found after creation');
      }

      return hydrated;
    } catch (err: unknown) {
      if (err instanceof ConflictError || err instanceof NotFoundError) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError(
          'A concurrent verification submission is already pending for this professional',
        );
      }
      throw err;
    }
  }

  async listSubmissionsByProfessionalProfileId(
    professionalProfileId: string,
  ): Promise<SubmissionWithRelations[]> {
    return this.db.verificationSubmission.findMany({
      where: { professionalProfileId },
      include: submissionInclude,
      orderBy: { attemptNumber: 'desc' },
    });
  }

  async listDecisionsByProfessionalProfileId(
    professionalProfileId: string,
  ): Promise<VerificationDecision[]> {
    return this.db.verificationDecision.findMany({
      where: { professionalProfileId },
      orderBy: { decidedAt: 'desc' },
    });
  }

  async listPendingSubmissions(): Promise<SubmissionWithProfessionalAndRelations[]> {
    return this.db.verificationSubmission.findMany({
      where: { status: 'PENDING' },
      include: submissionWithProfessionalInclude,
      orderBy: { submittedAt: 'asc' },
    });
  }

  async findSubmissionByIdWithDetails(
    submissionId: string,
  ): Promise<SubmissionWithProfessionalAndRelations | null> {
    return this.db.verificationSubmission.findUnique({
      where: { id: submissionId },
      include: submissionWithProfessionalInclude,
    });
  }

  async approveSubmissionAtomic(
    data: ApproveSubmissionData,
  ): Promise<SubmissionWithProfessionalAndRelations> {
    try {
      await this.db.$transaction(
        async (tx) => {
          const reviewedAt = new Date();
          const reviewDurationSeconds = Math.max(
            0,
            Math.floor((reviewedAt.getTime() - data.submittedAt.getTime()) / 1000),
          );

          // Conditional update on submission: must still be PENDING
          const existingSub = await tx.verificationSubmission.findUnique({
            where: { id: data.submissionId },
            select: {
              attemptNumber: true,
              professionalProfile: {
                select: { userId: true },
              },
            },
          });

          const updatedSub = await tx.verificationSubmission.updateMany({
            where: {
              id: data.submissionId,
              status: 'PENDING',
            },
            data: {
              status: 'APPROVED',
              reviewedAt,
              reviewDurationSeconds,
            },
          });

          if (updatedSub.count === 0) {
            throw new ConflictError(
              'Submission has already been reviewed or is no longer in PENDING status',
            );
          }

          // Conditional update on professional profile: must still be PENDING
          const updatedProf = await tx.professionalProfile.updateMany({
            where: {
              id: data.professionalProfileId,
              verificationStatus: 'PENDING',
            },
            data: {
              verificationStatus: 'APPROVED',
            },
          });

          if (updatedProf.count === 0) {
            throw new ConflictError(
              'Professional profile is no longer in PENDING verification state',
            );
          }

          const decision = await tx.verificationDecision.create({
            data: {
              submissionId: data.submissionId,
              professionalProfileId: data.professionalProfileId,
              decidedByAdminId: data.decidedByAdminId,
              decision: 'APPROVED',
              rejectionReason: null,
              rejectionExplanation: null,
              notes: data.notes ? data.notes.trim() : null,
              checklistBiValid: data.checklist.biValid,
              checklistLicenseValid: data.checklist.licenseValid,
              checklistCertificateValid: data.checklist.certificateValid,
              checklistPhotoValid: data.checklist.photoValid,
              checklistConsistent: data.checklist.consistent,
              decidedAt: reviewedAt,
            },
          });

          const profUserId = existingSub?.professionalProfile.userId;
          if (profUserId) {
            await enqueueOutboxEventInTx(tx, {
              eventType: 'PROFESSIONAL_VERIFICATION_APPROVED',
              aggregateType: 'VERIFICATION_SUBMISSION',
              aggregateId: data.submissionId,
              recipientUserId: profUserId,
              category: 'VERIFICATION_DECISIONS',
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              idempotencyKey: buildVerificationOutboxKey({
                submissionId: data.submissionId,
                decisionId: decision.id,
                recipientUserId: profUserId,
                eventType: 'PROFESSIONAL_VERIFICATION_APPROVED',
              }),
              payload: {
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                submissionId: data.submissionId,
                decisionId: decision.id,
                attemptNumber: existingSub.attemptNumber,
              },
              now: reviewedAt,
            });
          }
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const full = await this.db.verificationSubmission.findUnique({
        where: { id: data.submissionId },
        include: submissionWithProfessionalInclude,
      });

      if (!full) {
        throw new NotFoundError('Verification submission not found after approval');
      }

      return full;
    } catch (err: unknown) {
      if (err instanceof ConflictError || err instanceof NotFoundError) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError('Concurrent moderation decision detected for this submission');
      }
      throw err;
    }
  }

  async rejectSubmissionAtomic(
    data: RejectSubmissionData,
  ): Promise<SubmissionWithProfessionalAndRelations> {
    try {
      await this.db.$transaction(
        async (tx) => {
          const reviewedAt = new Date();
          const reviewDurationSeconds = Math.max(
            0,
            Math.floor((reviewedAt.getTime() - data.submittedAt.getTime()) / 1000),
          );

          // Conditional update on submission: must still be PENDING
          const existingSub = await tx.verificationSubmission.findUnique({
            where: { id: data.submissionId },
            select: {
              attemptNumber: true,
              professionalProfile: {
                select: { userId: true },
              },
            },
          });

          const updatedSub = await tx.verificationSubmission.updateMany({
            where: {
              id: data.submissionId,
              status: 'PENDING',
            },
            data: {
              status: 'REJECTED',
              reviewedAt,
              reviewDurationSeconds,
            },
          });

          if (updatedSub.count === 0) {
            throw new ConflictError(
              'Submission has already been reviewed or is no longer in PENDING status',
            );
          }

          // Conditional update on professional profile: must still be PENDING
          const updatedProf = await tx.professionalProfile.updateMany({
            where: {
              id: data.professionalProfileId,
              verificationStatus: 'PENDING',
            },
            data: {
              verificationStatus: 'REJECTED',
            },
          });

          if (updatedProf.count === 0) {
            throw new ConflictError(
              'Professional profile is no longer in PENDING verification state',
            );
          }

          const decision = await tx.verificationDecision.create({
            data: {
              submissionId: data.submissionId,
              professionalProfileId: data.professionalProfileId,
              decidedByAdminId: data.decidedByAdminId,
              decision: 'REJECTED',
              rejectionReason: data.rejectionReason,
              rejectionExplanation: data.rejectionExplanation.trim(),
              notes: data.notes ? data.notes.trim() : null,
              checklistBiValid: data.checklist.biValid,
              checklistLicenseValid: data.checklist.licenseValid,
              checklistCertificateValid: data.checklist.certificateValid,
              checklistPhotoValid: data.checklist.photoValid,
              checklistConsistent: data.checklist.consistent,
              decidedAt: reviewedAt,
            },
          });

          const profUserId = existingSub?.professionalProfile.userId;
          if (profUserId) {
            await enqueueOutboxEventInTx(tx, {
              eventType: 'PROFESSIONAL_VERIFICATION_REJECTED',
              aggregateType: 'VERIFICATION_SUBMISSION',
              aggregateId: data.submissionId,
              recipientUserId: profUserId,
              category: 'VERIFICATION_DECISIONS',
              schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
              idempotencyKey: buildVerificationOutboxKey({
                submissionId: data.submissionId,
                decisionId: decision.id,
                recipientUserId: profUserId,
                eventType: 'PROFESSIONAL_VERIFICATION_REJECTED',
              }),
              payload: {
                schemaVersion: CURRENT_OUTBOX_SCHEMA_VERSION,
                submissionId: data.submissionId,
                decisionId: decision.id,
                attemptNumber: existingSub.attemptNumber,
                rejectionReason: data.rejectionReason,
              },
              now: reviewedAt,
            });
          }
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 20_000,
        },
      );

      const full = await this.db.verificationSubmission.findUnique({
        where: { id: data.submissionId },
        include: submissionWithProfessionalInclude,
      });

      if (!full) {
        throw new NotFoundError('Verification submission not found after rejection');
      }

      return full;
    } catch (err: unknown) {
      if (err instanceof ConflictError || err instanceof NotFoundError) {
        throw err;
      }
      if (isSerializationOrUniqueConflict(err)) {
        throw new ConflictError('Concurrent moderation decision detected for this submission');
      }
      throw err;
    }
  }
}

export const verificationRepository = new VerificationRepository();
