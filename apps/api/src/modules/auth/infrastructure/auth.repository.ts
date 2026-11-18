import {
  Prisma,
  type PasswordResetToken,
  type PrismaClient,
  type RefreshSession,
  type User,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import type { UserRole } from '../domain/auth.types.js';

export type BootstrapAdminPersistenceResult =
  | { outcome: 'CREATED'; user: User }
  | { outcome: 'ALREADY_ADMIN'; user: User }
  | { outcome: 'ROLE_CONFLICT'; existingRole: UserRole; userId: string };

function isUniqueOrSerializationConflict(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2002' || err.code === 'P2034';
  }
  return false;
}

export interface InitialPatientProfileData {
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
}

export interface InitialProfessionalProfileData {
  categoryId?: string | null | undefined;
  specialtyId?: string | null | undefined;
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
  yearsOfExperience?: number | null | undefined;
  publicPhotoUrl?: string | null | undefined;
  publicContactEnabled?: boolean | undefined;
}

export interface CreateUserData {
  name: string;
  email: string;
  phone?: string | null | undefined;
  passwordHash: string;
  role: UserRole;
  patientProfile?: InitialPatientProfileData | undefined;
  professionalProfile?: InitialProfessionalProfileData | undefined;
}

export interface CreateSessionData {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

export class AuthRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async findUserByEmail(email: string): Promise<User | null> {
    return this.db.user.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
  }

  async findUserById(id: string): Promise<User | null> {
    return this.db.user.findUnique({
      where: { id },
    });
  }

  /**
   * Atomically creates a User and its corresponding 1:1 domain profile
   * (PatientProfile for PATIENT, ProfessionalProfile for PROFESSIONAL)
   * within a single database transaction.
   *
   * If profile creation fails, the User creation is rolled back so no
   * orphan account without a profile can ever exist.
   */
  async createUser(data: CreateUserData): Promise<User> {
    return this.db.$transaction(
      async (tx) => {
        const user = await tx.user.create({
          data: {
            name: data.name.trim(),
            email: data.email.toLowerCase().trim(),
            phone: data.phone ?? null,
            passwordHash: data.passwordHash,
            role: data.role,
            status: 'ACTIVE',
          },
        });

        if (data.role === 'PATIENT') {
          await tx.patientProfile.create({
            data: {
              userId: user.id,
              municipality: data.patientProfile?.municipality?.trim() ?? null,
              zone: data.patientProfile?.zone?.trim() ?? null,
            },
          });
        } else if (data.role === 'PROFESSIONAL') {
          await tx.professionalProfile.create({
            data: {
              userId: user.id,
              categoryId: data.professionalProfile?.categoryId ?? null,
              specialtyId: data.professionalProfile?.specialtyId ?? null,
              municipality: data.professionalProfile?.municipality?.trim() ?? null,
              zone: data.professionalProfile?.zone?.trim() ?? null,
              yearsOfExperience: data.professionalProfile?.yearsOfExperience ?? null,
              publicPhotoUrl: data.professionalProfile?.publicPhotoUrl?.trim() ?? null,
              publicContactEnabled: data.professionalProfile?.publicContactEnabled ?? false,
              verificationStatus: 'NOT_SUBMITTED',
            },
          });
        }

        return user;
      },
      {
        maxWait: 15_000,
        timeout: 25_000,
      },
    );
  }

  async createRefreshSession(data: CreateSessionData): Promise<RefreshSession> {
    return this.db.refreshSession.create({
      data: {
        userId: data.userId,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
        ipAddress: data.ipAddress ?? null,
        userAgent: data.userAgent ?? null,
      },
    });
  }

  async findRefreshSessionByTokenHash(
    tokenHash: string,
  ): Promise<(RefreshSession & { user: User }) | null> {
    return this.db.refreshSession.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
  }

