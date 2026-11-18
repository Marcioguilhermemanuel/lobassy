import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  RegisterRequestSchema,
  LoginRequestSchema,
  RefreshRequestSchema,
  LogoutRequestSchema,
  ForgotPasswordRequestSchema,
  ResetPasswordRequestSchema,
} from './auth.schemas.js';
import { registerUseCase } from '../application/register.use-case.js';
import { loginUseCase } from '../application/login.use-case.js';
import { refreshUseCase } from '../application/refresh.use-case.js';
import { logoutUseCase } from '../application/logout.use-case.js';
import { forgotPasswordUseCase } from '../application/forgot-password.use-case.js';
import { resetPasswordUseCase } from '../application/reset-password.use-case.js';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ValidationError } from '../../../shared/errors/index.js';

import type { JwtAccessPayload } from '../domain/auth.types.js';

const SafeUserResponseSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    email: { type: 'string' },
    phone: { type: ['string', 'null'] },
    role: { type: 'string', enum: ['PATIENT', 'PROFESSIONAL', 'ADMIN'] },
    status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'] },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  required: ['id', 'name', 'email', 'role', 'status'],
  additionalProperties: true,
};

const AuthTokensResponseSchema = {
  type: 'object',
  properties: {
    accessToken: { type: 'string' },
    refreshToken: { type: 'string' },
    tokenType: { type: 'string', enum: ['Bearer'] },
    expiresIn: { type: 'number' },
  },
  required: ['accessToken', 'refreshToken', 'tokenType', 'expiresIn'],
  additionalProperties: true,
};

export function authRoutes(app: FastifyInstance): Promise<void> {
  const jwtSigner = {
    sign: (payload: JwtAccessPayload) => app.jwt.sign(payload),
  };

  // -------------------------------------------------------------------------
  // POST /register — Register a new PATIENT or PROFESSIONAL account
  // -------------------------------------------------------------------------
  app.post(
    '/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register account',
        description: 'Creates a new account with PATIENT or PROFESSIONAL role.',
        response: {
          201: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  user: SafeUserResponseSchema,
                  tokens: AuthTokensResponseSchema,
                },
                required: ['user', 'tokens'],
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = RegisterRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        const details = parseResult.error.errors.map((e) => ({
          field: e.path.join('.'),
          message: e.message,
        }));
        throw new ValidationError('Registration validation failed', details);
      }

      const result = await registerUseCase.execute(
        {
          name: parseResult.data.name,
          email: parseResult.data.email,
          phone: parseResult.data.phone ?? null,
          password: parseResult.data.password,
          role: parseResult.data.role,
          municipality: parseResult.data.municipality,
          zone: parseResult.data.zone,
          categoryId: parseResult.data.categoryId,
          specialtyId: parseResult.data.specialtyId,
          yearsOfExperience: parseResult.data.yearsOfExperience,
          publicPhotoUrl: parseResult.data.publicPhotoUrl,
          publicContactEnabled: parseResult.data.publicContactEnabled,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
        },
        jwtSigner,
      );

      return reply.status(201).send(createSuccessResponse(result, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /login — Authenticate credentials and establish session
  // -------------------------------------------------------------------------
  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 15,
          timeWindow: 60_000, // 15 requests per minute for login protection
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate user',
        description: 'Authenticates with email and password, returning tokens.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  user: SafeUserResponseSchema,
                  tokens: AuthTokensResponseSchema,
                },
                required: ['user', 'tokens'],
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = LoginRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        const details = parseResult.error.errors.map((e) => ({
          field: e.path.join('.'),
          message: e.message,
        }));
        throw new ValidationError('Login validation failed', details);
      }

      const result = await loginUseCase.execute(
        {
          email: parseResult.data.email,
          password: parseResult.data.password,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
        },
        jwtSigner,
      );

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /refresh — Rotate refresh token session
  // -------------------------------------------------------------------------
  app.post(
    '/refresh',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Refresh access token',
        description: 'Rotates an active refresh token and returns a new token pair.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: AuthTokensResponseSchema,
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = RefreshRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError('Refresh token is required');
      }

      const tokens = await refreshUseCase.execute(
        {
          refreshToken: parseResult.data.refreshToken,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          requestId: req.id,
        },
        jwtSigner,
      );

      return reply.status(200).send(createSuccessResponse(tokens, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /logout — Revoke refresh session
  // -------------------------------------------------------------------------
  app.post(
    '/logout',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Logout',
        description: 'Revokes the current refresh session.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                },
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = LogoutRequestSchema.safeParse(req.body ?? {});
      const refreshToken = parseResult.success ? parseResult.data.refreshToken : undefined;

      await logoutUseCase.execute({
        refreshToken,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply
        .status(200)
        .send(createSuccessResponse({ message: 'Logged out successfully' }, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // GET /me — Get current authenticated user profile
  // -------------------------------------------------------------------------
  app.get(
    '/me',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Get current user profile',
        description: 'Returns safe account details for the authenticated user.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  user: SafeUserResponseSchema,
                },
                required: ['user'],
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      return reply.status(200).send(createSuccessResponse({ user: req.user }, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /forgot-password — Request password recovery instructions
  // -------------------------------------------------------------------------
  app.post(
    '/forgot-password',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: 60_000, // 10 requests per minute to prevent mass enumeration
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Request password recovery',
        description:
          'Generates a secure recovery token and dispatches instructions. Returns a constant generic response.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                },
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = ForgotPasswordRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        const details = parseResult.error.errors.map((e) => ({
          field: e.path.join('.'),
          message: e.message,
        }));
        throw new ValidationError('Validation failed', details);
      }

      const result = await forgotPasswordUseCase.execute({
        email: parseResult.data.email,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /reset-password — Reset password using a valid recovery token
  // -------------------------------------------------------------------------
  app.post(
    '/reset-password',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: 60_000,
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Reset password with recovery token',
        description:
          'Validates the recovery token, updates the password, and revokes all active sessions.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', enum: [true] },
              data: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                },
              },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parseResult = ResetPasswordRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        const details = parseResult.error.errors.map((e) => ({
          field: e.path.join('.'),
          message: e.message,
        }));
        throw new ValidationError('Validation failed', details);
      }

      const result = await resetPasswordUseCase.execute({
        token: parseResult.data.token,
        password: parseResult.data.password,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  return Promise.resolve();
}
