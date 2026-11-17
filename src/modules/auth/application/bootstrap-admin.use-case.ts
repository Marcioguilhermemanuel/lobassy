import type { User } from '@prisma/client';
import { z } from 'zod';
import {
  passwordService,
  type PasswordService,
} from '../../../infrastructure/security/password.service.js';
import { ConflictError, ValidationError } from '../../../shared/errors/index.js';
import type { SafeUser } from '../domain/auth.types.js';
import {
  authRepository,
  type BootstrapAdminPersistenceResult,
} from '../infrastructure/auth.repository.js';
import { EmailSchema, PasswordSchema, UserNameSchema } from '../presentation/auth.schemas.js';

export const BootstrapAdminEnvSchema = z.object({
  INITIAL_ADMIN_EMAIL: z
    .string({ required_error: 'INITIAL_ADMIN_EMAIL is required' })
    .trim()
    .min(1, 'INITIAL_ADMIN_EMAIL is required')
    .pipe(EmailSchema)
    .transform((v) => v.toLowerCase().trim()),
  INITIAL_ADMIN_PASSWORD: z
    .string({ required_error: 'INITIAL_ADMIN_PASSWORD is required' })
    .min(1, 'INITIAL_ADMIN_PASSWORD is required')
    .pipe(PasswordSchema),
  INITIAL_ADMIN_NAME: z
    .string({ required_error: 'INITIAL_ADMIN_NAME is required' })
    .trim()
    .min(1, 'INITIAL_ADMIN_NAME is required')
    .pipe(UserNameSchema),
});

export interface BootstrapAdminInput {
  email?: string | undefined;
  password?: string | undefined;
  name?: string | undefined;
}

export interface BootstrapAdminResult {
  outcome: 'CREATED' | 'ALREADY_ADMIN';
  user: SafeUser;
}

export interface BootstrapLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface IBootstrapAdminAuthRepository {
  findUserByEmail(email: string): Promise<User | null>;
  bootstrapAdminAtomic(data: {
    name: string;
    email: string;
    passwordHash: string;
  }): Promise<BootstrapAdminPersistenceResult>;
}

const defaultBootstrapLogger: BootstrapLogger = {
  info: (obj, msg) => {
    process.stdout.write(
      JSON.stringify({
        level: 'info',
        time: Date.now(),
        name: 'admin-bootstrap',
        msg,
        ...obj,
      }) + '\n',
    );
  },
  warn: (obj, msg) => {
    process.stderr.write(
      JSON.stringify({
        level: 'warn',
        time: Date.now(),
        name: 'admin-bootstrap',
        msg,
        ...obj,
      }) + '\n',
    );
  },
  error: (obj, msg) => {
    process.stderr.write(
      JSON.stringify({
        level: 'error',
        time: Date.now(),
        name: 'admin-bootstrap',
        msg,
        ...obj,
      }) + '\n',
    );
  },
};

function toSafeUser(user: User): SafeUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export class BootstrapAdminUseCase {
  private readonly repo: IBootstrapAdminAuthRepository;
  private readonly passwords: Pick<PasswordService, 'hash'>;
  private readonly logger: BootstrapLogger;

  constructor(
    repo: IBootstrapAdminAuthRepository = authRepository,
    passwords: Pick<PasswordService, 'hash'> = passwordService,
    logger: BootstrapLogger = defaultBootstrapLogger,
  ) {
    this.repo = repo;
    this.passwords = passwords;
    this.logger = logger;
  }

  async executeFromEnv(
    rawEnv: Record<string, string | undefined> = process.env,
  ): Promise<BootstrapAdminResult> {
    return this.execute({
      email: rawEnv['INITIAL_ADMIN_EMAIL'],
      password: rawEnv['INITIAL_ADMIN_PASSWORD'],
      name: rawEnv['INITIAL_ADMIN_NAME'],
    });
  }

  async execute(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
    const parsed = BootstrapAdminEnvSchema.safeParse({
      INITIAL_ADMIN_EMAIL: input.email,
      INITIAL_ADMIN_PASSWORD: input.password,
      INITIAL_ADMIN_NAME: input.name,
    });

    if (!parsed.success) {
      // Never echo secret values such as INITIAL_ADMIN_PASSWORD in error details or logs
      const details = parsed.error.issues.map((issue) => ({
        field: issue.path.join('.') || 'env',
        message: issue.message,
      }));
      this.logger.error({ details }, 'Invalid admin bootstrap configuration');
      throw new ValidationError('Invalid admin bootstrap configuration', details);
    }

    const email = parsed.data.INITIAL_ADMIN_EMAIL;
    const name = parsed.data.INITIAL_ADMIN_NAME;
    const password = parsed.data.INITIAL_ADMIN_PASSWORD;

    // Pre-flight fast path avoids unnecessary Argon2id hashing when account already exists;
    // transactional bootstrapAdminAtomic remains the authoritative concurrency & integrity boundary.
    const existing = await this.repo.findUserByEmail(email);
    if (existing) {
      if (existing.role !== 'ADMIN') {
        this.logger.error(
          { email, existingRole: existing.role },
          'Refusing admin bootstrap: email already belongs to a non-ADMIN account',
        );
        throw new ConflictError(
          'Cannot bootstrap ADMIN account: email already belongs to a non-ADMIN user',
          [{ field: 'INITIAL_ADMIN_EMAIL', message: 'Email belongs to a non-ADMIN account' }],
        );
      }

      this.logger.info(
        {
          outcome: 'ALREADY_ADMIN',
          userId: existing.id,
          email: existing.email,
          status: existing.status,
        },
        'Admin bootstrap skipped: ADMIN account already exists',
      );
      return {
        outcome: 'ALREADY_ADMIN',
        user: toSafeUser(existing),
      };
    }

    const passwordHash = await this.passwords.hash(password);

    const persistence = await this.repo.bootstrapAdminAtomic({
      name,
      email,
      passwordHash,
    });

    if (persistence.outcome === 'ROLE_CONFLICT') {
      this.logger.error(
        { email, existingRole: persistence.existingRole },
        'Refusing admin bootstrap after concurrent conflict: email belongs to a non-ADMIN account',
      );
      throw new ConflictError(
        'Cannot bootstrap ADMIN account: email already belongs to a non-ADMIN user',
        [{ field: 'INITIAL_ADMIN_EMAIL', message: 'Email belongs to a non-ADMIN account' }],
      );
    }

    if (persistence.outcome === 'ALREADY_ADMIN') {
      this.logger.info(
        {
          outcome: 'ALREADY_ADMIN',
          userId: persistence.user.id,
          email: persistence.user.email,
          status: persistence.user.status,
        },
        'Admin bootstrap resolved idempotently: ADMIN account already exists',
      );
      return {
        outcome: 'ALREADY_ADMIN',
        user: toSafeUser(persistence.user),
      };
    }

    this.logger.info(
      {
        outcome: 'CREATED',
        userId: persistence.user.id,
        email: persistence.user.email,
        role: persistence.user.role,
        status: persistence.user.status,
      },
      'Initial ADMIN account bootstrapped successfully',
    );

    return {
      outcome: 'CREATED',
      user: toSafeUser(persistence.user),
    };
  }
}

export const bootstrapAdminUseCase = new BootstrapAdminUseCase();
