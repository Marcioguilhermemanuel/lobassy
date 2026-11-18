import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { ForbiddenError, UnauthorizedError } from '../../shared/errors/index.js';

export type DocumentAccessMode = 'view' | 'download';

export interface CreateTemporaryDocumentAccessInput {
  documentId: string;
  actorAdminId: string;
  mode: DocumentAccessMode;
  ttlSeconds?: number | undefined;
}

export interface TemporaryDocumentAccessGrant {
  documentId: string;
  mode: DocumentAccessMode;
  expiresAt: Date;
  expiresInSeconds: number;
  temporaryAccessPath: string;
}

export interface VerifyTemporaryDocumentAccessInput {
  documentId: string;
  actorAdminId: string;
  mode: DocumentAccessMode;
  expiresEpochMs: number;
  signature: string;
}

/**
 * Generates and verifies short-lived HMAC-SHA256 signed access grants for
 * administrative document review. Never embeds internal storage keys.
 */
export class SignedDocumentAccessService {
  private computeHmac(payload: string): string {
    return crypto
      .createHmac('sha256', env.PRIVATE_STORAGE_SIGNING_SECRET)
      .update(payload)
      .digest('hex');
  }

  createGrant(input: CreateTemporaryDocumentAccessInput): TemporaryDocumentAccessGrant {
    const expiresInSeconds = input.ttlSeconds ?? env.PRIVATE_STORAGE_URL_TTL_SECONDS;
    const expiresEpochMs = Date.now() + expiresInSeconds * 1000;
    const expiresAt = new Date(expiresEpochMs);

    const canonical = `${input.documentId}:${input.actorAdminId}:${input.mode}:${expiresEpochMs.toString()}`;
    const signature = this.computeHmac(canonical);

    const temporaryAccessPath = `${env.API_PREFIX}/admin/verifications/documents/${input.documentId}/content?mode=${input.mode}&expires=${expiresEpochMs.toString()}&sig=${signature}`;

    return {
      documentId: input.documentId,
      mode: input.mode,
      expiresAt,
      expiresInSeconds,
      temporaryAccessPath,
    };
  }

  verifyGrant(input: VerifyTemporaryDocumentAccessInput): void {
    if (!Number.isFinite(input.expiresEpochMs) || Date.now() > input.expiresEpochMs) {
      throw new ForbiddenError('Temporary document access link has expired');
    }

    const canonical = `${input.documentId}:${input.actorAdminId}:${input.mode}:${input.expiresEpochMs.toString()}`;
    const expectedSig = this.computeHmac(canonical);

    const providedBuf = Buffer.from(input.signature, 'utf-8');
    const expectedBuf = Buffer.from(expectedSig, 'utf-8');

    if (
      providedBuf.byteLength !== expectedBuf.byteLength ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new UnauthorizedError('Invalid temporary document access signature');
    }
  }
}

export const signedDocumentAccessService = new SignedDocumentAccessService();
