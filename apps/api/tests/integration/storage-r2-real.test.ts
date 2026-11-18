import crypto from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { S3PrivateStorageProvider } from '../../src/infrastructure/storage/index.js';

/**
 * Real Cloudflare R2 private storage integration test.
 * Only executes when explicit R2 test credentials are supplied in Process environment:
 *   TEST_R2_BUCKET, TEST_R2_ENDPOINT, TEST_R2_ACCESS_KEY_ID, TEST_R2_SECRET_ACCESS_KEY
 * Never touches real user documents; cleans up its own synthetic test object.
 */
const r2Bucket = process.env['TEST_R2_BUCKET']?.trim();
const r2Endpoint = process.env['TEST_R2_ENDPOINT']?.trim();
const r2AccessKey = process.env['TEST_R2_ACCESS_KEY_ID']?.trim();
const r2SecretKey = process.env['TEST_R2_SECRET_ACCESS_KEY']?.trim();
const r2KeyPrefix = process.env['TEST_R2_KEY_PREFIX']?.trim() ?? 'lobasy-r2-tests';

const hasR2Creds = Boolean(r2Bucket && r2Endpoint && r2AccessKey && r2SecretKey);
const describeIfR2 = hasR2Creds ? describe : describe.skip;

describeIfR2('GAP-P0-02 — Real Cloudflare R2 Private Storage Integration', () => {
  it('uploads, persists across provider instances, verifies SHA-256, rejects anonymous HTTP access, and cleans up', async () => {
    const runId = `r2it_${Date.now().toString()}_${crypto.randomBytes(4).toString('hex')}`;
    const testKey = `private/verification/00000000-0000-4000-8000-000000000001/identity_card/v1-${runId}.pdf`;
    const payload = Buffer.concat([
      Buffer.from('%PDF-1.7\n%Cloudflare R2 verification test\n', 'ascii'),
      crypto.randomBytes(256),
    ]);
    const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');

    const writer = new S3PrivateStorageProvider({
      bucket: r2Bucket ?? '',
      region: 'auto',
      endpoint: r2Endpoint,
      accessKeyId: r2AccessKey ?? '',
      secretAccessKey: r2SecretKey ?? '',
      keyPrefix: r2KeyPrefix,
      timeoutMs: 10_000,
    });

    try {
      await writer.putObject({
        storageKey: testKey,
        content: payload,
        mimeType: 'application/pdf',
        checksumSha256: expectedSha256,
      });
      expect(await writer.exists(testKey)).toBe(true);

      const reader = new S3PrivateStorageProvider({
        bucket: r2Bucket ?? '',
        region: 'auto',
        endpoint: r2Endpoint,
        accessKeyId: r2AccessKey ?? '',
        secretAccessKey: r2SecretKey ?? '',
        keyPrefix: r2KeyPrefix,
        timeoutMs: 10_000,
      });

      try {
        const retrieved = await reader.getObject(testKey);
        expect(retrieved).not.toBeNull();
        if (!retrieved) {
          throw new Error('Expected R2 object to be retrieved');
        }
        expect(retrieved.content.equals(payload)).toBe(true);
        const actualSha256 = crypto.createHash('sha256').update(retrieved.content).digest('hex');
        expect(actualSha256).toBe(expectedSha256);

        const endpointBase = (r2Endpoint ?? '').replace(/\/+$/, '');
        const anonRes = await fetch(
          `${endpointBase}/${r2Bucket ?? ''}/${reader.resolveObjectKey(testKey)}`,
        );
        expect(anonRes.ok).toBe(false);
        expect([400, 401, 403, 404]).toContain(anonRes.status);
      } finally {
        await reader.close();
      }
    } finally {
      await writer.deleteObject(testKey).catch(() => undefined);
      expect(await writer.exists(testKey).catch(() => false)).toBe(false);
      await writer.close();
    }
  }, 30_000);
});
