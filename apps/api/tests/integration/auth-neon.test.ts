import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';
import { AuthRepository } from '../../src/modules/auth/infrastructure/auth.repository.js';
import { BootstrapAdminUseCase } from '../../src/modules/auth/application/bootstrap-admin.use-case.js';
import { passwordService } from '../../src/infrastructure/security/password.service.js';
import { VerificationRepository } from '../../src/modules/verifications/infrastructure/verification.repository.js';
import { OfferingRepository } from '../../src/modules/offerings/infrastructure/offering.repository.js';
import { OfferingUseCases } from '../../src/modules/offerings/application/offering.use-cases.js';
import { DiscoveryRepository } from '../../src/modules/discovery/infrastructure/discovery.repository.js';
import { ServiceRequestRepository } from '../../src/modules/service-requests/infrastructure/service-request.repository.js';
import { ServiceRequestExpirationScheduler } from '../../src/modules/service-requests/application/service-request-expiration.scheduler.js';
import { ServiceRequestUseCases } from '../../src/modules/service-requests/application/service-request.use-cases.js';
import { SchedulingRepository } from '../../src/modules/scheduling/infrastructure/scheduling.repository.js';
import { SchedulingUseCases } from '../../src/modules/scheduling/application/scheduling.use-cases.js';
import { ProfileRepository } from '../../src/modules/profiles/infrastructure/profile.repository.js';
import {
  isProfessionalPubliclyEligible,
  toProfessionalProfilePublicView,
} from '../../src/modules/profiles/domain/profile.types.js';
import type { AuditService } from '../../src/modules/audit/audit.service.js';
import { ConflictError, NotFoundError } from '../../src/shared/errors/index.js';
import {
  enqueueOutboxEventInTx,
  OutboxRepository,
} from '../../src/modules/notifications/infrastructure/outbox.repository.js';
import { NotificationRepository } from '../../src/modules/notifications/infrastructure/notification.repository.js';
import { OutboxProcessor } from '../../src/modules/notifications/application/outbox-processor.js';
import { OutboxWorkerRunner } from '../../src/modules/notifications/application/outbox-worker.js';
import { startWorkerCli } from '../../src/worker.js';
import { NotificationUseCases } from '../../src/modules/notifications/application/notification.use-cases.js';
import { checkDatabaseHealth } from '../../src/infrastructure/database/prisma.js';

// ---------------------------------------------------------------------------
// Real NeonDB PostgreSQL Persistence & Concurrency Integration Tests
// ---------------------------------------------------------------------------
// These tests execute against the REAL NeonDB remote PostgreSQL database.
// NO mocks are used for database operations or transactions.
// ---------------------------------------------------------------------------

function resolveNeonUrl(): string {
  // If process.env has a real non-localhost PostgreSQL URL, use it
  const directEnv = process.env['DIRECT_URL'];
  if (directEnv && !directEnv.includes('localhost') && directEnv.startsWith('postgres')) {
    return directEnv;
  }
  const dbEnv = process.env['DATABASE_URL'];
  if (dbEnv && !dbEnv.includes('localhost') && dbEnv.startsWith('postgres')) {
    return dbEnv;
  }

  // Fallback to reading from .env file (checks current cwd and monorepo root without copying .env)
  try {
    const candidateEnvPaths = [
      path.resolve(process.cwd(), '.env'),
      path.resolve(process.cwd(), '../../.env'),
      path.resolve(import.meta.dirname, '../../../../.env'),
    ];
    const envPath = candidateEnvPaths.find((candidate) => fs.existsSync(candidate));
    if (envPath) {
      const content = fs.readFileSync(envPath, 'utf-8');
      let directUrl = '';
      let dbUrl = '';
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('DIRECT_URL=')) {
          directUrl = trimmed.substring('DIRECT_URL='.length).trim().replace(/^"|"$/g, '');
        } else if (trimmed.startsWith('DATABASE_URL=')) {
          dbUrl = trimmed.substring('DATABASE_URL='.length).trim().replace(/^"|"$/g, '');
        }
      }
      return directUrl || dbUrl;
    }
  } catch {
    // Ignore read errors
  }

  return '';
}

const neonUrl = resolveNeonUrl();
const isNeonConfigured = neonUrl.startsWith('postgres');

