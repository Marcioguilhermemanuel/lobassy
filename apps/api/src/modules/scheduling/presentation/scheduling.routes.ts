import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import { schedulingUseCases } from '../application/scheduling.use-cases.js';
import {
  AvailableSlotsQuerySchema,
  CreateCalendarBlockBodySchema,
  ListAppointmentsQuerySchema,
  ListCalendarBlocksQuerySchema,
  SchedulingIdParamSchema,
} from './scheduling.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function schedulingRoutes(app: FastifyInstance): Promise<void> {
  // =========================================================================
  // Public Informational Available Slots Endpoint (Authenticated Users)
  // =========================================================================

  const availableSlotsErrorSchema = {
    type: 'object',
    properties: {
      success: { type: 'boolean', enum: [false] },
      error: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          details: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
      requestId: { type: 'string' },
    },
  } as const;

  app.get(
    '/professionals/:id/available-slots',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Appointments & Calendar', 'Services & Availability'],
        summary: 'Compute available start slots for a professional service in Africa/Luanda',
        description:
          'Informational endpoint returning free start slots on a fixed 15-minute grid anchored at 00:00 Africa/Luanda within [from, to) (max 14 days). Does not reserve slots and never exposes PII, appointments, or calendar block details.',
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: {
            id: {
              type: 'string',
              format: 'uuid',
              description: 'Professional profile ID or user ID',
            },
          },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['from', 'to', 'serviceId'],
          properties: {
            from: {
              type: 'string',
              format: 'date-time',
              description: 'Inclusive query start instant (ISO-8601 with explicit offset or Z)',
            },
            to: {
              type: 'string',
              format: 'date-time',
              description:
                'Exclusive query end instant (ISO-8601 with explicit offset or Z; max 14 days after from)',
            },
            serviceId: {
              type: 'string',
              format: 'uuid',
              description: 'Active compatible service UUID belonging to the professional',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  professionalProfileId: { type: 'string', format: 'uuid' },
                  service: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', format: 'uuid' },
                      name: { type: 'string' },
                      durationMinutes: { type: 'integer' },
                    },
                  },
                  timezone: { type: 'string', enum: ['Africa/Luanda'] },
                  range: {
                    type: 'object',
                    properties: {
                      from: { type: 'string', format: 'date-time' },
                      to: { type: 'string', format: 'date-time' },
                    },
                  },
                  stepMinutes: { type: 'integer', enum: [15] },
                  slots: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        startAt: { type: 'string', format: 'date-time' },
                        endAt: { type: 'string', format: 'date-time' },
                        localDate: { type: 'string' },
                        localStartTime: { type: 'string' },
                        localEndTime: { type: 'string' },
                      },
                    },
                  },
                },
              },
              requestId: { type: 'string' },
            },
          },
          400: availableSlotsErrorSchema,
          401: availableSlotsErrorSchema,
          404: availableSlotsErrorSchema,
          409: availableSlotsErrorSchema,
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = SchedulingIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid professional ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const parsedQuery = AvailableSlotsQuerySchema.safeParse(req.query ?? {});
      if (!parsedQuery.success) {
        throw new ValidationError(
          'Invalid available-slots query parameters',
          mapZodIssues(parsedQuery.error.issues),
        );
      }

      const result = await schedulingUseCases.getProfessionalAvailableSlots({
        professionalIdOrUserId: parsedParams.data.id,
        serviceId: parsedQuery.data.serviceId,
        from: parsedQuery.data.from,
        to: parsedQuery.data.to,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  // =========================================================================
  // Professional Agenda & Calendar Block Endpoints (PROFESSIONAL role only)
  // =========================================================================

  app.get(
    '/professionals/me/appointments',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'List appointments in the authenticated professional agenda',
        description:
          'Returns confirmed/active/historical appointments associated with accepted service requests for the authenticated professional. Never includes PENDING, REJECTED, or EXPIRED service requests.',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: {
              type: 'string',
              enum: ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
            },
            from: { type: 'string', format: 'date-time' },
            to: { type: 'string', format: 'date-time' },
            page: { type: 'string' },
            limit: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListAppointmentsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid appointment list query parameters',
          mapZodIssues(parsed.error.issues),
        );
      }

      const result = await schedulingUseCases.listMyProfessionalAppointments({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        status: parsed.data.status,
        from: parsed.data.from,
        to: parsed.data.to,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/professionals/me/appointments/:id',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'Get details of a specific professional appointment',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = SchedulingIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid appointment ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const appointment = await schedulingUseCases.getMyProfessionalAppointmentById({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        appointmentId: parsedParams.data.id,
      });

      return reply.status(200).send(createSuccessResponse({ appointment }, req.id));
    },
  );

  app.get(
    '/professionals/me/calendar/blocks',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'List calendar blocks of the authenticated professional',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: { type: 'string', format: 'date-time' },
            to: { type: 'string', format: 'date-time' },
            onlyActive: { type: 'string', enum: ['true', 'false'] },
            page: { type: 'string' },
            limit: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListCalendarBlocksQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid calendar block query parameters',
          mapZodIssues(parsed.error.issues),
        );
      }

      const result = await schedulingUseCases.listMyCalendarBlocks({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        from: parsed.data.from,
        to: parsed.data.to,
        onlyActive: parsed.data.onlyActive,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.post(
    '/professionals/me/calendar/blocks',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'Create a calendar unavailability block for the authenticated professional',
        description:
          'Blocks a concrete [startAt, endAt) time interval in Africa/Luanda. Overlapping blocks are allowed, but blocks overlapping active SCHEDULED or IN_PROGRESS appointments are rejected with 409.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['startAt', 'endAt'],
          properties: {
            startAt: { type: 'string', format: 'date-time' },
            endAt: { type: 'string', format: 'date-time' },
            timezone: { type: 'string', enum: ['Africa/Luanda'] },
            type: {
              type: 'string',
              enum: ['MANUAL_BLOCK', 'UNAVAILABLE', 'VACATION', 'EXTERNAL_APPOINTMENT'],
            },
            reason: { type: 'string', nullable: true },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateCalendarBlockBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid calendar block payload',
          mapZodIssues(parsed.error.issues),
        );
      }

      const calendarBlock = await schedulingUseCases.createCalendarBlock({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        startAt: parsed.data.startAt,
        endAt: parsed.data.endAt,
        timezone: parsed.data.timezone,
        type: parsed.data.type,
        reason: parsed.data.reason,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(201).send(createSuccessResponse({ calendarBlock }, req.id));
    },
  );

  app.patch(
    '/professionals/me/calendar/blocks/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'Deactivate an active future calendar block',
        description:
          'Soft-deactivates a future calendar block (isActive = false, cancelledAt = now) while preserving block history. Past calendar blocks cannot be deactivated.',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = SchedulingIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid calendar block ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const calendarBlock = await schedulingUseCases.deactivateCalendarBlock({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        blockId: parsedParams.data.id,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ calendarBlock }, req.id));
    },
  );

  // =========================================================================
  // Patient Appointment Endpoints (PATIENT role only)
  // =========================================================================

  app.get(
    '/patients/me/appointments',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'List appointments belonging to the authenticated patient',
        description:
          'Returns confirmed/active/historical appointments owned by the authenticated patient. Never exposes professional internal calendar blocks or other patients appointments.',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: {
              type: 'string',
              enum: ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
            },
            from: { type: 'string', format: 'date-time' },
            to: { type: 'string', format: 'date-time' },
            page: { type: 'string' },
            limit: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ListAppointmentsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid appointment list query parameters',
          mapZodIssues(parsed.error.issues),
        );
      }

      const result = await schedulingUseCases.listMyPatientAppointments({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        status: parsed.data.status,
        from: parsed.data.from,
        to: parsed.data.to,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/patients/me/appointments/:id',
    {
      preHandler: [app.authenticate, app.authorize('PATIENT')],
      schema: {
        tags: ['Appointments & Calendar'],
        summary: 'Get details of a specific patient appointment',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = SchedulingIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid appointment ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const appointment = await schedulingUseCases.getMyPatientAppointmentById({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        appointmentId: parsedParams.data.id,
      });

      return reply.status(200).send(createSuccessResponse({ appointment }, req.id));
    },
  );

  // =========================================================================
  // Direct Appointment Mutation Guards (Lifecycle owned by ServiceRequest)
  // =========================================================================

  const rejectDirectAppointmentMutation = (): never => {
    throw new ForbiddenError(
      'Appointments cannot be modified directly. Use ServiceRequest lifecycle endpoints instead.',
    );
  };

  app.patch(
    '/professionals/me/appointments/:id',
    {
      preHandler: [app.authenticate],
      schema: { tags: ['Appointments & Calendar'] },
    },
    rejectDirectAppointmentMutation,
  );
  app.delete(
    '/professionals/me/appointments/:id',
    {
      preHandler: [app.authenticate],
      schema: { tags: ['Appointments & Calendar'] },
    },
    rejectDirectAppointmentMutation,
  );
  app.patch(
    '/patients/me/appointments/:id',
    {
      preHandler: [app.authenticate],
      schema: { tags: ['Appointments & Calendar'] },
    },
    rejectDirectAppointmentMutation,
  );
  app.delete(
    '/patients/me/appointments/:id',
    {
      preHandler: [app.authenticate],
      schema: { tags: ['Appointments & Calendar'] },
    },
    rejectDirectAppointmentMutation,
  );

  return Promise.resolve();
}
