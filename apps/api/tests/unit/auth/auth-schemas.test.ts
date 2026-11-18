import { describe, it, expect } from 'vitest';
import {
  PasswordSchema,
  EmailSchema,
  RegisterRequestSchema,
  LoginRequestSchema,
  RefreshRequestSchema,
  ResetPasswordRequestSchema,
} from '../../../src/modules/auth/presentation/auth.schemas.js';

describe('PasswordSchema Validation', () => {
  it('accepts passwords meeting all criteria', () => {
    expect(PasswordSchema.safeParse('Password123').success).toBe(true);
    expect(PasswordSchema.safeParse('validPass99!').success).toBe(true);
    expect(PasswordSchema.safeParse('Correct-Horse-Battery-Staple-1').success).toBe(true);
  });

  it('rejects passwords shorter than 8 characters', () => {
    const res = PasswordSchema.safeParse('Pass1');
    expect(res.success).toBe(false);
  });

  it('rejects passwords longer than 128 characters', () => {
    const res = PasswordSchema.safeParse('A1'.repeat(65));
    expect(res.success).toBe(false);
  });

  it('rejects passwords containing only numbers', () => {
    const res = PasswordSchema.safeParse('1234567890');
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.errors.some((e) => e.message.includes('letter'))).toBe(true);
    }
  });

  it('rejects passwords containing only letters', () => {
    const res = PasswordSchema.safeParse('abcdefghijk');
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.errors.some((e) => e.message.includes('number'))).toBe(true);
    }
  });
});

describe('EmailSchema Validation', () => {
  it('accepts valid email addresses', () => {
    expect(EmailSchema.safeParse('user@example.com').success).toBe(true);
    expect(EmailSchema.safeParse('doctor.smith@clinic.co.ao').success).toBe(true);
  });

  it('rejects invalid email formats', () => {
    expect(EmailSchema.safeParse('not-an-email').success).toBe(false);
    expect(EmailSchema.safeParse('@missinguser.com').success).toBe(false);
    expect(EmailSchema.safeParse('missingdomain@').success).toBe(false);
  });
});

describe('RegisterRequestSchema', () => {
  const validPatient = {
    name: 'Ana Sousa',
    email: 'ana@example.com',
    password: 'Password123',
    role: 'PATIENT',
  };

  const validProfessional = {
    name: 'Dr. Carlos Lima',
    email: 'carlos@example.com',
    phone: '+244923000000',
    password: 'Password123',
    role: 'PROFESSIONAL',
  };

  it('accepts valid PATIENT registration', () => {
    expect(RegisterRequestSchema.safeParse(validPatient).success).toBe(true);
  });

  it('accepts valid PROFESSIONAL registration', () => {
    expect(RegisterRequestSchema.safeParse(validProfessional).success).toBe(true);
  });

  it('strictly rejects registration with role ADMIN', () => {
    const adminAttempt = {
      ...validPatient,
      role: 'ADMIN',
    };
    const res = RegisterRequestSchema.safeParse(adminAttempt);
    expect(res.success).toBe(false);
  });

  it('rejects registration with invalid role string', () => {
    const res = RegisterRequestSchema.safeParse({
      ...validPatient,
      role: 'SUPERUSER',
    });
    expect(res.success).toBe(false);
  });

  it('rejects registration with name shorter than 2 characters', () => {
    const res = RegisterRequestSchema.safeParse({
      ...validPatient,
      name: 'A',
    });
    expect(res.success).toBe(false);
  });
});

describe('LoginRequestSchema', () => {
  it('accepts valid login credentials', () => {
    const res = LoginRequestSchema.safeParse({
      email: 'user@example.com',
      password: 'Password123',
    });
    expect(res.success).toBe(true);
  });

  it('rejects empty password', () => {
    const res = LoginRequestSchema.safeParse({
      email: 'user@example.com',
      password: '',
    });
    expect(res.success).toBe(false);
  });
});

describe('RefreshRequestSchema', () => {
  it('accepts valid refresh token payload', () => {
    const res = RefreshRequestSchema.safeParse({
      refreshToken: 'some-random-opaque-token',
    });
    expect(res.success).toBe(true);
  });

  it('rejects missing refresh token', () => {
    const res = RefreshRequestSchema.safeParse({});
    expect(res.success).toBe(false);
  });
});

describe('ResetPasswordRequestSchema', () => {
  it('accepts valid reset payload', () => {
    const res = ResetPasswordRequestSchema.safeParse({
      token: 'valid-reset-token',
      password: 'NewPassword123',
    });
    expect(res.success).toBe(true);
  });

  it('rejects weak password on reset', () => {
    const res = ResetPasswordRequestSchema.safeParse({
      token: 'valid-reset-token',
      password: 'weak',
    });
    expect(res.success).toBe(false);
  });
});
