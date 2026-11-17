import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import { profileUseCases } from '../application/profile.use-cases.js';
import {
  AdminModerationReasonBodySchema,
  ProfileIdParamSchema,
  UpdatePatientProfileSchema,
  UpdateProfessionalProfileSchema,
} from './profile.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function profileRoutes(app: FastifyInstance): Promise<void> {
  // =========================================================================
  // Patient Profile Routes (PATIENT role only)
  // =========================================================================

  const handleGetMyPatientProfile = async (req: FastifyRequest, reply: FastifyReply) => {
    const profile = await profileUseCases.getMyPatientProfile(req.user.id);
    return reply.status(200).send(createSuccessResponse({ profile }, req.id));
  };

  const handleUpdateMyPatientProfile = async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = UpdatePatientProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(
        'Patient profile update validation failed',
        mapZodIssues(parsed.error.errors),
      );
    }

    const profile = await profileUseCases.updateMyPatientProfile({
      userId: req.user.id,
      municipality: parsed.data.municipality,
      zone: parsed.data.zone,
      ipAddress: req.ip,
      requestId: req.id,
    });

    return reply.status(200).send(createSuccessResponse({ profile }, req.id));
  };

  app.get(
    '/patients/me',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Patients'],
        summary: 'Get authenticated patient profile',
      },
    },
    handleGetMyPatientProfile,
  );

  app.get(
    '/patients/me/profile',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Patients'],
        summary: 'Get authenticated patient profile',
      },
    },
    handleGetMyPatientProfile,
  );

  app.patch(
    '/patients/me',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Patients'],
        summary: 'Update authenticated patient profile',
      },
    },
    handleUpdateMyPatientProfile,
  );

  app.patch(
    '/patients/me/profile',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Patients'],
        summary: 'Update authenticated patient profile',
      },
    },
    handleUpdateMyPatientProfile,
  );

  // Explicit IDOR guard: block any attempt to read or modify a patient profile by arbitrary ID
  app.get(
    '/patients/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Patients'],
        summary: 'Direct patient profile access by ID is forbidden',
      },
    },
    () => {
      throw new ForbiddenError('Access denied: cannot view another patient profile by ID');
    },
  );

  app.patch(
    '/patients/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Patients'],
        summary: 'Direct patient profile modification by ID is forbidden',
      },
    },
    () => {
      throw new ForbiddenError('Access denied: cannot modify a patient profile by ID');
    },
  );

  // =========================================================================
  // Professional Profile Routes (PROFESSIONAL role for /me)
  // =========================================================================

  const handleGetMyProfessionalProfile = async (req: FastifyRequest, reply: FastifyReply) => {
    const profile = await profileUseCases.getMyProfessionalProfile(req.user.id);
    return reply.status(200).send(createSuccessResponse({ profile }, req.id));
  };

  const handleUpdateMyProfessionalProfile = async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = UpdateProfessionalProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(
        'Professional profile update validation failed',
        mapZodIssues(parsed.error.errors),
      );
    }

    const profile = await profileUseCases.updateMyProfessionalProfile({
      userId: req.user.id,
      categoryId: parsed.data.categoryId,
      specialtyId: parsed.data.specialtyId,
      municipality: parsed.data.municipality,
      zone: parsed.data.zone,
      yearsOfExperience: parsed.data.yearsOfExperience,
      publicPhotoUrl: parsed.data.publicPhotoUrl,
      publicContactEnabled: parsed.data.publicContactEnabled,
      isActive: parsed.data.isActive,
      ipAddress: req.ip,
      requestId: req.id,
    });

    return reply.status(200).send(createSuccessResponse({ profile }, req.id));
  };

  app.get(
    '/professionals/me',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Professionals'],
        summary: 'Get authenticated professional profile',
      },
    },
    handleGetMyProfessionalProfile,
  );

  app.get(
    '/professionals/me/profile',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Professionals'],
        summary: 'Get authenticated professional profile',
      },
    },
    handleGetMyProfessionalProfile,
  );

  app.patch(
    '/professionals/me',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Professionals'],
        summary: 'Update authenticated professional profile',
      },
    },
    handleUpdateMyProfessionalProfile,
  );

  app.patch(
    '/professionals/me/profile',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Professionals'],
        summary: 'Update authenticated professional profile',
      },
    },
    handleUpdateMyProfessionalProfile,
  );

  // Public view of an eligible professional profile (sanitized: respects publicContactEnabled, hides email/documents, includes active services, zones, and recurring weekly availability)
  app.get(
    '/professionals/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Professionals', 'Discovery & Search'],
        summary: 'Get public profile of an eligible professional',
        description:
          'Returns the consolidated public profile (public identity, classification, primary location, active services in Kwanza AOA, active coverage zones, and recurring weekly availability in Africa/Luanda) of a publicly eligible professional. Returns 404 if the professional does not exist or is not publicly eligible.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfileIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }

      const profile = await profileUseCases.getPublicProfessionalProfile(paramParse.data.id);
      return reply.status(200).send(createSuccessResponse({ profile }, req.id));
    },
  );

  // Explicit IDOR guard: block any attempt to modify a professional profile by ID
  app.patch(
    '/professionals/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Professionals'],
        summary: 'Direct professional profile modification by ID is forbidden',
      },
    },
    () => {
      throw new ForbiddenError('Access denied: cannot modify a professional profile by ID');
    },
  );

  // =========================================================================
  // Administrative Moderation of Professional Profiles (ADMIN role only)
  // =========================================================================

  app.post(
    '/admin/professionals/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin Moderation'],
        summary: 'Administratively deactivate a professional profile',
        description:
          'Administratively deactivates a professional profile so they cannot receive new service requests or appear in public discovery. Only an administrator can reactivate the profile.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfileIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }
      const bodyParse = AdminModerationReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid moderation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const profile = await profileUseCases.adminSetProfessionalDeactivation({
        idOrUserId: paramParse.data.id,
        isAdminDeactivated: true,
        adminUserId: req.user.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ profile }, req.id));
    },
  );

  app.post(
    '/admin/professionals/:id/reactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin Moderation'],
        summary: 'Administratively reactivate a professional profile',
        description:
          'Removes administrative deactivation from a professional profile. Only an administrator can execute this action.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfileIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }
      const bodyParse = AdminModerationReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid moderation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const profile = await profileUseCases.adminSetProfessionalDeactivation({
        idOrUserId: paramParse.data.id,
        isAdminDeactivated: false,
        adminUserId: req.user.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ profile }, req.id));
    },
  );

  app.post(
    '/admin/professionals/:id/suspend',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin Moderation'],
        summary: 'Administratively suspend a professional account',
        description:
          'Suspends a professional account. The professional ceases to be publicly visible, cannot receive new requests, and cannot accept pending requests, while preserving accepted/in-progress requests and history.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfileIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }
      const bodyParse = AdminModerationReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid moderation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const profile = await profileUseCases.adminSetProfessionalSuspension({
        idOrUserId: paramParse.data.id,
        suspended: true,
        adminUserId: req.user.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ profile }, req.id));
    },
  );

  app.post(
    '/admin/professionals/:id/unsuspend',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin Moderation'],
        summary: 'Administratively unsuspend a professional account',
        description: 'Restores a suspended professional account to ACTIVE status.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfileIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }
      const bodyParse = AdminModerationReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid moderation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const profile = await profileUseCases.adminSetProfessionalSuspension({
        idOrUserId: paramParse.data.id,
        suspended: false,
        adminUserId: req.user.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ profile }, req.id));
    },
  );

  return Promise.resolve();
}
