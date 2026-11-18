import {
  Prisma,
  type NotificationCategory,
  type NotificationChannel,
  type OutboxAggregateType,
  type OutboxEvent,
  type OutboxEventStatus,
  type OutboxEventType,
  type PrismaClient,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  buildNotificationFromOutboxEvent,
  evaluateRecipientDeliveryPolicy,
  isNotificationEnabledForPreference,
  PermanentOutboxError,
  TransientOutboxError,
  type OutboxErrorClassification,
  type OutboxMetricsView,
} from '../domain/notification.types.js';

export interface EnqueueOutboxEventInput {
  eventType: OutboxEventType;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  recipientUserId: string;
  category: NotificationCategory;
  channel?: NotificationChannel | undefined;
  schemaVersion?: number | undefined;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  maxAttempts?: number | undefined;
  availableAt?: Date | undefined;
  now?: Date | undefined;
}

export interface AcquiredOutboxEvent extends OutboxEvent {
  wasLeaseRecovered: boolean;
}

export interface ProcessEventOutcome {
  outcome:
    | 'DELIVERED'
    | 'ALREADY_DELIVERED'
    | 'ALREADY_FINALIZED'
    | 'SKIPPED_PREFERENCE'
    | 'SKIPPED_SUSPENDED';
  notificationId: string | null;
  category: NotificationCategory;
  eventType: OutboxEventType;
  recipientUserId: string;
}

interface RawAcquiredOutboxRow {
  id: string;
  event_type: OutboxEventType;
  aggregate_type: OutboxAggregateType;
  aggregate_id: string;
  recipient_user_id: string;
  category: NotificationCategory;
  channel: NotificationChannel;
  schema_version: number;
  payload: Prisma.JsonValue;
  idempotency_key: string;
  status: OutboxEventStatus;
  attempts: number;
  max_attempts: number;
  available_at: Date;
  locked_at: Date | null;
  locked_by: string | null;
  lease_expires_at: Date | null;
  processed_at: Date | null;
  dead_at: Date | null;
  last_error_code: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  was_lease_recovered: boolean;
}

function mapRawAcquiredRow(row: RawAcquiredOutboxRow): AcquiredOutboxEvent {
  return {
    id: row.id,
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    recipientUserId: row.recipient_user_id,
    category: row.category,
    channel: row.channel,
    schemaVersion: row.schema_version,
    payload: row.payload,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    availableAt: new Date(row.available_at),
    lockedAt: row.locked_at ? new Date(row.locked_at) : null,
    lockedBy: row.locked_by,
    leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at) : null,
    processedAt: row.processed_at ? new Date(row.processed_at) : null,
    deadAt: row.dead_at ? new Date(row.dead_at) : null,
    lastErrorCode: row.last_error_code,
    lastError: row.last_error,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    wasLeaseRecovered: row.was_lease_recovered,
  };
}

/**
 * Enqueues a single outbox event inside an active PostgreSQL business transaction.
 * Physical idempotency is guaranteed by the UNIQUE constraint on outbox_events.idempotency_key.
 */
export async function enqueueOutboxEventInTx(
  tx: Prisma.TransactionClient,
  data: EnqueueOutboxEventInput,
): Promise<OutboxEvent> {
  const now = data.now ?? new Date();
  return tx.outboxEvent.create({
    data: {
      eventType: data.eventType,
      aggregateType: data.aggregateType,
      aggregateId: data.aggregateId,
      recipientUserId: data.recipientUserId,
      category: data.category,
      channel: data.channel ?? 'IN_APP',
      schemaVersion: data.schemaVersion ?? 1,
      payload: data.payload as Prisma.InputJsonValue,
      idempotencyKey: data.idempotencyKey,
      status: 'PENDING',
      attempts: 0,
      maxAttempts: data.maxAttempts ?? 5,
      availableAt: data.availableAt ?? now,
      createdAt: now,
      updatedAt: now,
    },
  });
}

export async function enqueueOutboxEventsInTx(
  tx: Prisma.TransactionClient,
  events: EnqueueOutboxEventInput[],
): Promise<OutboxEvent[]> {
  const created: OutboxEvent[] = [];
  for (const item of events) {
    created.push(await enqueueOutboxEventInTx(tx, item));
  }
  return created;
}

