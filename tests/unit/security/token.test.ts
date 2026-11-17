import { describe, it, expect } from 'vitest';
import {
  generateSecureToken,
  hashToken,
  timingSafeCompare,
} from '../../../src/shared/utils/crypto.js';
import { tokenService } from '../../../src/modules/auth/application/token.service.js';
import type { SafeUser } from '../../../src/modules/auth/domain/auth.types.js';

describe('Cryptographic Token Utilities', () => {
  it('generates a 64-character hex string for 32 bytes of entropy', () => {
    const token = generateSecureToken(32);
    expect(token).toHaveLength(64);
    expect(/^[0-9a-f]{64}$/.test(token)).toBe(true);
  });

  it('generates distinct random tokens on subsequent calls', () => {
    const token1 = generateSecureToken(32);
    const token2 = generateSecureToken(32);
    expect(token1).not.toBe(token2);
  });

  it('computes deterministic SHA-256 hashes', () => {
    const token = 'sample-token-for-hashing-test';
    const hash1 = hashToken(token);
    const hash2 = hashToken(token);

    expect(hash1).toHaveLength(64);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(token);
  });

  it('performs constant-time string comparisons correctly', () => {
    expect(timingSafeCompare('token-abc-123', 'token-abc-123')).toBe(true);
    expect(timingSafeCompare('token-abc-123', 'token-xyz-999')).toBe(false);
    expect(timingSafeCompare('short', 'much-longer-string')).toBe(false);
  });
});

describe('TokenService', () => {
  it('generates refresh token with 7 days expiration', () => {
    const { rawToken, tokenHash, expiresAt } = tokenService.generateRefreshToken();

    expect(rawToken).toHaveLength(64);
    expect(tokenHash).toHaveLength(64);

    const now = Date.now();
    const diffMs = expiresAt.getTime() - now;
    const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
    expect(diffDays).toBe(7);
  });

  it('generates password reset token with 30 minutes expiration', () => {
    const { rawToken, tokenHash, expiresAt } = tokenService.generatePasswordResetToken();

    expect(rawToken).toHaveLength(64);
    expect(tokenHash).toHaveLength(64);

    const now = Date.now();
    const diffMs = expiresAt.getTime() - now;
    const diffMinutes = Math.round(diffMs / (1000 * 60));
    expect(diffMinutes).toBe(30);
  });

  it('creates a signed token pair for a safe user', () => {
    const user: SafeUser = {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Maria Silva',
      email: 'maria@example.com',
      phone: null,
      role: 'PATIENT',
      status: 'ACTIVE',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const mockJwtSigner = {
      sign: () => 'mock.signed.jwt.access.token',
    };

    const tokens = tokenService.createTokenPair(user, mockJwtSigner, 'my-raw-refresh-token');

    expect(tokens.accessToken).toBe('mock.signed.jwt.access.token');
    expect(tokens.refreshToken).toBe('my-raw-refresh-token');
    expect(tokens.tokenType).toBe('Bearer');
    expect(tokens.expiresIn).toBe(900);
  });
});
