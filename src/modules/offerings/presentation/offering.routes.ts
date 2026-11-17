import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import {
  offeringUseCases,
  type OfferingActor,
  type OfferingAuditContext,
} from '../application/offering.use-cases.js';
import {
  CreateAvailabilitySlotSchema,
  CreateServiceSchema,
  CreateZoneSchema,
  OnlyActiveQuerySchema,
  ProfessionalIdParamSchema,
  ReplaceWeeklyAvailabilitySchema,
  ServiceIdParamSchema,
  SlotIdParamSchema,
  UpdateAvailabilitySlotSchema,
  UpdateServiceSchema,
  UpdateZoneSchema,
  ZoneIdParamSchema,
} from './offering.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

function buildActor(req: FastifyRequest): OfferingActor {
  return {
    userId: req.user.id,
    role: req.user.role,
  };
}

function buildAuditCtx(req: FastifyRequest): OfferingAuditContext {
  const uaHeader = req.headers['user-agent'];
  return {
    ipAddress: req.ip,
    userAgent: typeof uaHeader === 'string' ? uaHeader : undefined,
    requestId: req.id,
  };
}

function parseOnlyActiveOption(req: FastifyRequest): { onlyActive?: boolean | undefined } {
  const parsed = OnlyActiveQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw new ValidationError('Invalid query parameters', mapZodIssues(parsed.error.errors));
  }
  if (parsed.data.onlyActive === undefined) {
    return {};
  }
  return { onlyActive: parsed.data.onlyActive === 'true' };
}

