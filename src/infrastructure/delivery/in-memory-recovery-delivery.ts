import type {
  IRecoveryDeliveryProvider,
  SendPasswordResetPayload,
} from './recovery-delivery.interface.js';

/**
 * In-memory delivery provider for tests and local development.
 * Allows inspection of dispatched recovery tokens without external dependencies.
 */
export class InMemoryRecoveryDeliveryProvider implements IRecoveryDeliveryProvider {
  private readonly sentMessages: SendPasswordResetPayload[] = [];

  sendPasswordReset(payload: SendPasswordResetPayload): Promise<void> {
    this.sentMessages.push({ ...payload });
    return Promise.resolve();
  }

  getMessages(): readonly SendPasswordResetPayload[] {
    return this.sentMessages;
  }

  getLastMessage(): SendPasswordResetPayload | undefined {
    return this.sentMessages[this.sentMessages.length - 1];
  }

  getByRecipient(email: string): SendPasswordResetPayload[] {
    return this.sentMessages.filter(
      (m) => m.toEmail.toLowerCase().trim() === email.toLowerCase().trim(),
    );
  }

  clear(): void {
    this.sentMessages.length = 0;
  }
}

export const inMemoryRecoveryDelivery = new InMemoryRecoveryDeliveryProvider();
