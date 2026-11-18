import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { authRepository } from '../../src/modules/auth/infrastructure/auth.repository.js';
import { notificationRepository } from '../../src/modules/notifications/infrastructure/notification.repository.js';
import { serviceRequestRepository } from '../../src/modules/service-requests/infrastructure/service-request.repository.js';
import { auditService } from '../../src/modules/audit/audit.service.js';
import type { Notification, NotificationPreference } from '@prisma/client';

interface TestUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  passwordHash: string;
  role: 'PATIENT' | 'PROFESSIONAL' | 'ADMIN';
  status: 'ACTIVE' | 'SUSPENDED';
  createdAt: Date;
  updatedAt: Date;
}

describe('Phase 07 HTTP Integration Tests — Notifications, Preferences, Security & Admin Cancel', () => {
  let app: FastifyInstance;

  const users = new Map<string, TestUser>();
  const notificationsStore = new Map<string, Notification>();
  const preferencesStore = new Map<string, NotificationPreference>();

  const patientUserId = '11111111-1111-4111-8111-111111111111';
  const otherPatientUserId = '22222222-2222-4222-8222-222222222222';
  const adminUserId = '33333333-3333-4333-8333-333333333333';

  const notif1Id = '44444444-4444-4444-8444-444444444441';
  const notif2Id = '44444444-4444-4444-8444-444444444442';
  const notifOtherId = '44444444-4444-4444-8444-444444444443';

  function mustGetUser(id: string): TestUser {
    const u = users.get(id);
    if (!u) {
      throw new Error(`Missing test user ${id}`);
    }
    return u;
  }

  function signUserToken(user: TestUser): string {
    return app.jwt.sign({
      sub: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      tokenType: 'access',
    });
  }

  beforeAll(async () => {
    const now = new Date();
    users.set(patientUserId, {
      id: patientUserId,
      name: 'Paciente Um',
      email: 'patient1@lobasy.test',
      phone: null,
      passwordHash: 'hash',
      role: 'PATIENT',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });
    users.set(otherPatientUserId, {
      id: otherPatientUserId,
      name: 'Paciente Dois',
      email: 'patient2@lobasy.test',
      phone: null,
      passwordHash: 'hash',
      role: 'PATIENT',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });
    users.set(adminUserId, {
      id: adminUserId,
      name: 'Admin Lobasy',
      email: 'admin@lobasy.test',
      phone: null,
      passwordHash: 'hash',
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    vi.spyOn(authRepository, 'findUserById').mockImplementation((id: string) =>
      Promise.resolve(users.get(id) ?? null),
    );
    vi.spyOn(auditService, 'record').mockResolvedValue();

    vi.spyOn(notificationRepository, 'listByRecipientUserId').mockImplementation(
      (recipientUserId, filter) => {
        const allOwned = Array.from(notificationsStore.values()).filter(
          (n) => n.recipientUserId === recipientUserId,
        );
        const unreadCount = allOwned.filter((n) => n.readAt === null).length;

        const filtered = allOwned
          .filter((n) => {
            if (filter.unreadOnly && n.readAt !== null) return false;
            if (filter.type && n.type !== filter.type) return false;
            if (filter.from && n.createdAt.getTime() < filter.from.getTime()) return false;
            if (filter.to && n.createdAt.getTime() > filter.to.getTime()) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

        const start = (filter.page - 1) * filter.limit;
        return Promise.resolve({
          items: filtered.slice(start, start + filter.limit),
          total: filtered.length,
          unreadCount,
        });
      },
    );

    vi.spyOn(notificationRepository, 'findById').mockImplementation((id: string) =>
      Promise.resolve(notificationsStore.get(id) ?? null),
    );

    vi.spyOn(notificationRepository, 'markAsReadForUser').mockImplementation(async (params) => {
      const n = notificationsStore.get(params.notificationId);
      if (!n) {
        const { NotFoundError } = await import('../../src/shared/errors/index.js');
        throw new NotFoundError('Notification not found');
      }
      if (n.recipientUserId !== params.recipientUserId) {
        const { ForbiddenError } = await import('../../src/shared/errors/index.js');
        throw new ForbiddenError('Access denied: this notification does not belong to you');
      }
      const updated = n.readAt ? n : { ...n, readAt: params.now };
      notificationsStore.set(n.id, updated);
      return updated;
    });

    vi.spyOn(notificationRepository, 'markAllAsReadForUser').mockImplementation((params) => {
      let updatedCount = 0;
      for (const [id, n] of notificationsStore.entries()) {
        if (n.recipientUserId === params.recipientUserId && n.readAt === null) {
          notificationsStore.set(id, { ...n, readAt: params.now });
          updatedCount += 1;
        }
      }
      return Promise.resolve(updatedCount);
    });

    vi.spyOn(notificationRepository, 'listPreferencesByUserId').mockImplementation((userId) =>
      Promise.resolve(
        Array.from(preferencesStore.values()).filter((pref) => pref.userId === userId),
      ),
    );

    vi.spyOn(notificationRepository, 'upsertPreference').mockImplementation((params) => {
      const key = `${params.userId}:${params.category}`;
      const existing = preferencesStore.get(key);
      const record: NotificationPreference = {
        id: existing?.id ?? `pref-${key}`,
        userId: params.userId,
        category: params.category,
        enabled: params.enabled,
        createdAt: existing?.createdAt ?? params.now,
        updatedAt: params.now,
      };
      preferencesStore.set(key, record);
      return Promise.resolve(record);
    });

    app = await buildApp({ swaggerEnabled: false });
  });

  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    notificationsStore.clear();
    preferencesStore.clear();

    const t1 = new Date('2026-11-16T08:00:00Z');
    const t2 = new Date('2026-11-16T09:00:00Z');
    const t3 = new Date('2026-11-16T10:00:00Z');

    notificationsStore.set(notif1Id, {
      id: notif1Id,
      recipientUserId: patientUserId,
      sourceEventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      category: 'BOOKING_CRITICAL',
      type: 'SERVICE_REQUEST_ACCEPTED',
      channel: 'IN_APP',
      title: 'Pedido aceite e atendimento agendado',
      body: 'O pedido foi aceite.',
      data: { serviceRequestId: 'req-1' },
      readAt: null,
      createdAt: t1,
    });
    notificationsStore.set(notif2Id, {
      id: notif2Id,
      recipientUserId: patientUserId,
      sourceEventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      category: 'ATTENDANCE_PROGRESS',
      type: 'APPOINTMENT_STARTED',
      channel: 'IN_APP',
      title: 'Atendimento iniciado',
      body: 'O seu atendimento foi iniciado.',
      data: { serviceRequestId: 'req-1' },
      readAt: null,
      createdAt: t2,
    });
    notificationsStore.set(notifOtherId, {
      id: notifOtherId,
      recipientUserId: otherPatientUserId,
      sourceEventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      category: 'BOOKING_CRITICAL',
      type: 'SERVICE_REQUEST_REJECTED',
      channel: 'IN_APP',
      title: 'Pedido recusado',
      body: 'Notificação privada de outro utilizador.',
      data: { serviceRequestId: 'req-2' },
      readAt: null,
      createdAt: t3,
    });
  });

  it('lists own notifications with filters/pagination and prevents IDOR access or modification of peers notifications', async () => {
    const p1Token = signUserToken(mustGetUser(patientUserId));
    const p2Token = signUserToken(mustGetUser(otherPatientUserId));

    // Unauthenticated rejected
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/notifications' });
    expect(unauth.statusCode).toBe(401);

    // Patient 1 sees strictly their 2 notifications with unreadCount = 2
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications?unreadOnly=true&page=1&limit=1',
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json<{
      data: {
        notifications: { id: string }[];
        unreadCount: number;
        pagination: { total: number; totalPages: number };
      };
    }>();
    expect(listBody.data.notifications).toHaveLength(1);
    expect(listBody.data.notifications[0]?.id).toBe(notif2Id);
    expect(listBody.data.unreadCount).toBe(2);
    expect(listBody.data.pagination.total).toBe(2);
    expect(listBody.data.pagination.totalPages).toBe(2);

    // Patient 1 gets own detail
    const detailOwn = await app.inject({
      method: 'GET',
      url: `/api/v1/notifications/${notif1Id}`,
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(detailOwn.statusCode).toBe(200);

    // IDOR: Patient 1 cannot read or mark-read Patient 2's notification
    const idorGet = await app.inject({
      method: 'GET',
      url: `/api/v1/notifications/${notifOtherId}`,
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(idorGet.statusCode).toBe(403);

    const idorRead = await app.inject({
      method: 'PATCH',
      url: `/api/v1/notifications/${notifOtherId}/read`,
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(idorRead.statusCode).toBe(403);
    expect(notificationsStore.get(notifOtherId)?.readAt).toBeNull();

    // Mark single as read -> unreadCount becomes 1
    const markOne = await app.inject({
      method: 'PATCH',
      url: `/api/v1/notifications/${notif1Id}/read`,
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(markOne.statusCode).toBe(200);
    expect(
      markOne.json<{ data: { notification: { isRead: boolean } } }>().data.notification.isRead,
    ).toBe(true);

    // Mark all as read for Patient 1 only -> Patient 2 stays unread
    const markAll = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/read-all',
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(markAll.statusCode).toBe(200);
    expect(markAll.json<{ data: { updatedCount: number } }>().data.updatedCount).toBe(1);
    expect(notificationsStore.get(notifOtherId)?.readAt).toBeNull();

    // Patient 2 sees 1 unread notification
    const p2List = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications?unreadOnly=true',
      headers: { authorization: `Bearer ${p2Token}` },
    });
    expect(p2List.statusCode).toBe(200);
    expect(p2List.json<{ data: { unreadCount: number } }>().data.unreadCount).toBe(1);
  });

  it('manages preferences cleanly, blocks essential opt-out, rejects invalid categories and mass assignment, and blocks arbitrary POST creation', async () => {
    const p1Token = signUserToken(mustGetUser(patientUserId));

    const getPrefs = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications/preferences',
      headers: { authorization: `Bearer ${p1Token}` },
    });
    expect(getPrefs.statusCode).toBe(200);

    // Update informative preference succeeds
    const updateOk = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/preferences',
      headers: { authorization: `Bearer ${p1Token}` },
      payload: {
        preferences: [{ category: 'ATTENDANCE_PROGRESS', enabled: false }],
      },
    });
    expect(updateOk.statusCode).toBe(200);
    const updatedList = updateOk.json<{
      data: { preferences: { category: string; enabled: boolean }[] };
    }>().data.preferences;
    expect(updatedList.find((p) => p.category === 'ATTENDANCE_PROGRESS')?.enabled).toBe(false);

    // Cannot disable essential category (and batch including valid + invalid does NOT partially mutate)
    const disableEssential = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/preferences',
      headers: { authorization: `Bearer ${p1Token}` },
      payload: {
        preferences: [
          { category: 'EXPIRATION_NOTICES', enabled: false },
          { category: 'BOOKING_CRITICAL', enabled: false },
        ],
      },
    });
    expect(disableEssential.statusCode).toBe(403);
    expect(preferencesStore.has(`${patientUserId}:EXPIRATION_NOTICES`)).toBe(false);

    // Unknown category rejected
    const badCat = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/preferences',
      headers: { authorization: `Bearer ${p1Token}` },
      payload: {
        preferences: [{ category: 'MARKETING_PROMO', enabled: false }],
      },
    });
    expect(badCat.statusCode).toBe(400);

    // Mass assignment / unexpected field rejected by Zod .strict()
    const massAssign = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/preferences',
      headers: { authorization: `Bearer ${p1Token}` },
      payload: {
        userId: otherPatientUserId,
        preferences: [{ category: 'ATTENDANCE_PROGRESS', enabled: true }],
      },
    });
    expect(massAssign.statusCode).toBe(400);

    // Direct POST /api/v1/notifications blocked
    const postNotif = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications',
      headers: { authorization: `Bearer ${p1Token}` },
      payload: { title: 'Spoofed' },
    });
    expect(postNotif.statusCode).toBe(403);
  });

  it('enforces RBAC on POST /admin/service-requests/:id/cancel and invokes transitionStatusAtomic with ADMIN role', async () => {
    const p1Token = signUserToken(mustGetUser(patientUserId));
    const adminToken = signUserToken(mustGetUser(adminUserId));
    const reqId = '55555555-5555-4555-8555-555555555555';

    // Non-admin blocked
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/service-requests/${reqId}/cancel`,
      headers: { authorization: `Bearer ${p1Token}` },
      payload: { reason: 'Tentativa não autorizada' },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // Admin request validates reason length
    const fakeReq = {
      id: reqId,
      patientProfileId: '66666666-6666-4666-8666-666666666661',
      patientUserId,
      professionalProfileId: '66666666-6666-4666-8666-666666666662',
      professionalUserId: '77777777-7777-4777-8777-777777777777',
      serviceId: '88888888-8888-4888-8888-888888888888',
      serviceName: 'Consulta',
      serviceDescription: null,
      servicePriceAmount: 10000,
      serviceCurrency: 'AOA',
      serviceDurationMinutes: 60,
      categoryId: '99999999-9999-4999-8999-999999999991',
      specialtyId: '99999999-9999-4999-8999-999999999992',
      municipality: 'Belas',
      zone: 'Talatona',
      normalizedZoneKey: 'belas::talatona',
      addressReference: null,
      preferredDate: new Date(Date.now() + 86_400_000),
      patientNotes: null,
      status: 'ACCEPTED',
      version: 2,
      idempotencyKey: null,
      expiresAt: new Date(Date.now() + 86_400_000),
      acceptedAt: new Date(),
      rejectedAt: null,
      cancelledAt: null,
      expiredAt: null,
      startedAt: null,
      completedAt: null,
      rejectionReason: null,
      cancellationReason: null,
      cancelledByRole: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      patientProfile: {
        id: '66666666-6666-4666-8666-666666666661',
        userId: patientUserId,
        municipality: 'Belas',
        zone: 'Talatona',
        createdAt: new Date(),
        updatedAt: new Date(),
        user: mustGetUser(patientUserId),
      },
      professionalProfile: {
        id: '66666666-6666-4666-8666-666666666662',
        userId: '77777777-7777-4777-8777-777777777777',
        categoryId: '99999999-9999-4999-8999-999999999991',
        specialtyId: '99999999-9999-4999-8999-999999999992',
        municipality: 'Belas',
        zone: 'Talatona',
        yearsOfExperience: 5,
        publicPhotoUrl: null,
        publicContactEnabled: false,
        isActive: true,
        isAdminDeactivated: false,
        verificationStatus: 'APPROVED',
        createdAt: new Date(),
        updatedAt: new Date(),
        user: {
          ...mustGetUser(otherPatientUserId),
          id: '77777777-7777-4777-8777-777777777777',
          role: 'PROFESSIONAL',
        },
        category: null,
        specialty: null,
      },
      service: {
        id: '88888888-8888-4888-8888-888888888888',
        professionalProfileId: '66666666-6666-4666-8666-666666666662',
        categoryId: '99999999-9999-4999-8999-999999999991',
        specialtyId: '99999999-9999-4999-8999-999999999992',
        name: 'Consulta',
        normalizedName: 'consulta',
        description: null,
        priceAmount: 10000,
        currency: 'AOA',
        durationMinutes: 60,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      events: [],
      appointment: null,
    };

    const findSpy = vi
      .spyOn(serviceRequestRepository, 'findByIdWithRelations')
      .mockResolvedValue(fakeReq as never);
    const transSpy = vi
      .spyOn(serviceRequestRepository, 'transitionStatusAtomic')
      .mockResolvedValue({
        ...fakeReq,
        status: 'CANCELLED',
        version: 3,
        cancelledByRole: 'ADMIN',
        cancellationReason: 'Cancelamento administrativo obrigatório',
      } as never);

    const okRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/service-requests/${reqId}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: 'Cancelamento administrativo obrigatório' },
    });

    expect(okRes.statusCode).toBe(200);
    expect(transSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        newStatus: 'CANCELLED',
        actorType: 'ADMIN',
        cancelledByRole: 'ADMIN',
      }),
    );

    findSpy.mockRestore();
    transSpy.mockRestore();
  });
});
