import { z } from 'zod';

// ---------------------------------------------------------------------------
// Shared field schemas
// ---------------------------------------------------------------------------

export const PasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must not exceed 128 characters')
  .refine((pwd) => /[a-zA-Z]/.test(pwd), {
    message: 'Password must contain at least one letter',
  })
  .refine((pwd) => /[0-9]/.test(pwd), {
    message: 'Password must contain at least one number',
  });

export const EmailSchema = z
  .string()
  .email('Invalid email address format')
  .max(255, 'Email cannot exceed 255 characters');

export const UserNameSchema = z
  .string({ required_error: 'Name is required' })
  .trim()
  .min(2, 'Name must be at least 2 characters')
  .max(255, 'Name cannot exceed 255 characters');

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------

export const RegisterRequestSchema = z.object({
  name: UserNameSchema,
  email: EmailSchema,
  phone: z
    .string()
    .trim()
    .min(6, 'Phone must be at least 6 characters')
    .max(30)
    .optional()
    .nullable(),
  password: PasswordSchema,
  role: z.enum(['PATIENT', 'PROFESSIONAL'], {
    errorMap: () => ({ message: 'Role must be either PATIENT or PROFESSIONAL' }),
  }),
  // Optional initial profile fields (Phase 03.1)
  municipality: z.string().trim().min(2).max(120).optional().nullable(),
  zone: z.string().trim().min(2).max(120).optional().nullable(),
  categoryId: z.string().uuid('Invalid categoryId UUID').optional().nullable(),
  specialtyId: z.string().uuid('Invalid specialtyId UUID').optional().nullable(),
  yearsOfExperience: z.number().int().min(0).max(80).optional().nullable(),
  publicPhotoUrl: z.string().trim().url().max(500).optional().nullable(),
  publicContactEnabled: z.boolean().optional(),
});

export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: EmailSchema,
  password: z.string().min(1, 'Password is required').max(128),
});

export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const RefreshRequestSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

export type RefreshRequest = z.infer<typeof RefreshRequestSchema>;

export const LogoutRequestSchema = z.object({
  refreshToken: z.string().optional(),
});

export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;

export const ForgotPasswordRequestSchema = z.object({
  email: EmailSchema,
});

export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordRequestSchema>;

export const ResetPasswordRequestSchema = z.object({
  token: z.string().trim().min(1, 'Reset token is required'),
  password: PasswordSchema,
});

export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequestSchema>;
