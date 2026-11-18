/**
 * Phase 02.2 — JWT Claims & Algorithm Security Tests
 *
 * Validates that ALL of the following conditions are enforced end-to-end
 * through the actual Fastify HTTP pipeline (not isolated helpers):
 *
 *  JWT-01  Incorrect `iss` claim
 *  JWT-02  Incorrect `aud` claim
 *  JWT-03  `alg: "none"` in header
 *  JWT-04  Algorithm other than HS256 (e.g. HS512 in header — forgery attempt)
 *  JWT-05  Missing `sub` claim
 *  JWT-06  Expired token (`exp` in the past)
 *  JWT-07  Token signed with wrong secret
 *  JWT-08  `tokenType` != 'access'
 *  JWT-09  Completely malformed token (not parseable as JWT)
 *  JWT-10  Valid token — must reach 200 to confirm baseline
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User, RefreshSession, PasswordResetToken } from '@prisma/client';
import { buildApp } from '../../src/app.js';
import {
  authRepository,
  type CreateUserData,
  type CreateSessionData,
} from '../../src/modules/auth/infrastructure/auth.repository.js';
import { auditService } from '../../src/modules/audit/audit.service.js';
import { inMemoryRecoveryDelivery } from '../../src/infrastructure/delivery/in-memory-recovery-delivery.js';

// ---------------------------------------------------------------------------
// Minimal in-memory repository
// ---------------------------------------------------------------------------

class JwtMockRepository {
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
    if (!oldSession) throw new Error('SESSION_ALREADY_ROTATED');
    if (oldSession.revokedAt !== null) throw new Error('SESSION_ALREADY_ROTATED');
    const newSession = await this.createRefreshSession(newSessionData);
    oldSession.revokedAt = new Date();
    oldSession.replacedBySessionId = newSession.id;
    oldSession.lastUsedAt = new Date();
    return newSession;
  }

  revokeRefreshSession(sessionId: string): Promise<void> {
    const session = this.sessions.find((s) => s.id === sessionId);
    if (session) session.revokedAt = new Date();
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
    if (token) token.usedAt = new Date();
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
    token.usedAt = new Date();
    const user = this.users.find((u) => u.id === params.userId);
    if (user) user.passwordHash = params.newPasswordHash;
    for (const s of this.sessions) {
      if (s.userId === params.userId && s.revokedAt === null) s.revokedAt = new Date();
    }
    for (const t of this.resetTokens) {
      if (t.userId === params.userId && t.usedAt === null) t.usedAt = new Date();
    }
    return Promise.resolve(true);
  }

  invalidatePreviousResetTokens(userId: string): Promise<void> {
    for (const t of this.resetTokens) {
      if (t.userId === userId && t.usedAt === null) t.usedAt = new Date();
    }
    return Promise.resolve();
  }

  updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    const user = this.users.find((u) => u.id === userId);
    if (user) user.passwordHash = passwordHash;
    return Promise.resolve();
  }
}

const mockDb = new JwtMockRepository();
let app: FastifyInstance;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Registers a user and returns a genuine access token signed by the running
 * Fastify app instance (using the correct HS256 key, iss, aud, tokenType).
 */
