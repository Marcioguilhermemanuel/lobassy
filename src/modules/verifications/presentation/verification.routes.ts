import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import { verificationUseCases } from '../application/verification.use-cases.js';
import {
  AccessAdminDocumentContentQuerySchema,
  ApproveVerificationBodySchema,
  DocumentIdParamSchema,
  DocumentTypeParamSchema,
  ListMyDocumentsQuerySchema,
  ProfessionalIdParamSchema,
  RejectVerificationBodySchema,
  ReplaceVerificationDocumentByTypeBodySchema,
  RequestAdminDocumentAccessBodySchema,
  SubmissionIdParamSchema,
  SubmitVerificationBodySchema,
  UploadVerificationDocumentBodySchema,
} from './verification.schemas.js';

/**
 * 15 MB HTTP body limit on document upload endpoints to accommodate JSON + Base64
 * encoding overhead for a binary file up to 10 MB (decoded binary size is strictly
 * enforced at <= 10 MB inside validateAndInspectDocumentFile).
 */
const UPLOAD_BODY_LIMIT_BYTES = 15 * 1024 * 1024;

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function verificationRoutes(app: FastifyInstance): Promise<void> {
  // =========================================================================
  // ETAPA A — Professional Verification & Document Management (PROFESSIONAL)
  // =========================================================================

  const handleUploadDocument = async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = UploadVerificationDocumentBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(
        'Verification document upload validation failed',
        mapZodIssues(parsed.error.errors),
      );
    }

    const document = await verificationUseCases.uploadOrReplaceDocument({
      userId: req.user.id,
      documentType: parsed.data.documentType,
      fileName: parsed.data.fileName,
      mimeType: parsed.data.mimeType,
      content: parsed.data.contentBase64,
      ipAddress: req.ip,
      requestId: req.id,
    });

    const statusCode = document.version === 1 ? 201 : 200;
    return reply.status(statusCode).send(createSuccessResponse({ document }, req.id));
  };

  const handleUploadDocumentByTypeParam = async (req: FastifyRequest, reply: FastifyReply) => {
    const paramParsed = DocumentTypeParamSchema.safeParse(req.params);
    if (!paramParsed.success) {
      throw new ValidationError(
        'Invalid document type parameter',
        mapZodIssues(paramParsed.error.errors),
      );
    }

    const bodyParsed = ReplaceVerificationDocumentByTypeBodySchema.safeParse(req.body);
    if (!bodyParsed.success) {
      throw new ValidationError(
        'Verification document upload validation failed',
        mapZodIssues(bodyParsed.error.errors),
      );
    }

    const document = await verificationUseCases.uploadOrReplaceDocument({
      userId: req.user.id,
      documentType: paramParsed.data.documentType,
      fileName: bodyParsed.data.fileName,
      mimeType: bodyParsed.data.mimeType,
      content: bodyParsed.data.contentBase64,
      ipAddress: req.ip,
      requestId: req.id,
    });

    const statusCode = document.version === 1 ? 201 : 200;
    return reply.status(statusCode).send(createSuccessResponse({ document }, req.id));
  };

  const handleListMyDocuments = async (req: FastifyRequest, reply: FastifyReply) => {
    const queryParsed = ListMyDocumentsQuerySchema.safeParse(req.query ?? {});
    if (!queryParsed.success) {
      throw new ValidationError('Invalid query parameters', mapZodIssues(queryParsed.error.errors));
    }

    const result = await verificationUseCases.listMyDocuments(req.user.id, {
      includeHistory: queryParsed.data.includeHistory,
    });

    return reply.status(200).send(createSuccessResponse(result, req.id));
  };

  app.post(
    '/professionals/me/verification/documents',
    {
      bodyLimit: UPLOAD_BODY_LIMIT_BYTES,
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'Upload or replace a professional verification document',
      },
    },
    handleUploadDocument,
  );

  app.post(
    '/professionals/me/documents',
    {
      bodyLimit: UPLOAD_BODY_LIMIT_BYTES,
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'Upload or replace a professional verification document',
      },
    },
    handleUploadDocument,
  );

  app.put(
    '/professionals/me/verification/documents/:documentType',
    {
      bodyLimit: UPLOAD_BODY_LIMIT_BYTES,
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'Upload or replace a specific verification document type',
      },
    },
    handleUploadDocumentByTypeParam,
  );

  app.put(
    '/professionals/me/documents/:documentType',
    {
      bodyLimit: UPLOAD_BODY_LIMIT_BYTES,
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'Upload or replace a specific verification document type',
      },
    },
    handleUploadDocumentByTypeParam,
  );

  app.get(
    '/professionals/me/verification/documents',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'List authenticated professional verification documents (safe metadata only)',
      },
    },
    handleListMyDocuments,
  );

  app.get(
    '/professionals/me/documents',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'List authenticated professional verification documents (safe metadata only)',
      },
    },
    handleListMyDocuments,
  );

  app.get(
    '/professionals/me/verification',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary:
          'Get authenticated professional verification status, current documents, rejection details, and submission history',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const verification = await verificationUseCases.getMyVerificationOverview(req.user.id);
      return reply.status(200).send(createSuccessResponse({ verification }, req.id));
    },
  );

  app.post(
    '/professionals/me/verification/submit',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Verification'],
        summary: 'Submit all 4 mandatory verification documents for administrative review',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.body !== undefined && req.body !== null) {
        const parsed = SubmitVerificationBodySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError(
            'Invalid submission request body',
            mapZodIssues(parsed.error.errors),
          );
        }
      }

      const submission = await verificationUseCases.submitMyVerification({
        userId: req.user.id,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(201).send(createSuccessResponse({ submission }, req.id));
    },
  );

  // Explicit IDOR & Privacy Guards: block any non-admin attempt to access documents or verification of a professional by ID
  app.get(
    '/professionals/:professionalId/verification/documents',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Verification'],
        summary: 'Direct access to another professional verification documents is forbidden',
      },
    },
    () => {
      throw new ForbiddenError(
        'Access denied: verification documents are private and cannot be accessed by professional ID',
      );
    },
  );

  app.get(
    '/professionals/:professionalId/documents',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Verification'],
        summary: 'Direct access to another professional verification documents is forbidden',
      },
    },
    () => {
      throw new ForbiddenError(
        'Access denied: verification documents are private and cannot be accessed by professional ID',
      );
    },
  );

  app.post(
    '/professionals/:professionalId/verification/documents',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Verification'],
        summary: 'Direct upload to another professional profile by ID is forbidden',
      },
    },
    () => {
      throw new ForbiddenError(
        'Access denied: cannot upload verification documents for an arbitrary professional ID',
      );
    },
  );

  // =========================================================================
  // ETAPA B — Administrative Moderation Routes (ADMIN role only)
  // =========================================================================

  app.get(
    '/admin/verifications/pending',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary: 'List all pending professional verification submissions',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const submissions = await verificationUseCases.listPendingSubmissionsForAdmin();
      return reply.status(200).send(createSuccessResponse({ submissions }, req.id));
    },
  );

  app.get(
    '/admin/verifications/:submissionId',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary: 'Get detailed information for a specific verification submission',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = SubmissionIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError('Invalid submission ID', mapZodIssues(paramParsed.error.errors));
      }

      const detail = await verificationUseCases.getSubmissionForAdmin(
        paramParsed.data.submissionId,
      );
      return reply.status(200).send(createSuccessResponse(detail, req.id));
    },
  );

  app.get(
    '/admin/professionals/:professionalId/verification-history',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary:
          'Get complete verification, document version, and decision history for a professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = ProfessionalIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError(
          'Invalid professional ID',
          mapZodIssues(paramParsed.error.errors),
        );
      }

      const history = await verificationUseCases.getProfessionalVerificationHistoryForAdmin(
        paramParsed.data.professionalId,
      );
      return reply.status(200).send(createSuccessResponse({ history }, req.id));
    },
  );

  app.post(
    '/admin/verifications/documents/:documentId/access',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary:
          'Generate a temporary signed access grant to view or download a verification document',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = DocumentIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError('Invalid document ID', mapZodIssues(paramParsed.error.errors));
      }

      const bodyParsed = RequestAdminDocumentAccessBodySchema.safeParse(req.body ?? {});
      if (!bodyParsed.success) {
        throw new ValidationError(
          'Invalid document access request body',
          mapZodIssues(bodyParsed.error.errors),
        );
      }

      const mode = bodyParsed.data?.mode ?? 'view';

      const result = await verificationUseCases.requestAdminDocumentAccess({
        adminUserId: req.user.id,
        documentId: paramParsed.data.documentId,
        mode,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/admin/verifications/documents/:documentId/content',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary: 'Access private document binary content using a temporary signed grant',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = DocumentIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError('Invalid document ID', mapZodIssues(paramParsed.error.errors));
      }

      const queryParsed = AccessAdminDocumentContentQuerySchema.safeParse(req.query);
      if (!queryParsed.success) {
        throw new ValidationError(
          'Invalid or missing temporary access parameters',
          mapZodIssues(queryParsed.error.errors),
        );
      }

      const result = await verificationUseCases.accessAdminDocumentContent({
        adminUserId: req.user.id,
        documentId: paramParsed.data.documentId,
        mode: queryParsed.data.mode,
        expiresEpochMs: queryParsed.data.expires,
        signature: queryParsed.data.sig,
        ipAddress: req.ip,
        requestId: req.id,
      });

      const disposition =
        result.mode === 'download'
          ? `attachment; filename="${result.originalFileName}"`
          : `inline; filename="${result.originalFileName}"`;

      return reply
        .status(200)
        .header('Content-Type', result.mimeType)
        .header('Content-Disposition', disposition)
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .header('X-Content-Type-Options', 'nosniff')
        .send(result.content);
    },
  );

  app.post(
    '/admin/verifications/:submissionId/approve',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary: 'Approve a pending professional verification submission',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = SubmissionIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError('Invalid submission ID', mapZodIssues(paramParsed.error.errors));
      }

      const bodyParsed = ApproveVerificationBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        throw new ValidationError(
          'Approval validation failed',
          mapZodIssues(bodyParsed.error.errors),
        );
      }

      const detail = await verificationUseCases.approveSubmission({
        adminUserId: req.user.id,
        submissionId: paramParsed.data.submissionId,
        checklist: bodyParsed.data.checklist,
        notes: bodyParsed.data.notes,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(detail, req.id));
    },
  );

  app.post(
    '/admin/verifications/:submissionId/reject',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Verifications'],
        summary:
          'Reject a pending professional verification submission with mandatory reason and explanation',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParsed = SubmissionIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new ValidationError('Invalid submission ID', mapZodIssues(paramParsed.error.errors));
      }

      const bodyParsed = RejectVerificationBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        throw new ValidationError(
          'Rejection validation failed',
          mapZodIssues(bodyParsed.error.errors),
        );
      }

      const detail = await verificationUseCases.rejectSubmission({
        adminUserId: req.user.id,
        submissionId: paramParsed.data.submissionId,
        reason: bodyParsed.data.reason,
        explanation: bodyParsed.data.explanation,
        checklist: bodyParsed.data.checklist,
        notes: bodyParsed.data.notes,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(detail, req.id));
    },
  );

  return Promise.resolve();
}
