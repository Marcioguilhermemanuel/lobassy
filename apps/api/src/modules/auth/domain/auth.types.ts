import type { UserRole as PrismaUserRole, UserStatus as PrismaUserStatus } from '@prisma/client';

export type UserRole = PrismaUserRole;
export const UserRole = {
  PATIENT: 'PATIENT' as const,
  PROFESSIONAL: 'PROFESSIONAL' as const,
  ADMIN: 'ADMIN' as const,
};

export type UserStatus = PrismaUserStatus;
export const UserStatus = {
  ACTIVE: 'ACTIVE' as const,
  SUSPENDED: 'SUSPENDED' as const,
};

/**
 * Public, safe representation of a user account.
 * Never includes password hashes or internal security tokens.
 */
export interface SafeUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: UserRole;
  status: UserStatus;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Standard token pair response returned on login, registration and refresh.
 */
export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number; // In seconds
}

/**
 * Claims contained within the signed JWT access token.
 */
export interface JwtAccessPayload {
  sub: string; // User ID (UUID)
  email: string;
  role: UserRole;
  status: UserStatus;
  tokenType: 'access';
  iat?: number;
  exp?: number;
  iss?: string;
  aud?: string;
}
