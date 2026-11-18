import type {
  IPrivateDocumentStorageProvider,
  PutPrivateObjectParams,
  StoredPrivateObject,
} from './private-storage.interface.js';

/**
 * In-memory private storage provider for deterministic unit/integration testing
 * and local development when PRIVATE_STORAGE_PROVIDER=memory.
 * Never exposes objects publicly.
 */
export class InMemoryPrivateStorageProvider implements IPrivateDocumentStorageProvider {
  private readonly objects = new Map<string, StoredPrivateObject>();

  putObject(params: PutPrivateObjectParams): Promise<void> {
    if (!params.storageKey.startsWith('private/')) {
      return Promise.reject(new Error('Invalid storage key: must reside in private namespace'));
    }

    this.objects.set(params.storageKey, {
      content: Buffer.from(params.content),
      mimeType: params.mimeType,
      sizeBytes: params.content.byteLength,
      checksumSha256: params.checksumSha256,
      createdAt: new Date(),
    });
    return Promise.resolve();
  }

  getObject(storageKey: string): Promise<StoredPrivateObject | null> {
    const found = this.objects.get(storageKey);
    if (!found) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      ...found,
      content: Buffer.from(found.content),
    });
  }

  deleteObject(storageKey: string): Promise<void> {
    this.objects.delete(storageKey);
    return Promise.resolve();
  }

  exists(storageKey: string): Promise<boolean> {
    return Promise.resolve(this.objects.has(storageKey));
  }

  /** Test helper to clear all stored objects between tests */
  clear(): void {
    this.objects.clear();
  }

  /** Test helper to inspect count of stored objects */
  size(): number {
    return this.objects.size;
  }
}

export const inMemoryPrivateStorage = new InMemoryPrivateStorageProvider();
