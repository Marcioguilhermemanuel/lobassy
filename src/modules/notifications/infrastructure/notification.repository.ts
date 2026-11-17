import type {
  Notification,
  NotificationCategory,
  NotificationPreference,
  OutboxEventType,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';

export interface ListNotificationsFilter {
  unreadOnly?: boolean | undefined;
  type?: OutboxEventType | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  page: number;
  limit: number;
}

export interface PaginatedNotificationsResult {
  items: Notification[];
  total: number;
  unreadCount: number;
}

export class NotificationRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async listByRecipientUserId(
    recipientUserId: string,
    filter: ListNotificationsFilter,
  ): Promise<PaginatedNotificationsResult> {
    const where: Prisma.NotificationWhereInput = {
      recipientUserId,
      ...(filter.unreadOnly ? { readAt: null } : {}),
      ...(filter.type ? { type: filter.type } : {}),
      ...(filter.from || filter.to
        ? {
            createdAt: {
              ...(filter.from ? { gte: filter.from } : {}),
              ...(filter.to ? { lte: filter.to } : {}),
            },
          }
        : {}),
    };

    const skip = (filter.page - 1) * filter.limit;

    const [total, unreadCount, items] = await Promise.all([
      this.db.notification.count({ where }),
      this.db.notification.count({
        where: { recipientUserId, readAt: null },
      }),
      this.db.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: filter.limit,
      }),
    ]);

    return { items, total, unreadCount };
  }

  async findById(notificationId: string): Promise<Notification | null> {
    return this.db.notification.findUnique({
      where: { id: notificationId },
    });
  }

  async markAsReadForUser(params: {
    notificationId: string;
    recipientUserId: string;
    now: Date;
  }): Promise<Notification> {
    const existing = await this.db.notification.findUnique({
      where: { id: params.notificationId },
    });

    if (!existing) {
      throw new NotFoundError('Notification not found');
    }

    if (existing.recipientUserId !== params.recipientUserId) {
      throw new ForbiddenError('Access denied: this notification does not belong to you');
    }

    if (existing.readAt !== null) {
      return existing;
    }

    await this.db.notification.updateMany({
      where: {
        id: existing.id,
        recipientUserId: params.recipientUserId,
        readAt: null,
      },
      data: {
        readAt: params.now,
      },
    });

    const refreshed = await this.db.notification.findUnique({
      where: { id: existing.id },
    });
    if (!refreshed) {
      throw new NotFoundError('Notification not found');
    }
    return refreshed;
  }

  async markAllAsReadForUser(params: { recipientUserId: string; now: Date }): Promise<number> {
    const updated = await this.db.notification.updateMany({
      where: {
        recipientUserId: params.recipientUserId,
        readAt: null,
      },
      data: {
        readAt: params.now,
      },
    });

    return updated.count;
  }

  async listPreferencesByUserId(userId: string): Promise<NotificationPreference[]> {
    return this.db.notificationPreference.findMany({
      where: { userId },
      orderBy: { category: 'asc' },
    });
  }

  async upsertPreference(params: {
    userId: string;
    category: NotificationCategory;
    enabled: boolean;
    now: Date;
  }): Promise<NotificationPreference> {
    return this.db.notificationPreference.upsert({
      where: {
        userId_category: {
          userId: params.userId,
          category: params.category,
        },
      },
      create: {
        userId: params.userId,
        category: params.category,
        enabled: params.enabled,
        createdAt: params.now,
        updatedAt: params.now,
      },
      update: {
        enabled: params.enabled,
        updatedAt: params.now,
      },
    });
  }
}

export const notificationRepository = new NotificationRepository();
