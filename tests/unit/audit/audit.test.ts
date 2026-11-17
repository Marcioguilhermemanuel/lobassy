import { describe, it, expect, vi, beforeEach } from 'vitest';
import { auditService } from '../../../src/modules/audit/audit.service.js';
import { prisma } from '../../../src/infrastructure/database/prisma.js';

describe('AuditService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('records an audit event successfully with sanitized metadata', async () => {
    const createSpy = vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({
      id: 'mock-audit-id',
      eventType: 'USER_LOGIN',
      entityType: 'User',
      entityId: 'user-123',
      actorId: 'user-123',
      actorType: 'PATIENT',
      ipAddress: '127.0.0.1',
      requestId: 'req-abc',
      metadata: { email: 'user@example.com', token: '[REDACTED]' },
      createdAt: new Date(),
    });

    await auditService.record({
      eventType: 'USER_LOGIN',
      entityType: 'User',
      entityId: 'user-123',
      actorId: 'user-123',
      actorType: 'PATIENT',
      ipAddress: '127.0.0.1',
      requestId: 'req-abc',
      metadata: {
        email: 'user@example.com',
        token: 'secret-token-123',
        password: 'raw-password',
      },
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const callArgs = createSpy.mock.calls[0]?.[0];
    expect(callArgs?.data.eventType).toBe('USER_LOGIN');
    expect(callArgs?.data.metadata).toEqual({
      email: 'user@example.com',
      token: '[REDACTED]',
      password: '[REDACTED]',
    });
  });

  it('handles database write failure gracefully without throwing and logs structured error to stderr', async () => {
    vi.spyOn(prisma.auditLog, 'create').mockRejectedValue(
      new Error('Database connection pool exhausted'),
    );

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    // Must not throw error: audit failures never interrupt the primary operation
    await expect(
      auditService.record({
        eventType: 'CRITICAL_SECURITY_ALERT',
        entityType: 'User',
        entityId: 'user-456',
        actorId: 'user-456',
      }),
    ).resolves.toBeUndefined();

    // Must write structured log to stderr
    expect(stderrSpy).toHaveBeenCalled();
    const loggedOutput = stderrSpy.mock.calls[0]?.[0]?.toString() ?? '';
    const parsedLog = JSON.parse(loggedOutput) as {
      level: string;
      auditEventType: string;
      err: { message: string };
    };

    expect(parsedLog.level).toBe('warn');
    expect(parsedLog.auditEventType).toBe('CRITICAL_SECURITY_ALERT');
    expect(parsedLog.err.message).toBe('Database connection pool exhausted');
  });
});
