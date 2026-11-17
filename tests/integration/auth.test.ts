import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User, RefreshSession, PasswordResetToken } from '@prisma/client';
import { buildApp } from '../../src/app.js';
import {
  authRepository,
  type BootstrapAdminPersistenceResult,
  type CreateUserData,
  type CreateSessionData,
} from '../../src/modules/auth/infrastructure/auth.repository.js';
import { BootstrapAdminUseCase } from '../../src/modules/auth/application/bootstrap-admin.use-case.js';
import { passwordService } from '../../src/infrastructure/security/password.service.js';
import { auditService } from '../../src/modules/audit/audit.service.js';
import { inMemoryRecoveryDelivery } from '../../src/infrastructure/delivery/in-memory-recovery-delivery.js';

// ---------------------------------------------------------------------------
// In-Memory Repository for Fastify HTTP Integration Testing
// ---------------------------------------------------------------------------

class IntegrationMockRepository {
  users: User[] = [];
  sessions: RefreshSession[] = [];
  resetTokens: PasswordResetToken[] = [];

  clear() {
    this.users = [];
    this.sessions = [];
    this.resetTokens = [];
  }

  findUserByEmail(email: string): Promise<User | null> {
    return Promise.resolve(this.users.find((u) => u.email === email.toLowerCase().trim()) ?? null);
  }

  findUserById(id: string): Promise<User | null> {
    return Promise.resolve(this.users.find((u) => u.id === id) ?? null);
  }

