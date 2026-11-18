import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { User, RefreshSession, PasswordResetToken } from '@prisma/client';
import { RegisterUseCase } from '../../../src/modules/auth/application/register.use-case.js';
import { LoginUseCase } from '../../../src/modules/auth/application/login.use-case.js';
import { RefreshUseCase } from '../../../src/modules/auth/application/refresh.use-case.js';
import { LogoutUseCase } from '../../../src/modules/auth/application/logout.use-case.js';
import { ForgotPasswordUseCase } from '../../../src/modules/auth/application/forgot-password.use-case.js';
import { ResetPasswordUseCase } from '../../../src/modules/auth/application/reset-password.use-case.js';
import {
  authRepository,
  type CreateUserData,
  type CreateSessionData,
} from '../../../src/modules/auth/infrastructure/auth.repository.js';
import { inMemoryRecoveryDelivery } from '../../../src/infrastructure/delivery/in-memory-recovery-delivery.js';
import { passwordService } from '../../../src/infrastructure/security/password.service.js';
import { hashToken } from '../../../src/shared/utils/crypto.js';
import { auditService } from '../../../src/modules/audit/audit.service.js';
import {
  ConflictError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
} from '../../../src/shared/errors/index.js';

// ---------------------------------------------------------------------------
// In-Memory Repository Fixture
// ---------------------------------------------------------------------------

class MockAuthRepository {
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
    // CAS guard: mirrors real repository behaviour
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
}

const mockRepo = new MockAuthRepository();

const mockJwtSigner = {
  sign: (payload: { sub: string }) => `signed.jwt.token.${payload.sub}`,
};

beforeEach(() => {
  mockRepo.clear();
  inMemoryRecoveryDelivery.clear();
  vi.spyOn(auditService, 'record').mockResolvedValue(undefined);

  // Redirect repository calls to in-memory store
  vi.spyOn(authRepository, 'findUserByEmail').mockImplementation((email) =>
    mockRepo.findUserByEmail(email),
  );
  vi.spyOn(authRepository, 'findUserById').mockImplementation((id) => mockRepo.findUserById(id));
  vi.spyOn(authRepository, 'createUser').mockImplementation((data) => mockRepo.createUser(data));
  vi.spyOn(authRepository, 'createRefreshSession').mockImplementation((data) =>
    mockRepo.createRefreshSession(data),
  );
  vi.spyOn(authRepository, 'findRefreshSessionByTokenHash').mockImplementation((hash) =>
    mockRepo.findRefreshSessionByTokenHash(hash),
  );
  vi.spyOn(authRepository, 'rotateRefreshSession').mockImplementation((id, data) =>
    mockRepo.rotateRefreshSession(id, data),
  );
  vi.spyOn(authRepository, 'revokeRefreshSession').mockImplementation((id) =>
    mockRepo.revokeRefreshSession(id),
  );
  vi.spyOn(authRepository, 'revokeAllUserSessions').mockImplementation((userId) =>
    mockRepo.revokeAllUserSessions(userId),
  );
  vi.spyOn(authRepository, 'createPasswordResetToken').mockImplementation((data) =>
    mockRepo.createPasswordResetToken(data),
  );
  vi.spyOn(authRepository, 'findPasswordResetToken').mockImplementation((hash) =>
    mockRepo.findPasswordResetToken(hash),
  );
  vi.spyOn(authRepository, 'markPasswordResetTokenUsed').mockImplementation((id) =>
    mockRepo.markPasswordResetTokenUsed(id),
  );
  vi.spyOn(authRepository, 'consumePasswordResetToken').mockImplementation((id) =>
    mockRepo.consumePasswordResetToken(id),
  );
  vi.spyOn(authRepository, 'resetPasswordAtomic').mockImplementation((params) =>
    mockRepo.resetPasswordAtomic(params),
  );
  vi.spyOn(authRepository, 'invalidatePreviousResetTokens').mockImplementation((userId) =>
    mockRepo.invalidatePreviousResetTokens(userId),
  );
  vi.spyOn(authRepository, 'updateUserPassword').mockImplementation((userId, hash) =>
    mockRepo.updateUserPassword(userId, hash),
  );
});

