import { UnauthorizedError, ForbiddenError } from '../../../shared/errors/index.js';
import { hashToken } from '../../../shared/utils/crypto.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { tokenService, type IJwtSigner } from './token.service.js';
import { auditService } from '../../audit/audit.service.js';
import { Prisma } from '@prisma/client';
import type { AuthTokens, SafeUser } from '../domain/auth.types.js';

export interface RefreshInput {
  refreshToken: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

/**
 * Determines whether a Prisma error is a serialization / deadlock failure
 * (P2034) that warrants safe classification as a transient infrastructure
 * error rather than a security event.
 *
 * P2034: "Transaction failed due to a write conflict or a deadlock.
 *         Please retry your transaction."
 *
 * This is a well-defined PostgreSQL error class (40001 / 40P01).
 * It does NOT indicate token reuse — it indicates two transactions
 * attempted to write to the same row under Serializable isolation and
 * PostgreSQL chose one to abort. The losing transaction must be treated
 * as an infrastructure failure, NOT as a security event.
 */
function isSerializationError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
}

/**
 * Determines whether a Prisma error is a unique-constraint violation (P2002).
 * Can occur when the new session's tokenHash collides (astronomically unlikely
 * with 256-bit tokens, but handled defensively).
 */
function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

export class RefreshUseCase {
  async execute(input: RefreshInput, jwtSigner: IJwtSigner): Promise<AuthTokens> {
    const incomingTokenHash = hashToken(input.refreshToken);

    const session = await authRepository.findRefreshSessionByTokenHash(incomingTokenHash);

    if (!session) {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    // 1. REUSE DETECTION:
    // If the token was already rotated (replacedBySessionId != null) or revoked,
    // this indicates a compromised token replay attack.
    // Invalidate the entire session family for this user to protect the account.
    if (session.replacedBySessionId !== null || session.revokedAt !== null) {
      await authRepository.revokeAllUserSessions(session.userId);

      await auditService.record({
        eventType: 'REFRESH_TOKEN_REUSE_DETECTED',
        entityType: 'User',
        entityId: session.userId,
        actorId: session.userId,
        actorType: session.user.role,
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: {
          sessionId: session.id,
          reason: 'token_reuse_detected',
          action: 'all_sessions_revoked',
        },
      });

      throw new UnauthorizedError('Refresh token was revoked or reused');
    }

    // 2. Check expiration
    if (session.expiresAt.getTime() < Date.now()) {
      await authRepository.revokeRefreshSession(session.id);
      throw new UnauthorizedError('Refresh token has expired');
    }

    // 3. Check account status
    if (session.user.status === 'SUSPENDED') {
      throw new ForbiddenError('Account is suspended');
    }

    // 4. Generate new refresh token
    const {
      rawToken: newRawToken,
      tokenHash: newTokenHash,
      expiresAt: newExpiresAt,
    } = tokenService.generateRefreshToken();

    // 5. Rotate session atomically (CAS inside Serializable transaction).
    //
    // ERROR POLICY:
    //   SESSION_ALREADY_ROTATED — our CAS guard detected that revokedAt was
    //     already set when the UPDATE ran, meaning a concurrent request won
    //     the race. We treat this as proven token reuse: revoke the family.
    //
    //   P2034 (serialization failure / deadlock) — PostgreSQL aborted one of
    //     two concurrent Serializable transactions. This is an infrastructure
    //     event, NOT proven reuse. We do NOT revoke the session family; we
    //     propagate a 500 so the client may retry. The session remains valid.
    //
    //   P2002 (unique constraint on tokenHash) — astronomically unlikely with
    //     256-bit tokens, but we treat it as an infra error and propagate 500.
    //
    //   Any other error — propagate as-is (500 from the global error handler).
    try {
      await authRepository.rotateRefreshSession(session.id, {
        userId: session.userId,
        tokenHash: newTokenHash,
        expiresAt: newExpiresAt,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'SESSION_ALREADY_ROTATED') {
        // CAS guard triggered: proven concurrent rotation → treat as reuse.
        await authRepository.revokeAllUserSessions(session.userId);

        await auditService.record({
          eventType: 'REFRESH_TOKEN_REUSE_DETECTED',
          entityType: 'User',
          entityId: session.userId,
          actorId: session.userId,
          actorType: session.user.role,
          ipAddress: input.ipAddress,
          requestId: input.requestId,
          metadata: {
            sessionId: session.id,
            reason: 'concurrent_rotation_detected',
            action: 'all_sessions_revoked',
          },
        });

        throw new UnauthorizedError('Refresh token was revoked or reused');
      }

      if (isSerializationError(err)) {
        // P2034: PostgreSQL serialization conflict — transient infra error.
        // Do NOT revoke the session (the client holds a still-valid token).
        // Surface as 500 so the client can retry.
        throw err;
      }

      if (isUniqueConstraintError(err)) {
        // P2002: tokenHash collision on the new session — transient infra error.
        throw err;
      }

      // Unexpected error — re-throw for the global error handler.
      throw err;
    }

    const safeUser: SafeUser = {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      phone: session.user.phone,
      role: session.user.role,
      status: session.user.status,
      createdAt: session.user.createdAt,
      updatedAt: session.user.updatedAt,
    };

    // 6. Generate new token pair
    const tokens = tokenService.createTokenPair(safeUser, jwtSigner, newRawToken);

    // 7. Audit log event
    await auditService.record({
      eventType: 'REFRESH_SESSION_ROTATED',
      entityType: 'RefreshSession',
      entityId: session.id,
      actorId: session.userId,
      actorType: session.user.role,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
    });

    return tokens;
  }
}

export const refreshUseCase = new RefreshUseCase();