  createUser(data: CreateUserData): Promise<User> {
    const user: User = {
      id: `user-${Date.now().toString()}-${Math.random().toString(36).slice(2, 7)}`,
      name: data.name,
      email: data.email,
      phone: data.phone ?? null,
      passwordHash: data.passwordHash,
      role: data.role,
      status: 'ACTIVE',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.users.push(user);
    return Promise.resolve(user);
  }

  createRefreshSession(data: CreateSessionData): Promise<RefreshSession> {
    const session: RefreshSession = {
      id: `session-${Date.now().toString()}-${Math.random().toString(36).slice(2, 7)}`,
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      revokedAt: null,
      replacedBySessionId: null,
      ipAddress: data.ipAddress ?? null,
      userAgent: data.userAgent ?? null,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    this.sessions.push(session);
    return Promise.resolve(session);
  }

  findRefreshSessionByTokenHash(
    tokenHash: string,
  ): Promise<(RefreshSession & { user: User }) | null> {
    const session = this.sessions.find((s) => s.tokenHash === tokenHash);
    if (!session) return Promise.resolve(null);
    const user = this.users.find((u) => u.id === session.userId);
    if (!user) return Promise.resolve(null);
    return Promise.resolve({ ...session, user });
  }

  async rotateRefreshSession(
    oldSessionId: string,
    newSessionData: CreateSessionData,
  ): Promise<RefreshSession> {
    const oldSession = this.sessions.find((s) => s.id === oldSessionId);
    // CAS guard: if already revoked, throw as the real repository does
    if (!oldSession) {
      throw new Error('SESSION_ALREADY_ROTATED');
    }
    if (oldSession.revokedAt !== null) {
      throw new Error('SESSION_ALREADY_ROTATED');
    }
    const newSession = await this.createRefreshSession(newSessionData);
    oldSession.revokedAt = new Date();
    oldSession.replacedBySessionId = newSession.id;
    oldSession.lastUsedAt = new Date();
    return newSession;
  }

  revokeRefreshSession(sessionId: string): Promise<void> {
    const session = this.sessions.find((s) => s.id === sessionId);
    if (session) {
      session.revokedAt = new Date();
    }
    return Promise.resolve();
  }

  revokeAllUserSessions(userId: string): Promise<void> {
    for (const session of this.sessions) {
      if (session.userId === userId && session.revokedAt === null) {
        session.revokedAt = new Date();
      }
    }
    return Promise.resolve();
  }

  createPasswordResetToken(data: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<PasswordResetToken> {
    const token: PasswordResetToken = {
      id: `token-${Date.now().toString()}-${Math.random().toString(36).slice(2, 7)}`,
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      usedAt: null,
      createdAt: new Date(),
    };
    this.resetTokens.push(token);
    return Promise.resolve(token);
  }

  findPasswordResetToken(tokenHash: string): Promise<(PasswordResetToken & { user: User }) | null> {
    const token = this.resetTokens.find((t) => t.tokenHash === tokenHash);
    if (!token) return Promise.resolve(null);
    const user = this.users.find((u) => u.id === token.userId);
    if (!user) return Promise.resolve(null);
    return Promise.resolve({ ...token, user });
  }

  markPasswordResetTokenUsed(id: string): Promise<void> {
    const token = this.resetTokens.find((t) => t.id === id);
    if (token) {
      token.usedAt = new Date();
    }
    return Promise.resolve();
  }

  consumePasswordResetToken(tokenId: string): Promise<boolean> {
    const token = this.resetTokens.find((t) => t.id === tokenId && t.usedAt === null);
    if (!token) return Promise.resolve(false);
    token.usedAt = new Date();
    return Promise.resolve(true);
  }

  resetPasswordAtomic(params: {
    tokenId: string;
    userId: string;
    newPasswordHash: string;
  }): Promise<boolean> {
    const token = this.resetTokens.find((t) => t.id === params.tokenId && t.usedAt === null);
    if (!token) return Promise.resolve(false);
    // Mark token as consumed
    token.usedAt = new Date();
    // Update password
    const user = this.users.find((u) => u.id === params.userId);
    if (user) user.passwordHash = params.newPasswordHash;
    // Revoke all sessions
    for (const s of this.sessions) {
      if (s.userId === params.userId && s.revokedAt === null) s.revokedAt = new Date();
    }
    // Invalidate other pending reset tokens
    for (const t of this.resetTokens) {
      if (t.userId === params.userId && t.usedAt === null) t.usedAt = new Date();
    }
    return Promise.resolve(true);
  }

  invalidatePreviousResetTokens(userId: string): Promise<void> {
    for (const t of this.resetTokens) {
      if (t.userId === userId && t.usedAt === null) {
        t.usedAt = new Date();
      }
    }
    return Promise.resolve();
  }

  updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    const user = this.users.find((u) => u.id === userId);
    if (user) {
      user.passwordHash = passwordHash;
    }
    return Promise.resolve();
  }

  bootstrapAdminAtomic(data: {
    name: string;
    email: string;
    passwordHash: string;
  }): Promise<BootstrapAdminPersistenceResult> {
    const normalizedEmail = data.email.toLowerCase().trim();
    const existing = this.users.find((u) => u.email === normalizedEmail);
    if (existing) {
      if (existing.role !== 'ADMIN') {
        return Promise.resolve({
          outcome: 'ROLE_CONFLICT',
          existingRole: existing.role,
          userId: existing.id,
        });
      }
      return Promise.resolve({ outcome: 'ALREADY_ADMIN', user: existing });
    }

    const user: User = {
      id: `user-admin-${Date.now().toString()}-${Math.random().toString(36).slice(2, 7)}`,
      name: data.name.trim(),
      email: normalizedEmail,
      phone: null,
      passwordHash: data.passwordHash,
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.users.push(user);
    return Promise.resolve({ outcome: 'CREATED', user });
  }
}

const mockDb = new IntegrationMockRepository();
let app: FastifyInstance;

beforeAll(async () => {
  // Bind repository spies before app build
  vi.spyOn(authRepository, 'findUserByEmail').mockImplementation((email) =>
    mockDb.findUserByEmail(email),
  );
  vi.spyOn(authRepository, 'findUserById').mockImplementation((id) => mockDb.findUserById(id));
  vi.spyOn(authRepository, 'createUser').mockImplementation((data) => mockDb.createUser(data));
  vi.spyOn(authRepository, 'createRefreshSession').mockImplementation((data) =>
    mockDb.createRefreshSession(data),
  );
  vi.spyOn(authRepository, 'findRefreshSessionByTokenHash').mockImplementation((hash) =>
    mockDb.findRefreshSessionByTokenHash(hash),
  );
  vi.spyOn(authRepository, 'rotateRefreshSession').mockImplementation((id, data) =>
    mockDb.rotateRefreshSession(id, data),
  );
  vi.spyOn(authRepository, 'revokeRefreshSession').mockImplementation((id) =>
    mockDb.revokeRefreshSession(id),
  );
  vi.spyOn(authRepository, 'revokeAllUserSessions').mockImplementation((userId) =>
    mockDb.revokeAllUserSessions(userId),
  );
  vi.spyOn(authRepository, 'createPasswordResetToken').mockImplementation((data) =>
    mockDb.createPasswordResetToken(data),
  );
  vi.spyOn(authRepository, 'findPasswordResetToken').mockImplementation((hash) =>
    mockDb.findPasswordResetToken(hash),
  );
  vi.spyOn(authRepository, 'markPasswordResetTokenUsed').mockImplementation((id) =>
    mockDb.markPasswordResetTokenUsed(id),
  );
  vi.spyOn(authRepository, 'consumePasswordResetToken').mockImplementation((id) =>
    mockDb.consumePasswordResetToken(id),
  );
  vi.spyOn(authRepository, 'resetPasswordAtomic').mockImplementation((params) =>
    mockDb.resetPasswordAtomic(params),
  );
  vi.spyOn(authRepository, 'invalidatePreviousResetTokens').mockImplementation((userId) =>
    mockDb.invalidatePreviousResetTokens(userId),
  );
  vi.spyOn(authRepository, 'updateUserPassword').mockImplementation((userId, hash) =>
    mockDb.updateUserPassword(userId, hash),
  );
  vi.spyOn(authRepository, 'bootstrapAdminAtomic').mockImplementation((data) =>
    mockDb.bootstrapAdminAtomic(data),
  );
  vi.spyOn(auditService, 'record').mockResolvedValue(undefined);

  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  mockDb.clear();
  inMemoryRecoveryDelivery.clear();
});

// ---------------------------------------------------------------------------
// 1. POST /api/v1/auth/register
// ---------------------------------------------------------------------------

describe('POST /api/v1/auth/register', () => {
  it('registers a PATIENT successfully and returns safe user and tokens', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Ana Costa',
        email: 'ana.costa@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<{
      success: boolean;
      data: {
        user: { id: string; email: string; role: string; passwordHash?: string };
        tokens: { accessToken: string; refreshToken: string; tokenType: string };
      };
    }>();

    expect(body.success).toBe(true);
    expect(body.data.user.email).toBe('ana.costa@example.com');
    expect(body.data.user.role).toBe('PATIENT');
    expect(body.data.user.passwordHash).toBeUndefined(); // NEVER returned!
    expect(body.data.tokens.accessToken).toBeDefined();
    expect(body.data.tokens.refreshToken).toBeDefined();
    expect(body.data.tokens.tokenType).toBe('Bearer');
  });

  it('registers a PROFESSIONAL successfully', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Dr. Lucas Silva',
        email: 'lucas.silva@example.com',
        phone: '+244923456789',
        password: 'Password123',
        role: 'PROFESSIONAL',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<{ data: { user: { role: string } } }>();
    expect(body.data.user.role).toBe('PROFESSIONAL');
  });

  it('rejects attempt to register as ADMIN with HTTP 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Fake Admin',
        email: 'admin@example.com',
        password: 'Password123',
        role: 'ADMIN',
      },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ success: boolean; error: { code: string } }>();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects duplicate email with HTTP 409 Conflict', async () => {
    const payload = {
      name: 'User One',
      email: 'unique@example.com',
      password: 'Password123',
      role: 'PATIENT',
    };

