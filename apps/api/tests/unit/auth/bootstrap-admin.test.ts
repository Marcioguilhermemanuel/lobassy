import { Prisma, type User } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { runBootstrapAdminCli } from '../../../src/bootstrap-admin.js';
import { parseEnv } from '../../../src/config/env.js';
import { passwordService } from '../../../src/infrastructure/security/password.service.js';
import {
  BootstrapAdminUseCase,
  type BootstrapLogger,
  type IBootstrapAdminAuthRepository,
} from '../../../src/modules/auth/application/bootstrap-admin.use-case.js';
import {
  AuthRepository,
  type BootstrapAdminPersistenceResult,
} from '../../../src/modules/auth/infrastructure/auth.repository.js';
import { ConflictError, ValidationError } from '../../../src/shared/errors/index.js';

interface RecordedAuditEntry {
  eventType: string;
  entityId: string;
  metadata: Record<string, unknown>;
}

class InMemoryTransactionalBootstrapRepo implements IBootstrapAdminAuthRepository {
  users: User[] = [];
  auditLogs: RecordedAuditEntry[] = [];
  private seq = 0;
  private lockQueue: Promise<void> = Promise.resolve();
  failAuditInsert = false;
  injectUniqueRaceOnce = false;

  findUserByEmail(email: string): Promise<User | null> {
    const normalized = email.toLowerCase().trim();
    return Promise.resolve(this.users.find((u) => u.email === normalized) ?? null);
  }

  async bootstrapAdminAtomic(data: {
    name: string;
    email: string;
    passwordHash: string;
  }): Promise<BootstrapAdminPersistenceResult> {
    const normalizedEmail = data.email.toLowerCase().trim();
    const cleanName = data.name.trim();

    if (this.injectUniqueRaceOnce) {
      this.injectUniqueRaceOnce = false;
      const now = new Date();
      this.seq += 1;
      const raceWinner: User = {
        id: `race-winner-${this.seq.toString()}`,
        name: 'Race Winner Admin',
        email: normalizedEmail,
        phone: null,
        passwordHash: 'winner-existing-hash',
        role: 'ADMIN',
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      this.users.push(raceWinner);
      this.auditLogs.push({
        eventType: 'ADMIN_BOOTSTRAPPED',
        entityId: raceWinner.id,
        metadata: { email: raceWinner.email, role: 'ADMIN', status: 'ACTIVE' },
      });
      const existingWinner = await this.findUserByEmail(normalizedEmail);
      if (existingWinner) {
        return { outcome: 'ALREADY_ADMIN', user: existingWinner };
      }
    }

    let release!: () => void;
    const prev = this.lockQueue;
    this.lockQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      const existing = this.users.find((u) => u.email === normalizedEmail);
      if (existing) {
        if (existing.role !== 'ADMIN') {
          return {
            outcome: 'ROLE_CONFLICT',
            existingRole: existing.role,
            userId: existing.id,
          };
        }
        return { outcome: 'ALREADY_ADMIN', user: existing };
      }

      this.seq += 1;
      const now = new Date();
      const created: User = {
        id: `00000000-0000-4000-8000-${this.seq.toString().padStart(12, '0')}`,
        name: cleanName,
        email: normalizedEmail,
        phone: null,
        passwordHash: data.passwordHash,
        role: 'ADMIN',
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };

      // Simulate transactional atomicity: only commit user when audit log succeeds
      if (this.failAuditInsert) {
        throw new Error('Simulated audit log constraint failure');
      }

      this.users.push(created);
      this.auditLogs.push({
        eventType: 'ADMIN_BOOTSTRAPPED',
        entityId: created.id,
        metadata: {
          email: created.email,
          role: 'ADMIN',
          status: 'ACTIVE',
          mechanism: 'CLI_BOOTSTRAP',
        },
      });

      return { outcome: 'CREATED', user: created };
    } finally {
      release();
    }
  }
}

function createCapturingLogger() {
  const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
  const logger: BootstrapLogger = {
    info: (obj, msg) => {
      logs.push({ level: 'info', obj, msg });
    },
    warn: (obj, msg) => {
      logs.push({ level: 'warn', obj, msg });
    },
    error: (obj, msg) => {
      logs.push({ level: 'error', obj, msg });
    },
  };
  return { logger, logs };
}

