import { env } from '../../../config/env.js';
import { generateSecureToken, hashToken } from '../../../shared/utils/crypto.js';
import type { SafeUser, AuthTokens, JwtAccessPayload } from '../domain/auth.types.js';

export interface IJwtSigner {
  sign(payload: JwtAccessPayload): string;
}

export class TokenService {
  /**
   * Generates a new opaque random refresh token and its SHA-256 hash.
   */
  generateRefreshToken(): { rawToken: string; tokenHash: string; expiresAt: Date } {
    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(
      Date.now() + env.REFRESH_TOKEN_EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000,
    );

    return { rawToken, tokenHash, expiresAt };
  }

  /**
   * Generates a new opaque random password reset token and its SHA-256 hash.
   */
  generatePasswordResetToken(): { rawToken: string; tokenHash: string; expiresAt: Date } {
    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(
      Date.now() + env.PASSWORD_RESET_TOKEN_EXPIRES_IN_MINUTES * 60 * 1000,
    );

    return { rawToken, tokenHash, expiresAt };
  }

  /**
   * Creates an AuthTokens pair (access token + refresh token).
   */
  createTokenPair(user: SafeUser, jwtSigner: IJwtSigner, rawRefreshToken: string): AuthTokens {
    const accessPayload: JwtAccessPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      tokenType: 'access',
    };

    const accessToken = jwtSigner.sign(accessPayload);

    // Derive expiresIn from the configured JWT_ACCESS_EXPIRES_IN env value (e.g. '15m', '1h', '7d').
    // This keeps the response field consistent with the actual token expiry.
    function parseExpiresInSeconds(value: string): number {
      const num = parseInt(value, 10);
      if (value.endsWith('m')) return num * 60;
      if (value.endsWith('h')) return num * 3600;
      if (value.endsWith('d')) return num * 86400;
      return num; // assume raw seconds
    }
    const expiresInSeconds = parseExpiresInSeconds(env.JWT_ACCESS_EXPIRES_IN);

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      tokenType: 'Bearer',
      expiresIn: expiresInSeconds,
    };
  }
}

export const tokenService = new TokenService();
