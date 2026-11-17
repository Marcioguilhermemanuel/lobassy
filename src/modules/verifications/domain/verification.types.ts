import type {
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalSpecialty,
  User,
  VerificationDecision,
  VerificationDecisionType as PrismaDecisionType,
  VerificationDocument,
  VerificationDocumentType as PrismaDocumentType,
  VerificationRejectionReason as PrismaRejectionReason,
  VerificationStatus,
  VerificationSubmission,
  VerificationSubmissionDocument,
  VerificationSubmissionStatus as PrismaSubmissionStatus,
} from '@prisma/client';

export type VerificationDocumentType = PrismaDocumentType;
export const VerificationDocumentType = {
  IDENTITY_CARD: 'IDENTITY_CARD' as const,
  PROFESSIONAL_LICENSE: 'PROFESSIONAL_LICENSE' as const,
  TRAINING_CERTIFICATE: 'TRAINING_CERTIFICATE' as const,
  PASSPORT_PHOTO: 'PASSPORT_PHOTO' as const,
};

export const REQUIRED_DOCUMENT_TYPES: readonly VerificationDocumentType[] = [
  'IDENTITY_CARD',
  'PROFESSIONAL_LICENSE',
  'TRAINING_CERTIFICATE',
  'PASSPORT_PHOTO',
] as const;

export type VerificationSubmissionStatus = PrismaSubmissionStatus;
export const VerificationSubmissionStatus = {
  PENDING: 'PENDING' as const,
  APPROVED: 'APPROVED' as const,
  REJECTED: 'REJECTED' as const,
};

export type VerificationDecisionType = PrismaDecisionType;
export const VerificationDecisionType = {
  APPROVED: 'APPROVED' as const,
  REJECTED: 'REJECTED' as const,
};

export type VerificationRejectionReason = PrismaRejectionReason;
export const VerificationRejectionReason = {
  DOCUMENT_ILLEGIBLE: 'DOCUMENT_ILLEGIBLE' as const,
  DOCUMENT_MISSING: 'DOCUMENT_MISSING' as const,
  DOCUMENT_INVALID_OR_EXPIRED: 'DOCUMENT_INVALID_OR_EXPIRED' as const,
  CATEGORY_INCOMPATIBLE: 'CATEGORY_INCOMPATIBLE' as const,
  CERTIFICATE_INCOMPATIBLE: 'CERTIFICATE_INCOMPATIBLE' as const,
  INCONSISTENT_INFORMATION: 'INCONSISTENT_INFORMATION' as const,
  INADEQUATE_PHOTO: 'INADEQUATE_PHOTO' as const,
  OTHER: 'OTHER' as const,
};

export const VERIFICATION_REJECTION_REASONS: readonly VerificationRejectionReason[] = [
  'DOCUMENT_ILLEGIBLE',
  'DOCUMENT_MISSING',
  'DOCUMENT_INVALID_OR_EXPIRED',
  'CATEGORY_INCOMPATIBLE',
  'CERTIFICATE_INCOMPATIBLE',
  'INCONSISTENT_INFORMATION',
  'INADEQUATE_PHOTO',
  'OTHER',
] as const;

export interface VerificationChecklist {
  biValid: boolean;
  licenseValid: boolean;
  certificateValid: boolean;
  photoValid: boolean;
  consistent: boolean;
}

/**
 * Safe document metadata view.
 * NEVER includes internal storageKey or direct storage URLs.
 */
export interface VerificationDocumentView {
  id: string;
  professionalProfileId: string;
  documentType: VerificationDocumentType;
  version: number;
  isCurrent: boolean;
  originalFileName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
  uploadedByUserId: string;
  replacedAt: Date | null;
  createdAt: Date;
}

export interface VerificationSubmissionItemView {
  id: string;
  documentId: string;
  documentType: VerificationDocumentType;
  documentVersion: number;
  document: VerificationDocumentView;
}

export interface VerificationDecisionView {
  id: string;
  submissionId: string;
  professionalProfileId: string;
  decidedByAdminId: string;
  decision: VerificationDecisionType;
  rejectionReason: VerificationRejectionReason | null;
  rejectionExplanation: string | null;
  notes: string | null;
  checklist: VerificationChecklist;
  decidedAt: Date;
}

export interface VerificationSubmissionView {
  id: string;
  professionalProfileId: string;
  submittedByUserId: string;
  attemptNumber: number;
  status: VerificationSubmissionStatus;
  submittedAt: Date;
  reviewedAt: Date | null;
  reviewDurationSeconds: number | null;
  documents: VerificationSubmissionItemView[];
  decision: VerificationDecisionView | null;
}

