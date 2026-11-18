import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import type { AllowedDocumentMimeType } from './file-validator.js';
import type {
  IPrivateDocumentStorageProvider,
  PutPrivateObjectParams,
  StoredPrivateObject,
} from './private-storage.interface.js';

export type StorageErrorReason =
  'CONFIGURATION' | 'TIMEOUT' | 'UNAVAILABLE' | 'INTEGRITY' | 'UNKNOWN';

export class StorageProviderError extends Error {
  readonly reason: StorageErrorReason;

  constructor(reason: StorageErrorReason, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageProviderError';
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isStorageProviderError(err: unknown): err is StorageProviderError {
  return err instanceof StorageProviderError;
}

const ALLOWED_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
]);

function normalizeMimeType(raw?: string): AllowedDocumentMimeType {
  if (raw && ALLOWED_MIME_TYPES.has(raw)) {
    return raw as AllowedDocumentMimeType;
  }
  return 'application/pdf';
}

/**
 * Strips URLs, endpoints, AWS access keys, signatures, and secret query strings
 * from storage error messages before logging or surfacing safe errors.
 */
export function sanitizeStorageErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw
    .replace(/https?:\/\/[^\s'"`]+/gi, '[REDACTED_ENDPOINT]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY_ID]')
    .replace(/(X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(
      /((?:accessKeyId|secretAccessKey|sessionToken|password|secret)[=:]\s*)[^\s,;]+/gi,
      '$1[REDACTED]',
    )
    .slice(0, 300);
}

export function normalizeStorageKeyPrefix(prefix?: string): string {
  if (!prefix) {
    return '';
  }
  const trimmed = prefix.trim();
  if (!trimmed) {
    return '';
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /\s/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/')
  ) {
    throw new StorageProviderError('CONFIGURATION', 'Invalid S3 key prefix configuration');
  }
  return trimmed;
}

export function assertValidPrivateStorageKey(storageKey: string): void {
  if (
    !storageKey ||
    !storageKey.startsWith('private/') ||
    storageKey.startsWith('/') ||
    storageKey.includes('..') ||
    storageKey.includes('\\') ||
    storageKey.includes('\0') ||
    storageKey.includes('//') ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(storageKey)
  ) {
    throw new StorageProviderError('CONFIGURATION', 'Invalid or unsafe private storage key');
  }
}

function isNotFoundS3Error(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const record = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = record.name ?? record.Code ?? record.code;
  return name === 'NoSuchKey' || name === 'NotFound' || record.$metadata?.httpStatusCode === 404;
}

function classifyS3Error(err: unknown, operation: string): StorageProviderError {
  if (err instanceof StorageProviderError) {
    return err;
  }

  const sanitized = sanitizeStorageErrorMessage(err);
  const record = (err && typeof err === 'object' ? err : {}) as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = record.name ?? record.Code ?? record.code ?? '';
  const status = record.$metadata?.httpStatusCode;

  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    name === 'RequestTimeout' ||
    name === 'ETIMEDOUT' ||
    name === 'ESOCKETTIMEDOUT'
  ) {
    return new StorageProviderError('TIMEOUT', `Storage ${operation} timed out (${sanitized})`, {
      cause: err,
    });
  }

  if (
    name === 'NoSuchBucket' ||
    name === 'InvalidAccessKeyId' ||
    name === 'SignatureDoesNotMatch' ||
    name === 'AccessDenied' ||
    name === 'CredentialsProviderError' ||
    name === 'InvalidBucketName' ||
    status === 400 ||
    status === 401 ||
    status === 403 ||
    (operation === 'healthCheck' && status === 404)
  ) {
    return new StorageProviderError(
      'CONFIGURATION',
      `Storage ${operation} failed due to configuration or permissions (${sanitized})`,
      { cause: err },
    );
  }

  if (
    name === 'ECONNREFUSED' ||
    name === 'ECONNRESET' ||
    name === 'ENOTFOUND' ||
    name === 'EAI_AGAIN' ||
    name === 'EPIPE' ||
    name === 'NetworkingError' ||
    name === 'ServiceUnavailable' ||
    name === 'SlowDown' ||
    name === 'InternalError' ||
    status === 429 ||
    (typeof status === 'number' && status >= 500)
  ) {
    return new StorageProviderError(
      'UNAVAILABLE',
      `Storage ${operation} temporarily unavailable (${sanitized})`,
      { cause: err },
    );
  }

  return new StorageProviderError('UNAVAILABLE', `Storage ${operation} failed (${sanitized})`, {
    cause: err,
  });
}

async function readBodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    throw new StorageProviderError('UNAVAILABLE', 'Storage object returned an empty response body');
  }

  if (Buffer.isBuffer(body)) {
    return body;
  }

  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }

  const maybeTransformable = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof maybeTransformable.transformToByteArray === 'function') {
    const bytes = await maybeTransformable.transformToByteArray();
    return Buffer.from(bytes);
  }

  if (body instanceof Readable || (typeof body === 'object' && Symbol.asyncIterator in body)) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
      } else if (chunk instanceof Uint8Array) {
        chunks.push(Buffer.from(chunk));
      } else {
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }

  throw new StorageProviderError('UNAVAILABLE', 'Unsupported storage stream body type');
}

