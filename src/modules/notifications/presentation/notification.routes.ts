import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import { notificationUseCases } from '../application/notification.use-cases.js';
import {
  ListNotificationsQuerySchema,
  NotificationIdParamSchema,
  UpdateNotificationPreferencesBodySchema,
} from './notification.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function notificationRoutes(app: FastifyInstance): Promise<void> {
  // Static paths MUST be registered before /notifications/:id

  app.get(
    '/notifications',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'List authenticated user internal notifications',
        description:
          'Returns a paginated list of internal notifications belonging strictly to the authenticated user, along with total unread count.',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            unreadOnly: { type: 'string', enum: ['true', 'false'] },
            type: {
              type: 'string',
              enum: [
                'SERVICE_REQUEST_CREATED',
                'SERVICE_REQUEST_ACCEPTED',
                'SERVICE_REQUEST_REJECTED',
                'SERVICE_REQUEST_CANCELLED',
                'SERVICE_REQUEST_EXPIRED',
                'APPOINTMENT_STARTED',
                'APPOINTMENT_COMPLETED',
                'PROFESSIONAL_VERIFICATION_APPROVED',
                'PROFESSIONAL_VERIFICATION_REJECTED',
                'PROFESSIONAL_ACCOUNT_DEACTIVATED',
                'PROFESSIONAL_ACCOUNT_REACTIVATED',
                'PROFESSIONAL_ACCOUNT_SUSPENDED',
                'PROFESSIONAL_ACCOUNT_UNSUSPENDED',
              ],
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
      const parsed = ListNotificationsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid notification query parameters',
          mapZodIssues(parsed.error.issues),
        );
      }

      const result = await notificationUseCases.listMyNotifications({
        actorUserId: req.user.id,
        unreadOnly: parsed.data.unreadOnly,
        type: parsed.data.type,
        from: parsed.data.from,
        to: parsed.data.to,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/notifications/preferences',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Get authenticated user notification preferences',
        description:
          'Returns all notification categories merged with product defaults and essential (non-disableable) indicators.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const preferences = await notificationUseCases.getMyNotificationPreferences({
        actorUserId: req.user.id,
      });

      return reply.status(200).send(createSuccessResponse({ preferences }, req.id));
    },
  );

  app.patch(
    '/notifications/preferences',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Update authenticated user notification preferences',
        description:
          'Updates configurable informative notification categories. Attempts to disable essential categories are explicitly rejected with 403.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['preferences'],
          properties: {
            preferences: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['category', 'enabled'],
                properties: {
                  category: {
                    type: 'string',
                    enum: [
                      'BOOKING_CRITICAL',
                      'ATTENDANCE_PROGRESS',
                      'EXPIRATION_NOTICES',
                      'VERIFICATION_DECISIONS',
                      'ACCOUNT_MODERATION',
                    ],
                  },
                  enabled: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = UpdateNotificationPreferencesBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid notification preference update payload',
          mapZodIssues(parsed.error.issues),
        );
      }

      const preferences = await notificationUseCases.updateMyNotificationPreferences({
        actorUserId: req.user.id,
        preferences: parsed.data.preferences,
      });

      return reply.status(200).send(createSuccessResponse({ preferences }, req.id));
    },
  );

  app.patch(
    '/notifications/read-all',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark all unread notifications of the authenticated user as read',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const result = await notificationUseCases.markAllMyNotificationsAsRead({
        actorUserId: req.user.id,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  app.get(
    '/notifications/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Get details of an authenticated user notification',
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
      const parsedParams = NotificationIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid notification ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const notification = await notificationUseCases.getMyNotificationById({
        actorUserId: req.user.id,
        notificationId: parsedParams.data.id,
      });

      return reply.status(200).send(createSuccessResponse({ notification }, req.id));
    },
  );

  app.patch(
    '/notifications/:id/read',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark a single notification belonging to the authenticated user as read',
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
      const parsedParams = NotificationIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new ValidationError(
          'Invalid notification ID',
          mapZodIssues(parsedParams.error.issues),
        );
      }

      const notification = await notificationUseCases.markMyNotificationAsRead({
        actorUserId: req.user.id,
        notificationId: parsedParams.data.id,
      });

      return reply.status(200).send(createSuccessResponse({ notification }, req.id));
    },
  );

  // Explicit security guard: users must never create arbitrary notifications via HTTP
  app.post(
    '/notifications',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Arbitrary notification creation via HTTP is forbidden',
      },
    },
    () => {
      throw new ForbiddenError(
        'Direct notification creation is forbidden. Notifications are generated solely from transactional domain events.',
      );
    },
  );

  return Promise.resolve();
}
