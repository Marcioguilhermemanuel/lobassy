export interface SendPasswordResetPayload {
  toEmail: string;
  userName: string;
  resetToken: string;
  expiresInMinutes: number;
}

/**
 * Interface defining the contract for delivering password recovery instructions.
 * Concrete adapters can be written for SMTP/SES, SendGrid, Twilio SMS, etc.
 */
export interface IRecoveryDeliveryProvider {
  /**
   * Dispatches password recovery instructions containing the reset token.
   */
  sendPasswordReset(payload: SendPasswordResetPayload): Promise<void>;
}
