import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import { env } from '../config/env.js';
import { UnauthorizedError, ForbiddenError } from '../shared/errors/index.js';
import { authRepository } from '../modules/auth/infrastructure/auth.repository.js';
import type { SafeUser, UserRole, JwtAccessPayload } from '../modules/auth/domain/auth.types.js';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtAccessPayload;
    user: SafeUser;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authorize: (
      ...roles: UserRole[]
    ) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

async function authPlugin(app: FastifyInstance): Promise<void> {
  // Register JWT plugin
  await app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    sign: {
      algorithm: 'HS256',
      iss: 'lobasy-api',
      aud: 'lobasy-app',
      expiresIn: env.JWT_ACCESS_EXPIRES_IN,
    },
    verify: {
      algorithms: ['HS256'],
      allowedIss: 'lobasy-api',
      allowedAud: 'lobasy-app',
    },
  });

  // Authentication preHandler hook
  app.decorate('authenticate', async (req: FastifyRequest, _reply: FastifyReply) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or invalid Authorization header');
    }

    let payload: JwtAccessPayload;
    try {
      payload = await req.jwtVerify<JwtAccessPayload>();
    } catch {
      throw new UnauthorizedError('Invalid or expired access token');
    }

    const tokenType = (payload as { tokenType?: string }).tokenType;
    if (tokenType !== 'access') {
      throw new UnauthorizedError('Invalid token type');
    }

    const user = await authRepository.findUserById(payload.sub);
    if (!user) {
      throw new UnauthorizedError('Account no longer exists');
    }

    if (user.status === 'SUSPENDED') {
      throw new ForbiddenError('Account is suspended');
    }

    req.user = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  });

  // Authorization preHandler hook
  app.decorate('authorize', (...roles: UserRole[]) => {
    return (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      const user = req.user as SafeUser | undefined;
      if (!user) {
        throw new UnauthorizedError('Authentication required');
      }

      if (roles.length > 0 && !roles.includes(user.role)) {
        throw new ForbiddenError('Access denied: insufficient permissions');
      }

      return Promise.resolve();
    };
  });
}

export default fp(authPlugin, {
  fastify: '5.x',
  name: 'auth',
});
