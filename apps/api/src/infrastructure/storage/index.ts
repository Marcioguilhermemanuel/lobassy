import { env } from '../../config/env.js';
import type { IPrivateDocumentStorageProvider } from './private-storage.interface.js';
import { inMemoryPrivateStorage } from './in-memory-private-storage.js';
import { LocalPrivateStorageProvider } from './local-private-storage.js';

export * from './file-validator.js';
export * from './private-storage.interface.js';
export * from './in-memory-private-storage.js';
export * from './local-private-storage.js';
export * from './signed-access-token.js';

export function getPrivateDocumentStorageProvider(): IPrivateDocumentStorageProvider {
  if (env.PRIVATE_STORAGE_PROVIDER === 'local') {
    return new LocalPrivateStorageProvider(env.PRIVATE_STORAGE_LOCAL_DIR);
  }
  return inMemoryPrivateStorage;
}

export const privateDocumentStorage = getPrivateDocumentStorageProvider();
