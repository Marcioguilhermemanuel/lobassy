import { z } from 'zod';
import { MAX_NOTIFICATION_LIMIT } from '../domain/notification.types.js';

export const OutboxEventTypeSchema = z.enum([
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
]);

export const NotificationCategorySchema = z.enum([
  'BOOKING_CRITICAL',
  'ATTENDANCE_PROGRESS',
  'EXPIRATION_NOTICES',
  'VERIFICATION_DECISIONS',
  'ACCOUNT_MODERATION',
]);

export const NotificationIdParamSchema = z
  .object({
    id: z.string().uuid('Invalid notification ID'),
  })
  .strict();

export const ListNotificationsQuerySchema = z
  .object({
    unreadOnly: z
      .enum(['true', 'false'])
      .optional()
      .transform((val) => (val === undefined ? undefined : val === 'true')),
    type: OutboxEventTypeSchema.optional(),
    from: z
      .string()
      .datetime({
        offset: true,
        message: 'from must be an ISO-8601 date-time with timezone offset',
      })
      .transform((v) => new Date(v))
      .optional(),
    to: z
      .string()
      .datetime({ offset: true, message: 'to must be an ISO-8601 date-time with timezone offset' })
      .transform((v) => new Date(v))
      .optional(),
    page: z.coerce.number().int('page must be an integer').min(1, 'page must be >= 1').optional(),
    limit: z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be >= 1')
      .max(MAX_NOTIFICATION_LIMIT, `limit cannot exceed ${MAX_NOTIFICATION_LIMIT.toString()}`)
      .optional(),
  })
  .strict();

export const UpdateNotificationPreferencesBodySchema = z
  .object({
    preferences: z
      .array(
        z
          .object({
            category: NotificationCategorySchema,
            enabled: z.boolean(),
          })
          .strict(),
      )
      .min(1, 'At least one notification preference update must be provided')
      .max(10),
  })
  .strict();