  /**
   * Replaces an existing session with a new one atomically, marking the old one as rotated.
   *
   * CONCURRENCY SAFETY: Uses a serializable transaction and a conditional update
   * on revokedAt IS NULL to implement a Compare-And-Swap (CAS) pattern.
   * If two concurrent requests race with the same refresh token, only ONE will
   * succeed in the UPDATE — the other will find revokedAt is already set
   * (affected rows = 0) and the transaction will abort.
   *
   * This prevents the classic TOCTOU race condition where two concurrent
   * refresh requests both pass the "revokedAt === null" check in application
   * code before either commits the rotation.
   */
  async rotateRefreshSession(
    oldSessionId: string,
    newSessionData: CreateSessionData,
  ): Promise<RefreshSession> {
    return this.db.$transaction(
      async (tx) => {
        // CAS: Only revoke the old session if it has NOT already been revoked.
        // This atomic conditional update is the serialization point.
        const updated = await tx.refreshSession.updateMany({
          where: {
            id: oldSessionId,
            revokedAt: null, // <-- CAS guard: only proceed if not yet revoked
          },
          data: {
            revokedAt: new Date(),
            lastUsedAt: new Date(),
          },
        });

        // If count === 0, the session was already rotated or revoked by a concurrent request.
        // Abort by throwing — the transaction will roll back any partial work.
        if (updated.count === 0) {
          throw new Error('SESSION_ALREADY_ROTATED');
        }

        // Only create the new session if we won the CAS race.
        const newSession = await tx.refreshSession.create({
          data: {
            userId: newSessionData.userId,
            tokenHash: newSessionData.tokenHash,
            expiresAt: newSessionData.expiresAt,
            ipAddress: newSessionData.ipAddress ?? null,
            userAgent: newSessionData.userAgent ?? null,
          },
        });

        // Update the old session's replacedBySessionId in the same transaction
        await tx.refreshSession.update({
          where: { id: oldSessionId },
          data: { replacedBySessionId: newSession.id },
        });

        return newSession;
      },
      {
        isolationLevel: 'Serializable',
        maxWait: 10000,
        timeout: 15000,
      },
    );
  }

  /**
   * Atomically consumes a password reset token using a CAS (Compare-And-Swap) pattern.
   *
   * CONCURRENCY SAFETY: Uses a conditional UPDATE on usedAt IS NULL as the
   * serialization point. If two concurrent requests race with the same reset
   * token, only ONE will succeed (updated.count > 0). The other receives
   * count === 0 and must be rejected, preventing double-consumption.
   *
   * Returns true if the token was successfully consumed, false if already used.
   */
  async consumePasswordResetToken(tokenId: string): Promise<boolean> {
    const updated = await this.db.passwordResetToken.updateMany({
      where: {
        id: tokenId,
        usedAt: null, // CAS guard: only consume if not yet used
      },
      data: {
        usedAt: new Date(),
      },
    });

    return updated.count > 0;
  }