    const res1 = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
    expect(res1.statusCode).toBe(201);

    const res2 = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
    expect(res2.statusCode).toBe(409);
    const body = res2.json<{ success: boolean; error: { code: string } }>();
    expect(body.error.code).toBe('CONFLICT');
  });

  it('rejects weak password with HTTP 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Weak Pass',
        email: 'weak@example.com',
        password: 'short',
        role: 'PATIENT',
      },
    });

    expect(res.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 2. POST /api/v1/auth/login
// ---------------------------------------------------------------------------

describe('POST /api/v1/auth/login', () => {
  beforeEach(async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Login User',
        email: 'login.test@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
  });

  it('authenticates with correct credentials and returns tokens', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'login.test@example.com',
        password: 'Password123',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      data: {
        user: { email: string };
        tokens: { accessToken: string; refreshToken: string };
      };
    }>();
    expect(body.data.user.email).toBe('login.test@example.com');
    expect(body.data.tokens.accessToken).toBeDefined();
    expect(body.data.tokens.refreshToken).toBeDefined();
  });

  it('rejects invalid password with HTTP 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'login.test@example.com',
        password: 'IncorrectPassword999',
      },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ success: boolean; error: { code: string } }>();
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects non-existent email with generic HTTP 401 (anti-enumeration)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'unknown@example.com',
        password: 'Password123',
      },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ success: boolean; error: { code: string } }>();
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('blocks login for suspended accounts with HTTP 403 Forbidden', async () => {
    const user = await mockDb.findUserByEmail('login.test@example.com');
    if (user) {
      user.status = 'SUSPENDED';
    }

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'login.test@example.com',
        password: 'Password123',
      },
    });

    expect(res.statusCode).toBe(403);
    const body = res.json<{ error: { code: string } }>();
    expect(body.error.code).toBe('FORBIDDEN');
  });
});

