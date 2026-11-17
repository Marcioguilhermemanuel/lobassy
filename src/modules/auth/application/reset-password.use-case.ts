import { ValidationError, ForbiddenError } from '../../../shared/errors/index.js';
import { hashToken } from '../../../shared/utils/crypto.js';
import { passwordService } from '../../../infrastructure/security/password.service.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { auditService } from '../../audit/audit.service.js';

export interface ResetPasswordInput {
  token: string;
  password: string;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface ResetPasswordResult {
  message: string;
}

export class ResetPasswordUseCase {
  async execute(input: ResetPasswordInput): Promise<ResetPasswordResult> {
    const tokenHash = hashToken(input.token.trim());

    // Pre-flight checks — these run BEFORE hashing to fail fast on invalid input.
    // They do NOT constitute the authoritative check; the atomic transaction below
    // is the real serialization point.
    const resetToken = await authRepository.findPasswordResetToken(tokenHash);

    if (!resetToken) {
      throw new ValidationError('Invalid or expired password reset token');
    }

    if (resetToken.usedAt !== null) {
      // Replay attempt on an already used recovery token — audit and reject.
      await auditService.record({
        eventType: 'PASSWORD_RESET_REUSE_ATTEMPTED',
        entityType: 'User',
        entityId: resetToken.userId,
        actorId: resetToken.userId,
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: { tokenId: resetToken.id },
      });

      throw new ValidationError('Invalid or expired password reset token');
    }

    if (resetToken.expiresAt.getTime() < Date.now()) {
      throw new ValidationError('Password reset token has expired');
    }

    if (resetToken.user.status === 'SUSPENDED') {
      throw new ForbiddenError('Account is suspended');
    }

    // Hash the new password BEFORE the transaction to keep the lock window short.
    // Argon2id is intentionally slow — running it inside a transaction would hold
    // a DB connection for hundreds of milliseconds.
    const newPasswordHash = await passwordService.hash(input.password);

    // ATOMIC: consume the token, update the password, revoke sessions, and
    // invalidate other pending tokens — all in a single transaction.
    // If any step fails the entire operation rolls back, leaving no partial state.
    const committed = await authRepository.resetPasswordAtomic({
      tokenId: resetToken.id,
      userId: resetToken.userId,
      newPasswordHash,
    });

    if (!committed) {
      // Another concurrent request consumed this token first.
      throw new ValidationError('Invalid or expired password reset token');
    }

    // Audit log — outside the transaction so a logging failure never rolls back
    // the password change itself.
    await auditService.record({
      eventType: 'PASSWORD_RESET_COMPLETED',
      entityType: 'User',
      entityId: resetToken.userId,
      actorId: resetToken.userId,
      actorType: resetToken.user.role,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
    });

    return {
      message: 'Password has been successfully reset. Please log in with your new password.',
    };
  }
}

export const resetPasswordUseCase = new ResetPasswordUseCase();
