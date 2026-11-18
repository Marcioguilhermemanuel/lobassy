import { hashToken } from '../../../shared/utils/crypto.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { auditService } from '../../audit/audit.service.js';

export interface LogoutInput {
  refreshToken?: string | null | undefined;
  userId?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export class LogoutUseCase {
  async execute(input: LogoutInput): Promise<void> {
    if (input.refreshToken) {
      const tokenHash = hashToken(input.refreshToken);
      const session = await authRepository.findRefreshSessionByTokenHash(tokenHash);

      if (session?.revokedAt === null) {
        await authRepository.revokeRefreshSession(session.id);

        await auditService.record({
          eventType: 'LOGOUT',
          entityType: 'RefreshSession',
          entityId: session.id,
          actorId: session.userId,
          actorType: session.user.role,
          ipAddress: input.ipAddress,
          requestId: input.requestId,
        });
      }
    } else if (input.userId) {
      // Invalidate all active sessions if user logged out everywhere
      await authRepository.revokeAllUserSessions(input.userId);

      await auditService.record({
        eventType: 'LOGOUT_ALL',
        entityType: 'User',
        entityId: input.userId,
        actorId: input.userId,
        ipAddress: input.ipAddress,
        requestId: input.requestId,
      });
    }
  }
}

export const logoutUseCase = new LogoutUseCase();