// ---------------------------------------------------------------------------
// 3. POST /api/v1/auth/refresh
// ---------------------------------------------------------------------------

describe('POST /api/v1/auth/refresh', () => {
  it('rotates refresh token and returns new tokens', async () => {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Refresh Tester',
        email: 'refresh.test@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
    const { tokens } = regRes.json<{ data: { tokens: { refreshToken: string } } }>().data;

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {
        refreshToken: tokens.refreshToken,
      },
    });

    expect(refreshRes.statusCode).toBe(200);
    const newTokens = refreshRes.json<{
      data: { accessToken: string; refreshToken: string };
    }>().data;

    expect(newTokens.refreshToken).toBeDefined();
    expect(newTokens.refreshToken).not.toBe(tokens.refreshToken);
  });

  it('detects refresh token reuse and rejects replay with HTTP 401', async () => {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Replay Tester',
        email: 'replay.test@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
    const { tokens } = regRes.json<{ data: { tokens: { refreshToken: string } } }>().data;
    const stolenToken = tokens.refreshToken;

    // First rotation
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: stolenToken },
    });

    // Replay attack with same old token
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: stolenToken },
    });

    expect(replayRes.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// 4. POST /api/v1/auth/logout
// ---------------------------------------------------------------------------

describe('POST /api/v1/auth/logout', () => {
  it('revokes refresh token and prevents future refresh', async () => {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Logout User',
        email: 'logout.test@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
    const { tokens } = regRes.json<{ data: { tokens: { refreshToken: string } } }>().data;

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(logoutRes.statusCode).toBe(200);

    // Refresh with revoked token must fail
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(refreshRes.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// 5. GET /api/v1/auth/me (Protected endpoint)
// ---------------------------------------------------------------------------

describe('GET /api/v1/auth/me', () => {
  it('rejects unauthenticated requests with HTTP 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects malformed token with HTTP 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        Authorization: 'Bearer invalid-token-signature',
      },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns profile for valid authenticated user', async () => {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Profile User',
        email: 'profile.test@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
    const { tokens } = regRes.json<{ data: { tokens: { accessToken: string } } }>().data;

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
      },
    });

    expect(meRes.statusCode).toBe(200);
    const body = meRes.json<{ data: { user: { email: string; role: string } } }>();
    expect(body.data.user.email).toBe('profile.test@example.com');
    expect(body.data.user.role).toBe('PATIENT');
  });
});

// ---------------------------------------------------------------------------
// 6. Password Recovery: /forgot-password and /reset-password
// ---------------------------------------------------------------------------

describe('Password Recovery flow', () => {
  it('completes the full forgot-password and reset-password cycle', async () => {
    // 1. Register account
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Forgot User',
        email: 'forgot.test@example.com',
        password: 'InitialPassword123',
        role: 'PATIENT',
      },
    });

    // 2. Request recovery
    const forgotRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'forgot.test@example.com' },
    });
    expect(forgotRes.statusCode).toBe(200);

    // Retrieve generated token from in-memory delivery
    const lastMsg = inMemoryRecoveryDelivery.getLastMessage();
    expect(lastMsg).toBeDefined();
    const resetToken = lastMsg?.resetToken ?? '';

    // 3. Reset password
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        token: resetToken,
        password: 'NewStrongPassword123',
      },
    });
    expect(resetRes.statusCode).toBe(200);

    // 4. Verify login with old password fails
    const oldLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'forgot.test@example.com',
        password: 'InitialPassword123',
      },
    });
    expect(oldLoginRes.statusCode).toBe(401);

    // 5. Verify login with new password succeeds
    const newLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'forgot.test@example.com',
        password: 'NewStrongPassword123',
      },
    });
    expect(newLoginRes.statusCode).toBe(200);
  });

  it('rejects reuse of already used reset token', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Token Replay',
        email: 'token.replay@example.com',
        password: 'InitialPassword123',
        role: 'PATIENT',
      },
    });

    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'token.replay@example.com' },
    });
    const resetToken = inMemoryRecoveryDelivery.getLastMessage()?.resetToken ?? '';

    // First reset succeeds
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, password: 'FirstResetPassword123' },
    });

    // Second reset with same token fails with 400
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, password: 'SecondResetPassword123' },
    });
    expect(replayRes.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 7. RBAC & Authorization hook
// ---------------------------------------------------------------------------

describe('Role-Based Access Control (app.authorize)', () => {
  it('blocks PATIENT from accessing ADMIN-only route with HTTP 403', async () => {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Patient User',
        email: 'patient.rbac@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
    });
    const { tokens } = regRes.json<{ data: { tokens: { accessToken: string } } }>().data;

    const accessRes = await app.inject({
      method: 'GET',
      url: '/api/v1/test/admin-only',
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
      },
    });

    expect(accessRes.statusCode).toBe(403);
    const body = accessRes.json<{ error: { code: string } }>();
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('allows user with ADMIN role to access ADMIN-only route', async () => {
    // Manually create an ADMIN user in mock DB (admin cannot be created via public register)
    const adminUser = await mockDb.createUser({
      name: 'System Admin',
      email: 'admin.rbac@example.com',
      passwordHash: 'dummy',
      role: 'ADMIN',
    });

    const adminAccessToken = app.jwt.sign({
      sub: adminUser.id,
      email: adminUser.email,
      role: 'ADMIN',
      status: 'ACTIVE',
      tokenType: 'access',
    });

    const accessRes = await app.inject({
      method: 'GET',
      url: '/api/v1/test/admin-only',
      headers: {
        Authorization: `Bearer ${adminAccessToken}`,
      },
    });

    expect(accessRes.statusCode).toBe(200);
    const body = accessRes.json<{ success: boolean; message: string }>();
    expect(body.success).toBe(true);
    expect(body.message).toBe('Welcome Admin');
  });
});

