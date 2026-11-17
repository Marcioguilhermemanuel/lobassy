import type { NotificationCategory, OutboxEventType } from '@prisma/client';
import { ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors/index.js';
import {
  buildPaginationMetadata,
  type DiscoveryPaginationMetadata,
} from '../../discovery/domain/discovery.types.js';
import {
  assertPreferenceUpdateAllowed,
  buildMergedPreferenceViews,
  DEFAULT_NOTIFICATION_LIMIT,
  DEFAULT_NOTIFICATION_PAGE,
  MAX_NOTIFICATION_LIMIT,
  toNotificationView,
  type NotificationPreferenceView,
  type NotificationView,
} from '../domain/notification.types.js';
import {
  notificationRepository,
  type NotificationRepository,
} from '../infrastructure/notification.repository.js';

const ONE_DAY_MS = 86_400_000;
const MAX_NOTIFICATION_RANGE_DAYS = 180;

export interface ListMyNotificationsInput {
  actorUserId: string;
  unreadOnly?: boolean | undefined;
  type?: OutboxEventType | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface GetMyNotificationInput {
  actorUserId: string;
  notificationId: string;
}

export interface UpdateMyPreferencesInput {
  actorUserId: string;
  preferences: {
    category: NotificationCategory;
    enabled: boolean;
  }[];
  now?: Date | undefined;
}

function normalizePagination(page?: number, limit?: number): { page: number; limit: number } {
  const resolvedPage = page ?? DEFAULT_NOTIFICATION_PAGE;
  const resolvedLimit = limit ?? DEFAULT_NOTIFICATION_LIMIT;

  if (!Number.isInteger(resolvedPage) || resolvedPage < 1) {
    throw new ValidationError('Invalid page parameter: must be an integer >= 1', [
      { field: 'page', message: 'page must be an integer greater than or equal to 1' },
    ]);
  }

  if (
    !Number.isInteger(resolvedLimit) ||
    resolvedLimit < 1 ||
    resolvedLimit > MAX_NOTIFICATION_LIMIT
  ) {
    throw new ValidationError(
      `Invalid limit parameter: must be an integer between 1 and ${MAX_NOTIFICATION_LIMIT.toString()}`,
      [
        {
          field: 'limit',
          message: `limit must be between 1 and ${MAX_NOTIFICATION_LIMIT.toString()}`,
        },
      ],
    );
  }

  return { page: resolvedPage, limit: resolvedLimit };
}

function validateDateRange(from?: Date, to?: Date): void {
  if (from && to) {
    if (from.getTime() > to.getTime()) {
      throw new ValidationError('Invalid date range: from cannot be later than to', [
        { field: 'from', message: 'from must be earlier than or equal to to' },
      ]);
    }
    if (to.getTime() - from.getTime() > MAX_NOTIFICATION_RANGE_DAYS * ONE_DAY_MS) {
      throw new ValidationError(
        `Notification query range cannot exceed ${MAX_NOTIFICATION_RANGE_DAYS.toString()} days`,
        [
          {
            field: 'to',
            message: `Query range cannot exceed ${MAX_NOTIFICATION_RANGE_DAYS.toString()} days`,
          },
        ],
      );
    }
  }
}

export class NotificationUseCases {
  private readonly notifications: NotificationRepository;

  constructor(notifications: NotificationRepository = notificationRepository) {
    this.notifications = notifications;
  }

  async listMyNotifications(input: ListMyNotificationsInput): Promise<{
    notifications: NotificationView[];
    unreadCount: number;
    pagination: DiscoveryPaginationMetadata;
  }> {
    validateDateRange(input.from, input.to);
    const { page, limit } = normalizePagination(input.page, input.limit);

    const { items, total, unreadCount } = await this.notifications.listByRecipientUserId(
      input.actorUserId,
      {
        unreadOnly: input.unreadOnly,
        type: input.type,
        from: input.from,
        to: input.to,
        page,
        limit,
      },
    );

    return {
      notifications: items.map(toNotificationView),
      unreadCount,
      pagination: buildPaginationMetadata({ total, page, limit }),
    };
  }

  async getMyNotificationById(input: GetMyNotificationInput): Promise<NotificationView> {
    const notification = await this.notifications.findById(input.notificationId);
    if (!notification) {
      throw new NotFoundError('Notification not found');
    }

    if (notification.recipientUserId !== input.actorUserId) {
      throw new ForbiddenError('Access denied: this notification does not belong to you');
    }

    return toNotificationView(notification);
  }

  async markMyNotificationAsRead(
    input: GetMyNotificationInput & { now?: Date | undefined },
  ): Promise<NotificationView> {
    const updated = await this.notifications.markAsReadForUser({
      notificationId: input.notificationId,
      recipientUserId: input.actorUserId,
      now: input.now ?? new Date(),
    });

    return toNotificationView(updated);
  }

  async markAllMyNotificationsAsRead(input: {
    actorUserId: string;
    now?: Date | undefined;
  }): Promise<{ updatedCount: number }> {
    const updatedCount = await this.notifications.markAllAsReadForUser({
      recipientUserId: input.actorUserId,
      now: input.now ?? new Date(),
    });

    return { updatedCount };
  }

  async getMyNotificationPreferences(input: {
    actorUserId: string;
  }): Promise<NotificationPreferenceView[]> {
    const stored = await this.notifications.listPreferencesByUserId(input.actorUserId);
    return buildMergedPreferenceViews(stored);
  }

  async updateMyNotificationPreferences(
    input: UpdateMyPreferencesInput,
  ): Promise<NotificationPreferenceView[]> {
    const seenCategories = new Set<NotificationCategory>();

    // Validate all requested items BEFORE applying any persistence change
    for (const item of input.preferences) {
      if (seenCategories.has(item.category)) {
        throw new ValidationError('Duplicate notification category in preference update', [
          {
            field: 'preferences',
            message: `Duplicate category "${item.category}"`,
          },
        ]);
      }
      seenCategories.add(item.category);
      assertPreferenceUpdateAllowed(item.category, item.enabled);
    }

    const now = input.now ?? new Date();
    for (const item of input.preferences) {
      await this.notifications.upsertPreference({
        userId: input.actorUserId,
        category: item.category,
        enabled: item.enabled,
        now,
      });
    }

    const stored = await this.notifications.listPreferencesByUserId(input.actorUserId);
    return buildMergedPreferenceViews(stored);
  }
}

export const notificationUseCases = new NotificationUseCases();
