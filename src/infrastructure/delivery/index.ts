import { env, isProduction } from '../../config/env.js';
import type {
  IRecoveryDeliveryProvider,
  SendPasswordResetPayload,
} from './recovery-delivery.interface.js';
import { inMemoryRecoveryDelivery } from './in-memory-recovery-delivery.js';

export * from './recovery-delivery.interface.js';
export * from './in-memory-recovery-delivery.js';

/**
 * Console delivery provider for development mode.
 * In non-production, outputs the reset instructions to console for ease of manual testing.
 * NEVER enabled in production.
 */
class ConsoleRecoveryDeliveryProvider implements IRecoveryDeliveryProvider {
  sendPasswordReset(payload: SendPasswordResetPayload): Promise<void> {
    if (!isProduction) {
      // Safe development-only log
      process.stdout.write(
        `[DEV RECOVERY DELIVERY] To: ${payload.toEmail} | Token: ${payload.resetToken} | Expires: ${payload.expiresInMinutes.toString()}m\n`,
      );
    }
    return Promise.resolve();
  }
}

/**
 * Production placeholder adapter when external SMTP/SMS is not yet configured.
 */
class UnconfiguredProductionDeliveryProvider implements IRecoveryDeliveryProvider {
  sendPasswordReset(_payload: SendPasswordResetPayload): Promise<void> {
    // In production without a provider, logs warning without revealing token or secrets
    process.stderr.write(
      '[RECOVERY] Production delivery provider is not configured. Email/SMS was not sent.\n',
    );
    return Promise.resolve();
  }
}

export function getRecoveryDeliveryProvider(): IRecoveryDeliveryProvider {
  if (env.RECOVERY_DELIVERY_PROVIDER === 'memory') {
    return inMemoryRecoveryDelivery;
  }

  if (env.RECOVERY_DELIVERY_PROVIDER === 'console') {
    return new ConsoleRecoveryDeliveryProvider();
  }

  return new UnconfiguredProductionDeliveryProvider();
}

export const recoveryDeliveryProvider = getRecoveryDeliveryProvider();
