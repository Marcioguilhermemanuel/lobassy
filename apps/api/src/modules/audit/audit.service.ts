import { Prisma } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma.js';

/**
 * Writes a structured warning to stderr without requiring an external logger dependency.
 * Pino is a transitive dep of Fastify but is not guaranteed to be directly resolvable,
 * so we emit JSON-formatted lines directly — compatible with any log aggregation pipeline.
 */
function emitAuditFailureLog(params: RecordAuditEventParams, err: unknown): void {
  const entry = {
    level: 'warn',
    time: Date.now(),
    name: 'audit-service',
    msg: 'Audit log write failed — primary operation was NOT rolled back',
    auditEventType: params.eventType,
    entityType: params.entityType ?? null,
    entityId: params.entityId ?? null,
    actorId: params.actorId ?? null,
    actorType: params.actorType ?? null,
    requestId: params.requestId ?? null,
    err: {
      name: err instanceof Error ? err.name : 'UnknownError',
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined,
    },
  };
  process.stderr.write(JSON.stringify(entry) + '\n');
}

export interface RecordAuditEventParams {
  eventType: string;
  entityType?: string | null | undefined;
  entityId?: string | null | undefined;
  actorId?: string | null | undefined;
  actorType?: string | null | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export class AuditService {
  /**
   * Records a security or platform event in the audit log.
   * Sanitizes metadata to guarantee no passwords, raw tokens or secrets are persisted.
   */
  async record(params: RecordAuditEventParams): Promise<void> {
    try {
      const sanitizedMetadata = params.metadata ? this.sanitizeMetadata(params.metadata) : null;

      await prisma.auditLog.create({
        data: {
          eventType: params.eventType,
          entityType: params.entityType ?? null,
          entityId: params.entityId ?? null,
          actorId: params.actorId ?? null,
          actorType: params.actorType ?? null,
          ipAddress: params.ipAddress ?? null,
          requestId: params.requestId ?? null,
          metadata: sanitizedMetadata
            ? (sanitizedMetadata as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        },
      });
    } catch (err: unknown) {
      // Audit failures must never abort the primary business operation.
      // However, they must not be silently swallowed — emit a structured warning
      // so operators can detect persistent audit-log outages via log aggregation.
      emitAuditFailureLog(params, err);
    }
  }

  private sanitizeMetadata(meta: Record<string, unknown>): Record<string, unknown> {
    const forbiddenKeys = new Set([
      'password',
      'passwordhash',
      'token',
      'refreshtoken',
      'resettoken',
      'secret',
      'authorization',
      'storagekey',
      'signedurl',
      'accessurl',
      'downloadurl',
      'contentbase64',
      'filecontent',
      'rawcontent',
      'signature',
      'sig',
      'accesskeyid',
      'secretaccesskey',
      's3endpoint',
      'patientnotes',
      'addressreference',
    ]);

    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(meta)) {
      if (forbiddenKeys.has(key.toLowerCase())) {
        result[key] = '[REDACTED]';
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        result[key] = this.sanitizeMetadata(value as Record<string, unknown>);
      } else {
        result[key] = value;
      }
    }

    return result;
  }
}

export const auditService = new AuditService();