export class OutboxRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  /**
   * Acquires up to `batchSize` eligible outbox events (mature PENDING or expired PROCESSING lease)
   * using PostgreSQL row locking with SKIP LOCKED so concurrent workers never acquire the same event.
   */
  async acquirePendingBatch(params: {
    workerId: string;
    batchSize: number;
    leaseMs: number;
    now?: Date | undefined;
  }): Promise<AcquiredOutboxEvent[]> {
    const now = params.now ?? new Date();
    const leaseExpiresAt = new Date(now.getTime() + params.leaseMs);
    const safeBatchSize = Math.max(1, Math.min(50, Math.floor(params.batchSize)));

    return this.db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRawUnsafe<RawAcquiredOutboxRow[]>(
          `
          WITH candidates AS (
            SELECT "id", ("status" = 'PROCESSING') AS "was_lease_recovered"
            FROM "outbox_events"
            WHERE ("status" = 'PENDING' AND "available_at" <= $1)
               OR ("status" = 'PROCESSING' AND "lease_expires_at" <= $1)
            ORDER BY "available_at" ASC, "created_at" ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $2
          )
          UPDATE "outbox_events" AS o
          SET "status" = 'PROCESSING',
              "locked_at" = $1,
              "locked_by" = $3,
              "lease_expires_at" = $4,
              "updated_at" = $1
          FROM candidates AS c
          WHERE o."id" = c."id"
          RETURNING
            o."id",
            o."event_type",
            o."aggregate_type",
            o."aggregate_id",
            o."recipient_user_id",
            o."category",
            o."channel",
            o."schema_version",
            o."payload",
            o."idempotency_key",
            o."status",
            o."attempts",
            o."max_attempts",
            o."available_at",
            o."locked_at",
            o."locked_by",
            o."lease_expires_at",
            o."processed_at",
            o."dead_at",
            o."last_error_code",
            o."last_error",
            o."created_at",
            o."updated_at",
            c."was_lease_recovered"
          `,
          now,
          safeBatchSize,
          params.workerId,
          leaseExpiresAt,
        );

        return rows.map(mapRawAcquiredRow);
      },
      {
        maxWait: 10_000,
        timeout: 20_000,
      },
    );
  }

  /**
   * Extends lease_expires_at for unprocessed events still locked by `workerId`.
   * Prevents active workers from losing their lease during slower batches.
   */
  async renewLeases(params: {
    eventIds: string[];
    workerId: string;
    leaseMs: number;
    now?: Date | undefined;
  }): Promise<number> {
    if (params.eventIds.length === 0) {
      return 0;
    }
    const now = params.now ?? new Date();
    const newLeaseExpiresAt = new Date(now.getTime() + params.leaseMs);

    const updated = await this.db.outboxEvent.updateMany({
      where: {
        id: { in: params.eventIds },
        status: 'PROCESSING',
        lockedBy: params.workerId,
      },
      data: {
        leaseExpiresAt: newLeaseExpiresAt,
        updatedAt: now,
      },
    });

    return updated.count;
  }

  /**
   * Atomically creates the internal Notification (idempotently via UNIQUE(sourceEventId, recipientUserId, channel))
   * and marks the OutboxEvent as PROCESSED within the same Serializable transaction.
   *
   * Optional `beforePersistNotification` hook allows integration tests to deterministically simulate
   * a failure during notification creation and verify complete rollback.
   */
  async processEventAtomically(params: {
    eventId: string;
    workerId: string;
    now?: Date | undefined;
    nowProvider?: (() => Date) | undefined;
    beforePersistNotification?: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
  }): Promise<ProcessEventOutcome> {
    const resolveNow = (): Date =>
      params.nowProvider ? params.nowProvider() : (params.now ?? new Date());
    const startNow = resolveNow();

    return this.db.$transaction(
      async (tx) => {
        const event = await tx.outboxEvent.findUnique({
          where: { id: params.eventId },
        });

        if (!event) {
          throw new PermanentOutboxError('OUTBOX_EVENT_NOT_FOUND', 'Outbox event does not exist');
        }

        if (event.status === 'PROCESSED' || event.status === 'DEAD') {
          const existingNotif = await tx.notification.findUnique({
            where: {
              sourceEventId_recipientUserId_channel: {
                sourceEventId: event.id,
                recipientUserId: event.recipientUserId,
                channel: event.channel,
              },
            },
            select: { id: true },
          });
          return {
            outcome: 'ALREADY_FINALIZED',
            notificationId: existingNotif?.id ?? null,
            category: event.category,
            eventType: event.eventType,
            recipientUserId: event.recipientUserId,
          };
        }

        if (
          event.status !== 'PROCESSING' ||
          event.lockedBy !== params.workerId ||
          event.leaseExpiresAt === null ||
          event.leaseExpiresAt.getTime() <= startNow.getTime()
        ) {
          throw new TransientOutboxError(
            'LEASE_OWNERSHIP_LOST',
            'Outbox event lease expired or is no longer locked by this worker',
          );
        }

        const [recipientUser, storedPreference, existingNotification] = await Promise.all([
          tx.user.findUnique({
            where: { id: event.recipientUserId },
            select: { id: true, status: true },
          }),
          tx.notificationPreference.findUnique({
            where: {
              userId_category: {
                userId: event.recipientUserId,
                category: event.category,
              },
            },
            select: { enabled: true },
          }),
          tx.notification.findUnique({
            where: {
              sourceEventId_recipientUserId_channel: {
                sourceEventId: event.id,
                recipientUserId: event.recipientUserId,
                channel: event.channel,
              },
            },
            select: { id: true },
          }),
        ]);

        if (!recipientUser) {
          throw new PermanentOutboxError(
            'RECIPIENT_NOT_FOUND',
            'Outbox recipient user does not exist',
          );
        }

        // Validate schema version & payload BEFORE delivery/preference short-circuits
        // so unsupported schema versions or malformed payloads never pass silently.
        const builtContent = buildNotificationFromOutboxEvent({
          eventType: event.eventType,
          schemaVersion: event.schemaVersion,
          payload: event.payload,
        });

        const eligibility = evaluateRecipientDeliveryPolicy({
          userStatus: recipientUser.status,
          category: event.category,
        });

        if (!eligibility.deliver) {
          const skipNow = resolveNow();
          const ackSkipped = await tx.outboxEvent.updateMany({
            where: {
              id: event.id,
              status: 'PROCESSING',
              lockedBy: params.workerId,
              leaseExpiresAt: { gt: skipNow },
            },
            data: {
              status: 'PROCESSED',
              processedAt: skipNow,
              lockedAt: null,
              lockedBy: null,
              leaseExpiresAt: null,
              lastErrorCode: null,
              lastError: null,
              updatedAt: skipNow,
            },
          });

          if (ackSkipped.count === 0) {
            throw new TransientOutboxError(
              'LEASE_OWNERSHIP_LOST',
              'Failed to finalize skipped event due to concurrent lease change or expiration',
            );
          }

          return {
            outcome: 'SKIPPED_SUSPENDED',
            notificationId: null,
            category: event.category,
            eventType: event.eventType,
            recipientUserId: event.recipientUserId,
          };
        }

        const preferenceEnabled = isNotificationEnabledForPreference(
          event.category,
          storedPreference,
        );

        if (!preferenceEnabled) {
          const prefNow = resolveNow();
          const ackPref = await tx.outboxEvent.updateMany({
            where: {
              id: event.id,
              status: 'PROCESSING',
              lockedBy: params.workerId,
              leaseExpiresAt: { gt: prefNow },
            },
            data: {
              status: 'PROCESSED',
              processedAt: prefNow,
              lockedAt: null,
              lockedBy: null,
              leaseExpiresAt: null,
              lastErrorCode: null,
              lastError: null,
              updatedAt: prefNow,
            },
          });

          if (ackPref.count === 0) {
            throw new TransientOutboxError(
              'LEASE_OWNERSHIP_LOST',
              'Failed to finalize preference-skipped event due to concurrent lease change or expiration',
            );
          }

          return {
            outcome: 'SKIPPED_PREFERENCE',
            notificationId: null,
            category: event.category,
            eventType: event.eventType,
            recipientUserId: event.recipientUserId,
          };
        }

        let notificationId = existingNotification?.id ?? null;

        if (!notificationId) {
          if (params.beforePersistNotification) {
            await params.beforePersistNotification(tx);
          }

          const persistNow = resolveNow();
          if (event.leaseExpiresAt.getTime() <= persistNow.getTime()) {
            throw new TransientOutboxError(
              'LEASE_OWNERSHIP_LOST',
              'Outbox event lease expired during processing before notification persistence',
            );
          }

          const createdNotification = await tx.notification.create({
            data: {
              recipientUserId: event.recipientUserId,
              sourceEventId: event.id,
              category: event.category,
              type: event.eventType,
              channel: event.channel,
              title: builtContent.title,
              body: builtContent.body,
              data: builtContent.data as Prisma.InputJsonValue,
              createdAt: persistNow,
            },
            select: { id: true },
          });

          notificationId = createdNotification.id;
        }

        const commitNow = resolveNow();
        const finalized = await tx.outboxEvent.updateMany({
          where: {
            id: event.id,
            status: 'PROCESSING',
            lockedBy: params.workerId,
            leaseExpiresAt: { gt: commitNow },
          },
          data: {
            status: 'PROCESSED',
            processedAt: commitNow,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            lastError: null,
            updatedAt: commitNow,
          },
        });

        if (finalized.count === 0) {
          throw new TransientOutboxError(
            'LEASE_OWNERSHIP_LOST',
            'Outbox event lease expired or changed before finalization',
          );
        }

        return {
          outcome: existingNotification ? 'ALREADY_DELIVERED' : 'DELIVERED',
          notificationId,
          category: event.category,
          eventType: event.eventType,
          recipientUserId: event.recipientUserId,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 20_000,
      },
    );
  }

  /**
   * Transitions a failed PROCESSING event either to PENDING with backoff (for retries)
   * or to DEAD when permanent or maxAttempts is reached.
   */
  async markEventFailure(params: {
    eventId: string;
    workerId: string;
    classification: OutboxErrorClassification;
    nextAvailableAt: Date;
    now?: Date | undefined;
  }): Promise<{ newStatus: 'PENDING' | 'DEAD'; attempts: number; maxAttempts: number }> {
    const now = params.now ?? new Date();

    return this.db.$transaction(async (tx) => {
      const event = await tx.outboxEvent.findUnique({
        where: { id: params.eventId },
        select: {
          id: true,
          status: true,
          lockedBy: true,
          leaseExpiresAt: true,
          attempts: true,
          maxAttempts: true,
        },
      });

      if (
        event?.status !== 'PROCESSING' ||
        event.lockedBy !== params.workerId ||
        event.leaseExpiresAt === null ||
        event.leaseExpiresAt.getTime() <= now.getTime()
      ) {
        throw new TransientOutboxError(
          'LEASE_OWNERSHIP_LOST',
          'Cannot record failure: outbox event lease expired or is no longer locked by this worker',
        );
      }

      const nextAttempts = event.attempts + 1;
      const moveToDead =
        params.classification.kind === 'PERMANENT' || nextAttempts >= event.maxAttempts;

      const updated = await tx.outboxEvent.updateMany({
        where: {
          id: event.id,
          status: 'PROCESSING',
          lockedBy: params.workerId,
          leaseExpiresAt: { gt: now },
        },
        data: moveToDead
          ? {
              status: 'DEAD',
              attempts: nextAttempts,
              deadAt: now,
              lockedAt: null,
              lockedBy: null,
              leaseExpiresAt: null,
              lastErrorCode: params.classification.code,
              lastError: params.classification.sanitizedMessage,
              updatedAt: now,
            }
          : {
              status: 'PENDING',
              attempts: nextAttempts,
              availableAt: params.nextAvailableAt,
              lockedAt: null,
              lockedBy: null,
              leaseExpiresAt: null,
              lastErrorCode: params.classification.code,
              lastError: params.classification.sanitizedMessage,
              updatedAt: now,
            },
      });

      if (updated.count === 0) {
        throw new TransientOutboxError(
          'LEASE_OWNERSHIP_LOST',
          'Cannot record failure: outbox event lease changed concurrently',
        );
      }

      return {
        newStatus: moveToDead ? 'DEAD' : 'PENDING',
        attempts: nextAttempts,
        maxAttempts: event.maxAttempts,
      };
    });
  }

  async findById(eventId: string): Promise<OutboxEvent | null> {
    return this.db.outboxEvent.findUnique({ where: { id: eventId } });
  }

  async getOutboxMetrics(now: Date = new Date()): Promise<OutboxMetricsView> {
    const [pendingCount, processingCount, processedCount, deadCount, oldestPending, avgAgg] =
      await Promise.all([
        this.db.outboxEvent.count({ where: { status: 'PENDING' } }),
        this.db.outboxEvent.count({ where: { status: 'PROCESSING' } }),
        this.db.outboxEvent.count({ where: { status: 'PROCESSED' } }),
        this.db.outboxEvent.count({ where: { status: 'DEAD' } }),
        this.db.outboxEvent.findFirst({
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
        this.db.outboxEvent.aggregate({
          where: { status: 'PROCESSED' },
          _avg: { attempts: true },
        }),
      ]);

    const oldestPendingAgeSeconds = oldestPending
      ? Math.max(0, Math.floor((now.getTime() - oldestPending.createdAt.getTime()) / 1000))
      : null;

    return {
      pendingCount,
      processingCount,
      processedCount,
      deadCount,
      oldestPendingAgeSeconds,
      averageAttemptsProcessed: Number((avgAgg._avg.attempts ?? 0).toFixed(2)),
    };
  }
}

export const outboxRepository = new OutboxRepository();