export function offeringRoutes(app: FastifyInstance): Promise<void> {
  // ===========================================================================
  // Etapa A — Gestão de Serviços Profissionais (/professionals/me/services)
  // ===========================================================================

  app.post(
    '/professionals/me/services',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Create a new professional service',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateServiceSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Service creation validation failed',
          mapZodIssues(parsed.error.errors),
        );
      }

      const service = await offeringUseCases.createMyService(
        buildActor(req),
        parsed.data,
        buildAuditCtx(req),
      );

      return reply.status(201).send(createSuccessResponse({ service }, req.id));
    },
  );

  app.get(
    '/professionals/me/services',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'List all services of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const options = parseOnlyActiveOption(req);
      const services = await offeringUseCases.listMyServices(buildActor(req), options);
      return reply.status(200).send(createSuccessResponse({ services }, req.id));
    },
  );

  app.get(
    '/professionals/me/services/:serviceId',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Get a specific service of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid serviceId', mapZodIssues(paramParse.error.errors));
      }

      const service = await offeringUseCases.getMyServiceById(
        buildActor(req),
        paramParse.data.serviceId,
      );
      return reply.status(200).send(createSuccessResponse({ service }, req.id));
    },
  );

  app.patch(
    '/professionals/me/services/:serviceId',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Update a service of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid serviceId', mapZodIssues(paramParse.error.errors));
      }

      const bodyParse = UpdateServiceSchema.safeParse(req.body);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Service update validation failed',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const service = await offeringUseCases.updateMyService(
        buildActor(req),
        paramParse.data.serviceId,
        bodyParse.data,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ service }, req.id));
    },
  );

  app.post(
    '/professionals/me/services/:serviceId/activate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Activate a professional service',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid serviceId', mapZodIssues(paramParse.error.errors));
      }

      const service = await offeringUseCases.setMyServiceActiveStatus(
        buildActor(req),
        paramParse.data.serviceId,
        true,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ service }, req.id));
    },
  );

  app.post(
    '/professionals/me/services/:serviceId/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Deactivate a professional service without deleting history',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ServiceIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid serviceId', mapZodIssues(paramParse.error.errors));
      }

      const service = await offeringUseCases.setMyServiceActiveStatus(
        buildActor(req),
        paramParse.data.serviceId,
        false,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ service }, req.id));
    },
  );

  // ===========================================================================
  // Etapa B.1 — Zonas de Atendimento (/professionals/me/zones)
  // ===========================================================================

  app.post(
    '/professionals/me/zones',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Create a service coverage zone for the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateZoneSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Service zone creation validation failed',
          mapZodIssues(parsed.error.errors),
        );
      }

      const zone = await offeringUseCases.createMyZone(
        buildActor(req),
        parsed.data,
        buildAuditCtx(req),
      );
      return reply.status(201).send(createSuccessResponse({ zone }, req.id));
    },
  );

  app.get(
    '/professionals/me/zones',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'List all service zones of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const options = parseOnlyActiveOption(req);
      const zones = await offeringUseCases.listMyZones(buildActor(req), options);
      return reply.status(200).send(createSuccessResponse({ zones }, req.id));
    },
  );

  app.patch(
    '/professionals/me/zones/:zoneId',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Update a service zone of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ZoneIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid zoneId', mapZodIssues(paramParse.error.errors));
      }

      const bodyParse = UpdateZoneSchema.safeParse(req.body);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Service zone update validation failed',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const zone = await offeringUseCases.updateMyZone(
        buildActor(req),
        paramParse.data.zoneId,
        bodyParse.data,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ zone }, req.id));
    },
  );

  app.post(
    '/professionals/me/zones/:zoneId/activate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Activate a service zone',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ZoneIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid zoneId', mapZodIssues(paramParse.error.errors));
      }

      const zone = await offeringUseCases.setMyZoneActiveStatus(
        buildActor(req),
        paramParse.data.zoneId,
        true,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ zone }, req.id));
    },
  );

  app.post(
    '/professionals/me/zones/:zoneId/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Deactivate a service zone without deleting history',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ZoneIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid zoneId', mapZodIssues(paramParse.error.errors));
      }

      const zone = await offeringUseCases.setMyZoneActiveStatus(
        buildActor(req),
        paramParse.data.zoneId,
        false,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ zone }, req.id));
    },
  );

  // ===========================================================================
  // Etapa B.2 — Disponibilidade Semanal (/professionals/me/availability)
  // ===========================================================================

  app.get(
    '/professionals/me/availability',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Get the weekly availability of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const options = parseOnlyActiveOption(req);
      const availability = await offeringUseCases.getMyWeeklyAvailability(buildActor(req), options);
      return reply.status(200).send(createSuccessResponse({ availability }, req.id));
    },
  );

  app.post(
    '/professionals/me/availability/slots',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Create a weekly availability slot for the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateAvailabilitySlotSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Availability slot validation failed',
          mapZodIssues(parsed.error.errors),
        );
      }

      const slot = await offeringUseCases.createMyAvailabilitySlot(
        buildActor(req),
        parsed.data,
        buildAuditCtx(req),
      );
      return reply.status(201).send(createSuccessResponse({ slot }, req.id));
    },
  );

  app.patch(
    '/professionals/me/availability/slots/:slotId',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Update a weekly availability slot of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = SlotIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid slotId', mapZodIssues(paramParse.error.errors));
      }

      const bodyParse = UpdateAvailabilitySlotSchema.safeParse(req.body);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Availability slot update validation failed',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const slot = await offeringUseCases.updateMyAvailabilitySlot(
        buildActor(req),
        paramParse.data.slotId,
        bodyParse.data,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ slot }, req.id));
    },
  );

  app.post(
    '/professionals/me/availability/slots/:slotId/activate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Activate a weekly availability slot (validating no overlaps)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = SlotIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid slotId', mapZodIssues(paramParse.error.errors));
      }

      const slot = await offeringUseCases.setMyAvailabilitySlotActiveStatus(
        buildActor(req),
        paramParse.data.slotId,
        true,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ slot }, req.id));
    },
  );

  app.post(
    '/professionals/me/availability/slots/:slotId/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Deactivate a weekly availability slot without deleting history',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = SlotIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid slotId', mapZodIssues(paramParse.error.errors));
      }

      const slot = await offeringUseCases.setMyAvailabilitySlotActiveStatus(
        buildActor(req),
        paramParse.data.slotId,
        false,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ slot }, req.id));
    },
  );

  app.put(
    '/professionals/me/availability',
    {
      preHandler: [app.authenticate, app.authorize('PROFESSIONAL')],
      schema: {
        tags: ['Services & Availability'],
        summary:
          'Atomically replace the weekly availability schedule of the authenticated professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = ReplaceWeeklyAvailabilitySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Weekly availability replacement validation failed',
          mapZodIssues(parsed.error.errors),
        );
      }

      const availability = await offeringUseCases.replaceMyWeeklyAvailability(
        buildActor(req),
        parsed.data,
        buildAuditCtx(req),
      );
      return reply.status(200).send(createSuccessResponse({ availability }, req.id));
    },
  );

  // ===========================================================================
  // Consulta Pública / Paciente (Eligibility-Gated)
  // ===========================================================================

  app.get(
    '/professionals/:id/services',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Get active services of a publicly eligible professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfessionalIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }

      const services = await offeringUseCases.getPublicProfessionalServices(paramParse.data.id);
      return reply.status(200).send(createSuccessResponse({ services }, req.id));
    },
  );

  app.get(
    '/professionals/:id/zones',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Get active coverage zones of a publicly eligible professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfessionalIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }

      const zones = await offeringUseCases.getPublicProfessionalZones(paramParse.data.id);
      return reply.status(200).send(createSuccessResponse({ zones }, req.id));
    },
  );

  app.get(
    '/professionals/:id/availability',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Services & Availability'],
        summary: 'Get active weekly availability of a publicly eligible professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfessionalIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }

      const availability = await offeringUseCases.getPublicProfessionalAvailability(
        paramParse.data.id,
      );
      return reply.status(200).send(createSuccessResponse({ availability }, req.id));
    },
  );

  app.get(
    '/professionals/:id/offering',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Services & Availability'],
        summary:
          'Get complete public offering (profile, services, zones, availability) of an eligible professional',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = ProfessionalIdParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid professional ID', mapZodIssues(paramParse.error.errors));
      }

      const offering = await offeringUseCases.getPublicProfessionalOffering(paramParse.data.id);
      return reply.status(200).send(createSuccessResponse({ offering }, req.id));
    },
  );

  // ===========================================================================
  // Explicit IDOR Guards for Mutating Another Professional's Offering by ID
  // ===========================================================================

  const forbidMutationById = () => {
    throw new ForbiddenError(
      'Access denied: cannot modify another professional services, zones, or availability by ID',
    );
  };

  app.post('/professionals/:id/services', { preHandler: [app.authenticate] }, forbidMutationById);
  app.patch(
    '/professionals/:id/services/:serviceId',
    { preHandler: [app.authenticate] },
    forbidMutationById,
  );
  app.post('/professionals/:id/zones', { preHandler: [app.authenticate] }, forbidMutationById);
  app.patch(
    '/professionals/:id/zones/:zoneId',
    { preHandler: [app.authenticate] },
    forbidMutationById,
  );
  app.put(
    '/professionals/:id/availability',
    { preHandler: [app.authenticate] },
    forbidMutationById,
  );
  app.post(
    '/professionals/:id/availability/slots',
    { preHandler: [app.authenticate] },
    forbidMutationById,
  );
  app.patch(
    '/professionals/:id/availability/slots/:slotId',
    { preHandler: [app.authenticate] },
    forbidMutationById,
  );

  return Promise.resolve();
}
