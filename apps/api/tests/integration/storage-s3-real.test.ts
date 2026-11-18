import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { S3PrivateStorageProvider } from '../../src/infrastructure/storage/index.js';

/**
 * Real S3-compatible integration test (MinIO or compatible S3 endpoint).
 * Executes real PutObject, HeadObject, GetObject, DeleteObject, cross-instance
 * persistence, prefix isolation, and anonymous public-access rejection checks.
 *
 * Requires in Process environment:
 *   TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY_ID, TEST_S3_SECRET_ACCESS_KEY
 */
const s3Endpoint = process.env['TEST_S3_ENDPOINT']?.trim();
const s3Bucket = process.env['TEST_S3_BUCKET']?.trim();
const s3AccessKey = process.env['TEST_S3_ACCESS_KEY_ID']?.trim();
const s3SecretKey = process.env['TEST_S3_SECRET_ACCESS_KEY']?.trim();
const s3Region = process.env['TEST_S3_REGION']?.trim() ?? 'us-east-1';
const s3ForcePathStyle = process.env['TEST_S3_FORCE_PATH_STYLE'] !== 'false';

const hasRealS3Config = Boolean(s3Endpoint && s3Bucket && s3AccessKey && s3SecretKey);
const describeIfS3 = hasRealS3Config ? describe : describe.skip;

describeIfS3('GAP-P0-02 — Real S3-Compatible (MinIO) Private Storage Integration', () => {
  const runId = `s3it_${Date.now().toString()}_${crypto.randomBytes(4).toString('hex')}`;
  const createdKeys: { prefix: string; key: string }[] = [];

  let providerA: S3PrivateStorageProvider;
  let providerB: S3PrivateStorageProvider;

  beforeAll(() => {
    providerA = new S3PrivateStorageProvider({
      bucket: s3Bucket ?? '',
      region: s3Region,
      endpoint: s3Endpoint,
      accessKeyId: s3AccessKey ?? '',
      secretAccessKey: s3SecretKey ?? '',
      forcePathStyle: s3ForcePathStyle,
      keyPrefix: `${runId}/env-a`,
      timeoutMs: 10_000,
    });
    providerB = new S3PrivateStorageProvider({
      bucket: s3Bucket ?? '',
      region: s3Region,
      endpoint: s3Endpoint,
      accessKeyId: s3AccessKey ?? '',
      secretAccessKey: s3SecretKey ?? '',
      forcePathStyle: s3ForcePathStyle,
      keyPrefix: `${runId}/env-b`,
      timeoutMs: 10_000,
    });
  });

  afterAll(async () => {
    for (const item of createdKeys) {
      const cleaner = new S3PrivateStorageProvider({
        bucket: s3Bucket ?? '',
        region: s3Region,
        endpoint: s3Endpoint,
        accessKeyId: s3AccessKey ?? '',
        secretAccessKey: s3SecretKey ?? '',
        forcePathStyle: s3ForcePathStyle,
        keyPrefix: item.prefix,
        timeoutMs: 10_000,
      });
      await cleaner.deleteObject(item.key).catch(() => undefined);
      await cleaner.close();
    }
    await providerA.close();
    await providerB.close();
  });

  it('persists objects across provider instances, enforces prefix isolation, blocks anonymous GET, verifies SHA-256, and deletes cleanly', async () => {
    const payload = Buffer.concat([
      Buffer.from('%PDF-1.7\n%Real S3 integration payload\n', 'ascii'),
      crypto.randomBytes(512),
    ]);
    const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const storageKey = `private/verification/00000000-0000-4000-8000-000000000001/identity_card/v1-${runId}.pdf`;
    createdKeys.push({ prefix: `${runId}/env-a`, key: storageKey });

    // 1. Connectivity health check succeeds
    await expect(providerA.checkHealth(5_000)).resolves.toBeUndefined();

    // 2. Upload object via providerA
    await providerA.putObject({
      storageKey,
      content: payload,
      mimeType: 'application/pdf',
      checksumSha256: expectedSha256,
    });
    expect(await providerA.exists(storageKey)).toBe(true);

    // 3. Anonymous unauthenticated HTTP GET must be denied (never 200)
    const normalizedEndpoint = (s3Endpoint ?? '').replace(/\/+$/, '');
    const fullObjectKey = providerA.resolveObjectKey(storageKey);
    const anonRes = await fetch(`${normalizedEndpoint}/${s3Bucket ?? ''}/${fullObjectKey}`);
    expect(anonRes.ok).toBe(false);
    expect([400, 401, 403, 404]).toContain(anonRes.status);

    // 4. Simulate process restart by instantiating a brand-new S3PrivateStorageProvider with same prefix
    const restartedProvider = new S3PrivateStorageProvider({
      bucket: s3Bucket ?? '',
      region: s3Region,
      endpoint: s3Endpoint,
      accessKeyId: s3AccessKey ?? '',
      secretAccessKey: s3SecretKey ?? '',
      forcePathStyle: s3ForcePathStyle,
      keyPrefix: `${runId}/env-a`,
      timeoutMs: 10_000,
    });

    const retrieved = await restartedProvider.getObject(storageKey);
    await restartedProvider.close();

    expect(retrieved).not.toBeNull();
    expect(retrieved?.content.equals(payload)).toBe(true);
    expect(retrieved?.checksumSha256).toBe(expectedSha256);
    expect(retrieved?.mimeType).toBe('application/pdf');

    // 5. Prefix isolation: providerB (env-b) must NOT see env-a's object
    expect(await providerB.exists(storageKey)).toBe(false);
    expect(await providerB.getObject(storageKey)).toBeNull();

    // 6. Real deletion removes the object cleanly
    await providerA.deleteObject(storageKey);
    expect(await providerA.exists(storageKey)).toBe(false);
    expect(await providerA.getObject(storageKey)).toBeNull();
  }, 30_000);
});
