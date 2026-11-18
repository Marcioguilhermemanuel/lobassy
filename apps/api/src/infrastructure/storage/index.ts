import { env } from '../../config/env.js';
import type { IPrivateDocumentStorageProvider } from './private-storage.interface.js';
import { inMemoryPrivateStorage } from './in-memory-private-storage.js';
import { LocalPrivateStorageProvider } from './local-private-storage.js';
import { S3PrivateStorageProvider } from './s3-private-storage.js';
import { StorageLifecycleManager } from './storage-lifecycle.js';

export * from './file-validator.js';
export * from './private-storage.interface.js';
export * from './in-memory-private-storage.js';
export * from './local-private-storage.js';
export * from './s3-private-storage.js';
export * from './signed-access-token.js';
export * from './storage-lifecycle.js';

export function getPrivateDocumentStorageProvider(): IPrivateDocumentStorageProvider {
  if (env.PRIVATE_STORAGE_PROVIDER === 's3') {
    if (
      !env.PRIVATE_STORAGE_S3_BUCKET ||
      !env.PRIVATE_STORAGE_S3_ACCESS_KEY_ID ||
      !env.PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY
    ) {
      throw new Error(
        'S3 private document storage requires PRIVATE_STORAGE_S3_BUCKET, PRIVATE_STORAGE_S3_ACCESS_KEY_ID, and PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY',
      );
    }
    return new S3PrivateStorageProvider({
      bucket: env.PRIVATE_STORAGE_S3_BUCKET,
      region: env.PRIVATE_STORAGE_S3_REGION,
      endpoint: env.PRIVATE_STORAGE_S3_ENDPOINT,
      accessKeyId: env.PRIVATE_STORAGE_S3_ACCESS_KEY_ID,
      secretAccessKey: env.PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.PRIVATE_STORAGE_S3_FORCE_PATH_STYLE,
      keyPrefix: env.PRIVATE_STORAGE_S3_KEY_PREFIX,
      timeoutMs: env.PRIVATE_STORAGE_TIMEOUT_MS,
    });
  }
  if (env.PRIVATE_STORAGE_PROVIDER === 'local') {
    return new LocalPrivateStorageProvider(env.PRIVATE_STORAGE_LOCAL_DIR);
  }
  return inMemoryPrivateStorage;
}

export const privateDocumentStorage = getPrivateDocumentStorageProvider();
export const privateStorageLifecycle = new StorageLifecycleManager(
  env.PRIVATE_STORAGE_PROVIDER,
  privateDocumentStorage,
);