// ---------------------------------------------------------------------------
// 7b. Safe Admin Bootstrap HTTP Integration Verification (GAP-P0-03)
// ---------------------------------------------------------------------------

describe('Admin Bootstrap HTTP & RBAC Integration (GAP-P0-03)', () => {
  it('bootstrapped ADMIN authenticates via /login, gets ADMIN JWT, accesses protected admin route, while non-admin/unauthenticated and public ADMIN register/bootstrap endpoints are denied', async () => {
    const silentLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const bootstrapUseCase = new BootstrapAdminUseCase(mockDb, passwordService, silentLogger);

    const adminEmail = 'bootstrap.http@lobasy.ao';
    const adminPassword = 'BootstrapAdminPass123';
    const bootstrapped = await bootstrapUseCase.execute({
      email: adminEmail,
      password: adminPassword,
      name: 'HTTP Bootstrap Admin',
    });
    expect(bootstrapped.outcome).toBe('CREATED');

    // 1 & 2. Admin logs in via POST /api/v1/auth/login and receives JWT with role ADMIN
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: adminEmail,
        password: adminPassword,
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginBody = loginRes.json<{
      success: boolean;
      data: {
        user: { id: string; role: string; email: string };
        tokens: { accessToken: string };
      };
    }>();
    expect(loginBody.success).toBe(true);
    expect(loginBody.data.user.role).toBe('ADMIN');
    const decodedJwt = app.jwt.decode<{ sub: string; role: string; email: string }>(
      loginBody.data.tokens.accessToken,
    );
    expect(decodedJwt?.role).toBe('ADMIN');
    expect(decodedJwt?.sub).toBe(bootstrapped.user.id);

    // 3. Authenticated ADMIN accesses protected admin endpoint
    const adminAccessRes = await app.inject({
      method: 'GET',
      url: '/api/v1/test/admin-only',
      headers: {
        Authorization: `Bearer ${loginBody.data.tokens.accessToken}`,
      },
    });
    expect(adminAccessRes.statusCode).toBe(200);

    // 4. Unauthenticated request is rejected (401)
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/test/admin-only',
    });
    expect(unauthRes.statusCode).toBe(401);

    // 5. PATIENT user cannot access admin-only route (403)
    const patReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Paciente Sem Acesso Admin',
        email: 'pat.nonadmin@lobasy.ao',
        password: 'PatientPass123',
        role: 'PATIENT',
      },
    });
    expect(patReg.statusCode).toBe(201);
    const patToken = patReg.json<{ data: { tokens: { accessToken: string } } }>().data.tokens
      .accessToken;

    const forbiddenRes = await app.inject({
      method: 'GET',
      url: '/api/v1/test/admin-only',
      headers: {
        Authorization: `Bearer ${patToken}`,
      },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // 6. Public POST /api/v1/auth/register still rejects ADMIN role
    const regAdminRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Forbidden Public Admin',
        email: 'public.admin@lobasy.ao',
        password: 'PublicAdminPass123',
        role: 'ADMIN',
      },
    });
    expect(regAdminRes.statusCode).toBe(400);

    // 7. No HTTP bootstrap endpoint exists
    for (const url of [
      '/api/v1/auth/bootstrap',
      '/api/v1/auth/bootstrap-admin',
      '/api/v1/admin/bootstrap',
    ]) {
      const noEndpointRes = await app.inject({
        method: 'POST',
        url,
        payload: {
          email: 'hacker@lobasy.ao',
          password: 'HackerPass123',
          name: 'Hacker',
        },
      });
      expect(noEndpointRes.statusCode).toBe(404);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Auth Rate Limiting (Route-Specific)
// ---------------------------------------------------------------------------

describe('Auth Rate Limiting', () => {
  it('enforces stricter rate limiting on /login endpoint (max: 15)', async () => {
    let lastStatus = 200;
    // Send 16 attempts with invalid credentials to trigger route rate limiter
    for (let i = 0; i < 16; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: 'rate-limit-test@example.com',
          password: 'WrongPassword123',
        },
      });
      lastStatus = res.statusCode;
    }

    expect(lastStatus).toBe(429);
  });
});
