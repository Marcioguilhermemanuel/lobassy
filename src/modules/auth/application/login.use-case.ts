import { UnauthorizedError, ForbiddenError } from '../../../shared/errors/index.js';
import { env } from '../../../config/env.js';
import { passwordService } from '../../../infrastructure/security/password.service.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { tokenService, type IJwtSigner } from './token.service.js';
import { auditService } from '../../audit/audit.service.js';
import type { SafeUser, AuthTokens } from '../domain/auth.types.js';

/**
 * A pre-computed Argon2id PHC hash string used exclusively to perform a dummy
 * password verification when the requested user does not exist.
 *
 * Without this, the login route would return significantly faster for
 * non-existent accounts (no Argon2id work is done), making it trivial for
 * an attacker to enumerate valid email addresses by measuring response latency.
 *
 * Parameters dynamically mirror the application's configured Argon2id cost
 * (`ARGON2_MEMORY_COST`, `ARGON2_TIME_COST`, `ARGON2_PARALLELISM`) so the
 * computational cost is always equivalent to a real verification attempt.
 */
const TIMING_SAFE_DUMMY_HASH = `$argon2id$v=19$m=${String(env.ARGON2_MEMORY_COST)},t=${String(env.ARGON2_TIME_COST)},p=${String(env.ARGON2_PARALLELISM)}$dGltaW5nLXNhZmUtc2FsdA$EeH7gfKcqVH0FmRPgFqpKEVYnhqVj3oH3qKvJ1rC3Oc`;

export interface LoginInput {
  email: string;
  password: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface LoginResult {
  user: SafeUser;
  tokens: AuthTokens;
}

export class LoginUseCase {
  async execute(input: LoginInput, jwtSigner: IJwtSigner): Promise<LoginResult> {
    const normalizedEmail = input.email.toLowerCase().trim();

    const user = await authRepository.findUserByEmail(normalizedEmail);

    // Constant-time response: always perform an Argon2id verification to prevent
    // timing-based account enumeration. If the user does not exist, we verify
    // against a dummy hash (result discarded). This ensures the response time is
    // equivalent regardless of whether the email is registered.
    if (!user) {
      // Dummy verification — result is intentionally discarded.
      // This performs the same Argon2id work as a real verification, making
      // it impossible to enumerate accounts by measuring response latency.
      await passwordService.verify(TIMING_SAFE_DUMMY_HASH, input.password);

      await auditService.record({
        eventType: 'LOGIN_FAILED',
        entityType: 'User',
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: { email: normalizedEmail, reason: 'user_not_found' },
      });

      throw new UnauthorizedError('Invalid email or password');
    }

    const isPasswordValid = await passwordService.verify(user.passwordHash, input.password);
    if (!isPasswordValid) {
      await auditService.record({
        eventType: 'LOGIN_FAILED',
        entityType: 'User',
        entityId: user.id,
        actorId: user.id,
        actorType: user.role,
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: { email: user.email, reason: 'invalid_password' },
      });

      throw new UnauthorizedError('Invalid email or password');
    }

    // Check account status
    if (user.status === 'SUSPENDED') {
      await auditService.record({
        eventType: 'LOGIN_BLOCKED_SUSPENDED',
        entityType: 'User',
        entityId: user.id,
        actorId: user.id,
        actorType: user.role,
        ipAddress: input.ipAddress,
        requestId: input.requestId,
      });

      throw new ForbiddenError('Your account has been suspended. Please contact support.');
    }

    const safeUser: SafeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    // Create new refresh session
    const { rawToken, tokenHash, expiresAt } = tokenService.generateRefreshToken();
    await authRepository.createRefreshSession({
      userId: user.id,
      tokenHash,
      expiresAt,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });

    // Generate tokens
    const tokens = tokenService.createTokenPair(safeUser, jwtSigner, rawToken);

    // Audit successful login
    await auditService.record({
      eventType: 'LOGIN_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      actorId: user.id,
      actorType: user.role,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
    });

    return { user: safeUser, tokens };
  }
}

export const loginUseCase = new LoginUseCase();
