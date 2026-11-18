import {
  isStorageProviderError,
  sanitizeStorageErrorMessage,
  type StorageErrorReason,
} from './s3-private-storage.js';
import type { IPrivateDocumentStorageProvider } from './private-storage.interface.js';

export type StorageHealthStatus = 'unknown' | 'healthy' | 'degraded';

export interface StorageHealthSnapshot {
  provider: 'memory' | 'local' | 's3';
  status: StorageHealthStatus;
  lastCheckedAt: string | null;
  lastErrorReason: StorageErrorReason | null;
}

export interface StorageLifecycleLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

const DEFAULT_STARTUP_CHECK_TIMEOUT_MS = 2_500;

/**
 * Coordinates controlled, non-fatal private storage startup checks and clean
 * client shutdown without putting HeadBucket calls on /health/ready probes.
 * Never exposes credentials or storage endpoints in snapshots or logs.
 */
export class StorageLifecycleManager {
  private readonly providerName: 'memory' | 'local' | 's3';
  private readonly provider: IPrivateDocumentStorageProvider;
  private snapshot: StorageHealthSnapshot;

  constructor(providerName: 'memory' | 'local' | 's3', provider: IPrivateDocumentStorageProvider) {
    this.providerName = providerName;
    this.provider = provider;
    this.snapshot = {
      provider: providerName,
      status: providerName === 's3' ? 'unknown' : 'healthy',
      lastCheckedAt: null,
      lastErrorReason: null,
    };
  }

  getSnapshot(): StorageHealthSnapshot {
    return { ...this.snapshot };
  }

  recordRuntimeOutcome(ok: boolean, errorReason?: StorageErrorReason): void {
    this.snapshot = {
      provider: this.providerName,
      status: ok ? 'healthy' : 'degraded',
      lastCheckedAt: new Date().toISOString(),
      lastErrorReason: ok ? null : (errorReason ?? 'UNAVAILABLE'),
    };
  }

  async probeConnectivity(
    logger?: StorageLifecycleLogger,
    timeoutMs = DEFAULT_STARTUP_CHECK_TIMEOUT_MS,
  ): Promise<StorageHealthSnapshot> {
    const checkedAt = new Date().toISOString();

    if (!this.provider.checkHealth) {
      this.snapshot = {
        provider: this.providerName,
        status: 'healthy',
        lastCheckedAt: checkedAt,
        lastErrorReason: null,
      };
      logger?.info(
        { storageProvider: this.providerName, status: 'healthy' },
        'Private document storage initialized',
      );
      return this.getSnapshot();
    }

    try {
      await this.provider.checkHealth(timeoutMs);
      this.snapshot = {
        provider: this.providerName,
        status: 'healthy',
        lastCheckedAt: checkedAt,
        lastErrorReason: null,
      };
      logger?.info(
        { storageProvider: this.providerName, status: 'healthy' },
        'Private document storage connectivity verified',
      );
    } catch (err: unknown) {
      const reason = isStorageProviderError(err) ? err.reason : 'UNAVAILABLE';
      this.snapshot = {
        provider: this.providerName,
        status: 'degraded',
        lastCheckedAt: checkedAt,
        lastErrorReason: reason,
      };
      logger?.warn(
        {
          storageProvider: this.providerName,
          status: 'degraded',
          errorReason: reason,
          errorMessage: sanitizeStorageErrorMessage(err),
        },
        'Private document storage connectivity check failed — API starting in degraded storage state',
      );
    }

    return this.getSnapshot();
  }

  async shutdown(logger?: StorageLifecycleLogger): Promise<void> {
    if (!this.provider.close) {
      return;
    }
    try {
      await this.provider.close();
      logger?.info(
        { storageProvider: this.providerName },
        'Private document storage client closed cleanly',
      );
    } catch (err: unknown) {
      logger?.warn(
        {
          storageProvider: this.providerName,
          errorMessage: sanitizeStorageErrorMessage(err),
        },
        'Error closing private document storage client during shutdown',
      );
    }
  }
}
