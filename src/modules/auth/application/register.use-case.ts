import { ConflictError, ValidationError } from '../../../shared/errors/index.js';
import { passwordService } from '../../../infrastructure/security/password.service.js';
import { authRepository } from '../infrastructure/auth.repository.js';
import { tokenService, type IJwtSigner } from './token.service.js';
import { auditService } from '../../audit/audit.service.js';
import { validateCategoryAndSpecialtyPair } from '../../classifications/application/classification.use-cases.js';
import type { SafeUser, AuthTokens, UserRole } from '../domain/auth.types.js';

export interface RegisterInput {
  name: string;
  email: string;
  phone?: string | null | undefined;
  password: string;
  role: UserRole;
  municipality?: string | null | undefined;
  zone?: string | null | undefined;
  categoryId?: string | null | undefined;
  specialtyId?: string | null | undefined;
  yearsOfExperience?: number | null | undefined;
  publicPhotoUrl?: string | null | undefined;
  publicContactEnabled?: boolean | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface RegisterResult {
  user: SafeUser;
  tokens: AuthTokens;
}

export class RegisterUseCase {
  async execute(input: RegisterInput, jwtSigner: IJwtSigner): Promise<RegisterResult> {
    // 1. Enforce role restrictions — Public registration must never create an ADMIN account
    if (input.role === 'ADMIN') {
      throw new ValidationError('Registration with role ADMIN is not permitted');
    }

    // 2. Validate role-specific profile fields
    if (input.role === 'PATIENT') {
      if (
        (input.categoryId !== undefined && input.categoryId !== null) ||
        (input.specialtyId !== undefined && input.specialtyId !== null) ||
        (input.yearsOfExperience !== undefined && input.yearsOfExperience !== null) ||
        (input.publicPhotoUrl !== undefined && input.publicPhotoUrl !== null) ||
        input.publicContactEnabled !== undefined
      ) {
        throw new ValidationError(
          'Professional profile fields cannot be provided when registering as PATIENT',
        );
      }
    }

    if (input.role === 'PROFESSIONAL') {
      const hasCategory = Boolean(input.categoryId);
      const hasSpecialty = Boolean(input.specialtyId);
      if (hasCategory !== hasSpecialty) {
        throw new ValidationError(
          'Both categoryId and specialtyId must be provided together when classifying a professional',
          [
            {
              field: !hasCategory ? 'categoryId' : 'specialtyId',
              message: 'Both categoryId and specialtyId are required together',
            },
          ],
        );
      }

      if (input.categoryId && input.specialtyId) {
        await validateCategoryAndSpecialtyPair(input.categoryId, input.specialtyId);
      }
    }

    const normalizedEmail = input.email.toLowerCase().trim();

    // 3. Check email uniqueness
    const existingEmail = await authRepository.findUserByEmail(normalizedEmail);
    if (existingEmail) {
      throw new ConflictError('An account with this email address already exists');
    }

    // 4. Hash password using Argon2id
    const passwordHash = await passwordService.hash(input.password);

    // 5. Atomically create User + corresponding Profile (PatientProfile or ProfessionalProfile)
    const user = await authRepository.createUser({
      name: input.name,
      email: normalizedEmail,
      phone: input.phone,
      passwordHash,
      role: input.role,
      ...(input.role === 'PATIENT'
        ? {
            patientProfile: {
              municipality: input.municipality,
              zone: input.zone,
            },
          }
        : {
            professionalProfile: {
              categoryId: input.categoryId ?? null,
              specialtyId: input.specialtyId ?? null,
              municipality: input.municipality ?? null,
              zone: input.zone ?? null,
              yearsOfExperience: input.yearsOfExperience ?? null,
              publicPhotoUrl: input.publicPhotoUrl ?? null,
              publicContactEnabled: input.publicContactEnabled ?? false,
            },
          }),
    });

    const safeUser: SafeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    // 6. Generate refresh token & session
    const { rawToken, tokenHash, expiresAt } = tokenService.generateRefreshToken();
    await authRepository.createRefreshSession({
      userId: user.id,
      tokenHash,
      expiresAt,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });

    // 7. Generate access token
    const tokens = tokenService.createTokenPair(safeUser, jwtSigner, rawToken);

    // 8. Audit log event
    await auditService.record({
      eventType: 'ACCOUNT_REGISTERED',
      entityType: 'User',
      entityId: user.id,
      actorId: user.id,
      actorType: user.role,
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: { role: user.role, email: user.email },
    });

    return { user: safeUser, tokens };
  }
}

export const registerUseCase = new RegisterUseCase();
