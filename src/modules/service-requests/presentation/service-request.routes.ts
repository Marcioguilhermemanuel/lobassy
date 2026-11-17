import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import { serviceRequestUseCases } from '../application/service-request.use-cases.js';
import {
  CreateServiceRequestBodySchema,
  ListAdminServiceRequestsQuerySchema,
  ListServiceRequestsQuerySchema,
  ServiceRequestIdParamSchema,
  ServiceRequestReasonBodySchema,
} from './service-request.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function serviceRequestRoutes(app: FastifyInstance): Promise<void> {
  // =========================================================================
  // Patient Service Request Endpoints (PATIENT role only)
  // =========================================================================

  app.post(
    '/service-requests',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Create a new healthcare service request (Patient)',
        description:
          'Allows an authenticated PATIENT with a valid PatientProfile to create a service request directed to a publicly eligible professional for an active service within a covered geographic zone. Persists an immutable snapshot of the service price (integer in AOA), duration, and classification, and appends an initial CREATED event.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['professionalProfileId', 'serviceId', 'municipality', 'zone', 'preferredDate'],
          properties: {
            professionalProfileId: {
              type: 'string',
              format: 'uuid',
              description: 'Target professional profile ID (or user ID)',
            },
            serviceId: {
              type: 'string',
              format: 'uuid',
              description: 'Active ProfessionalService ID belonging to the target professional',
            },
            municipality: {
              type: 'string',
              description:
                'Municipality where the service is requested (must be covered by the professional)',
            },
            zone: {
              type: 'string',
              description:
                'Neighborhood/zone where the service is requested (must be covered by the professional)',
            },
            addressReference: {
              type: 'string',
              nullable: true,
              description: 'Optional logistical address reference (max 300 chars)',
            },
            preferredDate: {
              type: 'string',
              format: 'date-time',
              description:
                'Required ISO-8601 date/time for the requested attendance (validated against the professional weekly availability in Africa/Luanda)',
            },
            patientNotes: {
              type: 'string',
              nullable: true,
              description:
                'Optional logistical notes (max 500 chars; avoid sensitive clinical diagnosis)',
            },
            idempotencyKey: {
              type: 'string',
              description:
                'Optional idempotency key (8-100 chars) to prevent duplicate submissions on network retries',
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateServiceRequestBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid service request creation payload',
          mapZodIssues(parsed.error.errors),
        );
      }

      const headerIdempotencyKey = req.headers['idempotency-key'];
      const effectiveIdempotencyKey =
        parsed.data.idempotencyKey ??
        (typeof headerIdempotencyKey === 'string' && headerIdempotencyKey.trim().length > 0
          ? headerIdempotencyKey.trim()
          : undefined);

      const { serviceRequest, idempotentReplay } =
        await serviceRequestUseCases.createServiceRequest({
          actorUserId: req.user.id,
          actorRole: req.user.role,
          professionalProfileId: parsed.data.professionalProfileId,
          serviceId: parsed.data.serviceId,
          municipality: parsed.data.municipality,
          zone: parsed.data.zone,
          addressReference: parsed.data.addressReference,
          preferredDate: parsed.data.preferredDate,
          patientNotes: parsed.data.patientNotes,
          idempotencyKey: effectiveIdempotencyKey,
          ipAddress: req.ip,
          requestId: req.id,
        });

      return reply
        .status(idempotentReplay ? 200 : 201)
        .send(createSuccessResponse({ serviceRequest, idempotentReplay }, req.id));
    },
  );

  app.get(
    '/service-requests',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Service Requests'],
        summary: 'List authenticated patient service requests',
        description:
          'Returns a deterministically ordered, paginated list of service requests belonging to the authenticated patient. Automatically materializes expiration for any overdue PENDING requests.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListServiceRequestsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid service requests query parameters',
          mapZodIssues(parsed.error.errors),
        );
      }

      const result = await serviceRequestUseCases.listMyPatientServiceRequests({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        status: parsed.data.status,
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/service-requests/:id',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Get patient service request details by ID',
        description:
          'Returns the full details, immutable service snapshot, and append-only event history of a service request owned by the authenticated patient. Enforces strict IDOR protection.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.getMyPatientServiceRequestById({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/service-requests/:id/cancel',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Cancel a service request (Patient)',
        description:
          'Cancels a service request owned by the authenticated patient. Allowed when status is PENDING (reason optional) or ACCEPTED (reason mandatory, min 5 chars). Blocked once IN_PROGRESS, COMPLETED, or terminal.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid cancellation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.cancelServiceRequestByPatient({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  // =========================================================================
  // Professional Service Request Endpoints (PROFESSIONAL role only)
  // =========================================================================

  app.get(
    '/professional/service-requests',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'List service requests directed to the authenticated professional',
        description:
          'Returns a deterministically ordered, paginated list of service requests directed to the authenticated professional. Remains accessible even when the professional is voluntarily inactive.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListServiceRequestsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid professional service requests query parameters',
          mapZodIssues(parsed.error.errors),
        );
      }

      const result = await serviceRequestUseCases.listMyProfessionalServiceRequests({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        status: parsed.data.status,
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/professional/service-requests/:id',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Get received service request details by ID (Professional)',
        description:
          'Returns the details, immutable service snapshot, and append-only event history of a service request directed to the authenticated professional. Enforces strict IDOR and patient privacy rules.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.getMyProfessionalServiceRequestById({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/professional/service-requests/:id/accept',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Accept a PENDING service request (Professional)',
        description:
          'Atomically transitions a PENDING service request to ACCEPTED using Compare-And-Swap if it has not expired and the professional is not suspended.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError('Invalid accept payload', mapZodIssues(bodyParse.error.errors));
      }

      const serviceRequest = await serviceRequestUseCases.acceptServiceRequest({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/professional/service-requests/:id/reject',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Reject a PENDING service request (Professional)',
        description:
          'Atomically transitions a PENDING service request to REJECTED using Compare-And-Swap if it has not expired.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid rejection payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.rejectServiceRequest({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/professional/service-requests/:id/cancel',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Cancel an ACCEPTED service request with mandatory reason (Professional)',
        description:
          'Allows the target professional to cancel an ACCEPTED service request before it starts, requiring a mandatory reason (5-500 chars) recorded in the append-only event log.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid cancellation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.cancelServiceRequestByProfessional({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/professional/service-requests/:id/start',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Start attendance for an ACCEPTED service request (Professional)',
        description:
          'Atomically transitions an ACCEPTED service request to IN_PROGRESS and records a STARTED domain event.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError('Invalid start payload', mapZodIssues(bodyParse.error.errors));
      }

      const serviceRequest = await serviceRequestUseCases.startServiceRequest({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/professional/service-requests/:id/complete',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Service Requests'],
        summary: 'Complete an IN_PROGRESS service request (Professional)',
        description:
          'Atomically transitions an IN_PROGRESS service request to COMPLETED and records a COMPLETED domain event.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid completion payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.completeServiceRequest({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  // =========================================================================
  // Administrative Service Request Inspection (ADMIN role only, Audited)
  // =========================================================================

  app.get(
    '/admin/service-requests',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Service Requests', 'Admin Moderation'],
        summary: 'List service requests for operational oversight (Admin)',
        description:
          'Allows an administrator to list and filter service requests with full audit logging.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListAdminServiceRequestsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid admin service requests query parameters',
          mapZodIssues(parsed.error.errors),
        );
      }

      const result = await serviceRequestUseCases.listAdminServiceRequests({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        status: parsed.data.status,
        patientProfileId: parsed.data.patientProfileId,
        professionalProfileId: parsed.data.professionalProfileId,
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        page: parsed.data.page,
        limit: parsed.data.limit,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/admin/service-requests/:id',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Service Requests', 'Admin Moderation'],
        summary: 'Get service request operational details and event log (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.getAdminServiceRequestById({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  app.post(
    '/admin/service-requests/:id/cancel',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Service Requests', 'Admin Moderation'],
        summary: 'Administratively cancel a PENDING or ACCEPTED service request (Admin)',
        description:
          'Cancels a PENDING or ACCEPTED service request (and frees any reserved Appointment) with a mandatory justification reason, recording a CANCELLED event and queueing notifications for both patient and professional.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceRequestIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError(
          'Invalid service request ID',
          mapZodIssues(paramParse.error.errors),
        );
      }

      const bodyParse = ServiceRequestReasonBodySchema.safeParse(req.body ?? undefined);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Invalid administrative cancellation payload',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const serviceRequest = await serviceRequestUseCases.cancelServiceRequestByAdmin({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        serviceRequestId: paramParse.data.id,
        reason: bodyParse.data?.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ serviceRequest }, req.id));
    },
  );

  // =========================================================================
  // Explicit Guards Against Arbitrary Status Mutation or Event Tampering
  // =========================================================================

  app.patch(
    '/service-requests/:id/status',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Service Requests'],
        summary: 'Direct arbitrary status mutation is forbidden',
      },
    },
    () => {
      throw new ForbiddenError(
        'Direct status mutation is forbidden. Use explicit domain transition endpoints.',
      );
    },
  );

  app.delete(
    '/service-requests/:id/events/:eventId',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Service Requests'],
        summary: 'Service request domain events are append-only and cannot be deleted',
      },
    },
    () => {
      throw new ForbiddenError(
        'Service request event history is append-only and cannot be modified or deleted.',
      );
    },
  );

  return Promise.resolve();
}