describe('RegisterUseCase', () => {
  const registerUseCase = new RegisterUseCase();

  it('registers a new PATIENT successfully', async () => {
    const result = await registerUseCase.execute(
      {
        name: 'Maria Santos',
        email: 'maria@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    expect(result.user.name).toBe('Maria Santos');
    expect(result.user.email).toBe('maria@example.com');
    expect(result.user.role).toBe('PATIENT');
    expect(result.tokens.accessToken).toBeDefined();
    expect(result.tokens.refreshToken).toBeDefined();
  });

  it('registers a new PROFESSIONAL successfully', async () => {
    const result = await registerUseCase.execute(
      {
        name: 'Dr. Pedro Ramos',
        email: 'pedro@example.com',
        phone: '+244923111222',
        password: 'Password123',
        role: 'PROFESSIONAL',
      },
      mockJwtSigner,
    );

    expect(result.user.name).toBe('Dr. Pedro Ramos');
    expect(result.user.role).toBe('PROFESSIONAL');
  });

  it('rejects public registration with role ADMIN', async () => {
    await expect(
      registerUseCase.execute(
        {
          name: 'Hacker',
          email: 'admin@example.com',
          password: 'Password123',
          role: 'ADMIN',
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(ValidationError);
  });

  it('rejects duplicate email registration', async () => {
    await registerUseCase.execute(
      {
        name: 'First User',
        email: 'duplicate@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    await expect(
      registerUseCase.execute(
        {
          name: 'Second User',
          email: 'duplicate@example.com',
          password: 'Password456',
          role: 'PATIENT',
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(ConflictError);
  });
});

describe('LoginUseCase', () => {
  const registerUseCase = new RegisterUseCase();
  const loginUseCase = new LoginUseCase();

  beforeEach(async () => {
    await registerUseCase.execute(
      {
        name: 'Existing User',
        email: 'login@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );
  });

  it('authenticates valid credentials', async () => {
    const result = await loginUseCase.execute(
      {
        email: 'login@example.com',
        password: 'Password123',
      },
      mockJwtSigner,
    );

    expect(result.user.email).toBe('login@example.com');
    expect(result.tokens.accessToken).toBeDefined();
  });

  it('rejects non-existent email with generic error and executes dummy Argon2id verification', async () => {
    const verifySpy = vi.spyOn(passwordService, 'verify');

    await expect(
      loginUseCase.execute(
        {
          email: 'unknown@example.com',
          password: 'Password123',
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(new UnauthorizedError('Invalid email or password'));

    expect(verifySpy).toHaveBeenCalledTimes(1);
    const [dummyHashArg, passwordArg] = verifySpy.mock.calls[0] ?? [];
    expect(dummyHashArg).toMatch(/^\$argon2id\$v=19\$/);
    expect(passwordArg).toBe('Password123');
  });

  it('rejects wrong password with generic error and executes Argon2id verification', async () => {
    const verifySpy = vi.spyOn(passwordService, 'verify');

    await expect(
      loginUseCase.execute(
        {
          email: 'login@example.com',
          password: 'WrongPassword999',
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(new UnauthorizedError('Invalid email or password'));

    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('blocks login for suspended accounts', async () => {
    const user = await mockRepo.findUserByEmail('login@example.com');
    if (user) {
      user.status = 'SUSPENDED';
    }

    await expect(
      loginUseCase.execute(
        {
          email: 'login@example.com',
          password: 'Password123',
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('RefreshUseCase & Session Rotation', () => {
  const registerUseCase = new RegisterUseCase();
  const refreshUseCase = new RefreshUseCase();

  it('rotates refresh token and returns new token pair', async () => {
    const { tokens } = await registerUseCase.execute(
      {
        name: 'Rotation User',
        email: 'rotation@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    const oldRefreshToken = tokens.refreshToken;

    const newTokens = await refreshUseCase.execute(
      {
        refreshToken: oldRefreshToken,
      },
      mockJwtSigner,
    );

    expect(newTokens.refreshToken).toBeDefined();
    expect(newTokens.refreshToken).not.toBe(oldRefreshToken);
    expect(newTokens.accessToken).toBeDefined();
  });

  it('detects token reuse and revokes entire session family', async () => {
    const { tokens, user } = await registerUseCase.execute(
      {
        name: 'Stolen Token User',
        email: 'stolen@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    const stolenToken = tokens.refreshToken;

    // First legitimate rotation
    const newTokens = await refreshUseCase.execute(
      {
        refreshToken: stolenToken,
      },
      mockJwtSigner,
    );
    expect(newTokens.refreshToken).toBeDefined();

    // Attacker tries to use the already rotated (stolen) token
    await expect(
      refreshUseCase.execute(
        {
          refreshToken: stolenToken,
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(UnauthorizedError);

    // Verify all sessions for this user were revoked as a security countermeasure
    const userSessions = mockRepo.sessions.filter((s) => s.userId === user.id);
    expect(userSessions.every((s) => s.revokedAt !== null)).toBe(true);

    // Even the newly issued token cannot be used because the family was compromised
    await expect(
      refreshUseCase.execute(
        {
          refreshToken: newTokens.refreshToken,
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(UnauthorizedError);
  });

  it('rejects expired refresh token', async () => {
    const { tokens } = await registerUseCase.execute(
      {
        name: 'Expired User',
        email: 'expired@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    const session = mockRepo.sessions.find((s) => s.tokenHash === hashToken(tokens.refreshToken));
    if (session) {
      // Set expiration in the past
      session.expiresAt = new Date(Date.now() - 1000 * 60);
    }

    await expect(
      refreshUseCase.execute(
        {
          refreshToken: tokens.refreshToken,
        },
        mockJwtSigner,
      ),
    ).rejects.toThrow(UnauthorizedError);
  });
});

describe('LogoutUseCase', () => {
  const registerUseCase = new RegisterUseCase();
  const logoutUseCase = new LogoutUseCase();

  it('revokes an active refresh session on logout', async () => {
    const { tokens } = await registerUseCase.execute(
      {
        name: 'Logout User',
        email: 'logout@example.com',
        password: 'Password123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );

    const hash = hashToken(tokens.refreshToken);
    expect(mockRepo.sessions.find((s) => s.tokenHash === hash)?.revokedAt).toBeNull();

    await logoutUseCase.execute({ refreshToken: tokens.refreshToken });

    expect(mockRepo.sessions.find((s) => s.tokenHash === hash)?.revokedAt).not.toBeNull();
  });

  it('handles logout gracefully if session does not exist (idempotent)', async () => {
    await expect(
      logoutUseCase.execute({ refreshToken: 'non-existent-token' }),
    ).resolves.not.toThrow();
  });
});

describe('ForgotPasswordUseCase & ResetPasswordUseCase', () => {
  const registerUseCase = new RegisterUseCase();
  const forgotPasswordUseCase = new ForgotPasswordUseCase();
  const resetPasswordUseCase = new ResetPasswordUseCase();

  beforeEach(async () => {
    await registerUseCase.execute(
      {
        name: 'Recovery User',
        email: 'recovery@example.com',
        password: 'OldPassword123',
        role: 'PATIENT',
      },
      mockJwtSigner,
    );
  });

  it('dispatches recovery instructions for registered user', async () => {
    const res = await forgotPasswordUseCase.execute({ email: 'recovery@example.com' });

    expect(res.message).toContain('password recovery instructions');

    const lastMessage = inMemoryRecoveryDelivery.getLastMessage();
    expect(lastMessage).toBeDefined();
    expect(lastMessage?.toEmail).toBe('recovery@example.com');
    expect(lastMessage?.resetToken).toBeDefined();
  });

  it('returns generic response for unknown email without sending message', async () => {
    const res = await forgotPasswordUseCase.execute({ email: 'nobody@example.com' });

    expect(res.message).toContain('password recovery instructions');
    expect(inMemoryRecoveryDelivery.getByRecipient('nobody@example.com')).toHaveLength(0);
  });

  it('resets password successfully and revokes all active sessions', async () => {
    await forgotPasswordUseCase.execute({ email: 'recovery@example.com' });
    const message = inMemoryRecoveryDelivery.getLastMessage();
    expect(message?.resetToken).toBeDefined();

    const rawToken = message?.resetToken ?? '';

    const resetResult = await resetPasswordUseCase.execute({
      token: rawToken,
      password: 'BrandNewPassword123',
    });

    expect(resetResult.message).toContain('successfully reset');

    // Verify password was updated
    const user = await mockRepo.findUserByEmail('recovery@example.com');
    expect(await passwordService.verify(user?.passwordHash ?? '', 'BrandNewPassword123')).toBe(
      true,
    );
    expect(await passwordService.verify(user?.passwordHash ?? '', 'OldPassword123')).toBe(false);

    // Verify all active sessions were invalidated upon password change
    const sessions = mockRepo.sessions.filter((s) => s.userId === user?.id);
    expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('rejects reset password attempt with an already used token', async () => {
    await forgotPasswordUseCase.execute({ email: 'recovery@example.com' });
    const rawToken = inMemoryRecoveryDelivery.getLastMessage()?.resetToken ?? '';

    // First reset succeeds
    await resetPasswordUseCase.execute({
      token: rawToken,
      password: 'FirstNewPassword123',
    });

    // Replay attack with same token must fail
    await expect(
      resetPasswordUseCase.execute({
        token: rawToken,
        password: 'SecondNewPassword123',
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('rejects reset password attempt with expired token', async () => {
    await forgotPasswordUseCase.execute({ email: 'recovery@example.com' });
    const rawToken = inMemoryRecoveryDelivery.getLastMessage()?.resetToken ?? '';

    const tokenRecord = mockRepo.resetTokens.find((t) => t.tokenHash === hashToken(rawToken));
    if (tokenRecord) {
      tokenRecord.expiresAt = new Date(Date.now() - 1000 * 60);
    }

    await expect(
      resetPasswordUseCase.execute({
        token: rawToken,
        password: 'BrandNewPassword123',
      }),
    ).rejects.toThrow(ValidationError);
  });
});
