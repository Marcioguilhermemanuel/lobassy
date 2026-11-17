import { hash, verify, Algorithm } from '@node-rs/argon2';
import { env } from '../../config/env.js';

export interface PasswordServiceOptions {
  memoryCost?: number;
  timeCost?: number;
  parallelism?: number;
}

/**
 * Service responsible for hashing and verifying passwords using Argon2id.
 * Follows OWASP and NIST recommendations for password hashing.
 */
export class PasswordService {
  private readonly memoryCost: number;
  private readonly timeCost: number;
  private readonly parallelism: number;

  constructor(options?: PasswordServiceOptions) {
    this.memoryCost = options?.memoryCost ?? env.ARGON2_MEMORY_COST;
    this.timeCost = options?.timeCost ?? env.ARGON2_TIME_COST;
    this.parallelism = options?.parallelism ?? env.ARGON2_PARALLELISM;
  }

  /**
   * Hashes a plaintext password using Argon2id with configured cost parameters.
   */
  async hash(password: string): Promise<string> {
    return hash(password, {
      algorithm: Algorithm.Argon2id,
      memoryCost: this.memoryCost,
      timeCost: this.timeCost,
      parallelism: this.parallelism,
    });
  }

  /**
   * Verifies a plaintext password against an Argon2id hash.
   * Returns true if valid, false otherwise. Never throws on mismatch.
   */
  async verify(hashValue: string, plaintext: string): Promise<boolean> {
    try {
      return await verify(hashValue, plaintext);
    } catch {
      return false;
    }
  }
}

export const passwordService = new PasswordService();
