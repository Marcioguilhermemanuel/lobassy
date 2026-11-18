import { env } from '../../../config/env.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { tokenService } from './token.service.js';
import { recoveryDeliveryProvider } from '../../../infrastructure/delivery/index.js';
import { auditService } from '../../audit/audit.service.js';

export interface ForgotPasswordInput {
  email: string;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface ForgotPasswordResult {
  message: string;
}

export class ForgotPasswordUseCase {
  async execute(input: ForgotPasswordInput): Promise<ForgotPasswordResult> {
    const normalizedEmail = input.email.toLowerCase().trim();

    const user = await authRepository.findUserByEmail(normalizedEmail);

    // Constant message to prevent account enumeration
    const genericResponse: ForgotPasswordResult = {
      message:
        'If an account with that email exists, password recovery instructions have been sent.',
    };

    if (!user || user.status === 'SUSPENDED') {
      await auditService.record({
        eventType: 'PASSWORD_RESET_REQUEST_UNMATCHED',
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: { email: normalizedEmail },
      });

      return genericResponse;
    }

    // Invalidate any previously issued unused tokens for this user
    await authRepository.invalidatePreviousResetTokens(user.id);

    // Generate secure recovery token
    const { rawToken, tokenHash, expiresAt } = tokenService.generatePasswordResetToken();

    await authRepository.createPasswordResetToken({
      userId: user.id,
      tokenHash,
      expiresAt,
    });

    // Deliver reset instructions via configured delivery provider
    await recoveryDeliveryProvider.sendPasswordReset({
      toEmail: user.email,
      userName: user.name,
      resetToken: rawToken,
      expiresInMinutes: env.PASSWORD_RESET_TOKEN_EXPIRES_IN_MINUTES,
    });

    // Audit log
    await auditService.record({
      eventType: 'PASSWORD_RESET_REQUESTED',
      entityType: 'User',
      entityId: user.id,
      actorId: user.id,
      actorType: user.role,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: { email: user.email },
    });

    return genericResponse;
  }
}

export const forgotPasswordUseCase = new ForgotPasswordUseCase();
