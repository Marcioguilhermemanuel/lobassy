import crypto from 'node:crypto';
import type { AllowedDocumentExtension, AllowedDocumentMimeType } from './file-validator.js';

export interface PutPrivateObjectParams {
  storageKey: string;
  content: Buffer;
  mimeType: AllowedDocumentMimeType;
  checksumSha256: string;
}

export interface StoredPrivateObject {
  content: Buffer;
  mimeType: AllowedDocumentMimeType;
  sizeBytes: number;
  checksumSha256: string;
  createdAt: Date;
}

export interface IPrivateDocumentStorageProvider {
  putObject(params: PutPrivateObjectParams): Promise<void>;
  getObject(storageKey: string): Promise<StoredPrivateObject | null>;
  deleteObject(storageKey: string): Promise<void>;
  exists(storageKey: string): Promise<boolean>;
  checkHealth?(timeoutMs?: number): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Generates an internal, non-guessable, collision-free private storage key.
 * Never incorporates user-supplied filenames or raw input.
 */
export function generatePrivateStorageKey(params: {
  professionalProfileId: string;
  documentType: string;
  version: number;
  extension: AllowedDocumentExtension;
}): string {
  const safeProfileId = params.professionalProfileId.replace(/[^a-fA-F0-9-]/g, '');
  const safeDocType = params.documentType.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const uniqueId = crypto.randomUUID();
  return `private/verification/${safeProfileId}/${safeDocType}/v${params.version.toString()}-${uniqueId}.${params.extension}`;
}