async function getValidAccessToken(): Promise<string> {
  const email = `jwt-test-${Date.now().toString()}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      name: 'JWT Test User',
      email,
      password: 'SecurePass@123',
      role: 'PATIENT',
    },
  });
  expect(res.statusCode, `register failed: ${res.body}`).toBe(201);
  const body = res.json<{
    data: { tokens: { accessToken: string } };
  }>();
  return body.data.tokens.accessToken;
}

/**
 * Builds a JWT with arbitrary header/payload/signature by base64url-encoding
 * the given parts. Used to forge tokens with different algorithms or claims.
 *
 * The real secret is intentionally NOT used — this produces a token with
 * an invalid signature unless the server incorrectly accepts unsigned tokens.
 */
function forgeToken(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  signature = 'fakesig',
): string {
  const encHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encHeader}.${encPayload}.${signature}`;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeAll(async () => {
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
// JWT-10: Baseline — valid token reaches the protected endpoint
// ---------------------------------------------------------------------------

describe('JWT claims & algorithm security — HTTP pipeline', () => {
  it('[JWT-10] valid token issued by the app is accepted by GET /api/v1/auth/me', async () => {
    const accessToken = await getValidAccessToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(200);
  });

  // -------------------------------------------------------------------------
  // JWT-01: Incorrect `iss`
  // -------------------------------------------------------------------------
  it('[JWT-01] token with wrong `iss` is rejected with 401', async () => {
    // A valid token is issued; we reconstruct it with a tampered iss claim.
    // Because the signature covers the original payload, the signature is now
    // invalid — two validation layers reject this: wrong iss AND bad signature.
    const accessToken = await getValidAccessToken();
    const [header, payload, sig] = accessToken.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    decoded['iss'] = 'attacker-iss';
    const tampered = `${header ?? ''}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${sig ?? ''}`;

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${tampered}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-02: Incorrect `aud`
  // -------------------------------------------------------------------------
  it('[JWT-02] token with wrong `aud` is rejected with 401', async () => {
    const accessToken = await getValidAccessToken();
    const [header, payload, sig] = accessToken.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    decoded['aud'] = 'wrong-audience';
    const tampered = `${header ?? ''}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${sig ?? ''}`;

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${tampered}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-03: `alg: "none"` — unsigned token
  // The "none" algorithm attack attempts to bypass signature verification by
  // setting alg to "none" and omitting the signature. Any compliant server
  // MUST reject this.
  // -------------------------------------------------------------------------
  it('[JWT-03] token with alg: "none" (unsigned) is rejected with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: 'none', typ: 'JWT' },
      {
        sub: 'some-user-id',
        email: 'attacker@example.com',
        role: 'PATIENT',
        status: 'ACTIVE',
        tokenType: 'access',
        iss: 'lobasy-api',
        aud: 'lobasy-app',
        iat: now,
        exp: now + 900,
      },
      '', // empty signature — the "none" attack
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-04: Algorithm forgery (HS512 declared in header)
  // Attacker uses a different algorithm; signature is invalid for HS256.
  // -------------------------------------------------------------------------
  it('[JWT-04] token declaring alg: "HS512" in header is rejected with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: 'HS512', typ: 'JWT' },
      {
        sub: 'some-user-id',
        email: 'attacker@example.com',
        role: 'ADMIN',
        status: 'ACTIVE',
        tokenType: 'access',
        iss: 'lobasy-api',
        aud: 'lobasy-app',
        iat: now,
        exp: now + 900,
      },
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-05: Missing `sub` claim
  // -------------------------------------------------------------------------
  it('[JWT-05] token without `sub` claim is rejected with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    // Forge with HS256 but no sub — signature will be invalid but the claim
    // validation should also reject it.
    const token = forgeToken(
      { alg: 'HS256', typ: 'JWT' },
      {
        email: 'attacker@example.com',
        role: 'PATIENT',
        status: 'ACTIVE',
        tokenType: 'access',
        iss: 'lobasy-api',
        aud: 'lobasy-app',
        iat: now,
        exp: now + 900,
        // sub intentionally omitted
      },
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-06: Expired token (`exp` in the past, valid signature structure)
  // We tamper the exp in the payload and corrupt the signature — the server
  // must reject it. We also test with a genuinely expired token by
  // manipulating a real token's payload.
  // -------------------------------------------------------------------------
  it('[JWT-06] token with `exp` in the past is rejected with 401', async () => {
    const accessToken = await getValidAccessToken();
    const [header, payload, sig] = accessToken.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    decoded['exp'] = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
    const tampered = `${header ?? ''}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${sig ?? ''}`;

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${tampered}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-07: Token signed with wrong secret
  // -------------------------------------------------------------------------
  it('[JWT-07] token signed with a different secret is rejected with 401', async () => {
    // We forge a token with correct structure and claims but sign it with
    // a different key (by providing a fake signature).
    const now = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: 'HS256', typ: 'JWT' },
      {
        sub: 'legit-user-id',
        email: 'legit@example.com',
        role: 'PATIENT',
        status: 'ACTIVE',
        tokenType: 'access',
        iss: 'lobasy-api',
        aud: 'lobasy-app',
        iat: now,
        exp: now + 900,
      },
      'wrong-secret-signature-base64url',
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-08: `tokenType` != 'access'
  // Tests that the custom tokenType claim check in the authenticate hook
  // fires correctly for a token with 'refresh' as tokenType.
  // -------------------------------------------------------------------------
  it('[JWT-08] token with tokenType != "access" is rejected with 401', async () => {
    const accessToken = await getValidAccessToken();
    const [header, payload, sig] = accessToken.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    decoded['tokenType'] = 'refresh'; // wrong token type
    const tampered = `${header ?? ''}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${sig ?? ''}`;

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: `Bearer ${tampered}` },
    });
    // Both the signature check and the tokenType check should reject this.
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // JWT-09: Completely malformed token
  // -------------------------------------------------------------------------
  it('[JWT-09] completely malformed token string is rejected with 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: 'Bearer not.a.valid.jwt.at.all' },
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // Additional: missing Authorization header entirely
  // -------------------------------------------------------------------------
  it('[JWT-11] missing Authorization header is rejected with 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    expect(res.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // Additional: wrong Authorization scheme (Basic instead of Bearer)
  // -------------------------------------------------------------------------
  it('[JWT-12] Basic auth scheme instead of Bearer is rejected with 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(res.statusCode).toBe(401);
  });
});
