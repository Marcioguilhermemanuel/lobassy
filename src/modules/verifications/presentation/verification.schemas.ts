import { z } from 'zod';

export const VerificationDocumentTypeSchema = z.enum([
  'IDENTITY_CARD',
  'PROFESSIONAL_LICENSE',
  'TRAINING_CERTIFICATE',
  'PASSPORT_PHOTO',
]);

export const VerificationRejectionReasonSchema = z.enum([
  'DOCUMENT_ILLEGIBLE',
  'DOCUMENT_MISSING',
  'DOCUMENT_INVALID_OR_EXPIRED',
  'CATEGORY_INCOMPATIBLE',
  'CERTIFICATE_INCOMPATIBLE',
  'INCONSISTENT_INFORMATION',
  'INADEQUATE_PHOTO',
  'OTHER',
]);

export const UploadVerificationDocumentBodySchema = z
  .object({
    documentType: VerificationDocumentTypeSchema,
    fileName: z
      .string()
      .trim()
      .min(1, 'File name is required')
      .max(255, 'File name cannot exceed 255 characters'),
    mimeType: z
      .string()
      .trim()
      .min(1, 'MIME type cannot be empty')
      .max(100, 'MIME type cannot exceed 100 characters')
      .optional(),
    contentBase64: z.string().min(1, 'Document base64 content is required'),
  })
  .strict();

export const ReplaceVerificationDocumentByTypeBodySchema = z
  .object({
    fileName: z
      .string()
      .trim()
      .min(1, 'File name is required')
      .max(255, 'File name cannot exceed 255 characters'),
    mimeType: z
      .string()
      .trim()
      .min(1, 'MIME type cannot be empty')
      .max(100, 'MIME type cannot exceed 100 characters')
      .optional(),
    contentBase64: z.string().min(1, 'Document base64 content is required'),
  })
  .strict();

export const DocumentTypeParamSchema = z
  .object({
    documentType: VerificationDocumentTypeSchema,
  })
  .strict();

export const ListMyDocumentsQuerySchema = z
  .object({
    includeHistory: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
  })
  .strict();

export const SubmitVerificationBodySchema = z.object({}).strict().optional();

export const SubmissionIdParamSchema = z
  .object({
    submissionId: z.string().uuid('Invalid submission UUID'),
  })
  .strict();

export const DocumentIdParamSchema = z
  .object({
    documentId: z.string().uuid('Invalid document UUID'),
  })
  .strict();

export const ProfessionalIdParamSchema = z
  .object({
    professionalId: z.string().uuid('Invalid professional UUID'),
  })
  .strict();

export const RequestAdminDocumentAccessBodySchema = z
  .object({
    mode: z.enum(['view', 'download']).default('view'),
  })
  .strict()
  .optional();

export const AccessAdminDocumentContentQuerySchema = z
  .object({
    mode: z.enum(['view', 'download']),
    expires: z.coerce.number().int().positive('Invalid expiration timestamp'),
    sig: z.string().min(32, 'Invalid signature').max(128, 'Invalid signature'),
  })
  .strict();

export const VerificationChecklistSchema = z
  .object({
    biValid: z.boolean(),
    licenseValid: z.boolean(),
    certificateValid: z.boolean(),
    photoValid: z.boolean(),
    consistent: z.boolean(),
  })
  .strict();

export const ApproveVerificationBodySchema = z
  .object({
    checklist: VerificationChecklistSchema,
    notes: z.string().trim().max(2000, 'Notes cannot exceed 2000 characters').nullable().optional(),
  })
  .strict();

export const RejectVerificationBodySchema = z
  .object({
    reason: VerificationRejectionReasonSchema,
    explanation: z
      .string()
      .trim()
      .min(1, 'Rejection explanation is mandatory')
      .max(2000, 'Rejection explanation cannot exceed 2000 characters'),
    checklist: VerificationChecklistSchema.partial().optional(),
    notes: z.string().trim().max(2000, 'Notes cannot exceed 2000 characters').nullable().optional(),
  })
  .strict();
