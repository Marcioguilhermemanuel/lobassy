import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AllowedDocumentMimeType } from './file-validator.js';
import type {
  IPrivateDocumentStorageProvider,
  PutPrivateObjectParams,
  StoredPrivateObject,
} from './private-storage.interface.js';

interface LocalObjectMetadata {
  mimeType: AllowedDocumentMimeType;
  sizeBytes: number;
  checksumSha256: string;
  createdAt: string;
}

/**
 * Private filesystem storage provider that stores files outside any public web root,
 * enforcing strict path confinement (preventing path traversal).
 */
export class LocalPrivateStorageProvider implements IPrivateDocumentStorageProvider {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private resolveSafePath(storageKey: string): { dataPath: string; metaPath: string } {
    if (
      !storageKey.startsWith('private/') ||
      storageKey.includes('..') ||
      storageKey.includes('\\') ||
      storageKey.includes('\0')
    ) {
      throw new Error('Invalid or unsafe storage key');
    }

    const resolvedData = path.resolve(this.baseDir, storageKey);
    const relative = path.relative(this.baseDir, resolvedData);

    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Storage path traversal blocked');
    }

    return {
      dataPath: resolvedData,
      metaPath: `${resolvedData}.meta.json`,
    };
  }

  async putObject(params: PutPrivateObjectParams): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(params.storageKey);
    const dir = path.dirname(dataPath);

    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpSuffix = `.${crypto.randomUUID()}.tmp`;
    const tmpDataPath = `${dataPath}${tmpSuffix}`;
    const tmpMetaPath = `${metaPath}${tmpSuffix}`;

    await fs.writeFile(tmpDataPath, params.content, { mode: 0o600 });

    const meta: LocalObjectMetadata = {
      mimeType: params.mimeType,
      sizeBytes: params.content.byteLength,
      checksumSha256: params.checksumSha256,
      createdAt: new Date().toISOString(),
    };

    await fs.writeFile(tmpMetaPath, JSON.stringify(meta), { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmpDataPath, dataPath);
    await fs.rename(tmpMetaPath, metaPath);
  }

  async getObject(storageKey: string): Promise<StoredPrivateObject | null> {
    const { dataPath, metaPath } = this.resolveSafePath(storageKey);

    try {
      const [content, metaRaw] = await Promise.all([
        fs.readFile(dataPath),
        fs.readFile(metaPath, 'utf-8'),
      ]);
      const meta = JSON.parse(metaRaw) as LocalObjectMetadata;
      return {
        content,
        mimeType: meta.mimeType,
        sizeBytes: meta.sizeBytes,
        checksumSha256: meta.checksumSha256,
        createdAt: new Date(meta.createdAt),
      };
    } catch {
      return null;
    }
  }

  async deleteObject(storageKey: string): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(storageKey);
    await Promise.allSettled([fs.rm(dataPath, { force: true }), fs.rm(metaPath, { force: true })]);
  }

  async exists(storageKey: string): Promise<boolean> {
    const { dataPath } = this.resolveSafePath(storageKey);
    try {
      await fs.access(dataPath);
      return true;
    } catch {
      return false;
    }
  }
}
