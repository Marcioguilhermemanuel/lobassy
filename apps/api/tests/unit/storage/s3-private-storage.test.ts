import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { Writable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { loggerOptions } from '../../../src/infrastructure/logger/index.js';
import {
  S3PrivateStorageProvider,
  StorageLifecycleManager,
  StorageProviderError,
  sanitizeStorageErrorMessage,
} from '../../../src/infrastructure/storage/index.js';

function createMockS3Client(sendImpl: (command: unknown) => Promise<unknown>): {
  client: S3Client;
  sendSpy: ReturnType<typeof vi.fn>;
  destroySpy: ReturnType<typeof vi.fn>;
} {
  const sendSpy = vi.fn((command: unknown) => sendImpl(command));
  const destroySpy = vi.fn();
  return {
    client: {
      send: sendSpy,
      destroy: destroySpy,
    } as unknown as S3Client,
    sendSpy,
    destroySpy,
  };
}

describe('GAP-P0-02 — Unit Tests: S3PrivateStorageProvider, Lifecycle & Redaction', () => {
  it('validates S3 key prefixes and blocks unsafe storage keys', async () => {
    const { client } = createMockS3Client(() => Promise.resolve({}));

    expect(
      () =>
        new S3PrivateStorageProvider({
          bucket: 'kyc-bucket',
          region: 'auto',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          keyPrefix: '../bad-prefix',
          client,
        }),
    ).toThrow(StorageProviderError);

    const provider = new S3PrivateStorageProvider({
      bucket: 'kyc-bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      keyPrefix: 'lobasy/prod',
      client,
    });

    expect(provider.resolveObjectKey('private/verification/prof-1/identity_card/v1-id.pdf')).toBe(
      'lobasy/prod/private/verification/prof-1/identity_card/v1-id.pdf',
    );

    for (const badKey of [
      'public/leak.pdf',
      'private/../escape.pdf',
      'private\\bad\\key.pdf',
      'private/null\0byte.pdf',
      'private//double-slash.pdf',
      '/private/leading-slash.pdf',
    ]) {
      await expect(provider.exists(badKey)).rejects.toThrow(
        /Invalid or unsafe private storage key/,
      );
    }
  });

  it('uploads private objects without ACL or PII metadata, downloads bytes, and handles 404/delete', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\nkyc-content', 'utf-8');
    const checksum = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    const { client, sendSpy } = createMockS3Client((cmd) => {
      if (cmd instanceof PutObjectCommand) {
        return Promise.resolve({});
      }
      if (cmd instanceof GetObjectCommand) {
        return Promise.resolve({
          Body: {
            transformToByteArray: () => Promise.resolve(new Uint8Array(pdfBytes)),
          },
          ContentType: 'application/pdf',
          LastModified: new Date('2026-11-17T12:00:00Z'),
        });
      }
      if (cmd instanceof HeadObjectCommand) {
        return Promise.resolve({});
      }
      if (cmd instanceof DeleteObjectCommand) {
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    const provider = new S3PrivateStorageProvider({
      bucket: 'kyc-bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      keyPrefix: 'staging',
      timeoutMs: 5_000,
      client,
    });

    const storageKey = 'private/verification/prof-1/identity_card/v1-abc.pdf';
    await provider.putObject({
      storageKey,
      content: pdfBytes,
      mimeType: 'application/pdf',
      checksumSha256: checksum,
    });

    const putCmd = sendSpy.mock.calls[0]?.[0] as PutObjectCommand;
    expect(putCmd).toBeInstanceOf(PutObjectCommand);
    expect(putCmd.input.Bucket).toBe('kyc-bucket');
    expect(putCmd.input.Key).toBe(`staging/${storageKey}`);
    expect(putCmd.input.ACL).toBeUndefined();
    expect(putCmd.input.Metadata).toEqual({ checksumsha256: checksum });

    const fetched = await provider.getObject(storageKey);
    expect(fetched).not.toBeNull();
    expect(fetched?.content.equals(pdfBytes)).toBe(true);
    expect(fetched?.checksumSha256).toBe(checksum);
    expect(fetched?.mimeType).toBe('application/pdf');
    expect(await provider.exists(storageKey)).toBe(true);
    await expect(provider.deleteObject(storageKey)).resolves.toBeUndefined();
  });

  it('returns null on NoSuchKey/404 in getObject and false in exists', async () => {
    const notFoundErr = Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });

    const { client } = createMockS3Client(() => Promise.reject(notFoundErr));
    const provider = new S3PrivateStorageProvider({
      bucket: 'kyc-bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      client,
    });

    const key = 'private/verification/prof-1/identity_card/v1-missing.pdf';
    expect(await provider.getObject(key)).toBeNull();
    expect(await provider.exists(key)).toBe(false);
    await expect(provider.deleteObject(key)).resolves.toBeUndefined();
  });

  it('classifies timeouts, configuration errors, and transient outages while sanitizing URLs/keys', async () => {
    const timeoutErr = Object.assign(
      new Error(
        'Timeout hitting https://acct.r2.cloudflarestorage.com/bucket?X-Amz-Signature=deadbeef&AKIAIOSFODNN7EXAMPLE',
      ),
      { name: 'TimeoutError' },
    );
    const configErr = Object.assign(new Error('AccessDenied for AKIAIOSFODNN7EXAMPLE'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
    const unavailableErr = Object.assign(new Error('ServiceUnavailable'), {
      name: 'ServiceUnavailable',
      $metadata: { httpStatusCode: 503 },
    });

    let nextErr: Error = timeoutErr;
    const { client } = createMockS3Client(() => Promise.reject(nextErr));
    const provider = new S3PrivateStorageProvider({
      bucket: 'kyc-bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      client,
    });

    const key = 'private/verification/prof-1/identity_card/v1-test.pdf';

    await expect(provider.exists(key)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof StorageProviderError &&
        err.reason === 'TIMEOUT' &&
        !err.message.includes('deadbeef') &&
        !err.message.includes('r2.cloudflarestorage.com') &&
        !err.message.includes('AKIAIOSFODNN7EXAMPLE')
      );
    });

    nextErr = configErr;
    await expect(provider.exists(key)).rejects.toSatisfy((err: unknown) => {
      return err instanceof StorageProviderError && err.reason === 'CONFIGURATION';
    });

    nextErr = unavailableErr;
    await expect(provider.exists(key)).rejects.toSatisfy((err: unknown) => {
      return err instanceof StorageProviderError && err.reason === 'UNAVAILABLE';
    });

    const sanitized = sanitizeStorageErrorMessage(
      new Error(
        'Failed https://secret-endpoint.example/obj?X-Amz-Credential=abc secretAccessKey=xyz',
      ),
    );
    expect(sanitized).not.toContain('secret-endpoint.example');
    expect(sanitized).not.toContain('xyz');
  });

  it('observes storage health with short timeout without crashing and shuts down cleanly', async () => {
    let failHealth = true;
    const { client, sendSpy } = createMockS3Client((cmd) => {
      if (cmd instanceof HeadBucketCommand && failHealth) {
        return Promise.reject(
          Object.assign(new Error('Timeout at https://endpoint.internal'), {
            name: 'TimeoutError',
          }),
        );
      }
      return Promise.resolve({});
    });

    const provider = new S3PrivateStorageProvider({
      bucket: 'kyc-bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      client,
    });
    const closeSpy = vi.spyOn(provider, 'close');

    const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
    const manager = new StorageLifecycleManager('s3', provider);

    const degraded = await manager.probeConnectivity(
      {
        info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
        warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      },
      1_500,
    );
    expect(degraded.status).toBe('degraded');
    expect(degraded.lastErrorReason).toBe('TIMEOUT');
    expect(JSON.stringify(logs)).not.toContain('endpoint.internal');
    expect(sendSpy).toHaveBeenCalledTimes(1);

    failHealth = false;
    const healthy = await manager.probeConnectivity(
      {
        info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
        warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      },
      1_500,
    );
    expect(healthy.status).toBe('healthy');
    expect(healthy.lastErrorReason).toBeNull();

    await manager.shutdown();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('redacts req.query.sig and S3 credentials in Pino logger output', async () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        cb();
      },
    });
    const redactConfig = typeof loggerOptions === 'object' ? loggerOptions.redact : undefined;
    const app = Fastify({
      logger: {
        level: 'info',
        ...(redactConfig !== undefined ? { redact: redactConfig } : {}),
        stream: sink,
      },
    });

    app.log.info(
      {
        req: {
          query: {
            mode: 'view',
            expires: '1799999999999',
            sig: 'super-secret-hmac-signature',
          },
          headers: {
            'x-amz-security-token': 'secret-session-token',
          },
        },
        PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'my-access-key',
        PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'my-secret-key',
        accessKeyId: 'inline-ak',
        secretAccessKey: 'inline-sk',
      },
      'Redaction check',
    );
    await app.close();

    const logged = chunks.join('');
    expect(logged).not.toContain('super-secret-hmac-signature');
    expect(logged).not.toContain('secret-session-token');
    expect(logged).not.toContain('my-access-key');
    expect(logged).not.toContain('my-secret-key');
    expect(logged).not.toContain('inline-ak');
    expect(logged).not.toContain('inline-sk');
    expect(logged).toContain('[REDACTED]');
  });
});