describe('GAP-P0-03 Unit Tests — Safe Initial Admin Bootstrap', () => {
  it('creates initial ADMIN with valid Argon2id hash, normalized email, audit record, and zero secret leaks in logs/audit', async () => {
    const repo = new InMemoryTransactionalBootstrapRepo();
    const { logger, logs } = createCapturingLogger();
    const useCase = new BootstrapAdminUseCase(repo, passwordService, logger);

    const rawPassword = 'SuperSecretAdminPassword2026!';
    const result = await useCase.execute({
      email: '  Admin.First@Lobasy.AO  ',
      password: rawPassword,
      name: '  Administrador Principal  ',
    });

    expect(result.outcome).toBe('CREATED');
    expect(result.user.role).toBe('ADMIN');
    expect(result.user.status).toBe('ACTIVE');
    expect(result.user.email).toBe('admin.first@lobasy.ao');
    expect(result.user.name).toBe('Administrador Principal');

    expect(repo.users).toHaveLength(1);
    const persisted = repo.users[0];
    expect(persisted).toBeDefined();
    if (!persisted) return;

    // Password is never persisted in plaintext and produces verifiable Argon2id hash
    expect(persisted.passwordHash).not.toBe(rawPassword);
    expect(persisted.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(await passwordService.verify(persisted.passwordHash, rawPassword)).toBe(true);

    // AuditLog contains ADMIN_BOOTSTRAPPED without password or hash
    expect(repo.auditLogs).toHaveLength(1);
    const auditEntry = repo.auditLogs[0];
    expect(auditEntry?.eventType).toBe('ADMIN_BOOTSTRAPPED');
    expect(auditEntry?.entityId).toBe(persisted.id);
    const serializedAudit = JSON.stringify(auditEntry);
    expect(serializedAudit).not.toContain(rawPassword);
    expect(serializedAudit).not.toContain(persisted.passwordHash);

    // Logs never contain password or hash
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(rawPassword);
    expect(serializedLogs).not.toContain(persisted.passwordHash);
  });

  it('is idempotent on subsequent runs and preserves existing passwordHash, status, name, role, and audit history', async () => {
    const repo = new InMemoryTransactionalBootstrapRepo();
    const { logger } = createCapturingLogger();
    const useCase = new BootstrapAdminUseCase(repo, passwordService, logger);

    const initialPassword = 'InitialAdminPass123';
    const secondPassword = 'AttemptedOverwritePass999';

    const first = await useCase.execute({
      email: 'admin@lobasy.ao',
      password: initialPassword,
      name: 'Admin Original',
    });
    expect(first.outcome).toBe('CREATED');

    const createdUser = repo.users[0];
    if (!createdUser) throw new Error('Expected created admin user');
    const originalHash = createdUser.passwordHash;

    // Simulate admin account later suspended (must NEVER be auto-reactivated by re-running bootstrap)
    createdUser.status = 'SUSPENDED';

    const second = await useCase.execute({
      email: '  ADMIN@lobasy.ao ',
      password: secondPassword,
      name: 'Admin Tentativa Alterar Nome',
    });

    expect(second.outcome).toBe('ALREADY_ADMIN');
    expect(second.user.id).toBe(createdUser.id);
    expect(second.user.status).toBe('SUSPENDED');
    expect(second.user.name).toBe('Admin Original');
    expect(second.user.role).toBe('ADMIN');

    expect(repo.users).toHaveLength(1);
    expect(repo.users[0]?.passwordHash).toBe(originalHash);
    expect(await passwordService.verify(originalHash, initialPassword)).toBe(true);
    expect(await passwordService.verify(originalHash, secondPassword)).toBe(false);
    expect(repo.auditLogs).toHaveLength(1);
  });

  it('rejects email already belonging to PATIENT or PROFESSIONAL without modifying the account', async () => {
    const repo = new InMemoryTransactionalBootstrapRepo();
    const now = new Date();
    repo.users.push(
      {
        id: 'pat-1',
        name: 'Paciente Existente',
        email: 'paciente@lobasy.ao',
        phone: null,
        passwordHash: '$argon2id$existing-pat-hash',
        role: 'PATIENT',
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'prof-1',
        name: 'Profissional Existente',
        email: 'prof@lobasy.ao',
        phone: null,
        passwordHash: '$argon2id$existing-prof-hash',
        role: 'PROFESSIONAL',
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      },
    );

    const { logger } = createCapturingLogger();
    const useCase = new BootstrapAdminUseCase(repo, passwordService, logger);

    await expect(
      useCase.execute({
        email: 'paciente@lobasy.ao',
        password: 'ValidPassword123',
        name: 'Admin Collision',
      }),
    ).rejects.toThrowError(ConflictError);

    await expect(
      useCase.execute({
        email: 'PROF@lobasy.ao',
        password: 'ValidPassword123',
        name: 'Admin Collision',
      }),
    ).rejects.toThrowError(ConflictError);

    expect(repo.users[0]?.role).toBe('PATIENT');
    expect(repo.users[0]?.passwordHash).toBe('$argon2id$existing-pat-hash');
    expect(repo.users[1]?.role).toBe('PROFESSIONAL');
    expect(repo.users[1]?.passwordHash).toBe('$argon2id$existing-prof-hash');
    expect(repo.auditLogs).toHaveLength(0);
  });

  it('rejects missing env vars, invalid email, and weak passwords without exposing secrets in errors or logs', async () => {
    const repo = new InMemoryTransactionalBootstrapRepo();
    const { logger, logs } = createCapturingLogger();
    const useCase = new BootstrapAdminUseCase(repo, passwordService, logger);

    // Missing variables
    await expect(useCase.executeFromEnv({})).rejects.toThrowError(ValidationError);
    await expect(
      useCase.executeFromEnv({
        INITIAL_ADMIN_EMAIL: 'admin@lobasy.ao',
        INITIAL_ADMIN_PASSWORD: '',
        INITIAL_ADMIN_NAME: 'Admin',
      }),
    ).rejects.toThrowError(ValidationError);

    // Invalid email
    await expect(
      useCase.execute({
        email: 'not-an-email',
        password: 'ValidPassword123',
        name: 'Admin',
      }),
    ).rejects.toThrowError(ValidationError);

    // Invalid passwords (too short, no digit, no letter)
    const badPasswords = ['Abc12', 'OnlyLettersHere', '1234567890'];
    for (const badPassword of badPasswords) {
      let caughtError: unknown;
      try {
        await useCase.execute({
          email: 'admin@lobasy.ao',
          password: badPassword,
          name: 'Admin Valid Name',
        });
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeInstanceOf(ValidationError);
      expect(JSON.stringify(caughtError)).not.toContain(badPassword);
      expect(JSON.stringify(logs)).not.toContain(badPassword);
    }

    expect(repo.users).toHaveLength(0);
    expect(repo.auditLogs).toHaveLength(0);
  });

  it('handles uniqueness/serialization conflicts in AuthRepository.bootstrapAdminAtomic and concurrent bootstrap runs safely', async () => {
    // 1) Direct AuthRepository test simulating PostgreSQL P2002 / P2034 conflict during transaction
    const existingWinner: User = {
      id: 'winner-admin-id',
      name: 'Winner Admin',
      email: 'race@lobasy.ao',
      phone: null,
      passwordHash: '$argon2id$winner-hash',
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const p2002Error = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '6.0.0',
    });

    const mockPrismaForP2002 = {
      $transaction: vi.fn().mockRejectedValueOnce(p2002Error),
      user: {
        findUnique: vi.fn().mockResolvedValueOnce(existingWinner),
      },
    } as unknown as ConstructorParameters<typeof AuthRepository>[0];

    const authRepoP2002 = new AuthRepository(mockPrismaForP2002);
    const raceOutcome = await authRepoP2002.bootstrapAdminAtomic({
      name: 'Loser Admin',
      email: 'RACE@lobasy.ao',
      passwordHash: '$argon2id$loser-hash',
    });

    expect(raceOutcome.outcome).toBe('ALREADY_ADMIN');
    if (raceOutcome.outcome === 'ALREADY_ADMIN') {
      expect(raceOutcome.user.id).toBe('winner-admin-id');
      expect(raceOutcome.user.passwordHash).toBe('$argon2id$winner-hash');
    }

    // Also test P2034 serialization conflict resolving to ROLE_CONFLICT when winner is PATIENT
    const existingPatient: User = {
      ...existingWinner,
      id: 'pat-race-id',
      role: 'PATIENT',
    };
    const p2034Error = new Prisma.PrismaClientKnownRequestError('Serialization failure', {
      code: 'P2034',
      clientVersion: '6.0.0',
    });
    const mockPrismaForP2034 = {
      $transaction: vi.fn().mockRejectedValueOnce(p2034Error),
      user: {
        findUnique: vi.fn().mockResolvedValueOnce(existingPatient),
      },
    } as unknown as ConstructorParameters<typeof AuthRepository>[0];

    const authRepoP2034 = new AuthRepository(mockPrismaForP2034);
    const conflictOutcome = await authRepoP2034.bootstrapAdminAtomic({
      name: 'Loser Admin',
      email: 'race@lobasy.ao',
      passwordHash: '$argon2id$loser-hash',
    });
    expect(conflictOutcome).toEqual({
      outcome: 'ROLE_CONFLICT',
      existingRole: 'PATIENT',
      userId: 'pat-race-id',
    });

    // 2) Concurrent execution between two BootstrapAdminUseCase calls targeting same email
    const concurrentRepo = new InMemoryTransactionalBootstrapRepo();
    const { logger } = createCapturingLogger();
    const useCaseA = new BootstrapAdminUseCase(concurrentRepo, passwordService, logger);
    const useCaseB = new BootstrapAdminUseCase(concurrentRepo, passwordService, logger);

    const passwordA = 'ConcurrentPassA123';
    const passwordB = 'ConcurrentPassB456';

    const [resA, resB] = await Promise.all([
      useCaseA.execute({ email: 'concurrent@lobasy.ao', password: passwordA, name: 'Admin A' }),
      useCaseB.execute({ email: 'CONCURRENT@lobasy.ao', password: passwordB, name: 'Admin B' }),
    ]);

    const outcomes = [resA.outcome, resB.outcome].sort();
    expect(outcomes).toEqual(['ALREADY_ADMIN', 'CREATED']);
    expect(concurrentRepo.users).toHaveLength(1);
    expect(concurrentRepo.auditLogs).toHaveLength(1);

    const winnerOutcome = resA.outcome === 'CREATED' ? passwordA : passwordB;
    const loserOutcome = resA.outcome === 'CREATED' ? passwordB : passwordA;
    const finalUser = concurrentRepo.users[0];
    if (!finalUser) throw new Error('Expected one persisted user');
    expect(await passwordService.verify(finalUser.passwordHash, winnerOutcome)).toBe(true);
    expect(await passwordService.verify(finalUser.passwordHash, loserOutcome)).toBe(false);
  });

  it('keeps normal API/worker startup independent from INITIAL_ADMIN_* env vars and rejects CLI arguments with secrets', async () => {
    // Normal production env startup MUST succeed without INITIAL_ADMIN_* defined
    const parsedProdEnv = parseEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@host:5432/lobasy_prod',
      JWT_SECRET: 'prod-jwt-secret-that-is-over-32-characters-long!',
      PRIVATE_STORAGE_SIGNING_SECRET: 'prod-storage-secret-that-is-over-32-characters-long!',
      PRIVATE_STORAGE_PROVIDER: 's3',
      PRIVATE_STORAGE_S3_BUCKET: 'lobasy-kyc-prod',
      PRIVATE_STORAGE_S3_REGION: 'auto',
      PRIVATE_STORAGE_S3_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
      PRIVATE_STORAGE_S3_ACCESS_KEY_ID: 'r2-access-key',
      PRIVATE_STORAGE_S3_SECRET_ACCESS_KEY: 'r2-secret-key',
    });
    expect(parsedProdEnv.NODE_ENV).toBe('production');

    // CLI entrypoint must reject arguments so passwords are never passed via process argv
    const exitCode = await runBootstrapAdminCli({
      argv: ['--password', 'LeakyPass123'],
      env: {},
    });
    expect(exitCode).toBe(1);
  });
});
