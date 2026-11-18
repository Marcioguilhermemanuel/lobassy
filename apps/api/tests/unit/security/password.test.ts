import { describe, it, expect } from 'vitest';
import { PasswordService } from '../../../src/infrastructure/security/password.service.js';

describe('PasswordService (Argon2id)', () => {
  // Use fast test parameters
  const service = new PasswordService({ memoryCost: 4096, timeCost: 1, parallelism: 1 });

  it('hashes a password using Argon2id format', async () => {
    const raw = 'SecretPass123';
    const hash = await service.hash(raw);

    expect(hash).toBeDefined();
    expect(hash.startsWith('$argon2id$')).toBe(true);
  });

  it('verifies a matching password correctly', async () => {
    const raw = 'SecretPass123';
    const hash = await service.hash(raw);

    const isValid = await service.verify(hash, raw);
    expect(isValid).toBe(true);
  });

  it('rejects an incorrect password safely without throwing', async () => {
    const raw = 'SecretPass123';
    const hash = await service.hash(raw);

    const isValid = await service.verify(hash, 'WrongPassword456');
    expect(isValid).toBe(false);
  });

  it('rejects a malformed hash safely without throwing', async () => {
    const isValid = await service.verify('not-a-valid-argon2-hash', 'SecretPass123');
    expect(isValid).toBe(false);
  });

  it('generates unique salts for identical passwords', async () => {
    const raw = 'SecretPass123';
    const hash1 = await service.hash(raw);
    const hash2 = await service.hash(raw);

    expect(hash1).not.toBe(hash2);
    expect(await service.verify(hash1, raw)).toBe(true);
    expect(await service.verify(hash2, raw)).toBe(true);
  });
});