describe.skipIf(!isNeonConfigured)('Real PostgreSQL (NeonDB) Integration Tests', () => {
  let client: PrismaClient;
  let repo: AuthRepository;
  let verifRepo: VerificationRepository;
  let offeringRepo: OfferingRepository;
  let discoveryRepo: DiscoveryRepository;
  let serviceRequestRepo: ServiceRequestRepository;
  let schedulingRepo: SchedulingRepository;
  let profileRepo: ProfileRepository;
  let outboxRepo: OutboxRepository;
  let notificationRepo: NotificationRepository;
  let notificationUseCasesNeon: NotificationUseCases;
  const testRunId = `neon_vitest_${Date.now().toString()}_${Math.random().toString(36).slice(2, 6)}`;
  const phoneRunBase = `${Date.now().toString().slice(-7)}${Math.floor(Math.random() * 9000 + 1000).toString()}`;
  let phoneSeq = 0;
  const nextUniqueTestPhone = (): string => {
    phoneSeq += 1;
    return `+2449${phoneRunBase}${phoneSeq.toString().padStart(2, '0')}`;
  };
  const createdUserIds: string[] = [];
  const createdSpecialtyIds: string[] = [];
  const createdCategoryIds: string[] = [];

  beforeAll(async () => {
    client = new PrismaClient({
      datasources: { db: { url: neonUrl } },
    });
    repo = new AuthRepository(client);
    verifRepo = new VerificationRepository(client);
    offeringRepo = new OfferingRepository(client);
    discoveryRepo = new DiscoveryRepository(client);
    serviceRequestRepo = new ServiceRequestRepository(client);
    schedulingRepo = new SchedulingRepository(client);
    profileRepo = new ProfileRepository(client);
    outboxRepo = new OutboxRepository(client);
    notificationRepo = new NotificationRepository(client);
    notificationUseCasesNeon = new NotificationUseCases(notificationRepo);

    // Verify connection is alive before proceeding (with retry for Neon serverless cold-start wake-up)
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await client.$connect();
        break;
      } catch (err: unknown) {
        if (attempt === 3) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  });

  afterAll(async () => {
    // Clean up verification and notification/outbox records created during testing before deleting users (respecting ON DELETE RESTRICT)
    if (createdUserIds.length > 0) {
      try {
        await client.notification.deleteMany({
          where: { recipientUserId: { in: createdUserIds } },
        });
        await client.notificationPreference.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await client.outboxEvent.deleteMany({
          where: { recipientUserId: { in: createdUserIds } },
        });
        await client.verificationDecision.deleteMany({
          where: {
            OR: [
              { decidedByAdminId: { in: createdUserIds } },
              { professionalProfile: { userId: { in: createdUserIds } } },
            ],
          },
        });
        await client.verificationSubmissionDocument.deleteMany({
          where: {
            submission: {
              professionalProfile: { userId: { in: createdUserIds } },
            },
          },
        });
        await client.verificationSubmission.deleteMany({
          where: {
            professionalProfile: { userId: { in: createdUserIds } },
          },
        });
        await client.verificationDocument.deleteMany({
          where: {
            uploadedByUserId: { in: createdUserIds },
          },
        });
        await client.appointment.deleteMany({
          where: {
            OR: [
              { patientUserId: { in: createdUserIds } },
              { professionalUserId: { in: createdUserIds } },
            ],
          },
        });
        await client.professionalCalendarBlock.deleteMany({
          where: {
            professionalUserId: { in: createdUserIds },
          },
        });
        await client.serviceRequestEvent.deleteMany({
          where: {
            OR: [
              { actorUserId: { in: createdUserIds } },
              { serviceRequest: { patientUserId: { in: createdUserIds } } },
              { serviceRequest: { professionalUserId: { in: createdUserIds } } },
            ],
          },
        });
        await client.serviceRequest.deleteMany({
          where: {
            OR: [
              { patientUserId: { in: createdUserIds } },
              { professionalUserId: { in: createdUserIds } },
            ],
          },
        });
        await client.professionalService.deleteMany({
          where: {
            professionalProfile: { userId: { in: createdUserIds } },
          },
        });
        await client.professionalServiceZone.deleteMany({
          where: {
            professionalProfile: { userId: { in: createdUserIds } },
          },
        });
        await client.professionalAvailabilitySlot.deleteMany({
          where: {
            professionalProfile: { userId: { in: createdUserIds } },
          },
        });
      } catch {
        // Ignore cleanup errors
      }
    }

    // Clean up any test records created during testing using bulk deleteMany first to minimize WAN round-trips
    if (createdUserIds.length > 0) {
      try {
        await client.user.deleteMany({ where: { id: { in: createdUserIds } } });
      } catch {
        for (const userId of createdUserIds) {
          try {
            await client.user.delete({ where: { id: userId } });
          } catch {
            // Ignore cleanup deletion errors if already deleted by cascade
          }
        }
      }
    }
    if (createdSpecialtyIds.length > 0) {
      try {
        await client.professionalSpecialty.deleteMany({
          where: { id: { in: createdSpecialtyIds } },
        });
      } catch {
        for (const specId of createdSpecialtyIds) {
          try {
            await client.professionalSpecialty.delete({ where: { id: specId } });
          } catch {
            // Ignore cleanup deletion errors
          }
        }
      }
    }
    if (createdCategoryIds.length > 0) {
      try {
        await client.professionalCategory.deleteMany({
          where: { id: { in: createdCategoryIds } },
        });
      } catch {
        for (const catId of createdCategoryIds) {
          try {
            await client.professionalCategory.delete({ where: { id: catId } });
          } catch {
            // Ignore cleanup deletion errors
          }
        }
      }
    }
    await client.$disconnect();
  }, 120_000);

  // -------------------------------------------------------------------------
  // 1. Schema & Migration Status
  // -------------------------------------------------------------------------
  describe('Schema & Migrations', () => {
    it('confirms the initial migration has been applied to NeonDB', async () => {
      const migrations = await client.$queryRaw<
        {
          migration_name: string;
          finished_at: Date | null;
          rolled_back_at: Date | null;
          applied_steps_count: number;
        }[]
      >`
        SELECT migration_name, finished_at, rolled_back_at, applied_steps_count 
        FROM _prisma_migrations
        ORDER BY started_at ASC
      `;

      expect(migrations.length).toBeGreaterThanOrEqual(1);
      const initMigration = migrations.find((m) => m.migration_name.endsWith('_init'));
      expect(initMigration).toBeDefined();
      expect(initMigration?.finished_at).not.toBeNull();
      expect(initMigration?.rolled_back_at).toBeNull();
      expect(initMigration?.applied_steps_count).toBe(1);
    });

    it('confirms all 5 expected tables exist in PostgreSQL public schema', async () => {
      const tables = await client.$queryRaw<{ table_name: string }[]>`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' 
        ORDER BY table_name ASC
      `;

      const tableNames = tables.map((t) => t.table_name);
      expect(tableNames).toContain('_prisma_migrations');
      expect(tableNames).toContain('audit_logs');
      expect(tableNames).toContain('password_reset_tokens');
      expect(tableNames).toContain('refresh_sessions');
      expect(tableNames).toContain('users');
    });

    it('confirms enum types exist in PostgreSQL', async () => {
      const enums = await client.$queryRaw<{ typname: string }[]>`
        SELECT typname FROM pg_type WHERE typname IN ('user_roles', 'user_statuses')
      `;
      const enumNames = enums.map((e) => e.typname);
      expect(enumNames).toContain('user_roles');
      expect(enumNames).toContain('user_statuses');
    });

    it('confirms hardening migration (20261106030000) is applied and users.deleted_at is removed', async () => {
      const migrations = await client.$queryRaw<
        {
          migration_name: string;
          finished_at: Date | null;
          rolled_back_at: Date | null;
        }[]
      >`
        SELECT migration_name, finished_at, rolled_back_at
        FROM _prisma_migrations
        WHERE migration_name = '20261106030000_remove_deleted_at_and_redundant_indexes'
      `;

      expect(migrations.length).toBe(1);
      expect(migrations[0]?.finished_at).not.toBeNull();
      expect(migrations[0]?.rolled_back_at).toBeNull();

      const deletedAtCol = await client.$queryRaw<{ column_name: string }[]>`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'users'
          AND column_name = 'deleted_at'
      `;
      expect(deletedAtCol.length).toBe(0);
    });

    it('confirms redundant B-tree indexes are removed while UNIQUE indexes remain intact', async () => {
      const indexes = await client.$queryRaw<{ indexname: string }[]>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
      `;
      const indexNames = indexes.map((i) => i.indexname);

      // Redundant non-unique indexes must be dropped (H-04)
      expect(indexNames).not.toContain('users_email_idx');
      expect(indexNames).not.toContain('refresh_sessions_token_hash_idx');
      expect(indexNames).not.toContain('password_reset_tokens_token_hash_idx');

      // Backing UNIQUE indexes must remain intact
      expect(indexNames).toContain('users_email_key');
      expect(indexNames).toContain('refresh_sessions_token_hash_key');
      expect(indexNames).toContain('password_reset_tokens_token_hash_key');
    });
  });

  // -------------------------------------------------------------------------
  // 2. Database Health Probes
  // -------------------------------------------------------------------------
  describe('Database Health Checks', () => {
    it('executes a live checkDatabaseHealth query successfully', async () => {
      const isHealthy = await checkDatabaseHealth(client);
      expect(isHealthy).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Authentication & Session Persistence
  // -------------------------------------------------------------------------
  describe('Authentication Persistence', () => {
    const userEmail = `${testRunId}_auth@lobasy.test`;
    let testUserId: string;

    it('persists a new user in PostgreSQL with Argon2id password hash', async () => {
      const user = await repo.createUser({
        name: 'Neon Patient Test',
        email: userEmail,
        passwordHash: '$argon2id$v=19$m=4096,t=1,p=1$fakehashforneon123',
        role: 'PATIENT',
      });

      expect(user.id).toBeDefined();
      expect(user.email).toBe(userEmail);
      expect(user.role).toBe('PATIENT');
      expect(user.status).toBe('ACTIVE');

      testUserId = user.id;
      createdUserIds.push(user.id);

      // Verify row exists in PostgreSQL
      const inDb = await client.user.findUnique({ where: { id: user.id } });
      expect(inDb).not.toBeNull();
      expect(inDb?.email).toBe(userEmail);
    });

    it('retrieves the user by email (case-insensitive) and by ID', async () => {
      const foundByEmail = await repo.findUserByEmail(userEmail.toUpperCase());
      expect(foundByEmail?.id).toBe(testUserId);

      const foundById = await repo.findUserById(testUserId);
      expect(foundById?.email).toBe(userEmail);
    });

    it('creates and persists a refresh session in PostgreSQL with user relation', async () => {
      const tokenHash = `neon_session_token_${Date.now().toString()}`;
      const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      const session = await repo.createRefreshSession({
        userId: testUserId,
        tokenHash,
        expiresAt,
        ipAddress: '10.0.0.1',
        userAgent: 'NeonIntegrationTest/1.0',
      });

      expect(session.id).toBeDefined();
      expect(session.userId).toBe(testUserId);
      expect(session.revokedAt).toBeNull();

      // Retrieve with relation
      const foundSession = await repo.findRefreshSessionByTokenHash(tokenHash);
      expect(foundSession).not.toBeNull();
      expect(foundSession?.user.email).toBe(userEmail);
    });

    it('rotates a refresh session atomically using Serializable transaction', async () => {
      const initialTokenHash = `neon_rotate_initial_${Date.now().toString()}`;
      const newTokenHash = `neon_rotate_new_${Date.now().toString()}`;

      const oldSession = await repo.createRefreshSession({
        userId: testUserId,
        tokenHash: initialTokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      const newSession = await repo.rotateRefreshSession(oldSession.id, {
        userId: testUserId,
        tokenHash: newTokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      expect(newSession.id).toBeDefined();
      expect(newSession.id).not.toBe(oldSession.id);
      expect(newSession.revokedAt).toBeNull();

      // Old session must be revoked and reference new session
      const updatedOld = await client.refreshSession.findUnique({ where: { id: oldSession.id } });
      expect(updatedOld?.revokedAt).not.toBeNull();
      expect(updatedOld?.replacedBySessionId).toBe(newSession.id);
    });

    it('revokes a refresh session on logout', async () => {
      const tokenHash = `neon_logout_token_${Date.now().toString()}`;
      const session = await repo.createRefreshSession({
        userId: testUserId,
        tokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      await repo.revokeRefreshSession(session.id);

      const revoked = await client.refreshSession.findUnique({ where: { id: session.id } });
      expect(revoked?.revokedAt).not.toBeNull();
    });

    it('revokes all active sessions for a user', async () => {
      await repo.createRefreshSession({
        userId: testUserId,
        tokenHash: `neon_multi_sess_1_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });
      await repo.createRefreshSession({
        userId: testUserId,
        tokenHash: `neon_multi_sess_2_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      await repo.revokeAllUserSessions(testUserId);

      const activeSessions = await client.refreshSession.findMany({
        where: { userId: testUserId, revokedAt: null },
      });
      expect(activeSessions.length).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Password Reset Atomic Flow
  // -------------------------------------------------------------------------
  describe('Password Reset Atomic Flow', () => {
    let testUserId: string;

    beforeAll(async () => {
      const user = await repo.createUser({
        name: 'Reset Test User',
        email: `${testRunId}_reset@lobasy.test`,
        passwordHash: '$argon2id$v=19$m=4096,t=1,p=1$initialpasswordhash',
        role: 'PATIENT',
      });
      testUserId = user.id;
      createdUserIds.push(user.id);
    });

    it('executes atomic password reset with CAS, revoking sessions and invalidating tokens', async () => {
      // 1. Create an active session
      const activeSession = await repo.createRefreshSession({
        userId: testUserId,
        tokenHash: `reset_test_active_sess_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      // 2. Create two reset tokens
      const primaryTokenHash = `primary_reset_token_${Date.now().toString()}`;
      const secondaryTokenHash = `secondary_reset_token_${Date.now().toString()}`;
      const token1 = await repo.createPasswordResetToken({
        userId: testUserId,
        tokenHash: primaryTokenHash,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });
      const token2 = await repo.createPasswordResetToken({
        userId: testUserId,
        tokenHash: secondaryTokenHash,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });

      // 3. Execute atomic password reset using token1
      const newHash = '$argon2id$v=19$m=4096,t=1,p=1$brandnewpasswordhash999';
      const success = await repo.resetPasswordAtomic({
        tokenId: token1.id,
        userId: testUserId,
        newPasswordHash: newHash,
      });

      expect(success).toBe(true);

      // Verify user's password was updated
      const updatedUser = await repo.findUserById(testUserId);
      expect(updatedUser?.passwordHash).toBe(newHash);

      // Verify token1 is marked used
      const dbToken1 = await client.passwordResetToken.findUnique({ where: { id: token1.id } });
      expect(dbToken1?.usedAt).not.toBeNull();

      // Verify token2 is invalidated (usedAt is set)
      const dbToken2 = await client.passwordResetToken.findUnique({ where: { id: token2.id } });
      expect(dbToken2?.usedAt).not.toBeNull();

      // Verify active session was revoked
      const dbSession = await client.refreshSession.findUnique({ where: { id: activeSession.id } });
      expect(dbSession?.revokedAt).not.toBeNull();

      // 4. Second attempt with consumed token MUST be rejected
      const retrySuccess = await repo.resetPasswordAtomic({
        tokenId: token1.id,
        userId: testUserId,
        newPasswordHash: 'anotherevennewerhash',
      });
      expect(retrySuccess).toBe(false);
    });

    it('rolls back completely if a critical step fails within reset transaction', async () => {
      const rollbackTokenHash = `rollback_token_${Date.now().toString()}`;
      const token = await repo.createPasswordResetToken({
        userId: testUserId,
        tokenHash: rollbackTokenHash,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });

      // Attempt reset with non-existent user ID to force an update error inside tx
      await expect(
        repo.resetPasswordAtomic({
          tokenId: token.id,
          userId: '00000000-0000-0000-0000-000000000000', // Non-existent user
          newPasswordHash: 'somehash',
        }),
      ).rejects.toThrow();

      // Verify token was NOT consumed due to transaction rollback
      const tokenAfterRollback = await client.passwordResetToken.findUnique({
        where: { id: token.id },
      });
      expect(tokenAfterRollback?.usedAt).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // 5. Concurrency Testing
  // -------------------------------------------------------------------------
  describe('Concurrency & Race Conditions', () => {
    let testUserId: string;

    beforeAll(async () => {
      const user = await repo.createUser({
        name: 'Concurrency Test User',
        email: `${testRunId}_concurrency@lobasy.test`,
        passwordHash: '$argon2id$v=19$m=4096,t=1,p=1$concurrencytest',
        role: 'PATIENT',
      });
      testUserId = user.id;
      createdUserIds.push(user.id);
    });

    it('ensures two simultaneous refresh token requests produce exactly one new session', async () => {
      const session = await repo.createRefreshSession({
        userId: testUserId,
        tokenHash: `race_sess_hash_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      const promises = [
        repo
          .rotateRefreshSession(session.id, {
            userId: testUserId,
            tokenHash: `race_new_1_${Date.now().toString()}`,
            expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
          })
          .then(() => 'SUCCESS')
          .catch((err: unknown) =>
            err instanceof Error ? `ERROR: ${err.message}` : 'ERROR: unknown',
          ),
        repo
          .rotateRefreshSession(session.id, {
            userId: testUserId,
            tokenHash: `race_new_2_${Date.now().toString()}`,
            expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
          })
          .then(() => 'SUCCESS')
          .catch((err: unknown) =>
            err instanceof Error ? `ERROR: ${err.message}` : 'ERROR: unknown',
          ),
      ];

      const results = await Promise.all(promises);
      const successes = results.filter((r) => r === 'SUCCESS');
      const failures = results.filter((r) => r.startsWith('ERROR'));

      expect(successes.length).toBe(1);
      expect(failures.length).toBe(1);
      const firstFailure = failures[0] ?? '';
      const isExpectedConcurrencyError =
        firstFailure.includes('SESSION_ALREADY_ROTATED') ||
        firstFailure.includes('P2034') ||
        firstFailure.includes('Transaction API error') ||
        firstFailure.includes('conflict');
      expect(isExpectedConcurrencyError).toBe(true);
    });

    it('ensures two simultaneous reset password attempts on same token produce exactly one winner', async () => {
      const token = await repo.createPasswordResetToken({
        userId: testUserId,
        tokenHash: `race_reset_tok_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });

      const promises = [
        repo.resetPasswordAtomic({
          tokenId: token.id,
          userId: testUserId,
          newPasswordHash: 'race_hash_A',
        }),
        repo.resetPasswordAtomic({
          tokenId: token.id,
          userId: testUserId,
          newPasswordHash: 'race_hash_B',
        }),
      ];

      const results = await Promise.all(promises);
      const winners = results.filter(Boolean);
      const losers = results.filter((res) => !res);

      expect(winners.length).toBe(1);
      expect(losers.length).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Relational Integrity & Database Constraints
  // -------------------------------------------------------------------------
  describe('Relational Integrity & Constraints', () => {
    it('enforces email unique constraint with PostgreSQL P2002', async () => {
      const email = `${testRunId}_unique@lobasy.test`;
      const u1 = await repo.createUser({
        name: 'First User',
        email,
        passwordHash: 'hash',
        role: 'PATIENT',
      });
      createdUserIds.push(u1.id);

      await expect(
        repo.createUser({
          name: 'Duplicate Email User',
          email,
          passwordHash: 'hash',
          role: 'PATIENT',
        }),
      ).rejects.toMatchObject({
        code: 'P2002',
      });
    });

    it('enforces foreign key cascading deletion on user deletion', async () => {
      const cascadeUser = await repo.createUser({
        name: 'Cascade Target',
        email: `${testRunId}_cascade@lobasy.test`,
        passwordHash: 'hash',
        role: 'PATIENT',
      });

      await repo.createRefreshSession({
        userId: cascadeUser.id,
        tokenHash: `cascade_sess_hash_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 10000),
      });

      await repo.createPasswordResetToken({
        userId: cascadeUser.id,
        tokenHash: `cascade_tok_hash_${Date.now().toString()}`,
        expiresAt: new Date(Date.now() + 10000),
      });

      // Delete the user directly in PostgreSQL
      await client.user.delete({ where: { id: cascadeUser.id } });

      // Sessions and tokens must be automatically deleted by ON DELETE CASCADE
      const sessions = await client.refreshSession.findMany({ where: { userId: cascadeUser.id } });
      const tokens = await client.passwordResetToken.findMany({
        where: { userId: cascadeUser.id },
      });

      expect(sessions.length).toBe(0);
      expect(tokens.length).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 7. Phase 03.1 — Profiles & Classifications in Real PostgreSQL (NeonDB)
  // -------------------------------------------------------------------------
  describe('Phase 03.1 — Profiles & Classifications Real Persistence', () => {
    it('confirms Phase 03.1 migration and tables (patient_profiles, professional_profiles, professional_categories, professional_specialties) exist in PostgreSQL', async () => {
      const tables = await client.$queryRaw<{ table_name: string }[]>`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
      `;
      const tableNames = tables.map((t) => t.table_name);
      expect(tableNames).toContain('patient_profiles');
      expect(tableNames).toContain('professional_profiles');
      expect(tableNames).toContain('professional_categories');
      expect(tableNames).toContain('professional_specialties');

      const enums = await client.$queryRaw<{ typname: string }[]>`
        SELECT typname FROM pg_type WHERE typname = 'verification_statuses'
      `;
      expect(enums.length).toBe(1);
    });

    it('atomically creates User + PatientProfile and rolls back User if profile creation fails in PostgreSQL', async () => {
      const patientEmail = `${testRunId}_pat_atomic@lobasy.test`;
      const user = await repo.createUser({
        name: 'Real Neon Patient',
        email: patientEmail,
        passwordHash: 'hash',
        role: 'PATIENT',
        patientProfile: {
          municipality: 'Luanda',
          zone: 'Talatona',
        },
      });
      createdUserIds.push(user.id);

      const patProfile = await client.patientProfile.findUnique({
        where: { userId: user.id },
      });
      expect(patProfile).not.toBeNull();
      expect(patProfile?.municipality).toBe('Luanda');
      expect(patProfile?.zone).toBe('Talatona');

      // Test atomic rollback: pass a non-existent categoryId/specialtyId for PROFESSIONAL
      const rollbackEmail = `${testRunId}_rollback_prof@lobasy.test`;
      await expect(
        repo.createUser({
          name: 'Rollback Professional',
          email: rollbackEmail,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: '00000000-0000-4000-8000-999999999999',
            specialtyId: '00000000-0000-4000-8000-999999999998',
          },
        }),
      ).rejects.toThrow();

      // Confirm the User was NOT persisted in PostgreSQL (transaction rolled back!)
      const rolledBackUser = await client.user.findUnique({
        where: { email: rollbackEmail },
      });
      expect(rolledBackUser).toBeNull();
    });

    it('enforces composite FK (specialty must belong to category) and ON DELETE RESTRICT at the PostgreSQL engine level', async () => {
      const catA = await client.professionalCategory.create({
        data: {
          name: `CatA_${testRunId}`,
          slug: `cata-${testRunId}`,
        },
      });
      createdCategoryIds.push(catA.id);

      const catB = await client.professionalCategory.create({
        data: {
          name: `CatB_${testRunId}`,
          slug: `catb-${testRunId}`,
        },
      });
      createdCategoryIds.push(catB.id);

      const specA1 = await client.professionalSpecialty.create({
        data: {
          categoryId: catA.id,
          name: `SpecA1_${testRunId}`,
          slug: `speca1-${testRunId}`,
        },
      });
      createdSpecialtyIds.push(specA1.id);

      const specB1 = await client.professionalSpecialty.create({
        data: {
          categoryId: catB.id,
          name: `SpecB1_${testRunId}`,
          slug: `specb1-${testRunId}`,
        },
      });
      createdSpecialtyIds.push(specB1.id);

      // 1. Valid professional creation with compatible (catA, specA1)
      const profUser = await repo.createUser({
        name: 'Real Neon Professional',
        email: `${testRunId}_prof_valid@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: catA.id,
          specialtyId: specA1.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          yearsOfExperience: 5,
        },
      });
      createdUserIds.push(profUser.id);

      const profProfile = await client.professionalProfile.findUnique({
        where: { userId: profUser.id },
      });
      expect(profProfile?.categoryId).toBe(catA.id);
      expect(profProfile?.specialtyId).toBe(specA1.id);
      expect(profProfile?.verificationStatus).toBe('NOT_SUBMITTED');
      expect(profProfile?.publicContactEnabled).toBe(false);

      // 2. Database-level composite FK rejects incompatible (catA, specB1)
      await expect(
        client.professionalProfile.update({
          where: { userId: profUser.id },
          data: {
            categoryId: catA.id,
            specialtyId: specB1.id, // belongs to catB!
          },
        }),
      ).rejects.toThrow();

      // 3. Database-level ON DELETE RESTRICT prevents deleting catA or specA1 while profUser is associated
      await expect(
        client.professionalSpecialty.delete({ where: { id: specA1.id } }),
      ).rejects.toThrow();

      await expect(
        client.professionalCategory.delete({ where: { id: catA.id } }),
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // 8. Phase 03.2 — Document Verification, Versioning, Submissions & Moderation
  // -------------------------------------------------------------------------
  describe('Phase 03.2 — Document Verification & Moderation Persistence in NeonDB', () => {
    it('confirms Phase 03.2 tables, enums, and partial unique indexes exist in NeonDB', async () => {
      const tables = await client.$queryRaw<{ tablename: string }[]>`
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN (
            'verification_documents',
            'verification_submissions',
            'verification_submission_documents',
            'verification_decisions'
          )
        ORDER BY tablename ASC
      `;
      expect(tables.map((t) => t.tablename)).toEqual([
        'verification_decisions',
        'verification_documents',
        'verification_submission_documents',
        'verification_submissions',
      ]);

      const enums = await client.$queryRaw<{ typname: string }[]>`
        SELECT typname
        FROM pg_type
        WHERE typname IN (
          'verification_document_types',
          'verification_submission_statuses',
          'verification_decision_types',
          'verification_rejection_reasons'
        )
        ORDER BY typname ASC
      `;
      expect(enums.map((e) => e.typname)).toEqual([
        'verification_decision_types',
        'verification_document_types',
        'verification_rejection_reasons',
        'verification_submission_statuses',
      ]);
    });

    it('enforces document versioning, partial unique indexes, rejection -> re-submission, and concurrent moderation atomicity in PostgreSQL', async () => {
      // 1. Create a Professional and an Admin in NeonDB
      const profUser = await repo.createUser({
        name: 'Prof Verificacao Neon',
        email: `${testRunId}_prof_verif@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
      });
      createdUserIds.push(profUser.id);

      const adminUser = await client.user.create({
        data: {
          name: 'Admin Moderador Neon',
          email: `${testRunId}_admin_verif@lobasy.test`,
          passwordHash: 'hash',
          role: 'ADMIN',
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(adminUser.id);

      const profProfile = await client.professionalProfile.findUniqueOrThrow({
        where: { userId: profUser.id },
      });

      // 2. Upload 4 mandatory documents (v1) in parallel
      const docTypes = [
        'IDENTITY_CARD',
        'PROFESSIONAL_LICENSE',
        'TRAINING_CERTIFICATE',
        'PASSPORT_PHOTO',
      ] as const;

      const savedResults = await Promise.all(
        docTypes.map((dt) =>
          verifRepo.saveNewDocumentVersion({
            professionalProfileId: profProfile.id,
            uploadedByUserId: profUser.id,
            documentType: dt,
            version: 1,
            storageKey: `private/verification/${profProfile.id}/${dt.toLowerCase()}/v1-${testRunId}.pdf`,
            originalFileName: `${dt.toLowerCase()}-v1.pdf`,
            mimeType: 'application/pdf',
            sizeBytes: 2048,
            checksumSha256: 'a'.repeat(64),
          }),
        ),
      );

      for (const saved of savedResults) {
        expect(saved.previousVersion).toBeNull();
        expect(saved.document.version).toBe(1);
        expect(saved.document.isCurrent).toBe(true);
      }
      const v1Docs = savedResults.map((s) => s.document);

      // 3. Submit attempt #1 -> status becomes PENDING
      const sub1 = await verifRepo.createSubmissionAtomic({
        professionalProfileId: profProfile.id,
        submittedByUserId: profUser.id,
        documents: v1Docs.map((d) => ({
          id: d.id,
          documentType: d.documentType,
          version: d.version,
        })),
      });
      expect(sub1.attemptNumber).toBe(1);
      expect(sub1.status).toBe('PENDING');
      expect(sub1.documents).toHaveLength(4);

      // Duplicate submission while PENDING must fail with ConflictError
      await expect(
        verifRepo.createSubmissionAtomic({
          professionalProfileId: profProfile.id,
          submittedByUserId: profUser.id,
          documents: v1Docs.map((d) => ({
            id: d.id,
            documentType: d.documentType,
            version: d.version,
          })),
        }),
      ).rejects.toThrow(/already pending/);

      // 4. Admin rejects attempt #1
      const rejectedSub1 = await verifRepo.rejectSubmissionAtomic({
        submissionId: sub1.id,
        professionalProfileId: profProfile.id,
        submittedAt: sub1.submittedAt,
        decidedByAdminId: adminUser.id,
        rejectionReason: 'DOCUMENT_ILLEGIBLE',
        rejectionExplanation: 'Cédula pouco nítida.',
        checklist: {
          biValid: true,
          licenseValid: false,
          certificateValid: true,
          photoValid: true,
          consistent: false,
        },
      });
      expect(rejectedSub1.status).toBe('REJECTED');
      expect(rejectedSub1.decision?.decision).toBe('REJECTED');
      expect(rejectedSub1.decision?.rejectionReason).toBe('DOCUMENT_ILLEGIBLE');
      expect(rejectedSub1.professionalProfile.verificationStatus).toBe('REJECTED');

      // 5. Professional replaces PROFESSIONAL_LICENSE (creates v2, marks v1 isCurrent=false)
      const replacedLicense = await verifRepo.saveNewDocumentVersion({
        professionalProfileId: profProfile.id,
        uploadedByUserId: profUser.id,
        documentType: 'PROFESSIONAL_LICENSE',
        version: 2,
        storageKey: `private/verification/${profProfile.id}/professional_license/v2-${testRunId}.pdf`,
        originalFileName: 'professional_license-v2.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4096,
        checksumSha256: 'b'.repeat(64),
      });
      expect(replacedLicense.previousVersion).toBe(1);
      expect(replacedLicense.document.version).toBe(2);
      expect(replacedLicense.document.isCurrent).toBe(true);

      // Re-submit attempt #2 with current documents (including v2 of PROFESSIONAL_LICENSE)
      const currentDocsForSub2 = await verifRepo.listDocumentsByProfessionalProfileId(
        profProfile.id,
        { onlyCurrent: true },
      );
      expect(currentDocsForSub2).toHaveLength(4);

      const sub2 = await verifRepo.createSubmissionAtomic({
        professionalProfileId: profProfile.id,
        submittedByUserId: profUser.id,
        documents: currentDocsForSub2.map((d) => ({
          id: d.id,
          documentType: d.documentType,
          version: d.version,
        })),
      });
      expect(sub2.attemptNumber).toBe(2);
      expect(sub2.status).toBe('PENDING');

      // 6. Concurrent moderation race condition in PostgreSQL: simultaneous approve and reject on sub2
      const results = await Promise.allSettled([
        verifRepo.approveSubmissionAtomic({
          submissionId: sub2.id,
          professionalProfileId: profProfile.id,
          submittedAt: sub2.submittedAt,
          decidedByAdminId: adminUser.id,
          checklist: {
            biValid: true,
            licenseValid: true,
            certificateValid: true,
            photoValid: true,
            consistent: true,
          },
          notes: 'Aprovado após nova cédula',
        }),
        verifRepo.rejectSubmissionAtomic({
          submissionId: sub2.id,
          professionalProfileId: profProfile.id,
          submittedAt: sub2.submittedAt,
          decidedByAdminId: adminUser.id,
          rejectionReason: 'OTHER',
          rejectionExplanation: 'Rejeição concorrente',
          checklist: {
            biValid: false,
            licenseValid: false,
            certificateValid: false,
            photoValid: false,
            consistent: false,
          },
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // Verify history integrity: 2 submissions, 2 decisions total (1 for sub1, 1 for sub2), 5 document versions total
      const [allDocs, allSubs, allDecisions] = await Promise.all([
        verifRepo.listDocumentsByProfessionalProfileId(profProfile.id),
        verifRepo.listSubmissionsByProfessionalProfileId(profProfile.id),
        verifRepo.listDecisionsByProfessionalProfileId(profProfile.id),
      ]);

      expect(allDocs).toHaveLength(5);
      expect(allSubs).toHaveLength(2);
      expect(allDecisions).toHaveLength(2);
    }, 60_000);

    it('rejects concurrent duplicate version writes in PostgreSQL so storageKey version always matches DB version', async () => {
      const profUser = await repo.createUser({
        name: 'Prof Concurrent Ver',
        email: `${testRunId}_prof_ver_race@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
      });
      createdUserIds.push(profUser.id);

      const profProfile = await client.professionalProfile.findUniqueOrThrow({
        where: { userId: profUser.id },
      });

      // Seed v1
      await verifRepo.saveNewDocumentVersion({
        professionalProfileId: profProfile.id,
        uploadedByUserId: profUser.id,
        documentType: 'IDENTITY_CARD',
        version: 1,
        storageKey: `private/verification/${profProfile.id}/identity_card/v1-${testRunId}.pdf`,
        originalFileName: 'bi-v1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        checksumSha256: 'c'.repeat(64),
      });

      // Simulate two concurrent uploads computing version: 2
      const race = await Promise.allSettled([
        verifRepo.saveNewDocumentVersion({
          professionalProfileId: profProfile.id,
          uploadedByUserId: profUser.id,
          documentType: 'IDENTITY_CARD',
          version: 2,
          storageKey: `private/verification/${profProfile.id}/identity_card/v2-a-${testRunId}.pdf`,
          originalFileName: 'bi-v2a.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          checksumSha256: 'd'.repeat(64),
        }),
        verifRepo.saveNewDocumentVersion({
          professionalProfileId: profProfile.id,
          uploadedByUserId: profUser.id,
          documentType: 'IDENTITY_CARD',
          version: 2,
          storageKey: `private/verification/${profProfile.id}/identity_card/v2-b-${testRunId}.pdf`,
          originalFileName: 'bi-v2b.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          checksumSha256: 'e'.repeat(64),
        }),
      ]);

      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);

      const docs = await verifRepo.listDocumentsByProfessionalProfileId(profProfile.id);
      expect(docs).toHaveLength(2);
      const current = docs.find((d) => d.isCurrent);
      expect(current?.version).toBe(2);
      expect(current?.storageKey).toContain('/v2-');
    }, 30_000);
  });

  // -------------------------------------------------------------------------
  // 9. Phase 03.3 — Professional Services, Zones & Weekly Availability
  // -------------------------------------------------------------------------
  describe('Phase 03.3 — Professional Services, Zones & Weekly Availability Persistence in NeonDB', () => {
    it('confirms Phase 03.3 tables and days_of_week enum exist in NeonDB', async () => {
      const tables = await client.$queryRaw<{ tablename: string }[]>`
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN (
            'professional_services',
            'professional_service_zones',
            'professional_availability_slots'
          )
        ORDER BY tablename ASC
      `;
      expect(tables.map((t) => t.tablename)).toEqual([
        'professional_availability_slots',
        'professional_service_zones',
        'professional_services',
      ]);

      const enums = await client.$queryRaw<{ typname: string }[]>`
        SELECT typname
        FROM pg_type
        WHERE typname = 'days_of_week'
      `;
      expect(enums.map((e) => e.typname)).toEqual(['days_of_week']);
    });

    it('enforces PostgreSQL CHECK constraints, composite FK, unique indexes, and atomic weekly availability replacement in NeonDB', async () => {
      const cat = await client.professionalCategory.create({
        data: {
          name: `CatP033_${testRunId}`,
          slug: `cat-p033-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `SpecP033_${testRunId}`,
          slug: `spec-p033-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const profUser = await repo.createUser({
        name: 'Prof Servicos Neon',
        email: `${testRunId}_prof_offerings@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 6,
        },
      });
      createdUserIds.push(profUser.id);

      const profProfile = await client.professionalProfile.findUniqueOrThrow({
        where: { userId: profUser.id },
      });
      expect(profProfile.isActive).toBe(true);

      // 1. Create valid service in Kwanza (AOA)
      const svc = await offeringRepo.createService({
        professionalProfileId: profProfile.id,
        categoryId: cat.id,
        specialtyId: spec.id,
        name: 'Curativo Domiciliar',
        normalizedName: 'curativo domiciliar',
        description: 'Penso esterilizado ao domicílio',
        priceAmount: 10000,
        currency: 'AOA',
        durationMinutes: 45,
        isActive: true,
      });
      expect(svc.priceAmount).toBe(10000);
      expect(svc.currency).toBe('AOA');

      // Duplicate normalized service name fails with ConflictError
      await expect(
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Curativo Domiciliar',
          normalizedName: 'curativo domiciliar',
          priceAmount: 12000,
          durationMinutes: 60,
        }),
      ).rejects.toThrow(/already exists/);

      // Database-level CHECK constraint rejects negative price or invalid duration
      await expect(
        client.professionalService.create({
          data: {
            professionalProfileId: profProfile.id,
            categoryId: cat.id,
            specialtyId: spec.id,
            name: 'Invalid Price',
            normalizedName: 'invalid price',
            priceAmount: 0,
            currency: 'AOA',
            durationMinutes: 45,
          },
        }),
      ).rejects.toThrow();

      // 2. Create service zone and block duplicate normalizedKey
      const zone = await offeringRepo.createZone({
        professionalProfileId: profProfile.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedKey: 'belas::talatona',
      });
      expect(zone.isActive).toBe(true);

      await expect(
        offeringRepo.createZone({
          professionalProfileId: profProfile.id,
          municipality: 'Belas',
          zone: 'Talatona',
          normalizedKey: 'belas::talatona',
        }),
      ).rejects.toThrow(/already configured/);

      // 3. Create weekly availability slot and block overlapping active interval
      const slot1 = await offeringRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profProfile.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
        timezone: 'Africa/Luanda',
      });
      expect(slot1.isActive).toBe(true);

      await expect(
        offeringRepo.createAvailabilitySlotAtomic({
          professionalProfileId: profProfile.id,
          dayOfWeek: 'MONDAY',
          startTime: '10:00',
          endTime: '14:00',
          startMinuteOfDay: 600,
          endMinuteOfDay: 840,
          timezone: 'Africa/Luanda',
        }),
      ).rejects.toThrow(/overlaps/);

      // 4. Atomic weekly replacement deactivates previous slots and activates new schedule
      const replacedSlots = await offeringRepo.replaceWeeklyAvailabilityAtomic(profProfile.id, [
        {
          professionalProfileId: profProfile.id,
          dayOfWeek: 'WEDNESDAY',
          startTime: '09:00',
          endTime: '15:00',
          startMinuteOfDay: 540,
          endMinuteOfDay: 900,
          timezone: 'Africa/Luanda',
          isActive: true,
        },
      ]);

      const activeAfterReplace = replacedSlots.filter((s) => s.isActive);
      const inactiveAfterReplace = replacedSlots.filter((s) => !s.isActive);
      expect(activeAfterReplace).toHaveLength(1);
      expect(activeAfterReplace[0]?.dayOfWeek).toBe('WEDNESDAY');
      expect(inactiveAfterReplace).toHaveLength(1);
      expect(inactiveAfterReplace[0]?.dayOfWeek).toBe('MONDAY');
    }, 60_000);
  });

  // -------------------------------------------------------------------------
  // 10. Phase 04 — Professional Search & Discovery in NeonDB
  // -------------------------------------------------------------------------
  describe('Phase 04 — Professional Search & Discovery in NeonDB', () => {
    it('confirms Phase 04 discovery composite indexes exist in NeonDB', async () => {
      const indexes = await client.$queryRaw<{ indexname: string }[]>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'professional_profiles_verification_status_is_active_created_idx',
            'professional_services_is_active_normalized_name_idx',
            'professional_service_zones_is_active_municipality_zone_idx'
          )
        ORDER BY indexname ASC
      `;
      expect(indexes.map((i) => i.indexname)).toEqual([
        'professional_profiles_verification_status_is_active_created_idx',
        'professional_service_zones_is_active_municipality_zone_idx',
        'professional_services_is_active_normalized_name_idx',
      ]);
    });

    it('executes parameterized discovery search, eligibility filtering, coverage zone matching, and deterministic pagination in PostgreSQL', async () => {
      const cat = await client.professionalCategory.create({
        data: {
          name: `CatP04_${testRunId}`,
          slug: `cat-p04-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `SpecP04_${testRunId}`,
          slug: `spec-p04-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      // 1. Eligible professional #1 (Primary: Belas/Talatona, Active Coverage: Luanda/Maianga)
      const eligibleUser1 = await repo.createUser({
        name: `Dra. Luciana Descoberta ${testRunId}`,
        email: `${testRunId}_luciana_p04@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 8,
        },
      });
      createdUserIds.push(eligibleUser1.id);

      const eligibleProf1 = await client.professionalProfile.update({
        where: { userId: eligibleUser1.id },
        data: { verificationStatus: 'APPROVED', isActive: true },
      });

      const svc1 = await offeringRepo.createService({
        professionalProfileId: eligibleProf1.id,
        categoryId: cat.id,
        specialtyId: spec.id,
        name: 'Penso Especializado Domiciliar',
        normalizedName: 'penso especializado domiciliar',
        priceAmount: 14000,
        durationMinutes: 60,
        isActive: true,
      });

      await offeringRepo.createZone({
        professionalProfileId: eligibleProf1.id,
        municipality: 'Luanda',
        zone: 'Maianga',
        normalizedKey: 'luanda::maianga',
        isActive: true,
      });

      await offeringRepo.createAvailabilitySlotAtomic({
        professionalProfileId: eligibleProf1.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '18:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1080,
        timezone: 'Africa/Luanda',
        isActive: true,
      });

      // 2. Ineligible professional (PENDING in same category -> must NOT be returned)
      const pendingUser = await repo.createUser({
        name: `Dr. Pendente Descoberta ${testRunId}`,
        email: `${testRunId}_pendente_p04@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 4,
        },
      });
      createdUserIds.push(pendingUser.id);
      await client.professionalProfile.update({
        where: { userId: pendingUser.id },
        data: { verificationStatus: 'PENDING', isActive: true },
      });

      // 2b. Approved & complete professional WITHOUT availability slots -> must NOT be returned
      const noAvailUser = await repo.createUser({
        name: `Dra. Luciana SemAgenda ${testRunId}`,
        email: `${testRunId}_semagenda_p04@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 5,
        },
      });
      createdUserIds.push(noAvailUser.id);
      const noAvailProf = await client.professionalProfile.update({
        where: { userId: noAvailUser.id },
        data: { verificationStatus: 'APPROVED', isActive: true },
      });
      await offeringRepo.createService({
        professionalProfileId: noAvailProf.id,
        categoryId: cat.id,
        specialtyId: spec.id,
        name: 'Penso Especializado Domiciliar',
        normalizedName: 'penso especializado domiciliar',
        priceAmount: 14000,
        durationMinutes: 60,
        isActive: true,
      });

      // 3. Query by categoryId + coverage zone (Luanda/Maianga) + service + case-insensitive name
      const result = await discoveryRepo.searchPublicProfessionals({
        q: 'luciana descoberta',
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'luanda',
        zone: 'maianga',
        serviceId: svc1.id,
        service: 'penso especializado',
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });

      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.id).toBe(eligibleProf1.id);
      expect(result.items[0]?.services).toHaveLength(1);
      expect(result.items[0]?.serviceZones).toHaveLength(1);
      expect(result.items[0]?.availabilitySlots).toHaveLength(1);
    }, 60_000);
  });

  // ---------------------------------------------------------------------------
  // Phase 05: Service Requests, Snapshot, CAS Concurrency & Expiration on NeonDB
  // ---------------------------------------------------------------------------
  describe('Phase 05 Real PostgreSQL — Service Requests, Snapshot, CAS Concurrency & Expiration', () => {
    it('verifies service_requests and service_request_events tables, constraints, and indexes exist in NeonDB', async () => {
      const tables = await client.$queryRaw<{ tablename: string }[]>`
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN ('service_requests', 'service_request_events')
        ORDER BY tablename ASC
      `;

      expect(tables.map((t) => t.tablename)).toEqual([
        'service_request_events',
        'service_requests',
      ]);

      const indexes = await client.$queryRaw<{ indexname: string }[]>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename IN ('service_requests', 'service_request_events')
      `;
      const indexNames = indexes.map((i) => i.indexname);
      expect(indexNames).toContain('service_requests_patient_user_id_idempotency_key_key');
      expect(indexNames).toContain('service_requests_patient_profile_id_status_created_at_idx');
      expect(indexNames).toContain(
        'service_requests_professional_profile_id_status_created_at_idx',
      );
      expect(indexNames).toContain('service_requests_status_expires_at_idx');
      expect(indexNames).toContain('service_request_events_service_request_id_created_at_idx');
    });

    it('persists ServiceRequest + append-only events atomically, preserves immutable snapshot on service updates, and enforces CAS under concurrent races in PostgreSQL', async () => {
      const cat = await client.professionalCategory.create({
        data: {
          name: `EnfermagemP05_${testRunId}`,
          slug: `enfermagem-p05-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `DomiciliarP05_${testRunId}`,
          slug: `domiciliar-p05-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const patUser = await repo.createUser({
        name: `Paciente P05 ${testRunId}`,
        email: `${testRunId}_pat_p05@lobasy.test`,
        passwordHash: 'hash',
        role: 'PATIENT',
        patientProfile: {
          municipality: 'Luanda',
          zone: 'Maianga',
        },
      });
      createdUserIds.push(patUser.id);
      const patProfile = await client.patientProfile.findUniqueOrThrow({
        where: { userId: patUser.id },
      });

      const profUser = await repo.createUser({
        name: `Dra. P05 ${testRunId}`,
        email: `${testRunId}_prof_p05@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 7,
        },
      });
      createdUserIds.push(profUser.id);
      const profProfile = await client.professionalProfile.update({
        where: { userId: profUser.id },
        data: {
          verificationStatus: 'APPROVED',
          isActive: true,
          isAdminDeactivated: false,
        },
      });

      const svc = await offeringRepo.createService({
        professionalProfileId: profProfile.id,
        categoryId: cat.id,
        specialtyId: spec.id,
        name: 'Curativo Avançado P05',
        normalizedName: 'curativo avançado p05',
        description: 'Curativo com material estéril',
        priceAmount: 20_000,
        durationMinutes: 45,
        isActive: true,
      });

      // Seed active MONDAY availability slot (08:00-20:00 Africa/Luanda) required by Phase 06
      await offeringRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profProfile.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '20:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1200,
        timezone: 'Africa/Luanda',
        isActive: true,
      });

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 24 * 3_600_000);
      const nextMonday = new Date(now.getTime() + 7 * 86_400_000);
      const daysUntilMon = (8 - nextMonday.getUTCDay()) % 7;
      nextMonday.setUTCDate(nextMonday.getUTCDate() + daysUntilMon);
      nextMonday.setUTCHours(9, 0, 0, 0);
      const preferredDate1 = new Date(nextMonday.getTime());
      const preferredDate2 = new Date(nextMonday.getTime() + 3 * 3_600_000);

      // 1. Atomic creation with idempotencyKey
      const { request: req1, idempotentReplay } =
        await serviceRequestRepo.createServiceRequestAtomic({
          patientProfileId: patProfile.id,
          patientUserId: patUser.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc.id,
          serviceName: svc.name,
          serviceDescription: svc.description,
          servicePriceAmount: svc.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: svc.durationMinutes,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          normalizedZoneKey: 'belas::talatona',
          preferredDate: preferredDate1,
          idempotencyKey: `idem-${testRunId}-1`,
          now,
          expiresAt,
        });

      expect(idempotentReplay).toBe(false);
      expect(req1.status).toBe('PENDING');
      expect(req1.servicePriceAmount).toBe(20_000);
      expect(req1.events).toHaveLength(1);
      expect(req1.events?.[0]?.eventType).toBe('CREATED');

      // 2. Updating the service price in PostgreSQL does NOT alter the persisted snapshot on req1
      await offeringRepo.updateService(svc.id, {
        name: 'Curativo Renomeado P05',
        normalizedName: 'curativo renomeado p05',
        priceAmount: 42_000,
      });

      const reloadedReq1 = await serviceRequestRepo.findByIdWithRelations(req1.id);
      expect(reloadedReq1?.serviceName).toBe('Curativo Avançado P05');
      expect(reloadedReq1?.servicePriceAmount).toBe(20_000);

      // 3. Real PostgreSQL Concurrency Race: Simultaneous Accept + Cancel on req1
      const raceResults = await Promise.allSettled([
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: req1.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          reason: 'Aceite concorrente',
          now: new Date(),
        }),
        serviceRequestRepo.transitionStatusAtomic({
          requestId: req1.id,
          professionalProfileId: profProfile.id,
          expectedCurrentStatus: 'PENDING',
          expectedVersion: 1,
          newStatus: 'CANCELLED',
          eventType: 'CANCELLED',
          actorUserId: patUser.id,
          actorType: 'PATIENT',
          cancelledByRole: 'PATIENT',
          reason: 'Cancelamento concorrente',
          now: new Date(),
        }),
      ]);

      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
      const rejected = raceResults.filter((r) => r.status === 'rejected');

      // Exactly ONE transaction succeeded and ONE failed with ConflictError
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const finalReq1 = await serviceRequestRepo.findByIdWithRelations(req1.id);
      expect(finalReq1?.version).toBe(2);
      expect(['ACCEPTED', 'CANCELLED']).toContain(finalReq1?.status);
      // Only 2 events exist in PostgreSQL: CREATED + the single winning transition
      expect(finalReq1?.events).toHaveLength(2);

      // 4. Real PostgreSQL Expiration idempotency test
      const overdueNow = new Date(now.getTime() - 48 * 3_600_000);
      const overdueExpiresAt = new Date(now.getTime() - 1 * 3_600_000);

      const { request: overdueReq } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc.id,
        serviceName: 'Curativo Expirável',
        serviceDescription: null,
        servicePriceAmount: 15_000,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 30,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: preferredDate2,
        idempotencyKey: `idem-${testRunId}-overdue`,
        now: overdueNow,
        expiresAt: overdueExpiresAt,
      });

      // Concurrent accept vs expire on an overdue request: accept must fail and expire must succeed once
      await expect(
        serviceRequestRepo.transitionStatusAtomic({
          requestId: overdueReq.id,
          expectedCurrentStatus: 'PENDING',
          expectedVersion: 1,
          newStatus: 'ACCEPTED',
          eventType: 'ACCEPTED',
          actorUserId: profUser.id,
          actorType: 'PROFESSIONAL',
          now: new Date(),
        }),
      ).rejects.toThrow();

      const [expCount1, expCount2] = await Promise.all([
        serviceRequestRepo.expireOverdueRequestsAtomic({ requestId: overdueReq.id }),
        serviceRequestRepo.expireOverdueRequestsAtomic({ requestId: overdueReq.id }),
      ]);
      expect(expCount1 + expCount2).toBe(1);

      const finalOverdue = await serviceRequestRepo.findByIdWithRelations(overdueReq.id);
      expect(finalOverdue?.status).toBe('EXPIRED');
      expect(finalOverdue?.events?.filter((e) => e.eventType === 'EXPIRED')).toHaveLength(1);
    }, 60_000);
  });

  describe('Phase 06: Appointments, Calendar Blocks, Composite Constraints & Concurrency (Real PostgreSQL / NeonDB)', () => {
    it('confirms btree_gist, EXCLUDE constraint, composite FKs, direct DB guards, and Scenario H (historical + snapshot duration) on NeonDB', async () => {
      const [extRows, constraintRows] = await Promise.all([
        client.$queryRaw<{ extname: string }[]>`
          SELECT extname FROM pg_extension WHERE extname = 'btree_gist'
        `,
        client.$queryRaw<{ conname: string }[]>`
          SELECT conname FROM pg_constraint WHERE conname = 'appointments_no_overlapping_active_slot'
        `,
      ]);
      expect(extRows.some((r) => r.extname === 'btree_gist')).toBe(true);
      expect(
        constraintRows.some((r) => r.conname === 'appointments_no_overlapping_active_slot'),
      ).toBe(true);

      const cat = await client.professionalCategory.create({
        data: {
          name: `FisioP06DB_${testRunId}`,
          slug: `fisio-p06-db-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `ReabP06DB_${testRunId}`,
          slug: `reab-p06-db-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const [patUser1, patUser2, profUser] = await Promise.all([
        repo.createUser({
          name: `Pat1 P06DB ${testRunId}`,
          email: `${testRunId}_pat1_p06db@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Pat2 P06DB ${testRunId}`,
          email: `${testRunId}_pat2_p06db@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Prof P06DB ${testRunId}`,
          email: `${testRunId}_prof_p06db@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 9,
          },
        }),
      ]);
      createdUserIds.push(patUser1.id, patUser2.id, profUser.id);

      const [patProfile1, patProfile2, profProfile] = await Promise.all([
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser1.id } }),
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser2.id } }),
        client.professionalProfile.update({
          where: { userId: profUser.id },
          data: { verificationStatus: 'APPROVED', isActive: true, isAdminDeactivated: false },
        }),
      ]);

      const [svc1, svc2] = await Promise.all([
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Sessão DB Check 1',
          normalizedName: 'sessao db check 1',
          description: 'Sessão 60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Sessão DB Check 2',
          normalizedName: 'sessao db check 2',
          description: 'Sessão 60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createAvailabilitySlotAtomic({
          professionalProfileId: profProfile.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '20:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 1200,
          timezone: 'Africa/Luanda',
          isActive: true,
        }),
      ]);

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 48 * 3_600_000);
      const mondayBase = new Date(now.getTime() + 10 * 86_400_000);
      mondayBase.setUTCDate(mondayBase.getUTCDate() + ((8 - mondayBase.getUTCDay()) % 7));
      mondayBase.setUTCHours(8, 0, 0, 0);

      // 1) Snapshot duration immutability (Scenario H): req1 with duration=60, service updated to 30, then accepted -> 60m!
      const { request: req1 } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile1.id,
        patientUserId: patUser1.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc1.id,
        serviceName: svc1.name,
        serviceDescription: svc1.description,
        servicePriceAmount: svc1.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: mondayBase,
        idempotencyKey: `p06db-${testRunId}-snap`,
        now,
        expiresAt,
      });
      await offeringRepo.updateService(svc1.id, { durationMinutes: 30 });
      const acc1 = await serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
        requestId: req1.id,
        expectedVersion: 1,
        professionalProfileId: profProfile.id,
        actorUserId: profUser.id,
        now: new Date(),
      });
      if (!acc1.appointment) throw new Error('Expected appointment on acc1');
      expect(acc1.appointment.endAt.getTime() - acc1.appointment.startAt.getTime()).toBe(
        60 * 60_000,
      );

      // 2) Direct PostgreSQL EXCLUDE USING GIST + Composite FK enforcement (bypassing app checks)
      const { request: probeReq } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile2.id,
        patientUserId: patUser2.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc2.id,
        serviceName: svc2.name,
        serviceDescription: svc2.description,
        servicePriceAmount: svc2.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: new Date(mondayBase.getTime() + 2 * 3_600_000),
        idempotencyKey: `p06db-${testRunId}-probe`,
        now,
        expiresAt,
      });

      // Overlapping active appointment inserted directly -> rejected by PostgreSQL EXCLUDE USING GIST (23P01)
      await expect(
        client.appointment.create({
          data: {
            serviceRequestId: probeReq.id,
            patientProfileId: patProfile2.id,
            patientUserId: patUser2.id,
            professionalProfileId: profProfile.id,
            professionalUserId: profUser.id,
            startAt: mondayBase,
            endAt: new Date(mondayBase.getTime() + 60 * 60_000),
            timezone: 'Africa/Luanda',
            status: 'SCHEDULED',
          },
        }),
      ).rejects.toThrow();

      // Composite FK mismatch rejected at PostgreSQL level
      await expect(
        client.appointment.create({
          data: {
            serviceRequestId: probeReq.id,
            patientProfileId: patProfile2.id,
            patientUserId: patUser1.id, // mismatch!
            professionalProfileId: profProfile.id,
            professionalUserId: profUser.id,
            startAt: new Date(mondayBase.getTime() + 2 * 3_600_000),
            endAt: new Date(mondayBase.getTime() + 3 * 3_600_000),
            timezone: 'Africa/Luanda',
            status: 'SCHEDULED',
          },
        }),
      ).rejects.toThrow();

      // 3) Historical request with preferredDate = null -> 409 SERVICE_REQUEST_MISSING_SCHEDULE_DATE
      const histReq = await client.serviceRequest.create({
        data: {
          patientProfileId: patProfile1.id,
          patientUserId: patUser1.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc2.id,
          serviceName: svc2.name,
          serviceDescription: svc2.description,
          servicePriceAmount: svc2.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: 60,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Belas',
          zone: 'Talatona',
          normalizedZoneKey: 'belas::talatona',
          preferredDate: null,
          status: 'PENDING',
          version: 1,
          expiresAt,
        },
      });
      try {
        await serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: histReq.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        });
        expect.fail('Expected SERVICE_REQUEST_MISSING_SCHEDULE_DATE');
      } catch (err: unknown) {
        expect((err as { code?: string; statusCode?: number }).statusCode).toBe(409);
        expect((err as { code?: string }).code).toBe('SERVICE_REQUEST_MISSING_SCHEDULE_DATE');
      }
    }, 90_000);

    it('enforces real PostgreSQL concurrency on Scenarios A, B, C, and D without double-booking', async () => {
      const cat = await client.professionalCategory.create({
        data: {
          name: `FisioP06AD_${testRunId}`,
          slug: `fisio-p06-ad-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `ReabP06AD_${testRunId}`,
          slug: `reab-p06-ad-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const [patUser1, patUser2, profUser] = await Promise.all([
        repo.createUser({
          name: `Pat1 P06AD ${testRunId}`,
          email: `${testRunId}_pat1_p06ad@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Pat2 P06AD ${testRunId}`,
          email: `${testRunId}_pat2_p06ad@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Prof P06AD ${testRunId}`,
          email: `${testRunId}_prof_p06ad@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 9,
          },
        }),
      ]);
      createdUserIds.push(patUser1.id, patUser2.id, profUser.id);

      const [patProfile1, patProfile2, profProfile] = await Promise.all([
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser1.id } }),
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser2.id } }),
        client.professionalProfile.update({
          where: { userId: profUser.id },
          data: { verificationStatus: 'APPROVED', isActive: true, isAdminDeactivated: false },
        }),
      ]);

      const [svc1, svc2, svc3] = await Promise.all([
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Serviço AD 1',
          normalizedName: 'servico ad 1',
          description: '60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Serviço AD 2',
          normalizedName: 'servico ad 2',
          description: '60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Serviço AD 3',
          normalizedName: 'servico ad 3',
          description: '60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createAvailabilitySlotAtomic({
          professionalProfileId: profProfile.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '20:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 1200,
          timezone: 'Africa/Luanda',
          isActive: true,
        }),
      ]);

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 48 * 3_600_000);
      const mondayBase = new Date(now.getTime() + 10 * 86_400_000);
      mondayBase.setUTCDate(mondayBase.getUTCDate() + ((8 - mondayBase.getUTCDay()) % 7));
      mondayBase.setUTCHours(8, 0, 0, 0);

      const mkReq = (pat: typeof patProfile1, s: typeof svc1, startAt: Date, key: string) =>
        serviceRequestRepo
          .createServiceRequestAtomic({
            patientProfileId: pat.id,
            patientUserId: pat.userId,
            professionalProfileId: profProfile.id,
            professionalUserId: profUser.id,
            serviceId: s.id,
            serviceName: s.name,
            serviceDescription: s.description,
            servicePriceAmount: s.priceAmount,
            serviceCurrency: 'AOA',
            serviceDurationMinutes: 60,
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            normalizedZoneKey: 'belas::talatona',
            preferredDate: startAt,
            idempotencyKey: `p06ad-${testRunId}-${key}`,
            now,
            expiresAt,
          })
          .then((r) => r.request);

      const slotA1 = new Date(mondayBase.getTime()); // 08:00-09:00 UTC
      const slotA2 = new Date(mondayBase.getTime() + 30 * 60_000); // 08:30-09:30 UTC
      const slotAdj = new Date(mondayBase.getTime() + 60 * 60_000); // 09:00-10:00 UTC
      const slotB = new Date(mondayBase.getTime() + 2 * 3_600_000); // 10:00-11:00 UTC
      const slotC = new Date(mondayBase.getTime() + 3 * 3_600_000); // 11:00-12:00 UTC

      const reqA1 = await mkReq(patProfile1, svc1, slotA1, 'A1');
      const reqA2 = await mkReq(patProfile2, svc1, slotA2, 'A2');
      const reqAdj = await mkReq(patProfile1, svc2, slotAdj, 'ADJ');
      const reqB = await mkReq(patProfile2, svc2, slotB, 'B');
      const reqC = await mkReq(patProfile1, svc3, slotC, 'C');

      // Scenario A: concurrent overlapping accepts -> 1 wins, 1 fails
      const raceA = await Promise.allSettled([
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqA1.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqA2.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
      ]);
      expect(raceA.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(raceA.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const winA =
        raceA[0].status === 'fulfilled'
          ? raceA[0].value
          : (raceA[1] as PromiseFulfilledResult<typeof reqA1>).value;

      const reqAdjRes = await serviceRequestRepo
        .acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqAdj.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        })
        .catch((err: unknown) => err);
      if (winA.id === reqA1.id) {
        expect((reqAdjRes as typeof reqAdj).status).toBe('ACCEPTED');
      } else {
        expect((reqAdjRes as { statusCode?: number }).statusCode).toBe(409);
      }

      // Scenario B: concurrent accept vs calendar block on slotB -> 1 wins, 1 rejected
      const raceB = await Promise.allSettled([
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqB.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
        schedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          startAt: slotB,
          endAt: new Date(slotB.getTime() + 60 * 60_000),
          type: 'MANUAL_BLOCK',
          reason: 'Reunião clínica concorrente',
          now: new Date(),
        }),
      ]);
      expect(raceB.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(raceB.filter((r) => r.status === 'rejected')).toHaveLength(1);

      // Scenario C: concurrent accept vs patient cancel on reqC -> 1 wins, 1 fails
      const raceC = await Promise.allSettled([
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqC.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
        serviceRequestRepo.transitionStatusAtomic({
          requestId: reqC.id,
          professionalProfileId: profProfile.id,
          expectedCurrentStatus: 'PENDING',
          expectedVersion: 1,
          newStatus: 'CANCELLED',
          eventType: 'CANCELLED',
          actorUserId: patUser1.id,
          actorType: 'PATIENT',
          cancelledByRole: 'PATIENT',
          reason: 'Cancelamento simultâneo',
          now: new Date(),
        }),
      ]);
      expect(raceC.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(raceC.filter((r) => r.status === 'rejected')).toHaveLength(1);

      // Scenario D: concurrent overlapping calendar blocks -> BOTH succeed!
      const slotDStart = new Date(mondayBase.getTime() + 5 * 3_600_000); // 13:00-13:30 UTC
      const slotDEnd = new Date(slotDStart.getTime() + 30 * 60_000);
      const raceD = await Promise.allSettled([
        schedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          startAt: slotDStart,
          endAt: slotDEnd,
          type: 'VACATION',
          reason: 'Férias semanais',
          now: new Date(),
        }),
        schedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          startAt: new Date(slotDStart.getTime() + 15 * 60_000),
          endAt: new Date(slotDEnd.getTime() + 15 * 60_000),
          type: 'MANUAL_BLOCK',
          reason: 'Bloqueio sobreposto permitido',
          now: new Date(),
        }),
      ]);
      expect(raceD.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    }, 90_000);

    it('enforces real PostgreSQL concurrency on Scenarios E, F, and G without deadlocks or double-booking', async () => {
      const cat = await client.professionalCategory.create({
        data: {
          name: `FisioP06EG_${testRunId}`,
          slug: `fisio-p06-eg-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `ReabP06EG_${testRunId}`,
          slug: `reab-p06-eg-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const [patUser1, patUser2, profUser] = await Promise.all([
        repo.createUser({
          name: `Pat1 P06EG ${testRunId}`,
          email: `${testRunId}_pat1_p06eg@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Pat2 P06EG ${testRunId}`,
          email: `${testRunId}_pat2_p06eg@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
        }),
        repo.createUser({
          name: `Prof P06EG ${testRunId}`,
          email: `${testRunId}_prof_p06eg@lobasy.test`,
          phone: nextUniqueTestPhone(),
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 9,
          },
        }),
      ]);
      createdUserIds.push(patUser1.id, patUser2.id, profUser.id);

      const [patProfile1, patProfile2, profProfile] = await Promise.all([
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser1.id } }),
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser2.id } }),
        client.professionalProfile.update({
          where: { userId: profUser.id },
          data: { verificationStatus: 'APPROVED', isActive: true, isAdminDeactivated: false },
        }),
      ]);

      const [svc1, svc2] = await Promise.all([
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Serviço EG 1',
          normalizedName: 'servico eg 1',
          description: '60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createService({
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: 'Serviço EG 2',
          normalizedName: 'servico eg 2',
          description: '60 min',
          priceAmount: 25_000,
          durationMinutes: 60,
          isActive: true,
        }),
        offeringRepo.createAvailabilitySlotAtomic({
          professionalProfileId: profProfile.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '20:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 1200,
          timezone: 'Africa/Luanda',
          isActive: true,
        }),
      ]);

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 48 * 3_600_000);
      const mondayBase = new Date(now.getTime() + 10 * 86_400_000);
      mondayBase.setUTCDate(mondayBase.getUTCDate() + ((8 - mondayBase.getUTCDay()) % 7));
      mondayBase.setUTCHours(8, 0, 0, 0);

      const mkReq = (pat: typeof patProfile1, s: typeof svc1, startAt: Date, key: string) =>
        serviceRequestRepo
          .createServiceRequestAtomic({
            patientProfileId: pat.id,
            patientUserId: pat.userId,
            professionalProfileId: profProfile.id,
            professionalUserId: profUser.id,
            serviceId: s.id,
            serviceName: s.name,
            serviceDescription: s.description,
            servicePriceAmount: s.priceAmount,
            serviceCurrency: 'AOA',
            serviceDurationMinutes: 60,
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            normalizedZoneKey: 'belas::talatona',
            preferredDate: startAt,
            idempotencyKey: `p06eg-${testRunId}-${key}`,
            now,
            expiresAt,
          })
          .then((r) => r.request);

      const slotE = new Date(mondayBase.getTime() + 6 * 3_600_000); // 14:00-15:00 UTC
      const slotG = new Date(mondayBase.getTime() + 8 * 3_600_000); // 16:00-17:00 UTC
      const slotF = new Date(mondayBase.getTime() + 10 * 3_600_000); // 18:00-19:00 UTC

      const reqE1 = await mkReq(patProfile1, svc1, slotE, 'E1');
      const reqE2 = await mkReq(patProfile2, svc1, slotE, 'E2');
      const reqG = await mkReq(patProfile1, svc2, slotG, 'G');
      const reqF = await mkReq(patProfile2, svc2, slotF, 'F');

      // Setup E (accepted) and G (IN_PROGRESS)
      const acceptedE1 = await serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
        requestId: reqE1.id,
        expectedVersion: 1,
        professionalProfileId: profProfile.id,
        actorUserId: profUser.id,
        now: new Date(),
      });
      const acceptedG = await serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
        requestId: reqG.id,
        expectedVersion: 1,
        professionalProfileId: profProfile.id,
        actorUserId: profUser.id,
        now: new Date(),
      });

      await serviceRequestRepo.transitionStatusAtomic({
        requestId: acceptedG.id,
        professionalProfileId: profProfile.id,
        expectedCurrentStatus: 'ACCEPTED',
        expectedVersion: acceptedG.version,
        newStatus: 'IN_PROGRESS',
        eventType: 'STARTED',
        actorUserId: profUser.id,
        actorType: 'PROFESSIONAL',
        now: new Date(),
      });

      // Scenario E: concurrent Cancel ACCEPTED + Accept new request in same slot
      const raceE = await Promise.allSettled([
        serviceRequestRepo.transitionStatusAtomic({
          requestId: acceptedE1.id,
          professionalProfileId: profProfile.id,
          expectedCurrentStatus: 'ACCEPTED',
          expectedVersion: acceptedE1.version,
          newStatus: 'CANCELLED',
          eventType: 'CANCELLED',
          actorUserId: patUser1.id,
          actorType: 'PATIENT',
          cancelledByRole: 'PATIENT',
          reason: 'Libertação concorrente de agenda',
          now: new Date(),
        }),
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqE2.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
      ]);
      expect(raceE[0].status).toBe('fulfilled');

      const [cancelledE1Appt, activeInSlotE] = await Promise.all([
        client.appointment.findUnique({ where: { serviceRequestId: acceptedE1.id } }),
        client.appointment.count({
          where: {
            professionalProfileId: profProfile.id,
            status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
            startAt: { lt: new Date(slotE.getTime() + 60 * 60_000) },
            endAt: { gt: slotE },
          },
        }),
      ]);
      expect(cancelledE1Appt?.status).toBe('CANCELLED');
      expect(activeInSlotE).toBeLessThanOrEqual(1);

      // Scenario G: creating calendar block over IN_PROGRESS appointment is rejected (409)
      await expect(
        schedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          startAt: slotG,
          endAt: new Date(slotG.getTime() + 60 * 60_000),
          type: 'MANUAL_BLOCK',
          reason: 'Bloqueio em cima de atendimento em andamento',
          now: new Date(),
        }),
      ).rejects.toThrow();

      // Scenario F: concurrent replaceWeeklyAvailabilityAtomic (removing MONDAY) vs accept
      const raceF = await Promise.allSettled([
        offeringRepo.replaceWeeklyAvailabilityAtomic(profProfile.id, [
          {
            professionalProfileId: profProfile.id,
            dayOfWeek: 'TUESDAY',
            startTime: '08:00',
            endTime: '12:00',
            startMinuteOfDay: 480,
            endMinuteOfDay: 720,
            timezone: 'Africa/Luanda',
            isActive: true,
          },
        ]),
        serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqF.id,
          expectedVersion: 1,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: new Date(),
        }),
      ]);
      expect(raceF[0].status).toBe('fulfilled');

      const [persistedG, persistedF] = await Promise.all([
        client.appointment.findUnique({ where: { serviceRequestId: acceptedG.id } }),
        serviceRequestRepo.findByIdWithRelations(reqF.id),
      ]);
      // Existing IN_PROGRESS appointment is NEVER cancelled when weekly availability is replaced
      expect(persistedG?.status).toBe('IN_PROGRESS');
      if (raceF[1].status === 'fulfilled') {
        expect(persistedF?.appointment?.status).toBe('SCHEDULED');
      } else {
        expect(persistedF?.status).toBe('PENDING');
        expect(persistedF?.appointment).toBeNull();
      }
    }, 90_000);
  });

  // =========================================================================
  // Phase 07: Transactional Outbox, Notifications, Preferences & Concurrency
  // =========================================================================

  describe('Phase 07: Transactional Outbox, Notifications, Preferences & Concurrency (Real PostgreSQL / NeonDB)', () => {
    function getNextMondayUtc(hourUtc: number, weekOffset = 1): Date {
      const base = new Date();
      const daysUntilMonday = (8 - base.getUTCDay()) % 7 || 7;
      return new Date(
        Date.UTC(
          base.getUTCFullYear(),
          base.getUTCMonth(),
          base.getUTCDate() + daysUntilMonday + (weekOffset - 1) * 7,
          hourUtc,
          0,
          0,
          0,
        ),
      );
    }

    async function setupPhase07Actors(suffix: string) {
      const cat = await client.professionalCategory.create({
        data: {
          name: `P07Cat-${testRunId}-${suffix}`,
          slug: `p07-cat-${testRunId}-${suffix}`.toLowerCase(),
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `P07Spec-${testRunId}-${suffix}`,
          slug: `p07-spec-${testRunId}-${suffix}`.toLowerCase(),
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const [patUser, profUser, adminUser] = await Promise.all([
        client.user.create({
          data: {
            name: `P07 Pat ${suffix}`,
            email: `p07-pat-${suffix}-${testRunId}@lobasy.test`,
            passwordHash: 'hash',
            role: 'PATIENT',
            status: 'ACTIVE',
          },
        }),
        client.user.create({
          data: {
            name: `P07 Prof ${suffix}`,
            email: `p07-prof-${suffix}-${testRunId}@lobasy.test`,
            passwordHash: 'hash',
            role: 'PROFESSIONAL',
            status: 'ACTIVE',
          },
        }),
        client.user.create({
          data: {
            name: `P07 Admin ${suffix}`,
            email: `p07-admin-${suffix}-${testRunId}@lobasy.test`,
            passwordHash: 'hash',
            role: 'ADMIN',
            status: 'ACTIVE',
          },
        }),
      ]);
      createdUserIds.push(patUser.id, profUser.id, adminUser.id);

      const [patProfile, profProfile] = await Promise.all([
        client.patientProfile.create({
          data: { userId: patUser.id, municipality: 'Belas', zone: 'Talatona' },
        }),
        client.professionalProfile.create({
          data: {
            userId: profUser.id,
            categoryId: cat.id,
            specialtyId: spec.id,
            municipality: 'Belas',
            zone: 'Talatona',
            isActive: true,
            isAdminDeactivated: false,
            verificationStatus: 'APPROVED',
          },
        }),
      ]);

      const svc = await offeringRepo.createService({
        professionalProfileId: profProfile.id,
        categoryId: cat.id,
        specialtyId: spec.id,
        name: `Consulta P07 ${suffix}`,
        normalizedName: `consulta p07 ${suffix}`.toLowerCase(),
        priceAmount: 15000,
        currency: 'AOA',
        durationMinutes: 60,
      });

      await offeringRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profProfile.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '20:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1200,
        timezone: 'Africa/Luanda',
      });

      return { cat, spec, patUser, profUser, adminUser, patProfile, profProfile, svc };
    }

    async function clearTestOutboxBacklog(): Promise<void> {
      if (createdUserIds.length > 0) {
        await client.notification.deleteMany({
          where: { recipientUserId: { in: createdUserIds } },
        });
        await client.outboxEvent.deleteMany({
          where: { recipientUserId: { in: createdUserIds } },
        });
      }
    }

    it('verifies schema/indexes/constraints and enforces Scenarios A, I, and J atomically on NeonDB', async () => {
      // Clear setup outbox events created by earlier Phases 01-06 tests in this suite
      await clearTestOutboxBacklog();

      const tables = await client.$queryRawUnsafe<{ tablename: string }[]>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('outbox_events', 'notifications', 'notification_preferences')`,
      );
      expect(tables.map((t) => t.tablename).sort()).toEqual([
        'notification_preferences',
        'notifications',
        'outbox_events',
      ]);

      const indexes = await client.$queryRawUnsafe<{ indexname: string }[]>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('outbox_events_idempotency_key_key', 'outbox_events_pending_poll_idx', 'outbox_events_processing_lease_idx', 'notifications_source_event_id_recipient_user_id_channel_key', 'notifications_unread_recipient_idx', 'notification_preferences_user_id_category_key')`,
      );
      expect(indexes).toHaveLength(6);

      const { profUser, patUser, patProfile, profProfile, svc, cat, spec } =
        await setupPhase07Actors('scena');

      // Scenario A: Atomic commit persists ServiceRequest + OutboxEvent together; forced error rolls back BOTH
      const slot1 = getNextMondayUtc(9, 1);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 86_400_000);
      const { request } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc.id,
        serviceName: svc.name,
        serviceDescription: null,
        servicePriceAmount: svc.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: slot1,
        idempotencyKey: `p07a-idem-${testRunId}`,
        now,
        expiresAt,
      });

      const outboxAfterCreate = await client.outboxEvent.findMany({
        where: { aggregateId: request.id, recipientUserId: profUser.id },
      });
      expect(outboxAfterCreate).toHaveLength(1);
      expect(outboxAfterCreate[0]?.eventType).toBe('SERVICE_REQUEST_CREATED');
      expect(outboxAfterCreate[0]?.schemaVersion).toBe(1);

      // Replay of same operation with identical idempotencyKey MUST NOT duplicate OutboxEvent
      const replay = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc.id,
        serviceName: svc.name,
        serviceDescription: null,
        servicePriceAmount: svc.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: slot1,
        idempotencyKey: `p07a-idem-${testRunId}`,
        now,
        expiresAt,
      });
      expect(replay.idempotentReplay).toBe(true);
      const outboxAfterReplay = await client.outboxEvent.findMany({
        where: { aggregateId: request.id },
      });
      expect(outboxAfterReplay).toHaveLength(1);

      // Scenario A rollback check: force exception after inserting ServiceRequest + OutboxEvent inside same tx
      const forcedRollbackIdem = `p07a-rb-${testRunId}`;
      await expect(
        client.$transaction(async (tx) => {
          await enqueueOutboxEventInTx(tx, {
            eventType: 'SERVICE_REQUEST_CREATED',
            aggregateType: 'SERVICE_REQUEST',
            aggregateId: request.id,
            recipientUserId: profUser.id,
            category: 'BOOKING_CRITICAL',
            idempotencyKey: forcedRollbackIdem,
            payload: { schemaVersion: 1 },
          });
          throw new Error('Forced atomic rollback test');
        }),
      ).rejects.toThrow('Forced atomic rollback test');

      const rolledBackEvent = await client.outboxEvent.findUnique({
        where: { idempotencyKey: forcedRollbackIdem },
      });
      expect(rolledBackEvent).toBeNull();

      // Scenario I: Duplicate idempotencyKey blocked physically by PostgreSQL UNIQUE constraint (P2002)
      const firstEv = outboxAfterCreate[0];
      if (!firstEv) throw new Error('Expected outbox event');
      await expect(
        client.$transaction((tx) =>
          enqueueOutboxEventInTx(tx, {
            eventType: 'SERVICE_REQUEST_CREATED',
            aggregateType: 'SERVICE_REQUEST',
            aggregateId: request.id,
            recipientUserId: profUser.id,
            category: 'BOOKING_CRITICAL',
            idempotencyKey: firstEv.idempotencyKey,
            payload: { schemaVersion: 1 },
          }),
        ),
      ).rejects.toThrow();

      // Scenario J: Failure during Notification creation rolls back transaction; OutboxEvent is NOT marked PROCESSED
      const failingProcessor = new OutboxProcessor(outboxRepo, {
        workerId: `fail-notif-${testRunId}`,
        baseBackoffMs: 1,
        maxBackoffMs: 1,
        randomFn: () => 0,
        beforePersistNotification: () => {
          return Promise.reject(new Error('Simulated notification persistence failure'));
        },
      });
      const failSummary = await failingProcessor.processBatch();
      expect(failSummary.retriedCount).toBeGreaterThanOrEqual(1);

      const evAfterFail = await client.outboxEvent.findUnique({ where: { id: firstEv.id } });
      expect(evAfterFail?.status).toBe('PENDING');
      expect(evAfterFail?.attempts).toBe(1);
      expect(await client.notification.count({ where: { sourceEventId: firstEv.id } })).toBe(0);

      // Recovery run creates exactly 1 notification and transitions to PROCESSED
      const okProcessor = new OutboxProcessor(outboxRepo, {
        workerId: `recover-notif-${testRunId}`,
      });
      await new OutboxWorkerRunner({ processor: okProcessor }).drainAvailableBatches(5);
      const evAfterOk = await client.outboxEvent.findUnique({ where: { id: firstEv.id } });
      expect(evAfterOk?.status).toBe('PROCESSED');
      expect(await client.notification.count({ where: { sourceEventId: firstEv.id } })).toBe(1);
    }, 90_000);

    it('enforces concurrent SKIP LOCKED workers, idempotency, retries/DEAD, schemaVersion rejection, active lease renewal, and expired lease recovery (Scenarios B, C, D, E, F)', async () => {
      await clearTestOutboxBacklog();

      const { profUser, profProfile, patUser } = await setupPhase07Actors('scenbdf');

      // Ensure no active requests block our direct outbox concurrency tests; enqueue a fresh event directly in DB
      const aggId1 = '11111111-1111-4111-8111-111111111111';
      const evId1 = '22222222-2222-4222-8222-222222222222';
      const concurrentEv = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_CREATED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: profUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 1,
          idempotencyKey: `p07-conc-${testRunId}`,
          payload: {
            schemaVersion: 1,
            serviceRequestId: aggId1,
            serviceRequestEventId: evId1,
            serviceName: 'Fisioterapia Motora',
            municipality: 'Belas',
            zone: 'Talatona',
            preferredDate: null,
          },
        }),
      );

      // Scenario B: Two concurrent workers race on the same PENDING event -> strictly 1 acquires & delivers
      const w1 = new OutboxProcessor(outboxRepo, { workerId: `w1-${testRunId}`, batchSize: 10 });
      const w2 = new OutboxProcessor(outboxRepo, { workerId: `w2-${testRunId}`, batchSize: 10 });
      const [res1, res2] = await Promise.all([w1.processBatch(), w2.processBatch()]);

      expect(res1.deliveredCount + res2.deliveredCount).toBe(1);
      expect(res1.acquiredCount + res2.acquiredCount).toBe(1);

      // Scenario C: Idempotency on duplicate delivery execution / UNIQUE constraint protection
      await client.outboxEvent.update({
        where: { id: concurrentEv.id },
        data: {
          status: 'PROCESSING',
          lockedAt: new Date(),
          lockedBy: `reprocess-${testRunId}`,
          leaseExpiresAt: new Date(Date.now() + 30_000),
        },
      });
      const reprocessOutcome = await outboxRepo.processEventAtomically({
        eventId: concurrentEv.id,
        workerId: `reprocess-${testRunId}`,
      });
      expect(reprocessOutcome.outcome).toBe('ALREADY_DELIVERED');
      expect(await client.notification.count({ where: { sourceEventId: concurrentEv.id } })).toBe(
        1,
      );

      // Scenario F: Recover expired PROCESSING lease created by crashed worker
      const staleTime = new Date(Date.now() - 120_000);
      const staleEvent = await client.outboxEvent.create({
        data: {
          eventType: 'PROFESSIONAL_ACCOUNT_REACTIVATED',
          aggregateType: 'PROFESSIONAL_PROFILE',
          aggregateId: profProfile.id,
          recipientUserId: profUser.id,
          category: 'ACCOUNT_MODERATION',
          schemaVersion: 1,
          idempotencyKey: `p07-stale-${testRunId}`,
          status: 'PROCESSING',
          attempts: 0,
          maxAttempts: 5,
          availableAt: staleTime,
          lockedAt: staleTime,
          lockedBy: 'crashed-worker-dead',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          payload: {
            schemaVersion: 1,
            professionalProfileId: profProfile.id,
            occurrenceId: '33333333-3333-4333-8333-333333333333',
            action: 'REACTIVATED',
          },
        },
      });

      const recoveryWorker = new OutboxProcessor(outboxRepo, {
        workerId: `recover-lease-${testRunId}`,
      });
      const recSummary = await recoveryWorker.processBatch();
      expect(recSummary.leasesRecoveredCount).toBe(1);
      expect(recSummary.deliveredCount).toBe(1);
      const recoveredFinal = await client.outboxEvent.findUnique({ where: { id: staleEvent.id } });
      expect(recoveredFinal?.status).toBe('PROCESSED');

      // Scenario D & E + Unsupported SchemaVersion:
      // 1) Unknown schemaVersion (v99) -> immediate DEAD (permanent error)
      const unsupportedVerEv = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_CREATED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: patUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 99,
          idempotencyKey: `p07-v99-${testRunId}`,
          payload: { schemaVersion: 99 },
        }),
      );

      // 2) Unknown/transient failing event reaching maxAttempts=2 -> retry 1 (PENDING, availableAt advanced) then DEAD
      const retryEv = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_REJECTED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: patUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 1,
          maxAttempts: 2,
          idempotencyKey: `p07-retry-${testRunId}`,
          payload: {
            schemaVersion: 1,
            serviceRequestId: aggId1,
            serviceRequestEventId: evId1,
            serviceName: 'Consulta',
          },
        }),
      );

      let simulatedNowMs = Date.now();
      const retryTester = new OutboxProcessor(outboxRepo, {
        workerId: `retry-w-${testRunId}`,
        baseBackoffMs: 500,
        maxBackoffMs: 1000,
        randomFn: () => 0,
        nowProvider: () => new Date(simulatedNowMs),
        beforePersistNotification: () => Promise.reject(new Error('Simulated transient failure')),
      });

      const pass1 = await retryTester.processBatch();
      expect(pass1.deadCount).toBe(1); // v99 immediately DEAD
      expect(pass1.retriedCount).toBe(1); // retryEv attempts=1 PENDING

      const [v99Row, retryRow1] = await Promise.all([
        client.outboxEvent.findUnique({ where: { id: unsupportedVerEv.id } }),
        client.outboxEvent.findUnique({ where: { id: retryEv.id } }),
      ]);
      expect(v99Row?.status).toBe('DEAD');
      expect(v99Row?.lastErrorCode).toBe('UNSUPPORTED_SCHEMA_VERSION');
      expect(retryRow1?.status).toBe('PENDING');
      expect(retryRow1?.attempts).toBe(1);
      expect(retryRow1?.availableAt.getTime()).toBeGreaterThan(simulatedNowMs);

      // Advance clock past availableAt -> attempt 2 hits maxAttempts=2 -> DEAD
      simulatedNowMs += 5_000;
      const pass2 = await retryTester.processBatch();
      expect(pass2.deadCount).toBe(1);
      const retryRow2 = await client.outboxEvent.findUnique({ where: { id: retryEv.id } });
      expect(retryRow2?.status).toBe('DEAD');
      expect(retryRow2?.attempts).toBe(2);
      expect(retryRow2?.deadAt).not.toBeNull();

      // Slow batch active lease renewal verification (prevents events from losing lease mid-batch)
      const slowA = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_CREATED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: profUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 1,
          idempotencyKey: `p07-slow-a-${testRunId}`,
          payload: {
            schemaVersion: 1,
            serviceRequestId: aggId1,
            serviceRequestEventId: evId1,
            serviceName: 'Slow A',
            municipality: 'Belas',
            zone: 'Talatona',
            preferredDate: null,
          },
        }),
      );
      const slowB = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_CREATED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: profUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 1,
          idempotencyKey: `p07-slow-b-${testRunId}`,
          payload: {
            schemaVersion: 1,
            serviceRequestId: aggId1,
            serviceRequestEventId: '44444444-4444-4444-8444-444444444444',
            serviceName: 'Slow B',
            municipality: 'Belas',
            zone: 'Talatona',
            preferredDate: null,
          },
        }),
      );

      let slowNowMs = Date.now();
      let secondItemLeaseExtended = false;
      const slowProcessor = new OutboxProcessor(outboxRepo, {
        workerId: `slow-w-${testRunId}`,
        leaseMs: 5_000,
        nowProvider: () => new Date(slowNowMs),
        beforePersistNotification: async () => {
          // Advance simulated clock on first item past leaseMs/2 so renewal triggers before second item
          if (!secondItemLeaseExtended) {
            slowNowMs += 3_000;
            secondItemLeaseExtended = true;
          }
          await Promise.resolve();
        },
      });
      const slowSummary = await slowProcessor.processBatch();
      expect(slowSummary.deliveredCount).toBe(2);
      expect(slowSummary.leasesRenewedCount).toBeGreaterThanOrEqual(1);
      const [slowARes, slowBRes] = await Promise.all([
        client.outboxEvent.findUnique({ where: { id: slowA.id } }),
        client.outboxEvent.findUnique({ where: { id: slowB.id } }),
      ]);
      expect(slowARes?.status).toBe('PROCESSED');
      expect(slowBRes?.status).toBe('PROCESSED');

      // Single individual event exceeding 60s lease: Worker B recovers expired lease while Worker A is mid-flight;
      // Worker A is fenced off (cannot finalize or duplicate side effects) and strictly 1 notification is persisted.
      const over60Ev = await client.$transaction((tx) =>
        enqueueOutboxEventInTx(tx, {
          eventType: 'SERVICE_REQUEST_CREATED',
          aggregateType: 'SERVICE_REQUEST',
          aggregateId: aggId1,
          recipientUserId: profUser.id,
          category: 'BOOKING_CRITICAL',
          schemaVersion: 1,
          idempotencyKey: `p07-over60s-${testRunId}`,
          payload: {
            schemaVersion: 1,
            serviceRequestId: aggId1,
            serviceRequestEventId: '55555555-5555-4555-8555-555555555555',
            serviceName: 'Excede 60s Lease',
            municipality: 'Belas',
            zone: 'Talatona',
            preferredDate: null,
          },
        }),
      );

      let over60ClockMs = Date.now();
      const takeoverResult: {
        summary: Awaited<ReturnType<OutboxProcessor['processBatch']>> | null;
      } = { summary: null };

      const workerAOver60 = new OutboxProcessor(outboxRepo, {
        workerId: `worker-a-over60-${testRunId}`,
        leaseMs: 60_000,
        nowProvider: () => new Date(over60ClockMs),
        beforePersistNotification: async () => {
          // Simulate single event processing exceeding 60s lease (65s elapsed)
          over60ClockMs += 65_000;
          const workerB = new OutboxProcessor(outboxRepo, {
            workerId: `worker-b-takeover-${testRunId}`,
            leaseMs: 60_000,
            nowProvider: () => new Date(over60ClockMs),
          });
          takeoverResult.summary = await workerB.processBatch();
        },
      });

      const workerASummary = await workerAOver60.processBatch();
      expect(takeoverResult.summary?.leasesRecoveredCount).toBe(1);
      expect(takeoverResult.summary?.deliveredCount).toBe(1);
      // Worker A lost lease ownership (>60s) and was fenced off from completing or recording failure
      expect(workerASummary.deliveredCount).toBe(0);
      expect(workerASummary.retriedCount).toBe(0);
      expect(workerASummary.deadCount).toBe(0);

      const [over60FinalEv, over60NotifCount] = await Promise.all([
        client.outboxEvent.findUnique({ where: { id: over60Ev.id } }),
        client.notification.count({ where: { sourceEventId: over60Ev.id } }),
      ]);
      expect(over60FinalEv?.status).toBe('PROCESSED');
      expect(over60FinalEv?.lockedBy).toBeNull();
      expect(over60NotifCount).toBe(1);
    }, 120_000);

    it('covers business flows: double moderation occurrences, dual expiration with Scenario G opt-out, admin cancellation to both parties, suspended moderation delivery, and Scenario H isolation', async () => {
      await clearTestOutboxBacklog();

      const { profUser, patUser, adminUser, patProfile, profProfile, svc, cat, spec } =
        await setupPhase07Actors('scenght');

      // 1) Two legitimate moderation transitions of same type produce 2 DISTINCT events & notifications
      await profileRepo.setProfessionalAdminDeactivationById(profProfile.id, true);
      await profileRepo.setProfessionalAdminDeactivationById(profProfile.id, false);
      await profileRepo.setProfessionalAdminDeactivationById(profProfile.id, true);
      await profileRepo.setProfessionalAdminDeactivationById(profProfile.id, false);

      const modDeactEvents = await client.outboxEvent.findMany({
        where: {
          aggregateId: profProfile.id,
          eventType: 'PROFESSIONAL_ACCOUNT_DEACTIVATED',
        },
      });
      expect(modDeactEvents).toHaveLength(2);
      expect(modDeactEvents[0]?.idempotencyKey).not.toBe(modDeactEvents[1]?.idempotencyKey);

      // 2) Scenario G + Dual Expiration: disable EXPIRATION_NOTICES for profUser, confirm patient receives BOOKING_CRITICAL while profUser's informative notification is skipped
      await notificationUseCasesNeon.updateMyNotificationPreferences({
        actorUserId: profUser.id,
        preferences: [{ category: 'EXPIRATION_NOTICES', enabled: false }],
      });
      // Confirm essential category cannot be disabled
      await expect(
        notificationUseCasesNeon.updateMyNotificationPreferences({
          actorUserId: profUser.id,
          preferences: [{ category: 'BOOKING_CRITICAL', enabled: false }],
        }),
      ).rejects.toThrow();

      const slotExp = getNextMondayUtc(11, 2);
      const pastNow = new Date(Date.now() - 48 * 3_600_000);
      const expiredDeadline = new Date(Date.now() - 60_000);
      const { request: expReq } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc.id,
        serviceName: svc.name,
        serviceDescription: null,
        servicePriceAmount: svc.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: slotExp,
        now: pastNow,
        expiresAt: expiredDeadline,
      });

      await serviceRequestRepo.expireOverdueRequestsAtomic({
        requestId: expReq.id,
        now: new Date(),
      });

      const expEvents = await client.outboxEvent.findMany({
        where: { aggregateId: expReq.id, eventType: 'SERVICE_REQUEST_EXPIRED' },
      });
      expect(expEvents).toHaveLength(2);

      // 3) Admin cancellation of an ACCEPTED request creates 2 independent OutboxEvents (patient + professional)
      const slotAdminCancel = getNextMondayUtc(14, 2);
      const nowActive = new Date();
      const { request: reqForAdminCancel } = await serviceRequestRepo.createServiceRequestAtomic({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profProfile.id,
        professionalUserId: profUser.id,
        serviceId: svc.id,
        serviceName: svc.name,
        serviceDescription: null,
        servicePriceAmount: svc.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: 60,
        categoryId: cat.id,
        specialtyId: spec.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        preferredDate: slotAdminCancel,
        now: nowActive,
        expiresAt: new Date(nowActive.getTime() + 86_400_000),
      });
      const acceptedForAdmin =
        await serviceRequestRepo.acceptServiceRequestAndReserveAppointmentAtomic({
          requestId: reqForAdminCancel.id,
          expectedVersion: reqForAdminCancel.version,
          professionalProfileId: profProfile.id,
          actorUserId: profUser.id,
          now: nowActive,
        });
      await serviceRequestRepo.transitionStatusAtomic({
        requestId: acceptedForAdmin.id,
        professionalProfileId: profProfile.id,
        expectedCurrentStatus: 'ACCEPTED',
        expectedVersion: acceptedForAdmin.version,
        newStatus: 'CANCELLED',
        eventType: 'CANCELLED',
        actorUserId: adminUser.id,
        actorType: 'ADMIN',
        cancelledByRole: 'ADMIN',
        reason: 'Cancelamento administrativo em teste PostgreSQL',
        now: new Date(),
      });

      const [
        persistedAdminCancelledReq,
        persistedAdminCancelledAppt,
        scheduledApptCountAfterAdminCancel,
        persistedAdminCancelDomainEvents,
        adminCancelEvents,
      ] = await Promise.all([
        client.serviceRequest.findUnique({ where: { id: acceptedForAdmin.id } }),
        client.appointment.findUnique({ where: { serviceRequestId: acceptedForAdmin.id } }),
        client.appointment.count({
          where: { serviceRequestId: acceptedForAdmin.id, status: 'SCHEDULED' },
        }),
        client.serviceRequestEvent.findMany({
          where: { serviceRequestId: acceptedForAdmin.id, eventType: 'CANCELLED' },
        }),
        client.outboxEvent.findMany({
          where: { aggregateId: acceptedForAdmin.id, eventType: 'SERVICE_REQUEST_CANCELLED' },
        }),
      ]);

      expect(persistedAdminCancelledReq?.status).toBe('CANCELLED');
      expect(persistedAdminCancelledReq?.cancelledByRole).toBe('ADMIN');
      expect(persistedAdminCancelledReq?.cancelledAt).not.toBeNull();

      expect(persistedAdminCancelledAppt?.status).toBe('CANCELLED');
      expect(persistedAdminCancelledAppt?.cancelledByRole).toBe('ADMIN');
      expect(persistedAdminCancelledAppt?.cancelledAt).not.toBeNull();
      expect(scheduledApptCountAfterAdminCancel).toBe(0);

      expect(persistedAdminCancelDomainEvents).toHaveLength(1);
      expect(persistedAdminCancelDomainEvents[0]?.previousStatus).toBe('ACCEPTED');
      expect(persistedAdminCancelDomainEvents[0]?.newStatus).toBe('CANCELLED');
      expect(persistedAdminCancelDomainEvents[0]?.actorType).toBe('ADMIN');

      expect(adminCancelEvents).toHaveLength(2);
      expect(adminCancelEvents.map((e) => e.recipientUserId).sort()).toEqual(
        [patUser.id, profUser.id].sort(),
      );

      const deliveryWorker = new OutboxWorkerRunner({
        processor: new OutboxProcessor(outboxRepo, {
          workerId: `flow-w-${testRunId}`,
          batchSize: 25,
        }),
      });
      await deliveryWorker.drainAvailableBatches(10);

      // 4) Suspend professional account -> worker MUST still persist ACCOUNT_MODERATION notification to suspended user!
      await profileRepo.setProfessionalUserStatusByProfileId(
        profProfile.id,
        profUser.id,
        'SUSPENDED',
      );
      await deliveryWorker.drainAvailableBatches(10);

      // Verify notifications delivered
      const [patNotifications, profNotifications] = await Promise.all([
        client.notification.findMany({ where: { recipientUserId: patUser.id } }),
        client.notification.findMany({ where: { recipientUserId: profUser.id } }),
      ]);

      // Patient and Professional BOTH received administrative cancellation notifications
      expect(patNotifications.some((n) => n.type === 'SERVICE_REQUEST_EXPIRED')).toBe(true);
      expect(patNotifications.some((n) => n.type === 'SERVICE_REQUEST_CANCELLED')).toBe(true);
      expect(profNotifications.some((n) => n.type === 'SERVICE_REQUEST_CANCELLED')).toBe(true);

      // Professional received suspended moderation notice EVEN THOUGH status === 'SUSPENDED', plus 2 DEACTIVATED notices
      expect(profNotifications.some((n) => n.type === 'PROFESSIONAL_ACCOUNT_SUSPENDED')).toBe(true);
      expect(
        profNotifications.filter((n) => n.type === 'PROFESSIONAL_ACCOUNT_DEACTIVATED'),
      ).toHaveLength(2);

      // Scenario G: Professional did NOT receive SERVICE_REQUEST_EXPIRED notification (EXPIRATION_NOTICES disabled)
      expect(profNotifications.some((n) => n.type === 'SERVICE_REQUEST_EXPIRED')).toBe(false);

      // Scenario H: Strict IDOR isolation via NotificationUseCases against NeonDB
      const patNotif = patNotifications[0];
      if (!patNotif) throw new Error('Expected patient notification');
      await expect(
        notificationUseCasesNeon.getMyNotificationById({
          actorUserId: adminUser.id,
          notificationId: patNotif.id,
        }),
      ).rejects.toThrow('Access denied');
      await expect(
        notificationUseCasesNeon.markMyNotificationAsRead({
          actorUserId: adminUser.id,
          notificationId: patNotif.id,
        }),
      ).rejects.toThrow('Access denied');

      // Metrics check (Observability)
      const metrics = await outboxRepo.getOutboxMetrics();
      expect(metrics.processedCount).toBeGreaterThan(0);
    }, 150_000);
  });

  // ---------------------------------------------------------------------------
  // GAP-P1-07: Classification <-> Service Coherence, Public Eligibility & Concurrency (NeonDB)
  // ---------------------------------------------------------------------------
  describe('GAP-P1-07: Profile Classification Change, Service Compatibility & Eligibility Coherence on NeonDB', () => {
    it('enforces atomic classification conflict guard, transactional rollback, historical snapshot preservation, and eligibility across Discovery & ServiceRequests on NeonDB', async () => {
      const catOld = await client.professionalCategory.create({
        data: {
          name: `CatGapOld_${testRunId}`,
          slug: `cat-gap-old-${testRunId}`,
          isActive: true,
        },
      });
      const catNew = await client.professionalCategory.create({
        data: {
          name: `CatGapNew_${testRunId}`,
          slug: `cat-gap-new-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(catOld.id, catNew.id);

      const specOldA = await client.professionalSpecialty.create({
        data: {
          categoryId: catOld.id,
          name: `SpecOldA_${testRunId}`,
          slug: `spec-old-a-${testRunId}`,
          isActive: true,
        },
      });
      const specOldB = await client.professionalSpecialty.create({
        data: {
          categoryId: catOld.id,
          name: `SpecOldB_${testRunId}`,
          slug: `spec-old-b-${testRunId}`,
          isActive: true,
        },
      });
      const specNew = await client.professionalSpecialty.create({
        data: {
          categoryId: catNew.id,
          name: `SpecNew_${testRunId}`,
          slug: `spec-new-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(specOldA.id, specOldB.id, specNew.id);

      // Patient for service requests
      const patUser = await repo.createUser({
        name: `Paciente GAP107 ${testRunId}`,
        email: `${testRunId}_pat_gap107@lobasy.test`,
        passwordHash: 'hash',
        role: 'PATIENT',
        patientProfile: { municipality: 'Belas', zone: 'Talatona' },
      });
      createdUserIds.push(patUser.id);
      const patProfile = await client.patientProfile.findUniqueOrThrow({
        where: { userId: patUser.id },
      });

      // Professional #1 (starts in catOld / specOldA, APPROVED, complete, no services/slots yet)
      const profUser = await repo.createUser({
        name: `Dr. Miguel Gap ${testRunId}`,
        email: `${testRunId}_prof_gap107@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: catOld.id,
          specialtyId: specOldA.id,
          municipality: 'Belas',
          zone: 'Talatona',
          yearsOfExperience: 7,
        },
      });
      createdUserIds.push(profUser.id);

      const profBase = await client.professionalProfile.update({
        where: { userId: profUser.id },
        data: { verificationStatus: 'APPROVED', isActive: true },
      });

      const noopAudit = {
        record: () => Promise.resolve(undefined),
      } as unknown as AuditService;
      const srUseCasesNeon = new ServiceRequestUseCases(
        serviceRequestRepo,
        profileRepo,
        offeringRepo,
        noopAudit,
        schedulingRepo,
      );

      // Helper for future Monday 10:00 Africa/Luanda (09:00 UTC)
      const baseMon = new Date(Date.now() + 14 * 86_400_000);
      const daysToMonday = (8 - baseMon.getUTCDay()) % 7;
      const monday1 = new Date(baseMon.getTime() + daysToMonday * 86_400_000);
      monday1.setUTCHours(9, 0, 0, 0);
      const monday2 = new Date(monday1.getTime() + 7 * 86_400_000);

      // 1. Approved + complete WITHOUT services or slots: NOT publicly eligible in ProfileRepo, Discovery, or ServiceRequestUseCases
      const loadedNoOffer = await profileRepo.findProfessionalProfileByUserId(profUser.id);
      expect(loadedNoOffer).not.toBeNull();
      if (loadedNoOffer) {
        expect(isProfessionalPubliclyEligible(loadedNoOffer)).toBe(false);
      }
      const discoveryEmpty = await discoveryRepo.searchPublicProfessionals({
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryEmpty.total).toBe(0);

      // 2. Add active service (catOld, specOldA), still no slots -> STILL ineligible
      const svcOld = await offeringRepo.createService({
        professionalProfileId: profBase.id,
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        name: `Servico Antigo ${testRunId}`,
        normalizedName: `servico antigo ${testRunId}`.toLowerCase(),
        priceAmount: 15_000,
        durationMinutes: 60,
        isActive: true,
      });
      const loadedNoSlots = await profileRepo.findProfessionalProfileByUserId(profUser.id);
      if (loadedNoSlots) {
        expect(isProfessionalPubliclyEligible(loadedNoSlots)).toBe(false);
      }
      const discoveryNoSlots = await discoveryRepo.searchPublicProfessionals({
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryNoSlots.total).toBe(0);

      await expect(
        srUseCasesNeon.createServiceRequest({
          actorUserId: patUser.id,
          actorRole: 'PATIENT',
          professionalProfileId: profBase.id,
          serviceId: svcOld.id,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: monday1,
        }),
      ).rejects.toThrow(ConflictError);

      // 3. Add active availability slot -> now publicly eligible in ProfileRepo, Discovery, and ServiceRequestUseCases
      await offeringRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profBase.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '18:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 1080,
        timezone: 'Africa/Luanda',
        isActive: true,
      });

      const loadedEligible = await profileRepo.findProfessionalProfileByUserId(profUser.id);
      expect(loadedEligible).not.toBeNull();
      if (loadedEligible) {
        expect(isProfessionalPubliclyEligible(loadedEligible)).toBe(true);
      }
      const discoveryFound = await discoveryRepo.searchPublicProfessionals({
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryFound.total).toBe(1);

      // Create historical ServiceRequest referencing svcOld and verify immutable snapshot
      const createdHistReq = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profBase.id,
        serviceId: svcOld.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: monday1,
      });
      expect(createdHistReq.serviceRequest.serviceSnapshot.priceAmount).toBe(15_000);
      expect(createdHistReq.serviceRequest.serviceSnapshot.categoryId).toBe(catOld.id);
      expect(createdHistReq.serviceRequest.serviceSnapshot.specialtyId).toBe(specOldA.id);

      // 4. Attempting to change specialty while svcOld is active MUST abort with 409 ConflictError
      await expect(
        profileRepo.updateProfessionalProfileByUserId(profUser.id, {
          categoryId: catOld.id,
          specialtyId: specOldB.id,
        }),
      ).rejects.toThrow(ConflictError);

      // Metadata-only update (e.g. municipality) with active svcOld MUST succeed
      const afterMeta = await profileRepo.updateProfessionalProfileByUserId(profUser.id, {
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        yearsOfExperience: 9,
      });
      expect(afterMeta.yearsOfExperience).toBe(9);
      expect(isProfessionalPubliclyEligible(afterMeta)).toBe(true);

      // 5. Deactivate svcOld -> all services now inactive -> professional disappears from Discovery
      await offeringRepo.updateService(svcOld.id, { isActive: false });
      const discoveryAllInactive = await discoveryRepo.searchPublicProfessionals({
        categoryId: catOld.id,
        specialtyId: specOldA.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryAllInactive.total).toBe(0);

      // 6. Test rollback atomicity when a classification update fails inside Serializable tx
      await expect(
        profileRepo.updateProfessionalProfileByUserId(
          profUser.id,
          { categoryId: catNew.id, specialtyId: specNew.id },
          {
            beforeCommitInTx: () => {
              throw new Error('Injected rollback fault during classification switch');
            },
          },
        ),
      ).rejects.toThrow('Injected rollback fault during classification switch');

      const afterRollback = await client.professionalProfile.findUniqueOrThrow({
        where: { userId: profUser.id },
      });
      expect(afterRollback.categoryId).toBe(catOld.id);
      expect(afterRollback.specialtyId).toBe(specOldA.id);

      // 7. Concurrent race in NeonDB: changing classification (to catNew/specNew) vs creating service in old (catOld/specOldA)
      const [switchOutcome, createOutcome] = await Promise.allSettled([
        profileRepo.updateProfessionalProfileByUserId(profUser.id, {
          categoryId: catNew.id,
          specialtyId: specNew.id,
        }),
        offeringRepo.createService({
          professionalProfileId: profBase.id,
          categoryId: catOld.id,
          specialtyId: specOldA.id,
          name: `Servico Corrida ${testRunId}`,
          normalizedName: `servico corrida ${testRunId}`.toLowerCase(),
          priceAmount: 11_000,
          durationMinutes: 30,
          isActive: true,
        }),
      ]);

      // Either the switch won (blocking old-class createService) or createService won (blocking switch) — NEVER both succeed!
      const fulfilledCount = [switchOutcome, createOutcome].filter(
        (r) => r.status === 'fulfilled',
      ).length;
      expect(fulfilledCount).toBe(1);

      const postRaceProfile = await client.professionalProfile.findUniqueOrThrow({
        where: { userId: profUser.id },
      });
      const postRaceActiveServices = await client.professionalService.findMany({
        where: { professionalProfileId: profBase.id, isActive: true },
      });
      for (const s of postRaceActiveServices) {
        expect(s.categoryId).toBe(postRaceProfile.categoryId);
        expect(s.specialtyId).toBe(postRaceProfile.specialtyId);
      }

      // Cleanup any winning race service so we proceed deterministically to final classification state (catNew/specNew)
      for (const s of postRaceActiveServices) {
        await offeringRepo.updateService(s.id, { isActive: false });
      }
      if (postRaceProfile.categoryId !== catNew.id || postRaceProfile.specialtyId !== specNew.id) {
        await profileRepo.updateProfessionalProfileByUserId(profUser.id, {
          categoryId: catNew.id,
          specialtyId: specNew.id,
        });
      }

      // 8. Under catNew/specNew, historical svcOld and historical ServiceRequest snapshot remain intact, and reactivating svcOld fails
      const persistedHistSvc = await client.professionalService.findUniqueOrThrow({
        where: { id: svcOld.id },
      });
      expect(persistedHistSvc.isActive).toBe(false);
      expect(persistedHistSvc.categoryId).toBe(catOld.id);

      const persistedHistReq = await client.serviceRequest.findUniqueOrThrow({
        where: { id: createdHistReq.serviceRequest.id },
      });
      expect(persistedHistReq.servicePriceAmount).toBe(15_000);
      expect(persistedHistReq.categoryId).toBe(catOld.id);
      expect(persistedHistReq.specialtyId).toBe(specOldA.id);
      expect(persistedHistReq.patientProfileId).toBe(patProfile.id);

      await expect(offeringRepo.updateService(svcOld.id, { isActive: true })).rejects.toThrow(
        ConflictError,
      );

      // 9. Create active compatible service under catNew/specNew -> eligible in Discovery under catNew, and requesting old svcOld is rejected
      const svcNew = await offeringRepo.createService({
        professionalProfileId: profBase.id,
        categoryId: catNew.id,
        specialtyId: specNew.id,
        name: `Servico Novo ${testRunId}`,
        normalizedName: `servico novo ${testRunId}`.toLowerCase(),
        priceAmount: 20_000,
        durationMinutes: 60,
        isActive: true,
      });

      await expect(
        srUseCasesNeon.createServiceRequest({
          actorUserId: patUser.id,
          actorRole: 'PATIENT',
          professionalProfileId: profBase.id,
          serviceId: svcOld.id,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: monday2,
        }),
      ).rejects.toThrow(ConflictError);

      const discoveryNew = await discoveryRepo.searchPublicProfessionals({
        categoryId: catNew.id,
        specialtyId: specNew.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryNew.total).toBe(1);

      const validNewReq = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profBase.id,
        serviceId: svcNew.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: monday2,
      });
      expect(validNewReq.serviceRequest.serviceSnapshot.priceAmount).toBe(20_000);
      expect(validNewReq.serviceRequest.serviceSnapshot.specialtyId).toBe(specNew.id);

      // 10. Deactivating category catNew immediately removes professional from Discovery
      await client.professionalCategory.update({
        where: { id: catNew.id },
        data: { isActive: false },
      });
      const discoveryInactiveCat = await discoveryRepo.searchPublicProfessionals({
        categoryId: catNew.id,
        specialtyId: specNew.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(discoveryInactiveCat.total).toBe(0);
    }, 90_000);
  });

  // ---------------------------------------------------------------------------
  // GAP-P1-07 Final Fix: Legacy Incompatible Services in Discovery, Profile & Requests (NeonDB)
  // ---------------------------------------------------------------------------
  describe('GAP-P1-07 Final Fix Real PostgreSQL — Discovery Eligibility Integrity & Legacy Mismatched Services', () => {
    it('enforces correlated SQL compatibility in Discovery, exact pagination, GET /professionals/:id parity, ServiceRequest rejection, and historical snapshot preservation', async () => {
      const catOld = await client.professionalCategory.create({
        data: {
          name: `CatLegacyOld_${testRunId}`,
          slug: `cat-legacy-old-${testRunId}`,
          isActive: true,
        },
      });
      const catCur = await client.professionalCategory.create({
        data: {
          name: `CatLegacyCur_${testRunId}`,
          slug: `cat-legacy-cur-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(catOld.id, catCur.id);

      const specOld = await client.professionalSpecialty.create({
        data: {
          categoryId: catOld.id,
          name: `SpecLegacyOld_${testRunId}`,
          slug: `spec-legacy-old-${testRunId}`,
          isActive: true,
        },
      });
      const specCur = await client.professionalSpecialty.create({
        data: {
          categoryId: catCur.id,
          name: `SpecLegacyCur_${testRunId}`,
          slug: `spec-legacy-cur-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(specOld.id, specCur.id);

      const patUser = await repo.createUser({
        name: `Paciente Legacy ${testRunId}`,
        email: `${testRunId}_pat_legacy@lobasy.test`,
        passwordHash: 'hash',
        role: 'PATIENT',
        patientProfile: { municipality: 'Belas', zone: 'Talatona' },
      });
      createdUserIds.push(patUser.id);
      const patProfile = await client.patientProfile.findUniqueOrThrow({
        where: { userId: patUser.id },
      });

      const noopAudit = {
        record: () => Promise.resolve(undefined),
      } as unknown as AuditService;
      const srUseCasesNeon = new ServiceRequestUseCases(
        serviceRequestRepo,
        profileRepo,
        offeringRepo,
        noopAudit,
        schedulingRepo,
      );
      const offeringUseCasesNeon = new OfferingUseCases(offeringRepo, profileRepo, noopAudit);

      const sharedSearchTag = `GAPFinal_${testRunId}`;
      const baseMon = new Date(Date.now() + 21 * 86_400_000);
      const daysToMonday = (8 - baseMon.getUTCDay()) % 7;
      const monday1 = new Date(baseMon.getTime() + daysToMonday * 86_400_000);
      monday1.setUTCHours(9, 0, 0, 0);
      const monday2 = new Date(monday1.getTime() + 7 * 86_400_000);

      const createApprovedProfWithSlot = async (label: string, catId: string, specId: string) => {
        const user = await repo.createUser({
          name: `${label} ${sharedSearchTag}`,
          email: `${testRunId}_${label.replace(/[^a-z0-9]/gi, '_').toLowerCase()}@lobasy.test`,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: catId,
            specialtyId: specId,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 6,
          },
        });
        createdUserIds.push(user.id);
        const profile = await client.professionalProfile.update({
          where: { userId: user.id },
          data: { verificationStatus: 'APPROVED', isActive: true },
        });
        await offeringRepo.createAvailabilitySlotAtomic({
          professionalProfileId: profile.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '18:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 1080,
          timezone: 'Africa/Luanda',
          isActive: true,
        });
        return { user, profile };
      };

      // 1) Prof A: ONLY compatible active service under (catCur, specCur)
      const profA = await createApprovedProfWithSlot('01_Compativel', catCur.id, specCur.id);
      const svcACompat = await client.professionalService.create({
        data: {
          professionalProfileId: profA.profile.id,
          categoryId: catCur.id,
          specialtyId: specCur.id,
          name: `Atendimento Atual A ${testRunId}`,
          normalizedName: `atendimento atual a ${testRunId}`.toLowerCase(),
          priceAmount: 12_000,
          currency: 'AOA',
          durationMinutes: 45,
          isActive: true,
        },
      });

      // 2) Prof B: compatible service (catCur, specCur) + legacy active INCOMPATIBLE service (catOld, specOld)
      const profB = await createApprovedProfWithSlot('02_Misto', catCur.id, specCur.id);
      const svcBCompat = await client.professionalService.create({
        data: {
          professionalProfileId: profB.profile.id,
          categoryId: catCur.id,
          specialtyId: specCur.id,
          name: `Consulta Compativel B ${testRunId}`,
          normalizedName: `consulta compativel b ${testRunId}`.toLowerCase(),
          priceAmount: 18_000,
          currency: 'AOA',
          durationMinutes: 60,
          isActive: true,
        },
      });
      const svcBLegacyIncompat = await client.professionalService.create({
        data: {
          professionalProfileId: profB.profile.id,
          categoryId: catOld.id,
          specialtyId: specOld.id,
          name: `Procedimento Legado B ${testRunId}`,
          normalizedName: `procedimento legado b ${testRunId}`.toLowerCase(),
          priceAmount: 9_000,
          currency: 'AOA',
          durationMinutes: 30,
          isActive: true,
        },
      });

      // 3) Prof C: created historical request while in (catOld, specOld), then pre-fix legacy classification update to (catCur, specCur) left svcCIncompat active
      const profC = await createApprovedProfWithSlot('03_SoIncompativel', catOld.id, specOld.id);
      const svcCIncompatOnly = await client.professionalService.create({
        data: {
          professionalProfileId: profC.profile.id,
          categoryId: catOld.id,
          specialtyId: specOld.id,
          name: `Servico Legado Exclusivo C ${testRunId}`,
          normalizedName: `servico legado exclusivo c ${testRunId}`.toLowerCase(),
          priceAmount: 14_000,
          currency: 'AOA',
          durationMinutes: 45,
          isActive: true,
        },
      });
      const historicalRequest = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profC.profile.id,
        serviceId: svcCIncompatOnly.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: monday1,
      });
      // Simulate historical pre-GAP-P1-07 classification update that left svcCIncompatOnly active
      await client.professionalProfile.update({
        where: { id: profC.profile.id },
        data: { categoryId: catCur.id, specialtyId: specCur.id },
      });

      // 4) Prof D: incompatible legacy service deactivated, no compatible service created
      const profD = await createApprovedProfWithSlot('04_Desativado', catCur.id, specCur.id);
      await client.professionalService.create({
        data: {
          professionalProfileId: profD.profile.id,
          categoryId: catOld.id,
          specialtyId: specOld.id,
          name: `Servico Legado Desativado D ${testRunId}`,
          normalizedName: `servico legado desativado d ${testRunId}`.toLowerCase(),
          priceAmount: 11_000,
          currency: 'AOA',
          durationMinutes: 30,
          isActive: false,
        },
      });

      // Assertions 1, 2, 4, 5: Discovery SQL eligibility, exclusion of Prof C/D, exact total & pagination
      const page1 = await discoveryRepo.searchPublicProfessionals({
        q: sharedSearchTag,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 1,
      });
      expect(page1.total).toBe(2);
      expect(page1.items.map((p) => p.id)).toEqual([profA.profile.id]);
      expect(page1.items[0]?.services?.map((s) => s.id)).toEqual([svcACompat.id]);

      const page2 = await discoveryRepo.searchPublicProfessionals({
        q: sharedSearchTag,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 2,
        limit: 1,
      });
      expect(page2.total).toBe(2);
      expect(page2.items.map((p) => p.id)).toEqual([profB.profile.id]);
      // Assertion 3: Mixed professional ONLY exposes compatible service, never legacy incompatible service
      expect(page2.items[0]?.services?.map((s) => s.id)).toEqual([svcBCompat.id]);

      const page3PastEnd = await discoveryRepo.searchPublicProfessionals({
        q: sharedSearchTag,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 3,
        limit: 1,
      });
      expect(page3PastEnd.total).toBe(2);
      expect(page3PastEnd.items).toHaveLength(0);

      // Filtering by incompatible serviceId or text NEVER returns Prof B or Prof C
      const byIncompatIdC = await discoveryRepo.searchPublicProfessionals({
        serviceId: svcCIncompatOnly.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(byIncompatIdC.total).toBe(0);

      const byIncompatIdB = await discoveryRepo.searchPublicProfessionals({
        serviceId: svcBLegacyIncompat.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(byIncompatIdB.total).toBe(0);

      const byIncompatTextB = await discoveryRepo.searchPublicProfessionals({
        service: `procedimento legado b ${testRunId}`.toLowerCase(),
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(byIncompatTextB.total).toBe(0);

      // Filtering by compatible serviceId finds Prof B with exact total=1
      const byCompatIdB = await discoveryRepo.searchPublicProfessionals({
        serviceId: svcBCompat.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(byCompatIdB.total).toBe(1);
      expect(byCompatIdB.items[0]?.id).toBe(profB.profile.id);

      // Filtering under old category (catOld) NEVER returns Prof C or Prof B
      const byOldCat = await discoveryRepo.searchPublicProfessionals({
        q: sharedSearchTag,
        categoryId: catOld.id,
        sortBy: 'name',
        sortOrder: 'asc',
        page: 1,
        limit: 10,
      });
      expect(byOldCat.total).toBe(0);

      // Deactivating Prof C's only incompatible service leaves Prof C ineligible too
      await offeringRepo.updateService(svcCIncompatOnly.id, { isActive: false });
      const profCAfterDeact = await profileRepo.findProfessionalProfileByIdOrUserId(
        profC.profile.id,
      );
      expect(profCAfterDeact).not.toBeNull();
      if (profCAfterDeact) {
        expect(isProfessionalPubliclyEligible(profCAfterDeact)).toBe(false);
      }

      // Assertion 6: Consistency between Discovery and GET /professionals/:id (+ public offerings)
      const [loadedB, loadedC, loadedD] = await Promise.all([
        profileRepo.findProfessionalProfileByIdOrUserId(profB.profile.id),
        profileRepo.findProfessionalProfileByIdOrUserId(profC.profile.id),
        profileRepo.findProfessionalProfileByIdOrUserId(profD.profile.id),
      ]);
      expect(loadedB && isProfessionalPubliclyEligible(loadedB)).toBe(true);
      if (loadedB) {
        expect(toProfessionalProfilePublicView(loadedB).services.map((s) => s.id)).toEqual([
          svcBCompat.id,
        ]);
      }
      expect(loadedC && isProfessionalPubliclyEligible(loadedC)).toBe(false);
      expect(loadedD && isProfessionalPubliclyEligible(loadedD)).toBe(false);

      const publicServicesB = await offeringUseCasesNeon.getPublicProfessionalServices(
        profB.profile.id,
      );
      expect(publicServicesB.map((s) => s.id)).toEqual([svcBCompat.id]);
      const publicOfferingB = await offeringUseCasesNeon.getPublicProfessionalOffering(
        profB.profile.id,
      );
      expect(publicOfferingB.services.map((s) => s.id)).toEqual([svcBCompat.id]);
      expect(publicOfferingB.professional.services.map((s) => s.id)).toEqual([svcBCompat.id]);

      await expect(
        offeringUseCasesNeon.getPublicProfessionalServices(profC.profile.id),
      ).rejects.toThrow(NotFoundError);

      // Assertion 7: ServiceRequest creation rejects incompatible legacy active service (even on eligible Prof B!)
      await expect(
        srUseCasesNeon.createServiceRequest({
          actorUserId: patUser.id,
          actorRole: 'PATIENT',
          professionalProfileId: profB.profile.id,
          serviceId: svcBLegacyIncompat.id,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: monday2,
        }),
      ).rejects.toThrow(ConflictError);

      await expect(
        srUseCasesNeon.createServiceRequest({
          actorUserId: patUser.id,
          actorRole: 'PATIENT',
          professionalProfileId: profC.profile.id,
          serviceId: svcCIncompatOnly.id,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: monday2,
        }),
      ).rejects.toThrow(ConflictError);

      // Compatible service request succeeds
      const compatReq = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profB.profile.id,
        serviceId: svcBCompat.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: monday2,
      });
      expect(compatReq.serviceRequest.serviceSnapshot.serviceId).toBe(svcBCompat.id);

      // Assertion 8: Historical ServiceRequest & immutable snapshot on Prof C's old classification stay intact
      const persistedHistorical = await client.serviceRequest.findUniqueOrThrow({
        where: { id: historicalRequest.serviceRequest.id },
      });
      expect(persistedHistorical.patientProfileId).toBe(patProfile.id);
      expect(persistedHistorical.serviceId).toBe(svcCIncompatOnly.id);
      expect(persistedHistorical.categoryId).toBe(catOld.id);
      expect(persistedHistorical.specialtyId).toBe(specOld.id);
      expect(persistedHistorical.servicePriceAmount).toBe(14_000);
      expect(persistedHistorical.serviceDurationMinutes).toBe(45);
      expect(persistedHistorical.serviceName).toBe(`Servico Legado Exclusivo C ${testRunId}`);
    }, 90_000);
  });

  // -------------------------------------------------------------------------
  // GAP-P1-02 Real PostgreSQL — Available Slots Calculation, Occupancy & Edge Cases
  // -------------------------------------------------------------------------
  describe('GAP-P1-02 Real PostgreSQL — Available Slots Calculation, Occupancy & Edge Cases', () => {
    it('computes real free slots on NeonDB across contiguous slots and respects booking/block occupancy states', async () => {
      const catMain = await client.professionalCategory.create({
        data: {
          name: `CatAvail1_${testRunId}`,
          slug: `cat-avail-1-${testRunId}`,
          isActive: true,
        },
      });
      createdCategoryIds.push(catMain.id);

      const specMain = await client.professionalSpecialty.create({
        data: {
          categoryId: catMain.id,
          name: `SpecAvail1_${testRunId}`,
          slug: `spec-avail-1-${testRunId}`,
          isActive: true,
        },
      });
      createdSpecialtyIds.push(specMain.id);

      const [patUser, profUser] = await Promise.all([
        repo.createUser({
          name: `Pat Avail1 ${testRunId}`,
          email: `${testRunId}_pat_avail1@lobasy.test`,
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Belas', zone: 'Talatona' },
        }),
        repo.createUser({
          name: `Prof Avail1 Main ${testRunId}`,
          email: `${testRunId}_prof_avail1_main@lobasy.test`,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: catMain.id,
            specialtyId: specMain.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 5,
          },
        }),
      ]);
      createdUserIds.push(patUser.id, profUser.id);

      const profMain = await client.professionalProfile.update({
        where: { userId: profUser.id },
        data: { verificationStatus: 'APPROVED', isActive: true },
      });
      const patProfile = await client.patientProfile.findUniqueOrThrow({
        where: { userId: patUser.id },
      });

      const localOfferingRepo = new OfferingRepository(client);
      const localProfileRepo = new ProfileRepository(client);
      const localSchedulingRepo = new SchedulingRepository(client);
      const localSrRepo = new ServiceRequestRepository(client);
      const noopAudit = {
        record: () => Promise.resolve(undefined),
      } as unknown as AuditService;

      const srUseCasesNeon = new ServiceRequestUseCases(
        localSrRepo,
        localProfileRepo,
        localOfferingRepo,
        noopAudit,
        localSchedulingRepo,
      );
      const schedulingUseCasesNeon = new SchedulingUseCases(
        localSchedulingRepo,
        localProfileRepo,
        noopAudit,
        localOfferingRepo,
      );

      // Two contiguous Monday slots: 08:00-12:00 and 12:00-16:00 Africa/Luanda
      await localOfferingRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profMain.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
        timezone: 'Africa/Luanda',
        isActive: true,
      });
      await localOfferingRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profMain.id,
        dayOfWeek: 'MONDAY',
        startTime: '12:00',
        endTime: '16:00',
        startMinuteOfDay: 720,
        endMinuteOfDay: 960,
        timezone: 'Africa/Luanda',
        isActive: true,
      });

      const svcValid = await client.professionalService.create({
        data: {
          professionalProfileId: profMain.id,
          categoryId: catMain.id,
          specialtyId: specMain.id,
          name: `Consulta Avail1 60m ${testRunId}`,
          normalizedName: `consulta avail1 60m ${testRunId}`.toLowerCase(),
          priceAmount: 15_000,
          currency: 'AOA',
          durationMinutes: 60,
          isActive: true,
        },
      });

      const base = new Date(Date.now() + 35 * 86_400_000);
      const offsetToMon = (8 - base.getUTCDay()) % 7;
      const mon1Luanda08 = new Date(base.getTime() + offsetToMon * 86_400_000);
      mon1Luanda08.setUTCHours(7, 0, 0, 0); // 08:00 Africa/Luanda == 07:00 UTC
      const luandaAt = (monStartUtc07: Date, addMinutes: number) =>
        new Date(monStartUtc07.getTime() + addMinutes * 60_000);

      // 1 & 11. Free calculation before blockers + two contiguous weekly slots never merged
      const initialAvail = await schedulingUseCasesNeon.getProfessionalAvailableSlots({
        professionalIdOrUserId: profMain.id,
        serviceId: svcValid.id,
        from: mon1Luanda08,
        to: luandaAt(mon1Luanda08, 480),
      });
      expect(initialAvail.slots).toHaveLength(26);
      const initialTimes = initialAvail.slots.map((s) => s.localStartTime);
      expect(initialTimes).toContain('11:00');
      expect(initialTimes).not.toContain('11:15');
      expect(initialTimes).not.toContain('11:30');
      expect(initialTimes).not.toContain('11:45');
      expect(initialTimes).toContain('12:00');

      // 1b & 2. Returned slot succeeds in createServiceRequest + accept -> SCHEDULED at 08:00-09:00 Luanda
      const slot0 = initialAvail.slots[0];
      expect(slot0).toBeDefined();
      if (!slot0) throw new Error('Expected slot0');
      const createdAt08 = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profMain.id,
        serviceId: svcValid.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: new Date(slot0.startAt),
      });
      await srUseCasesNeon.acceptServiceRequest({
        serviceRequestId: createdAt08.serviceRequest.id,
        actorUserId: profUser.id,
        actorRole: 'PROFESSIONAL',
      });

      // 3 (IN_PROGRESS 09:30-10:30), 4 (COMPLETED 12:00-13:00), 5 (CANCELLED 13:45-14:45), 10 (PENDING 15:00)
      const nowSnap = new Date();
      const buildHistoricalReqData = (
        preferredDate: Date,
        durationMinutes: number,
        status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED',
      ) => ({
        patientProfileId: patProfile.id,
        patientUserId: patUser.id,
        professionalProfileId: profMain.id,
        professionalUserId: profUser.id,
        serviceId: svcValid.id,
        serviceName: svcValid.name,
        servicePriceAmount: svcValid.priceAmount,
        serviceCurrency: 'AOA',
        serviceDurationMinutes: durationMinutes,
        categoryId: catMain.id,
        specialtyId: specMain.id,
        municipality: 'Belas',
        zone: 'Talatona',
        normalizedZoneKey: 'belas::talatona',
        status,
        preferredDate,
        expiresAt: new Date(nowSnap.getTime() + 86_400_000),
        acceptedAt: nowSnap,
        completedAt: status === 'COMPLETED' ? nowSnap : null,
        cancelledAt: status === 'CANCELLED' ? nowSnap : null,
      });

      const [histInProgReq, histCompReq, histCancReq] = await Promise.all([
        client.serviceRequest.create({
          data: buildHistoricalReqData(luandaAt(mon1Luanda08, 90), 60, 'IN_PROGRESS'),
        }),
        client.serviceRequest.create({
          data: buildHistoricalReqData(luandaAt(mon1Luanda08, 240), 60, 'COMPLETED'),
        }),
        client.serviceRequest.create({
          data: buildHistoricalReqData(luandaAt(mon1Luanda08, 345), 60, 'CANCELLED'),
        }),
        srUseCasesNeon.createServiceRequest({
          actorUserId: patUser.id,
          actorRole: 'PATIENT',
          professionalProfileId: profMain.id,
          serviceId: svcValid.id,
          municipality: 'Belas',
          zone: 'Talatona',
          preferredDate: luandaAt(mon1Luanda08, 420), // 15:00 Luanda PENDING
        }),
      ]);

      await client.appointment.createMany({
        data: [
          {
            serviceRequestId: histInProgReq.id,
            patientProfileId: patProfile.id,
            patientUserId: patUser.id,
            professionalProfileId: profMain.id,
            professionalUserId: profUser.id,
            startAt: luandaAt(mon1Luanda08, 90),
            endAt: luandaAt(mon1Luanda08, 150),
            timezone: 'Africa/Luanda',
            status: 'IN_PROGRESS',
            startedAt: nowSnap,
          },
          {
            serviceRequestId: histCompReq.id,
            patientProfileId: patProfile.id,
            patientUserId: patUser.id,
            professionalProfileId: profMain.id,
            professionalUserId: profUser.id,
            startAt: luandaAt(mon1Luanda08, 240),
            endAt: luandaAt(mon1Luanda08, 300),
            timezone: 'Africa/Luanda',
            status: 'COMPLETED',
            startedAt: nowSnap,
            completedAt: nowSnap,
          },
          {
            serviceRequestId: histCancReq.id,
            patientProfileId: patProfile.id,
            patientUserId: patUser.id,
            professionalProfileId: profMain.id,
            professionalUserId: profUser.id,
            startAt: luandaAt(mon1Luanda08, 345),
            endAt: luandaAt(mon1Luanda08, 405),
            timezone: 'Africa/Luanda',
            status: 'CANCELLED',
            cancelledAt: nowSnap,
            cancelledByRole: 'PROFESSIONAL',
          },
        ],
      });

      // 6. Active calendar block at 13:00-13:30 Luanda
      // 7. Deactivated calendar block at 14:00-14:30 Luanda does NOT block
      const [, deactivatedBlock] = await Promise.all([
        localSchedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profMain.id,
          professionalUserId: profUser.id,
          startAt: luandaAt(mon1Luanda08, 300),
          endAt: luandaAt(mon1Luanda08, 330),
          type: 'UNAVAILABLE',
          reason: 'Pausa medica NeonDB',
          now: new Date(),
        }),
        localSchedulingRepo.createCalendarBlockAtomic({
          professionalProfileId: profMain.id,
          professionalUserId: profUser.id,
          startAt: luandaAt(mon1Luanda08, 360),
          endAt: luandaAt(mon1Luanda08, 390),
          type: 'MANUAL_BLOCK',
          reason: 'Bloqueio desativado NeonDB',
          now: new Date(),
        }),
      ]);
      await localSchedulingRepo.deactivateCalendarBlockAtomic({
        blockId: deactivatedBlock.id,
        professionalProfileId: profMain.id,
        now: new Date(),
      });

      const afterOccupancy = await schedulingUseCasesNeon.getProfessionalAvailableSlots({
        professionalIdOrUserId: profUser.id, // Also resolve via User.id
        serviceId: svcValid.id,
        from: mon1Luanda08,
        to: luandaAt(mon1Luanda08, 480),
      });
      const times = afterOccupancy.slots.map((s) => s.localStartTime);
      expect(times).not.toContain('08:00');
      expect(times).not.toContain('09:00');
      expect(times).not.toContain('09:30');
      expect(times).toContain('10:30');
      expect(times).toContain('11:00');
      expect(times).toContain('12:00');
      expect(times).not.toContain('12:30');
      expect(times).not.toContain('13:00');
      expect(times).toContain('13:30');
      expect(times).toContain('13:45');
      expect(times).toContain('14:00');
      expect(times).toContain('15:00');

      // 13. Eligible professional on Tuesday (day with no weekly slots) -> empty slots []
      const tueResult = await schedulingUseCasesNeon.getProfessionalAvailableSlots({
        professionalIdOrUserId: profMain.id,
        serviceId: svcValid.id,
        from: luandaAt(mon1Luanda08, 24 * 60),
        to: luandaAt(mon1Luanda08, 24 * 60 + 240),
      });
      expect(tueResult.slots).toEqual([]);
    }, 120_000);

    it('handles multi-day blocks, post-to appointments, eligibility without slots, and service conflicts on NeonDB', async () => {
      const [catMain, catOther] = await Promise.all([
        client.professionalCategory.create({
          data: {
            name: `CatAvail2_${testRunId}`,
            slug: `cat-avail-2-${testRunId}`,
            isActive: true,
          },
        }),
        client.professionalCategory.create({
          data: {
            name: `CatAvail2Other_${testRunId}`,
            slug: `cat-avail-2-other-${testRunId}`,
            isActive: true,
          },
        }),
      ]);
      createdCategoryIds.push(catMain.id, catOther.id);

      const [specMain, specOther] = await Promise.all([
        client.professionalSpecialty.create({
          data: {
            categoryId: catMain.id,
            name: `SpecAvail2_${testRunId}`,
            slug: `spec-avail-2-${testRunId}`,
            isActive: true,
          },
        }),
        client.professionalSpecialty.create({
          data: {
            categoryId: catOther.id,
            name: `SpecAvail2Other_${testRunId}`,
            slug: `spec-avail-2-other-${testRunId}`,
            isActive: true,
          },
        }),
      ]);
      createdSpecialtyIds.push(specMain.id, specOther.id);

      const [patUser, profUser, profNoSlotsUser] = await Promise.all([
        repo.createUser({
          name: `Pat Avail2 ${testRunId}`,
          email: `${testRunId}_pat_avail2@lobasy.test`,
          passwordHash: 'hash',
          role: 'PATIENT',
          patientProfile: { municipality: 'Belas', zone: 'Talatona' },
        }),
        repo.createUser({
          name: `Prof Avail2 Main ${testRunId}`,
          email: `${testRunId}_prof_avail2_main@lobasy.test`,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: catMain.id,
            specialtyId: specMain.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 5,
          },
        }),
        repo.createUser({
          name: `Prof Avail2 NoSlots ${testRunId}`,
          email: `${testRunId}_prof_avail2_noslots@lobasy.test`,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            categoryId: catMain.id,
            specialtyId: specMain.id,
            municipality: 'Belas',
            zone: 'Talatona',
            yearsOfExperience: 4,
          },
        }),
      ]);
      createdUserIds.push(patUser.id, profUser.id, profNoSlotsUser.id);

      const [profMain, profNoSlots] = await Promise.all([
        client.professionalProfile.update({
          where: { userId: profUser.id },
          data: { verificationStatus: 'APPROVED', isActive: true },
        }),
        client.professionalProfile.update({
          where: { userId: profNoSlotsUser.id },
          data: { verificationStatus: 'APPROVED', isActive: true },
        }),
      ]);

      const localOfferingRepo = new OfferingRepository(client);
      const localProfileRepo = new ProfileRepository(client);
      const localSchedulingRepo = new SchedulingRepository(client);
      const localSrRepo = new ServiceRequestRepository(client);
      const noopAudit = {
        record: () => Promise.resolve(undefined),
      } as unknown as AuditService;

      const srUseCasesNeon = new ServiceRequestUseCases(
        localSrRepo,
        localProfileRepo,
        localOfferingRepo,
        noopAudit,
        localSchedulingRepo,
      );
      const schedulingUseCasesNeon = new SchedulingUseCases(
        localSchedulingRepo,
        localProfileRepo,
        noopAudit,
        localOfferingRepo,
      );

      await localOfferingRepo.createAvailabilitySlotAtomic({
        professionalProfileId: profMain.id,
        dayOfWeek: 'MONDAY',
        startTime: '08:00',
        endTime: '12:00',
        startMinuteOfDay: 480,
        endMinuteOfDay: 720,
        timezone: 'Africa/Luanda',
        isActive: true,
      });

      const [svcValid, svcOtherProf, svcInactive, svcMismatch] = await Promise.all([
        client.professionalService.create({
          data: {
            professionalProfileId: profMain.id,
            categoryId: catMain.id,
            specialtyId: specMain.id,
            name: `Consulta Avail2 60m ${testRunId}`,
            normalizedName: `consulta avail2 60m ${testRunId}`.toLowerCase(),
            priceAmount: 15_000,
            currency: 'AOA',
            durationMinutes: 60,
            isActive: true,
          },
        }),
        client.professionalService.create({
          data: {
            professionalProfileId: profNoSlots.id,
            categoryId: catMain.id,
            specialtyId: specMain.id,
            name: `Servico Outro Prof2 ${testRunId}`,
            normalizedName: `servico outro prof2 ${testRunId}`.toLowerCase(),
            priceAmount: 15_000,
            currency: 'AOA',
            durationMinutes: 60,
            isActive: true,
          },
        }),
        client.professionalService.create({
          data: {
            professionalProfileId: profMain.id,
            categoryId: catMain.id,
            specialtyId: specMain.id,
            name: `Servico Inativo2 ${testRunId}`,
            normalizedName: `servico inativo2 ${testRunId}`.toLowerCase(),
            priceAmount: 15_000,
            currency: 'AOA',
            durationMinutes: 60,
            isActive: false,
          },
        }),
        client.professionalService.create({
          data: {
            professionalProfileId: profMain.id,
            categoryId: catOther.id,
            specialtyId: specOther.id,
            name: `Servico Incompativel2 ${testRunId}`,
            normalizedName: `servico incompativel2 ${testRunId}`.toLowerCase(),
            priceAmount: 15_000,
            currency: 'AOA',
            durationMinutes: 60,
            isActive: true,
          },
        }),
      ]);

      const base = new Date(Date.now() + 42 * 86_400_000);
      const offsetToMon = (8 - base.getUTCDay()) % 7;
      const monLuanda08 = new Date(base.getTime() + offsetToMon * 86_400_000);
      monLuanda08.setUTCHours(7, 0, 0, 0);
      const luandaAt = (monStartUtc07: Date, addMinutes: number) =>
        new Date(monStartUtc07.getTime() + addMinutes * 60_000);

      // 8. Multi-day active calendar block started BEFORE `from` (Sun 18:00 -> Mon 10:00 Luanda)
      await localSchedulingRepo.createCalendarBlockAtomic({
        professionalProfileId: profMain.id,
        professionalUserId: profUser.id,
        startAt: luandaAt(monLuanda08, -14 * 60),
        endAt: luandaAt(monLuanda08, 120),
        type: 'VACATION',
        reason: 'Ausencia prolongada NeonDB',
        now: new Date(),
      });

      // 9. SCHEDULED appointment started AFTER `to` (10:30-11:30 when `to` = 10:15 Luanda)
      const reqAfterTo = await srUseCasesNeon.createServiceRequest({
        actorUserId: patUser.id,
        actorRole: 'PATIENT',
        professionalProfileId: profMain.id,
        serviceId: svcValid.id,
        municipality: 'Belas',
        zone: 'Talatona',
        preferredDate: luandaAt(monLuanda08, 150), // 10:30 Luanda
      });
      await srUseCasesNeon.acceptServiceRequest({
        serviceRequestId: reqAfterTo.serviceRequest.id,
        actorUserId: profUser.id,
        actorRole: 'PROFESSIONAL',
      });

      const morningEdge = await schedulingUseCasesNeon.getProfessionalAvailableSlots({
        professionalIdOrUserId: profMain.id,
        serviceId: svcValid.id,
        from: monLuanda08,
        to: luandaAt(monLuanda08, 135), // 10:15 Luanda
      });
      expect(morningEdge.slots).toEqual([]);

      // 12. Professional with NO weekly availability slots stays ineligible -> NotFoundError
      await expect(
        schedulingUseCasesNeon.getProfessionalAvailableSlots({
          professionalIdOrUserId: profNoSlots.id,
          serviceId: svcOtherProf.id,
          from: monLuanda08,
          to: luandaAt(monLuanda08, 240),
        }),
      ).rejects.toThrow(NotFoundError);

      // 14. Service belonging to another professional -> NotFoundError
      await expect(
        schedulingUseCasesNeon.getProfessionalAvailableSlots({
          professionalIdOrUserId: profMain.id,
          serviceId: svcOtherProf.id,
          from: monLuanda08,
          to: luandaAt(monLuanda08, 240),
        }),
      ).rejects.toThrow(NotFoundError);

      // 15. Own inactive & classification-incompatible services -> ConflictError
      await expect(
        schedulingUseCasesNeon.getProfessionalAvailableSlots({
          professionalIdOrUserId: profMain.id,
          serviceId: svcInactive.id,
          from: monLuanda08,
          to: luandaAt(monLuanda08, 240),
        }),
      ).rejects.toThrow(ConflictError);

      await expect(
        schedulingUseCasesNeon.getProfessionalAvailableSlots({
          professionalIdOrUserId: profMain.id,
          serviceId: svcMismatch.id,
          from: monLuanda08,
          to: luandaAt(monLuanda08, 240),
        }),
      ).rejects.toThrow(ConflictError);
    }, 120_000);
  });

  // -------------------------------------------------------------------------
  // GAP-P0-03 Real PostgreSQL — Safe Initial Admin Bootstrap
  // -------------------------------------------------------------------------
  describe('GAP-P0-03 Real PostgreSQL — Safe Initial Admin Bootstrap', () => {
    it('executes idempotent, atomic, race-safe initial ADMIN bootstrap on NeonDB without mutating existing/non-ADMIN accounts', async () => {
      const localAuthRepo = new AuthRepository(client);
      const silentLogger = {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      };
      const bootstrapUseCase = new BootstrapAdminUseCase(
        localAuthRepo,
        passwordService,
        silentLogger,
      );

      const primaryEmail = `bootstrap_primary_${testRunId}@lobasy.test`;
      const primaryPassword = 'NeonAdminPass2026!';
      const secondPassword = 'AttemptedOverwritePass999!';
      const patientEmail = `bootstrap_pat_col_${testRunId}@lobasy.test`;
      const profEmail = `bootstrap_prof_col_${testRunId}@lobasy.test`;
      const rollbackEmail = `bootstrap_rollback_${testRunId}@lobasy.test`;
      const concurrentEmail = `bootstrap_concurrent_${testRunId}@lobasy.test`;

      const trackedUserIds: string[] = [];

      try {
        // 1. First execution -> CREATED + AuditLog persisted atomically
        const first = await bootstrapUseCase.execute({
          email: `  ${primaryEmail.toUpperCase()}  `,
          password: primaryPassword,
          name: '  Neon Initial Admin  ',
        });
        expect(first.outcome).toBe('CREATED');
        expect(first.user.role).toBe('ADMIN');
        expect(first.user.status).toBe('ACTIVE');
        expect(first.user.email).toBe(primaryEmail);
        trackedUserIds.push(first.user.id);
        createdUserIds.push(first.user.id);

        const persistedAdmin = await client.user.findUniqueOrThrow({
          where: { id: first.user.id },
        });
        expect(persistedAdmin.passwordHash).not.toBe(primaryPassword);
        expect(persistedAdmin.passwordHash.startsWith('$argon2id$')).toBe(true);
        expect(await passwordService.verify(persistedAdmin.passwordHash, primaryPassword)).toBe(
          true,
        );

        const initialAuditLogs = await client.auditLog.findMany({
          where: { entityId: first.user.id, eventType: 'ADMIN_BOOTSTRAPPED' },
        });
        expect(initialAuditLogs).toHaveLength(1);
        const auditText = JSON.stringify(initialAuditLogs[0]);
        expect(auditText).not.toContain(primaryPassword);
        expect(auditText).not.toContain(persistedAdmin.passwordHash);

        // 2. Second execution -> ALREADY_ADMIN, preserves hash, SUSPENDED status, name, and AuditLog count
        await client.user.update({
          where: { id: first.user.id },
          data: { status: 'SUSPENDED' },
        });

        const second = await bootstrapUseCase.execute({
          email: primaryEmail,
          password: secondPassword,
          name: 'Different Name Ignored',
        });
        expect(second.outcome).toBe('ALREADY_ADMIN');
        expect(second.user.id).toBe(first.user.id);
        expect(second.user.status).toBe('SUSPENDED');
        expect(second.user.name).toBe('Neon Initial Admin');

        const reloadedAdmin = await client.user.findUniqueOrThrow({
          where: { id: first.user.id },
        });
        expect(reloadedAdmin.passwordHash).toBe(persistedAdmin.passwordHash);
        expect(reloadedAdmin.status).toBe('SUSPENDED');
        expect(reloadedAdmin.name).toBe('Neon Initial Admin');

        const afterSecondAuditLogs = await client.auditLog.findMany({
          where: { entityId: first.user.id, eventType: 'ADMIN_BOOTSTRAPPED' },
        });
        expect(afterSecondAuditLogs).toHaveLength(1);

        // 3. Collision with existing PATIENT and PROFESSIONAL accounts -> ConflictError without mutation
        const [patColUser, profColUser] = await Promise.all([
          localAuthRepo.createUser({
            name: 'Pat Collision Bootstrap',
            email: patientEmail,
            passwordHash: '$argon2id$pat-collision-hash',
            role: 'PATIENT',
            patientProfile: { municipality: 'Belas', zone: 'Talatona' },
          }),
          localAuthRepo.createUser({
            name: 'Prof Collision Bootstrap',
            email: profEmail,
            passwordHash: '$argon2id$prof-collision-hash',
            role: 'PROFESSIONAL',
            professionalProfile: { municipality: 'Belas', zone: 'Talatona' },
          }),
        ]);
        trackedUserIds.push(patColUser.id, profColUser.id);
        createdUserIds.push(patColUser.id, profColUser.id);

        await expect(
          bootstrapUseCase.execute({
            email: patientEmail,
            password: primaryPassword,
            name: 'Should Fail Pat',
          }),
        ).rejects.toThrow(ConflictError);

        await expect(
          bootstrapUseCase.execute({
            email: profEmail,
            password: primaryPassword,
            name: 'Should Fail Prof',
          }),
        ).rejects.toThrow(ConflictError);

        const [reloadedPat, reloadedProf] = await Promise.all([
          client.user.findUniqueOrThrow({ where: { id: patColUser.id } }),
          client.user.findUniqueOrThrow({ where: { id: profColUser.id } }),
        ]);
        expect(reloadedPat.role).toBe('PATIENT');
        expect(reloadedPat.passwordHash).toBe('$argon2id$pat-collision-hash');
        expect(reloadedProf.role).toBe('PROFESSIONAL');
        expect(reloadedProf.passwordHash).toBe('$argon2id$prof-collision-hash');

        // 4. Atomicity rollback: forced failure on AuditLog insert inside transaction rolls back User creation
        const failingAuditDb = {
          user: client.user,
          $transaction: async <T>(
            fn: (tx: PrismaClient) => Promise<T>,
            opts?: Parameters<PrismaClient['$transaction']>[1],
          ) => {
            return client.$transaction(async (tx) => {
              const wrappedTx = {
                ...tx,
                user: tx.user,
                auditLog: {
                  ...tx.auditLog,
                  create: () => Promise.reject(new Error('Forced AuditLog failure in NeonDB')),
                },
              } as unknown as PrismaClient;
              return fn(wrappedTx);
            }, opts);
          },
        } as unknown as PrismaClient;

        const rollbackRepo = new AuthRepository(failingAuditDb);
        const rollbackUseCase = new BootstrapAdminUseCase(
          rollbackRepo,
          passwordService,
          silentLogger,
        );
        await expect(
          rollbackUseCase.execute({
            email: rollbackEmail,
            password: primaryPassword,
            name: 'Rollback Admin',
          }),
        ).rejects.toThrow('Forced AuditLog failure in NeonDB');

        const rolledBackUser = await client.user.findUnique({ where: { email: rollbackEmail } });
        expect(rolledBackUser).toBeNull();

        // 5. Real concurrency against NeonDB: two simultaneous bootstraps targeting the same fresh email
        const concurrentPasswordA = 'ConcurrentNeonPassA123';
        const concurrentPasswordB = 'ConcurrentNeonPassB456';
        const concurrentUseCaseA = new BootstrapAdminUseCase(
          new AuthRepository(client),
          passwordService,
          silentLogger,
        );
        const concurrentUseCaseB = new BootstrapAdminUseCase(
          new AuthRepository(client),
          passwordService,
          silentLogger,
        );

        const [concResA, concResB] = await Promise.all([
          concurrentUseCaseA.execute({
            email: concurrentEmail,
            password: concurrentPasswordA,
            name: 'Concurrent Admin A',
          }),
          concurrentUseCaseB.execute({
            email: `  ${concurrentEmail.toUpperCase()} `,
            password: concurrentPasswordB,
            name: 'Concurrent Admin B',
          }),
        ]);

        const outcomes = [concResA.outcome, concResB.outcome].sort();
        expect(outcomes).toEqual(['ALREADY_ADMIN', 'CREATED']);

        const winnerUser = await client.user.findUniqueOrThrow({
          where: { email: concurrentEmail },
        });
        trackedUserIds.push(winnerUser.id);
        createdUserIds.push(winnerUser.id);

        const concAuditCount = await client.auditLog.count({
          where: { entityId: winnerUser.id, eventType: 'ADMIN_BOOTSTRAPPED' },
        });
        expect(concAuditCount).toBe(1);

        const winnerExpectedPassword =
          concResA.outcome === 'CREATED' ? concurrentPasswordA : concurrentPasswordB;
        const loserPassword =
          concResA.outcome === 'CREATED' ? concurrentPasswordB : concurrentPasswordA;
        expect(await passwordService.verify(winnerUser.passwordHash, winnerExpectedPassword)).toBe(
          true,
        );
        expect(await passwordService.verify(winnerUser.passwordHash, loserPassword)).toBe(false);
      } finally {
        if (trackedUserIds.length > 0) {
          await client.auditLog.deleteMany({
            where: { entityId: { in: trackedUserIds } },
          });
          await client.user.deleteMany({
            where: { id: { in: trackedUserIds } },
          });
        }
      }
    }, 120_000);
  });

  // -------------------------------------------------------------------------
  // GAP-P0-04 Real PostgreSQL — Continuous Outbox Worker Concurrency & Shutdown
  // -------------------------------------------------------------------------
  describe('GAP-P0-04 Real PostgreSQL — Continuous Outbox Worker Concurrency, Shutdown & Migrations', () => {
    it('processes real NeonDB OutboxEvents continuously across concurrent worker runners without duplicates and shuts down gracefully', async () => {
      const trackedIds: string[] = [];
      try {
        if (createdUserIds.length > 0) {
          await client.notification.deleteMany({
            where: { recipientUserId: { in: createdUserIds } },
          });
          await client.outboxEvent.deleteMany({
            where: { recipientUserId: { in: createdUserIds } },
          });
        }

        const modUser = await repo.createUser({
          name: `Prof WorkerP04 ${testRunId}`,
          email: `${testRunId}_prof_worker_p04@lobasy.test`,
          passwordHash: 'hash',
          role: 'PROFESSIONAL',
          professionalProfile: {
            municipality: 'Belas',
            zone: 'Talatona',
          },
        });
        trackedIds.push(modUser.id);
        createdUserIds.push(modUser.id);

        const profProfile = await client.professionalProfile.findUniqueOrThrow({
          where: { userId: modUser.id },
        });

        const outboxRepo = new OutboxRepository(client);
        const profileRepoLocal = new ProfileRepository(client);

        // Generate real OutboxEvents via moderation transitions
        await profileRepoLocal.setProfessionalAdminDeactivationById(profProfile.id, true);
        await profileRepoLocal.setProfessionalAdminDeactivationById(profProfile.id, false);
        await profileRepoLocal.setProfessionalAdminDeactivationById(profProfile.id, true);
        await profileRepoLocal.setProfessionalAdminDeactivationById(profProfile.id, false);

        const expectedEventCount = await client.outboxEvent.count({
          where: { aggregateId: profProfile.id, recipientUserId: modUser.id },
        });
        expect(expectedEventCount).toBe(4);

        const silentLogger = {
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        };

        const worker1 = new OutboxWorkerRunner({
          outbox: outboxRepo,
          processor: new OutboxProcessor(outboxRepo, {
            workerId: `p04-cont-1-${testRunId}`,
            batchSize: 4,
            baseBackoffMs: 1_000,
            logger: silentLogger,
          }),
          pollIntervalMs: 500,
          logger: silentLogger,
        });

        const worker2 = new OutboxWorkerRunner({
          outbox: outboxRepo,
          processor: new OutboxProcessor(outboxRepo, {
            workerId: `p04-cont-2-${testRunId}`,
            batchSize: 4,
            baseBackoffMs: 1_000,
            logger: silentLogger,
          }),
          pollIntervalMs: 500,
          logger: silentLogger,
        });

        const exitCodes: number[] = [];
        const cliHandle = await startWorkerCli({
          argv: [],
          shutdownTimeoutMs: 15_000,
          logger: silentLogger,
          connectDb: () => Promise.resolve(),
          disconnectDb: () => Promise.resolve(),
          createRunner: () => worker1,
          registerSignalHandlers: false,
          onExit: (code) => {
            exitCodes.push(code);
          },
        });
        expect(cliHandle).not.toBeNull();
        expect(cliHandle?.mode).toBe('continuous');

        // Start a second concurrent continuous worker runner competing via SKIP LOCKED
        worker2.start();

        // Poll NeonDB until all 4 notifications are delivered (capped wait, low frequency to avoid pool pressure)
        const deadline = Date.now() + 60_000;
        let deliveredNotifCount = 0;
        while (Date.now() < deadline) {
          deliveredNotifCount = await client.notification.count({
            where: { recipientUserId: modUser.id },
          });
          if (deliveredNotifCount >= expectedEventCount) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }

        // Stop both continuous workers gracefully
        await Promise.all([
          cliHandle ? cliHandle.shutdown('SIGTERM') : Promise.resolve(),
          worker2.stop({ timeoutMs: 15_000 }),
        ]);

        expect(exitCodes).toEqual([0]);
        expect(worker1.isRunning()).toBe(false);
        expect(worker2.isRunning()).toBe(false);

        const [finalNotifs, finalEvents, appliedMigrationsCount] = await Promise.all([
          client.notification.findMany({ where: { recipientUserId: modUser.id } }),
          client.outboxEvent.findMany({ where: { recipientUserId: modUser.id } }),
          client.$queryRaw<{ count: bigint }[]>`
            SELECT COUNT(*)::bigint AS count
            FROM "_prisma_migrations"
            WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL
          `,
        ]);

        // Exactly 4 notifications created (zero duplicates across concurrent continuous workers)
        expect(finalNotifs).toHaveLength(4);
        expect(finalEvents).toHaveLength(4);
        expect(finalEvents.every((e) => e.status === 'PROCESSED')).toBe(true);
        expect(Number(appliedMigrationsCount[0]?.count ?? 0)).toBeGreaterThanOrEqual(8);
      } finally {
        if (trackedIds.length > 0) {
          await client.notification.deleteMany({
            where: { recipientUserId: { in: trackedIds } },
          });
          await client.outboxEvent.deleteMany({
            where: { recipientUserId: { in: trackedIds } },
          });
          await client.user.deleteMany({
            where: { id: { in: trackedIds } },
          });
        }
      }
    }, 90_000);
  });

  // -------------------------------------------------------------------------
  // GAP-P0-06 Real PostgreSQL — Automatic Bounded ServiceRequest Expiration
  // -------------------------------------------------------------------------
  describe('GAP-P0-06 Real PostgreSQL — Automatic Bounded ServiceRequest Expiration', () => {
    function nextMondaySlotUtc(hourUtc: number, weekOffset = 1): Date {
      const target = new Date();
      const daysUntilMonday = (8 - target.getUTCDay()) % 7 || 7;
      target.setUTCDate(target.getUTCDate() + daysUntilMonday + (weekOffset - 1) * 7);
      target.setUTCHours(hourUtc, 0, 0, 0);
      return target;
    }

    async function seedIsolatedRequestActors(suffix: string) {
      const cat = await client.professionalCategory.create({
        data: {
          name: `Cat P06 ${suffix} ${testRunId}`,
          slug: `cat-p06-${suffix}-${testRunId}`.toLowerCase(),
          isActive: true,
        },
      });
      createdCategoryIds.push(cat.id);

      const spec = await client.professionalSpecialty.create({
        data: {
          categoryId: cat.id,
          name: `Spec P06 ${suffix} ${testRunId}`,
          slug: `spec-p06-${suffix}-${testRunId}`.toLowerCase(),
          isActive: true,
        },
      });
      createdSpecialtyIds.push(spec.id);

      const patUser = await repo.createUser({
        name: `Pat P06 ${suffix}`,
        email: `${testRunId}_pat_p06_${suffix}@lobasy.test`,
        passwordHash: 'hash',
        role: 'PATIENT',
        patientProfile: { municipality: 'Luanda', zone: 'Maianga' },
      });
      createdUserIds.push(patUser.id);

      const profUser = await repo.createUser({
        name: `Prof P06 ${suffix}`,
        email: `${testRunId}_prof_p06_${suffix}@lobasy.test`,
        passwordHash: 'hash',
        role: 'PROFESSIONAL',
        professionalProfile: {
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Luanda',
          zone: 'Maianga',
        },
      });
      createdUserIds.push(profUser.id);

      const [patProfile, profProfile] = await Promise.all([
        client.patientProfile.findUniqueOrThrow({ where: { userId: patUser.id } }),
        client.professionalProfile.findUniqueOrThrow({ where: { userId: profUser.id } }),
      ]);

      await client.professionalProfile.update({
        where: { id: profProfile.id },
        data: {
          verificationStatus: 'APPROVED',
          isActive: true,
          isAdminDeactivated: false,
        },
      });

      const svc = await client.professionalService.create({
        data: {
          professionalProfileId: profProfile.id,
          categoryId: cat.id,
          specialtyId: spec.id,
          name: `Consulta P06 ${suffix}`,
          normalizedName: `consulta p06 ${suffix} ${testRunId}`.toLowerCase(),
          priceAmount: 10_000,
          currency: 'AOA',
          durationMinutes: 60,
          isActive: true,
        },
      });

      await client.professionalServiceZone.create({
        data: {
          professionalProfileId: profProfile.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          normalizedKey: 'luanda::maianga',
          isActive: true,
        },
      });

      await client.professionalAvailabilitySlot.create({
        data: {
          professionalProfileId: profProfile.id,
          dayOfWeek: 'MONDAY',
          startTime: '08:00',
          endTime: '18:00',
          startMinuteOfDay: 480,
          endMinuteOfDay: 1080,
          timezone: 'Africa/Luanda',
          isActive: true,
        },
      });

      return { cat, spec, patUser, profUser, patProfile, profProfile, svc };
    }

    async function cleanupIsolatedActors(ids: {
      userIds: string[];
      specIds: string[];
      catIds: string[];
    }) {
      try {
        if (ids.userIds.length > 0) {
          await client.notification.deleteMany({
            where: { recipientUserId: { in: ids.userIds } },
          });
          await client.outboxEvent.deleteMany({
            where: { recipientUserId: { in: ids.userIds } },
          });
          await client.appointment.deleteMany({
            where: {
              OR: [
                { patientUserId: { in: ids.userIds } },
                { professionalUserId: { in: ids.userIds } },
              ],
            },
          });
          await client.serviceRequestEvent.deleteMany({
            where: {
              serviceRequest: {
                OR: [
                  { patientUserId: { in: ids.userIds } },
                  { professionalUserId: { in: ids.userIds } },
                ],
              },
            },
          });
          await client.serviceRequest.deleteMany({
            where: {
              OR: [
                { patientUserId: { in: ids.userIds } },
                { professionalUserId: { in: ids.userIds } },
              ],
            },
          });
          await client.professionalService.deleteMany({
            where: { professionalProfile: { userId: { in: ids.userIds } } },
          });
          await client.professionalServiceZone.deleteMany({
            where: { professionalProfile: { userId: { in: ids.userIds } } },
          });
          await client.professionalAvailabilitySlot.deleteMany({
            where: { professionalProfile: { userId: { in: ids.userIds } } },
          });
          await client.user.deleteMany({ where: { id: { in: ids.userIds } } });
        }
        if (ids.specIds.length > 0) {
          await client.professionalSpecialty.deleteMany({ where: { id: { in: ids.specIds } } });
        }
        if (ids.catIds.length > 0) {
          await client.professionalCategory.deleteMany({ where: { id: { in: ids.catIds } } });
        }
      } catch {
        // Fallback handled by suite afterAll
      }
    }

    it('expires overdue PENDING requests in bounded batches via worker loop, preserves non-overdue/non-PENDING rows, delivers Outbox notifications, and remains idempotent', async () => {
      const localUserIds: string[] = [];
      const localSpecIds: string[] = [];
      const localCatIds: string[] = [];

      try {
        if (createdUserIds.length > 0) {
          await client.notification.deleteMany({
            where: { recipientUserId: { in: createdUserIds } },
          });
          await client.outboxEvent.deleteMany({
            where: { recipientUserId: { in: createdUserIds } },
          });
        }

        const { cat, spec, patUser, profUser, patProfile, profProfile, svc } =
          await seedIsolatedRequestActors('batches');
        localUserIds.push(patUser.id, profUser.id);
        localSpecIds.push(spec.id);
        localCatIds.push(cat.id);

        const baseNow = new Date();
        const pastBase = new Date(baseNow.getTime() - 3_600_000);
        const futureDeadline = new Date(baseNow.getTime() + 86_400_000);

        const srRepo = new ServiceRequestRepository(client);
        const outboxRepo = new OutboxRepository(client);

        // Insert 5 overdue PENDING requests + 1 non-overdue PENDING + 1 overdue ACCEPTED (must NOT expire)
        const baseCreate = {
          patientProfileId: patProfile.id,
          patientUserId: patUser.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc.id,
          serviceName: svc.name,
          serviceDescription: null,
          servicePriceAmount: svc.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: 60,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          normalizedZoneKey: 'luanda::maianga',
          preferredDate: nextMondaySlotUtc(9, 1),
        };

        const overdueIds: string[] = [];
        for (let i = 0; i < 5; i += 1) {
          const row = await client.serviceRequest.create({
            data: {
              ...baseCreate,
              status: 'PENDING',
              expiresAt: new Date(pastBase.getTime() + i * 1_000),
              createdAt: pastBase,
            },
          });
          overdueIds.push(row.id);
        }

        const activeFutureReq = await client.serviceRequest.create({
          data: {
            ...baseCreate,
            status: 'PENDING',
            expiresAt: futureDeadline,
            createdAt: baseNow,
          },
        });

        const acceptedOldReq = await client.serviceRequest.create({
          data: {
            ...baseCreate,
            status: 'ACCEPTED',
            acceptedAt: pastBase,
            expiresAt: pastBase,
            createdAt: pastBase,
          },
        });

        const silentLogger = {
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        };

        // Cycle 1: batchSize=2, maxPerCycle=4 -> expires exactly 4 overdue in 2 bounded batches
        const scheduler = new ServiceRequestExpirationScheduler({
          requests: srRepo,
          workerId: `p06-batch-${testRunId}`,
          intervalMs: 60_000,
          batchSize: 2,
          maxPerCycle: 4,
          logger: silentLogger,
        });

        const cycle1 = await scheduler.runCycle({ force: true });
        expect(cycle1.ran).toBe(true);
        expect(cycle1.batchesProcessed).toBe(2);
        expect(cycle1.expiredCount).toBe(4);
        expect(cycle1.hitCycleLimit).toBe(true);

        const afterCycle1Expired = await client.serviceRequest.count({
          where: { id: { in: overdueIds }, status: 'EXPIRED' },
        });
        expect(afterCycle1Expired).toBe(4);

        // Run unified OutboxWorkerRunner to expire the 5th overdue request AND deliver all 10 notifications
        const unifiedRunner = new OutboxWorkerRunner({
          outbox: outboxRepo,
          processor: new OutboxProcessor(outboxRepo, {
            workerId: `p06-unified-${testRunId}`,
            batchSize: 10,
            baseBackoffMs: 1_000,
            logger: silentLogger,
          }),
          expirationScheduler: scheduler,
          pollIntervalMs: 500,
          logger: silentLogger,
        });

        // Force scheduler interval due via runOnce or drainAvailableBatches
        await unifiedRunner.drainAvailableBatches(10);

        // Repeat expiration sweep -> idempotent (0 more expired)
        const idempotentCycle = await scheduler.runCycle({ force: true });
        expect(idempotentCycle.expiredCount).toBe(0);

        const [expiredRows, futureCheck, acceptedCheck, expEvents, outboxEvents, deliveredNotifs] =
          await Promise.all([
            client.serviceRequest.findMany({ where: { id: { in: overdueIds } } }),
            client.serviceRequest.findUniqueOrThrow({ where: { id: activeFutureReq.id } }),
            client.serviceRequest.findUniqueOrThrow({ where: { id: acceptedOldReq.id } }),
            client.serviceRequestEvent.findMany({
              where: { serviceRequestId: { in: overdueIds }, eventType: 'EXPIRED' },
            }),
            client.outboxEvent.findMany({
              where: { aggregateId: { in: overdueIds }, eventType: 'SERVICE_REQUEST_EXPIRED' },
            }),
            client.notification.findMany({
              where: {
                recipientUserId: { in: [patUser.id, profUser.id] },
                type: 'SERVICE_REQUEST_EXPIRED',
              },
            }),
          ]);

        expect(expiredRows.every((r) => r.status === 'EXPIRED' && r.expiredAt !== null)).toBe(true);
        expect(futureCheck.status).toBe('PENDING');
        expect(futureCheck.expiredAt).toBeNull();
        expect(acceptedCheck.status).toBe('ACCEPTED');
        expect(expEvents).toHaveLength(5);
        expect(outboxEvents).toHaveLength(10);
        expect(outboxEvents.every((o) => o.status === 'PROCESSED')).toBe(true);
        expect(deliveredNotifs).toHaveLength(10);
      } finally {
        await cleanupIsolatedActors({
          userIds: localUserIds,
          specIds: localSpecIds,
          catIds: localCatIds,
        });
      }
    }, 120_000);

    it('handles concurrent workers, accept-vs-expire races, and DB failure recovery on NeonDB without duplicate effects', async () => {
      const localUserIds: string[] = [];
      const localSpecIds: string[] = [];
      const localCatIds: string[] = [];

      try {
        const { cat, spec, patUser, profUser, patProfile, profProfile, svc } =
          await seedIsolatedRequestActors('conc');
        localUserIds.push(patUser.id, profUser.id);
        localSpecIds.push(spec.id);
        localCatIds.push(cat.id);

        const srRepo = new ServiceRequestRepository(client);
        const now = new Date();
        const past = new Date(now.getTime() - 120_000);

        const baseCreate = {
          patientProfileId: patProfile.id,
          patientUserId: patUser.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc.id,
          serviceName: svc.name,
          serviceDescription: null,
          servicePriceAmount: svc.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: 60,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          normalizedZoneKey: 'luanda::maianga',
          preferredDate: nextMondaySlotUtc(11, 1),
        };

        // 1) Two concurrent schedulers competing on 6 overdue requests via FOR UPDATE SKIP LOCKED
        const concIds: string[] = [];
        for (let i = 0; i < 6; i += 1) {
          const row = await client.serviceRequest.create({
            data: {
              ...baseCreate,
              status: 'PENDING',
              expiresAt: new Date(past.getTime() + i * 500),
              createdAt: past,
            },
          });
          concIds.push(row.id);
        }

        const silentLogger = {
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        };

        const schedA = new ServiceRequestExpirationScheduler({
          requests: srRepo,
          workerId: `p06-conc-a-${testRunId}`,
          batchSize: 2,
          maxPerCycle: 10,
          logger: silentLogger,
        });
        const schedB = new ServiceRequestExpirationScheduler({
          requests: srRepo,
          workerId: `p06-conc-b-${testRunId}`,
          batchSize: 2,
          maxPerCycle: 10,
          logger: silentLogger,
        });

        const [resA, resB] = await Promise.all([
          schedA.runCycle({ force: true }),
          schedB.runCycle({ force: true }),
        ]);

        expect(resA.ran).toBe(true);
        expect(resB.ran).toBe(true);
        expect(resA.expiredCount + resB.expiredCount).toBe(6);

        const [concRows, concEvents, concOutbox] = await Promise.all([
          client.serviceRequest.findMany({ where: { id: { in: concIds } } }),
          client.serviceRequestEvent.findMany({
            where: { serviceRequestId: { in: concIds }, eventType: 'EXPIRED' },
          }),
          client.outboxEvent.findMany({
            where: { aggregateId: { in: concIds }, eventType: 'SERVICE_REQUEST_EXPIRED' },
          }),
        ]);
        expect(concRows.every((r) => r.status === 'EXPIRED')).toBe(true);
        expect(concEvents).toHaveLength(6);
        expect(concOutbox).toHaveLength(12);

        // 2) Concurrent race between acceptance and expiration on a boundary PENDING request
        const raceSlot = nextMondaySlotUtc(15, 2);
        const raceNow = new Date();
        const raceExpires = new Date(raceNow.getTime() + 10_000);
        const { request: raceReq } = await srRepo.createServiceRequestAtomic({
          patientProfileId: patProfile.id,
          patientUserId: patUser.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc.id,
          serviceName: svc.name,
          serviceDescription: null,
          servicePriceAmount: svc.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: 60,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          normalizedZoneKey: 'luanda::maianga',
          preferredDate: raceSlot,
          now: raceNow,
          expiresAt: raceExpires,
        });

        // Force expiration deadline comparison slightly after raceExpires while accept runs near boundary
        const expireAtFutureMoment = new Date(raceExpires.getTime() + 5_000);
        const [acceptOutcome, expireOutcome] = await Promise.allSettled([
          srRepo.acceptServiceRequestAndReserveAppointmentAtomic({
            requestId: raceReq.id,
            expectedVersion: raceReq.version,
            professionalProfileId: profProfile.id,
            actorUserId: profUser.id,
            now: raceNow,
          }),
          srRepo.expireOverdueRequestsAtomic({
            requestId: raceReq.id,
            now: expireAtFutureMoment,
          }),
        ]);

        const raceFinal = await client.serviceRequest.findUniqueOrThrow({
          where: { id: raceReq.id },
          include: { appointment: true, events: true },
        });
        expect(['ACCEPTED', 'EXPIRED']).toContain(raceFinal.status);
        if (raceFinal.status === 'ACCEPTED') {
          expect(acceptOutcome.status).toBe('fulfilled');
          expect(raceFinal.appointment).not.toBeNull();
          expect(raceFinal.events.some((e) => e.eventType === 'EXPIRED')).toBe(false);
        } else {
          expect(expireOutcome.status).toBe('fulfilled');
          expect(raceFinal.appointment).toBeNull();
          expect(raceFinal.events.filter((e) => e.eventType === 'EXPIRED')).toHaveLength(1);
        }

        // 3) DB failure recovery: failed cycle leaves request PENDING cleanly, next cycle recovers and expires
        const recoveryReq = await client.serviceRequest.create({
          data: {
            ...baseCreate,
            preferredDate: nextMondaySlotUtc(16, 2),
            status: 'PENDING',
            expiresAt: past,
            createdAt: past,
          },
        });

        let shouldFailOnce = true;
        const flakyWrapper: Pick<
          ServiceRequestRepository,
          'expireOverdueRequestsAtomic' | 'countOverduePending'
        > = {
          expireOverdueRequestsAtomic: (params) => {
            if (shouldFailOnce) {
              shouldFailOnce = false;
              return Promise.reject(new Error('Simulated NeonDB connection drop'));
            }
            return srRepo.expireOverdueRequestsAtomic(params);
          },
          countOverduePending: (d) => srRepo.countOverduePending(d),
        };

        const recoveryScheduler = new ServiceRequestExpirationScheduler({
          requests: flakyWrapper,
          workerId: `p06-rec-${testRunId}`,
          intervalMs: 1_000,
          batchSize: 5,
          maxPerCycle: 10,
          logger: silentLogger,
        });

        const failedCycle = await recoveryScheduler.runCycle({ force: true });
        expect(failedCycle.ran).toBe(false);
        expect(failedCycle.skippedReason).toBe('error');

        const stillPending = await client.serviceRequest.findUniqueOrThrow({
          where: { id: recoveryReq.id },
        });
        expect(stillPending.status).toBe('PENDING');

        const recoveredCycle = await recoveryScheduler.runCycle({ force: true });
        expect(recoveredCycle.ran).toBe(true);
        expect(recoveredCycle.expiredCount).toBe(1);

        const finalRecovered = await client.serviceRequest.findUniqueOrThrow({
          where: { id: recoveryReq.id },
        });
        expect(finalRecovered.status).toBe('EXPIRED');
      } finally {
        await cleanupIsolatedActors({
          userIds: localUserIds,
          specIds: localSpecIds,
          catIds: localCatIds,
        });
      }
    }, 120_000);

    it('uses service_requests_status_expires_at_idx without Sort and drains high-volume batches in bounded cycles on NeonDB (Fase F)', async () => {
      const localUserIds: string[] = [];
      const localSpecIds: string[] = [];
      const localCatIds: string[] = [];

      try {
        // 1) Verify execution plan uses composite index (status, expires_at) directly
        const explainLines = await client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
          const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`
            EXPLAIN (FORMAT TEXT)
            SELECT "id", "version"
            FROM "service_requests"
            WHERE "status" = 'PENDING'
              AND "expires_at" <= NOW()
            ORDER BY "expires_at" ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 25
          `);
          return rows.map((r) => r['QUERY PLAN']).join('\n');
        });
        expect(explainLines).toContain('service_requests_status_expires_at_idx');
        expect(explainLines).not.toContain('Seq Scan');

        // 2) Create 30 overdue requests and drain via bounded batches (batchSize=10, maxPerCycle=20)
        const { cat, spec, patUser, profUser, patProfile, profProfile, svc } =
          await seedIsolatedRequestActors('perf');
        localUserIds.push(patUser.id, profUser.id);
        localSpecIds.push(spec.id);
        localCatIds.push(cat.id);

        const past = new Date(Date.now() - 600_000);
        const batchData = Array.from({ length: 30 }, (_, idx) => ({
          patientProfileId: patProfile.id,
          patientUserId: patUser.id,
          professionalProfileId: profProfile.id,
          professionalUserId: profUser.id,
          serviceId: svc.id,
          serviceName: svc.name,
          servicePriceAmount: svc.priceAmount,
          serviceCurrency: 'AOA',
          serviceDurationMinutes: 60,
          categoryId: cat.id,
          specialtyId: spec.id,
          municipality: 'Luanda',
          zone: 'Maianga',
          normalizedZoneKey: 'luanda::maianga',
          preferredDate: nextMondaySlotUtc(9 + (idx % 6), 1),
          status: 'PENDING' as const,
          expiresAt: new Date(past.getTime() + idx * 1_000),
          createdAt: past,
        }));

        await client.serviceRequest.createMany({ data: batchData });

        const srRepo = new ServiceRequestRepository(client);
        const silentLogger = {
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        };
        const perfScheduler = new ServiceRequestExpirationScheduler({
          requests: srRepo,
          workerId: `p06-perf-${testRunId}`,
          intervalMs: 60_000,
          batchSize: 10,
          maxPerCycle: 20,
          logger: silentLogger,
        });

        const cycle1 = await perfScheduler.runCycle({ force: true });
        expect(cycle1.ran).toBe(true);
        expect(cycle1.expiredCount).toBe(20);
        expect(cycle1.batchesProcessed).toBe(2);
        expect(cycle1.hitCycleLimit).toBe(true);

        const cycle2 = await perfScheduler.runCycle({ force: true });
        expect(cycle2.ran).toBe(true);
        expect(cycle2.expiredCount).toBe(10);
        // Remaining 10 matches batchSize (10), so scheduler executes batch 1 (10 rows) + 1 terminating empty scan (0 rows)
        expect(cycle2.batchesProcessed).toBe(2);
        expect(cycle2.hitCycleLimit).toBe(false);

        const remainingOverdue = await client.serviceRequest.count({
          where: { patientUserId: patUser.id, status: 'PENDING' },
        });
        expect(remainingOverdue).toBe(0);
      } finally {
        await cleanupIsolatedActors({
          userIds: localUserIds,
          specIds: localSpecIds,
          catIds: localCatIds,
        });
      }
    }, 120_000);
  });
});