export interface ProfessionalVerificationOverview {
  professionalProfileId: string;
  verificationStatus: VerificationStatus;
  isVerified: boolean;
  canUploadOrReplaceDocuments: boolean;
  canSubmit: boolean;
  missingDocumentTypes: VerificationDocumentType[];
  currentDocuments: VerificationDocumentView[];
  latestSubmission: VerificationSubmissionView | null;
  latestDecision: VerificationDecisionView | null;
  submissionsHistory: VerificationSubmissionView[];
}

export type SubmissionWithRelations = VerificationSubmission & {
  documents: (VerificationSubmissionDocument & {
    document: VerificationDocument;
  })[];
  decision: VerificationDecision | null;
};

export type SubmissionWithProfessionalAndRelations = SubmissionWithRelations & {
  professionalProfile: ProfessionalProfile & {
    user: User;
    category: ProfessionalCategory | null;
    specialty: ProfessionalSpecialty | null;
  };
};

export interface AdminSubmissionDetailView {
  submission: VerificationSubmissionView;
  professional: {
    profileId: string;
    userId: string;
    name: string;
    email: string;
    phone: string | null;
    verificationStatus: VerificationStatus;
    municipality: string | null;
    zone: string | null;
    yearsOfExperience: number | null;
    category: { id: string; name: string; slug: string; isActive: boolean } | null;
    specialty: { id: string; name: string; slug: string; isActive: boolean } | null;
  };
}

export function toVerificationDocumentView(doc: VerificationDocument): VerificationDocumentView {
  return {
    id: doc.id,
    professionalProfileId: doc.professionalProfileId,
    documentType: doc.documentType,
    version: doc.version,
    isCurrent: doc.isCurrent,
    originalFileName: doc.originalFileName,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    checksumSha256: doc.checksumSha256,
    uploadedByUserId: doc.uploadedByUserId,
    replacedAt: doc.replacedAt,
    createdAt: doc.createdAt,
  };
}

export function toVerificationDecisionView(
  decision: VerificationDecision,
): VerificationDecisionView {
  return {
    id: decision.id,
    submissionId: decision.submissionId,
    professionalProfileId: decision.professionalProfileId,
    decidedByAdminId: decision.decidedByAdminId,
    decision: decision.decision,
    rejectionReason: decision.rejectionReason,
    rejectionExplanation: decision.rejectionExplanation,
    notes: decision.notes,
    checklist: {
      biValid: decision.checklistBiValid,
      licenseValid: decision.checklistLicenseValid,
      certificateValid: decision.checklistCertificateValid,
      photoValid: decision.checklistPhotoValid,
      consistent: decision.checklistConsistent,
    },
    decidedAt: decision.decidedAt,
  };
}

export function toVerificationSubmissionView(
  sub: SubmissionWithRelations,
): VerificationSubmissionView {
  return {
    id: sub.id,
    professionalProfileId: sub.professionalProfileId,
    submittedByUserId: sub.submittedByUserId,
    attemptNumber: sub.attemptNumber,
    status: sub.status,
    submittedAt: sub.submittedAt,
    reviewedAt: sub.reviewedAt,
    reviewDurationSeconds: sub.reviewDurationSeconds,
    documents: sub.documents.map((item) => ({
      id: item.id,
      documentId: item.documentId,
      documentType: item.documentType,
      documentVersion: item.documentVersion,
      document: toVerificationDocumentView(item.document),
    })),
    decision: sub.decision ? toVerificationDecisionView(sub.decision) : null,
  };
}

export function toAdminSubmissionDetailView(
  sub: SubmissionWithProfessionalAndRelations,
): AdminSubmissionDetailView {
  const prof = sub.professionalProfile;
  return {
    submission: toVerificationSubmissionView(sub),
    professional: {
      profileId: prof.id,
      userId: prof.userId,
      name: prof.user.name,
      email: prof.user.email,
      phone: prof.user.phone,
      verificationStatus: prof.verificationStatus,
      municipality: prof.municipality,
      zone: prof.zone,
      yearsOfExperience: prof.yearsOfExperience,
      category: prof.category
        ? {
            id: prof.category.id,
            name: prof.category.name,
            slug: prof.category.slug,
            isActive: prof.category.isActive,
          }
        : null,
      specialty: prof.specialty
        ? {
            id: prof.specialty.id,
            name: prof.specialty.name,
            slug: prof.specialty.slug,
            isActive: prof.specialty.isActive,
          }
        : null,
    },
  };
}