export interface S3PrivateStorageConfig {
  bucket: string;
  region: string;
  endpoint?: string | undefined;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean | undefined;
  keyPrefix?: string | undefined;
  timeoutMs?: number | undefined;
  client?: S3Client | undefined;
}

/**
 * Private S3-compatible object storage provider (Cloudflare R2, Amazon S3, MinIO).
 *
 * Security invariants:
 * - Objects are always stored without public ACLs in a private bucket.
 * - Rejects traversal or keys outside `private/`.
 * - Never writes PII/original filenames into bucket object metadata.
 * - Applies request timeouts and sanitizes all SDK error details.
 */
export class S3PrivateStorageProvider implements IPrivateDocumentStorageProvider {
  private readonly client: S3Client;
  private readonly ownsClient: boolean;
  private readonly bucket: string;
  private readonly keyPrefix: string;
  private readonly timeoutMs: number;
  private closed = false;

  constructor(config: S3PrivateStorageConfig) {
    if (!config.bucket.trim()) {
      throw new StorageProviderError('CONFIGURATION', 'S3 bucket name is required');
    }
    if (!config.region.trim()) {
      throw new StorageProviderError('CONFIGURATION', 'S3 region is required');
    }
    if (!config.client && (!config.accessKeyId.trim() || !config.secretAccessKey)) {
      throw new StorageProviderError('CONFIGURATION', 'S3 credentials are required');
    }

    this.bucket = config.bucket.trim();
    this.keyPrefix = normalizeStorageKeyPrefix(config.keyPrefix);
    this.timeoutMs = config.timeoutMs ?? 10_000;

    if (config.client) {
      this.client = config.client;
      this.ownsClient = false;
    } else {
      const clientConfig: S3ClientConfig = {
        region: config.region.trim(),
        credentials: {
          accessKeyId: config.accessKeyId.trim(),
          secretAccessKey: config.secretAccessKey,
        },
        forcePathStyle: config.forcePathStyle ?? false,
        maxAttempts: 2,
        ...(config.endpoint?.trim() ? { endpoint: config.endpoint.trim() } : {}),
      };
      this.client = new S3Client(clientConfig);
      this.ownsClient = true;
    }
  }

  resolveObjectKey(storageKey: string): string {
    assertValidPrivateStorageKey(storageKey);
    return this.keyPrefix ? `${this.keyPrefix}/${storageKey}` : storageKey;
  }

  async putObject(params: PutPrivateObjectParams): Promise<void> {
    const objectKey = this.resolveObjectKey(params.storageKey);

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
          Body: params.content,
          ContentType: params.mimeType,
          ContentLength: params.content.byteLength,
          // Store only technical checksum metadata; never personal/KYC filenames or user attributes
          Metadata: {
            checksumsha256: params.checksumSha256,
          },
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
    } catch (err: unknown) {
      throw classifyS3Error(err, 'putObject');
    }
  }

  async getObject(storageKey: string): Promise<StoredPrivateObject | null> {
    const objectKey = this.resolveObjectKey(storageKey);

    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );

      const content = await readBodyToBuffer(result.Body);
      const computedSha256 = crypto.createHash('sha256').update(content).digest('hex');

      return {
        content,
        mimeType: normalizeMimeType(result.ContentType),
        sizeBytes: content.byteLength,
        checksumSha256: computedSha256,
        createdAt: result.LastModified ?? new Date(),
      };
    } catch (err: unknown) {
      if (isNotFoundS3Error(err)) {
        return null;
      }
      throw classifyS3Error(err, 'getObject');
    }
  }

  async deleteObject(storageKey: string): Promise<void> {
    const objectKey = this.resolveObjectKey(storageKey);

    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
    } catch (err: unknown) {
      if (isNotFoundS3Error(err)) {
        return;
      }
      throw classifyS3Error(err, 'deleteObject');
    }
  }

  async exists(storageKey: string): Promise<boolean> {
    const objectKey = this.resolveObjectKey(storageKey);

    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
      return true;
    } catch (err: unknown) {
      if (isNotFoundS3Error(err)) {
        return false;
      }
      throw classifyS3Error(err, 'exists');
    }
  }

  async checkHealth(timeoutMs = Math.min(this.timeoutMs, 3_000)): Promise<void> {
    try {
      await this.client.send(
        new HeadBucketCommand({
          Bucket: this.bucket,
        }),
        { abortSignal: AbortSignal.timeout(timeoutMs) },
      );
    } catch (err: unknown) {
      throw classifyS3Error(err, 'healthCheck');
    }
  }

  close(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.closed = true;
    if (this.ownsClient) {
      this.client.destroy();
    }
    return Promise.resolve();
  }
}
