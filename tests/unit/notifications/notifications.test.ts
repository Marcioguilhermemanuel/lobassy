import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { ForbiddenError } from '../../../src/shared/errors/index.js';
import {
  assertPreferenceUpdateAllowed,
  buildMergedPreferenceViews,
  buildModerationOutboxKey,
  buildNotificationFromOutboxEvent,
  buildServiceRequestOutboxKey,
  buildVerificationOutboxKey,
  classifyOutboxProcessingError,
  computeOutboxRetryDelayMs,
  evaluateRecipientDeliveryPolicy,
  isEssentialNotificationCategory,
  isNotificationEnabledForPreference,
  PermanentOutboxError,
  TransientOutboxError,
} from '../../../src/modules/notifications/domain/notification.types.js';
import { OutboxProcessor } from '../../../src/modules/notifications/application/outbox-processor.js';
import { OutboxWorkerRunner } from '../../../src/modules/notifications/application/outbox-worker.js';
import type { OutboxRepository } from '../../../src/modules/notifications/infrastructure/outbox.repository.js';
import { validateServiceRequestStateTransition } from '../../../src/modules/service-requests/domain/service-request.types.js';

describe('Phase 07 Unit Tests — Notifications, Transactional Outbox & Preferences', () => {
  it('builds sanitized notifications across supported event types and rejects unsupported schemaVersion or malformed payload', () => {
    const created = buildNotificationFromOutboxEvent({
      eventType: 'SERVICE_REQUEST_CREATED',
      schemaVersion: 1,
      payload: {
        schemaVersion: 1,
        serviceRequestId: '11111111-1111-4111-8111-111111111111',
        serviceRequestEventId: '22222222-2222-4222-8222-222222222222',
        serviceName: 'Consulta Geral Domiciliar',
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: '2026-11-23T09:00:00+01:00',
      },
    });
    expect(created.title).toContain('Novo pedido');
    expect(created.body).toContain('Consulta Geral Domiciliar');
    expect(created.body).not.toContain('@');
    expect(JSON.stringify(created.data)).not.toContain('patientNotes');
    expect(JSON.stringify(created.data)).not.toContain('addressReference');

    expect(() =>
      buildNotificationFromOutboxEvent({
        eventType: 'SERVICE_REQUEST_CREATED',
        schemaVersion: 99,
        payload: { schemaVersion: 99 },
      }),
    ).toThrowError(PermanentOutboxError);

    expect(() =>
      buildNotificationFromOutboxEvent({
        eventType: 'UNKNOWN_EVENT_TYPE',
        schemaVersion: 1,
        payload: { schemaVersion: 1 },
      }),
    ).toThrowError(PermanentOutboxError);

    expect(() =>
      buildNotificationFromOutboxEvent({
        eventType: 'SERVICE_REQUEST_ACCEPTED',
        schemaVersion: 1,
        payload: { schemaVersion: 1, serviceRequestId: 'not-a-uuid' },
      }),
    ).toThrowError(PermanentOutboxError);
  });

  it('generates distinct occurrence-based idempotency keys across legitimate transitions and recipients', () => {
    const k1 = buildServiceRequestOutboxKey({
      serviceRequestId: '11111111-1111-4111-8111-111111111111',
      serviceRequestEventId: '22222222-2222-4222-8222-222222222222',
      version: 2,
      recipientUserId: '33333333-3333-4333-8333-333333333333',
      eventType: 'SERVICE_REQUEST_EXPIRED',
    });
    const k2 = buildServiceRequestOutboxKey({
      serviceRequestId: '11111111-1111-4111-8111-111111111111',
      serviceRequestEventId: '22222222-2222-4222-8222-222222222222',
      version: 2,
      recipientUserId: '44444444-4444-4444-8444-444444444444',
      eventType: 'SERVICE_REQUEST_EXPIRED',
    });
    expect(k1).not.toBe(k2);

    const m1 = buildModerationOutboxKey({
      professionalProfileId: '55555555-5555-4555-8555-555555555555',
      occurrenceId: '66666666-6666-4666-8666-666666666666',
      recipientUserId: '77777777-7777-4777-8777-777777777777',
      eventType: 'PROFESSIONAL_ACCOUNT_SUSPENDED',
    });
    const m2 = buildModerationOutboxKey({
      professionalProfileId: '55555555-5555-4555-8555-555555555555',
      occurrenceId: '88888888-8888-4888-8888-888888888888',
      recipientUserId: '77777777-7777-4777-8777-777777777777',
      eventType: 'PROFESSIONAL_ACCOUNT_SUSPENDED',
    });
    expect(m1).not.toBe(m2);

    const v1 = buildVerificationOutboxKey({
      submissionId: '99999999-9999-4999-8999-999999999999',
      decisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      recipientUserId: '77777777-7777-4777-8777-777777777777',
      eventType: 'PROFESSIONAL_VERIFICATION_REJECTED',
    });
    const v2 = buildVerificationOutboxKey({
      submissionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      decisionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      recipientUserId: '77777777-7777-4777-8777-777777777777',
      eventType: 'PROFESSIONAL_VERIFICATION_REJECTED',
    });
    expect(v1).not.toBe(v2);
  });

  it('enforces essential vs informative preference policy and suspended moderation recipient rules', () => {
    expect(isEssentialNotificationCategory('BOOKING_CRITICAL')).toBe(true);
    expect(isEssentialNotificationCategory('VERIFICATION_DECISIONS')).toBe(true);
    expect(isEssentialNotificationCategory('ACCOUNT_MODERATION')).toBe(true);
    expect(isEssentialNotificationCategory('ATTENDANCE_PROGRESS')).toBe(false);
    expect(isEssentialNotificationCategory('EXPIRATION_NOTICES')).toBe(false);

    expect(() => {
      assertPreferenceUpdateAllowed('BOOKING_CRITICAL', false);
    }).toThrowError(ForbiddenError);
    expect(() => {
      assertPreferenceUpdateAllowed('VERIFICATION_DECISIONS', false);
    }).toThrowError(ForbiddenError);
    expect(() => {
      assertPreferenceUpdateAllowed('ACCOUNT_MODERATION', false);
    }).toThrowError(ForbiddenError);

    expect(() => {
      assertPreferenceUpdateAllowed('ATTENDANCE_PROGRESS', false);
    }).not.toThrow();

    expect(isNotificationEnabledForPreference('BOOKING_CRITICAL', { enabled: false })).toBe(true);
    expect(isNotificationEnabledForPreference('ATTENDANCE_PROGRESS', undefined)).toBe(true);
    expect(isNotificationEnabledForPreference('ATTENDANCE_PROGRESS', { enabled: false })).toBe(
      false,
    );

    const merged = buildMergedPreferenceViews([]);
    expect(merged).toHaveLength(5);
    expect(merged.every((m) => m.enabled && m.defaultEnabled)).toBe(true);

    // Suspended users STILL receive ACCOUNT_MODERATION notifications
    expect(
      evaluateRecipientDeliveryPolicy({ userStatus: 'SUSPENDED', category: 'ACCOUNT_MODERATION' }),
    ).toEqual({ deliver: true });
    // Non-moderation events are skipped for suspended users
    expect(
      evaluateRecipientDeliveryPolicy({ userStatus: 'SUSPENDED', category: 'BOOKING_CRITICAL' }),
    ).toEqual({ deliver: false, skipReason: 'RECIPIENT_SUSPENDED_NON_MODERATION' });
  });

  it('computes capped exponential backoff with jitter and classifies permanent, transient, and unknown errors safely', () => {
    expect(
      computeOutboxRetryDelayMs(1, { baseDelayMs: 1000, maxDelayMs: 10_000, randomFn: () => 0 }),
    ).toBe(1000);
    expect(
      computeOutboxRetryDelayMs(2, { baseDelayMs: 1000, maxDelayMs: 10_000, randomFn: () => 0 }),
    ).toBe(2000);
    expect(
      computeOutboxRetryDelayMs(3, { baseDelayMs: 1000, maxDelayMs: 10_000, randomFn: () => 0.5 }),
    ).toBe(4400);
    expect(
      computeOutboxRetryDelayMs(10, { baseDelayMs: 1000, maxDelayMs: 10_000, randomFn: () => 1 }),
    ).toBe(10_000);

    const perm = classifyOutboxProcessingError(
      new PermanentOutboxError('UNSUPPORTED_SCHEMA_VERSION', 'Bad version for user@example.com'),
    );
    expect(perm.kind).toBe('PERMANENT');
    expect(perm.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
    expect(perm.sanitizedMessage).not.toContain('user@example.com');
    expect(perm.sanitizedMessage).toContain('[redacted-email]');

    const trans = classifyOutboxProcessingError(
      new TransientOutboxError('DATABASE_UNAVAILABLE', 'Connection reset'),
    );
    expect(trans.kind).toBe('TRANSIENT');

    const prismaTransient = classifyOutboxProcessingError(
      new Prisma.PrismaClientKnownRequestError('timeout', {
        code: 'P1001',
        clientVersion: '6.19.3',
      }),
    );
    expect(prismaTransient.kind).toBe('TRANSIENT');

    const unknown = classifyOutboxProcessingError(new Error('Bearer secret.jwt.token unexpected'));
    expect(unknown.kind).toBe('UNKNOWN_RETRYABLE');
    expect(unknown.sanitizedMessage).not.toContain('secret.jwt.token');
  });

  it('allows ADMIN cancellation in ServiceRequest state machine with mandatory reason', () => {
    const futureExpiry = new Date(Date.now() + 3_600_000);
    const res = validateServiceRequestStateTransition({
      currentStatus: 'ACCEPTED',
      targetStatus: 'CANCELLED',
      actorType: 'ADMIN',
      now: new Date(),
      expiresAt: futureExpiry,
      reason: 'Cancelamento administrativo por indisponibilidade superveniente',
    });
    expect(res.newStatus).toBe('CANCELLED');
    expect(res.eventType).toBe('CANCELLED');

    expect(() =>
      validateServiceRequestStateTransition({
        currentStatus: 'PENDING',
        targetStatus: 'CANCELLED',
        actorType: 'ADMIN',
        now: new Date(),
        expiresAt: futureExpiry,
        reason: 'abc',
      }),
    ).toThrow();
  });

  it('handles retries, permanent DEAD transitions, and active lease renewal inside OutboxProcessor & WorkerRunner', async () => {
    const baseEvent = {
      id: '11111111-1111-4111-8111-111111111111',
      eventType: 'SERVICE_REQUEST_CREATED' as const,
      aggregateType: 'SERVICE_REQUEST' as const,
      aggregateId: '22222222-2222-4222-8222-222222222222',
      recipientUserId: '33333333-3333-4333-8333-333333333333',
      category: 'BOOKING_CRITICAL' as const,
      channel: 'IN_APP' as const,
      schemaVersion: 1,
      payload: { schemaVersion: 1 },
      idempotencyKey: 'key-1',
      status: 'PROCESSING' as const,
      attempts: 0,
      maxAttempts: 3,
      availableAt: new Date(),
      lockedAt: new Date(),
      lockedBy: 'test-worker',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      processedAt: null,
      deadAt: null,
      lastErrorCode: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      wasLeaseRecovered: true,
    };

    const secondEvent = {
      ...baseEvent,
      id: '99999999-9999-4999-8999-999999999999',
      wasLeaseRecovered: false,
    };

    let currentTimeMs = 1_700_000_000_000;
    const mockOutbox: Partial<OutboxRepository> = {
      acquirePendingBatch: vi.fn().mockResolvedValue([baseEvent, secondEvent]),
      renewLeases: vi.fn().mockResolvedValue(1),
      processEventAtomically: vi
        .fn()
        .mockImplementationOnce(() => {
          // Simulate slow processing > leaseMs/2 so second item triggers lease renewal
          currentTimeMs += 6_000;
          return Promise.reject(new Error('Transient unknown hiccup'));
        })
        .mockResolvedValueOnce({
          outcome: 'DELIVERED',
          notificationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          category: 'BOOKING_CRITICAL',
          eventType: 'SERVICE_REQUEST_CREATED',
          recipientUserId: baseEvent.recipientUserId,
        }),
      markEventFailure: vi.fn().mockResolvedValue({
        newStatus: 'PENDING',
        attempts: 1,
        maxAttempts: 3,
      }),
    };

    const processor = new OutboxProcessor(mockOutbox as OutboxRepository, {
      workerId: 'test-worker',
      leaseMs: 10_000,
      nowProvider: () => new Date(currentTimeMs),
      randomFn: () => 0,
    });

    const summary = await processor.processBatch();
    expect(summary.acquiredCount).toBe(2);
    expect(summary.leasesRecoveredCount).toBe(1);
    expect(summary.retriedCount).toBe(1);
    expect(summary.deliveredCount).toBe(1);
    expect(summary.leasesRenewedCount).toBeGreaterThanOrEqual(1);
    expect(mockOutbox.renewLeases).toHaveBeenCalled();

    const runner = new OutboxWorkerRunner({ processor });
    expect(runner.getWorkerId()).toBe('test-worker');
    runner.start();
    expect(runner.isRunning()).toBe(true);
    await runner.stop();
    expect(runner.isRunning()).toBe(false);
  });
});