  /**
   * Atomically resets a user's password as part of a password recovery flow.
   *
   * ATOMICITY: All of the following steps are executed within a single
   * READ COMMITTED transaction so they either all succeed or all roll back:
   *   1. CAS: mark the reset token as used (usedAt IS NULL guard).
   *   2. Update the user's passwordHash.
   *   3. Revoke all active refresh sessions for the user.
   *   4. Invalidate all other pending reset tokens for the user.
   *
   * The pre-computed passwordHash (from Argon2id) is passed in so that the
   * expensive hashing is done BEFORE the transaction begins, keeping the
   * lock window as short as possible.
   *
   * Returns false when the CAS guard fails (another request consumed the token
   * first), true on success.
   *
   * NOTE: READ COMMITTED isolation is sufficient here because the CAS guard
   * (updateMany WHERE usedAt IS NULL) is itself atomic at the row level.
   * A Serializable transaction would add overhead without additional safety
   * for this write-only transaction.
   */
  async resetPasswordAtomic(params: {
    tokenId: string;
    userId: string;
    newPasswordHash: string;
  }): Promise<boolean> {
    return this.db.$transaction(
      async (tx) => {
        // Step 1 — CAS: consume the reset token atomically.
        const consumed = await tx.passwordResetToken.updateMany({
          where: { id: params.tokenId, usedAt: null },
          data: { usedAt: new Date() },
        });

        if (consumed.count === 0) {
          // Another concurrent request consumed this token first — roll back.
          return false;
        }

        // Step 2 — Update the user's password hash.
        await tx.user.update({
          where: { id: params.userId },
          data: { passwordHash: params.newPasswordHash },
        });

        // Step 3 — Revoke all active refresh sessions.
        await tx.refreshSession.updateMany({
          where: { userId: params.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });

        // Step 4 — Invalidate all other pending reset tokens for this user.
        await tx.passwordResetToken.updateMany({
          where: { userId: params.userId, usedAt: null },
          data: { usedAt: new Date() },
        });

        return true;
      },
      { maxWait: 15_000, timeout: 25_000 },
    );
  }

  async revokeRefreshSession(sessionId: string): Promise<void> {
    await this.db.refreshSession.update({
      where: { id: sessionId },
      data: {
        revokedAt: new Date(),
        lastUsedAt: new Date(),
      },
    });
  }

  async revokeAllUserSessions(userId: string): Promise<void> {
    await this.db.refreshSession.updateMany({
      where: {
        userId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  async createPasswordResetToken(data: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<PasswordResetToken> {
    return this.db.passwordResetToken.create({
      data: {
        userId: data.userId,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
      },
    });
  }

  async findPasswordResetToken(
    tokenHash: string,
  ): Promise<(PasswordResetToken & { user: User }) | null> {
    return this.db.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
  }

  async markPasswordResetTokenUsed(id: string): Promise<void> {
    await this.db.passwordResetToken.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }

  async invalidatePreviousResetTokens(userId: string): Promise<void> {
    await this.db.passwordResetToken.updateMany({
      where: {
        userId,
        usedAt: null,
      },
      data: {
        usedAt: new Date(),
      },
    });
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    await this.db.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
  }

  /**
   * Atomically creates the initial ADMIN account and records ADMIN_BOOTSTRAPPED in AuditLog
   * inside a Serializable transaction, or returns ALREADY_ADMIN / ROLE_CONFLICT idempotently
   * without mutating any existing user record.
   *
   * Handles concurrent races (PostgreSQL P2002 unique email / P2034 SSI serialization conflict)
   * so simultaneous bootstrap invocations produce at most one ADMIN creation and never overwrite
   * credentials.
   */
  async bootstrapAdminAtomic(data: {
    name: string;
    email: string;
    passwordHash: string;
  }): Promise<BootstrapAdminPersistenceResult> {
    const normalizedEmail = data.email.toLowerCase().trim();
    const cleanName = data.name.trim();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.db.$transaction(
          async (tx) => {
            const existing = await tx.user.findUnique({
              where: { email: normalizedEmail },
            });

            if (existing) {
              if (existing.role !== 'ADMIN') {
                return {
                  outcome: 'ROLE_CONFLICT' as const,
                  existingRole: existing.role,
                  userId: existing.id,
                };
              }

              return {
                outcome: 'ALREADY_ADMIN' as const,
                user: existing,
              };
            }

            const created = await tx.user.create({
              data: {
                name: cleanName,
                email: normalizedEmail,
                passwordHash: data.passwordHash,
                role: 'ADMIN',
                status: 'ACTIVE',
              },
            });

            await tx.auditLog.create({
              data: {
                eventType: 'ADMIN_BOOTSTRAPPED',
                entityType: 'User',
                entityId: created.id,
                actorId: null,
                actorType: 'SYSTEM',
                metadata: {
                  email: created.email,
                  role: 'ADMIN',
                  status: 'ACTIVE',
                  mechanism: 'CLI_BOOTSTRAP',
                },
              },
            });

            return {
              outcome: 'CREATED' as const,
              user: created,
            };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            maxWait: 10_000,
            timeout: 15_000,
          },
        );
      } catch (err: unknown) {
        if (isUniqueOrSerializationConflict(err)) {
          const winner = await this.findUserByEmail(normalizedEmail);
          if (winner) {
            if (winner.role !== 'ADMIN') {
              return {
                outcome: 'ROLE_CONFLICT',
                existingRole: winner.role,
                userId: winner.id,
              };
            }
            return {
              outcome: 'ALREADY_ADMIN',
              user: winner,
            };
          }
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to resolve concurrent admin bootstrap transaction after retries');
  }
}

export const authRepository = new AuthRepository();
