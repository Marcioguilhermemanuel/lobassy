import Fastify, { type FastifyInstance } from 'fastify';
import { env } from './config/env.js';
import { MAX_BODY_SIZE_BYTES } from './config/constants.js';
import { resolveFastifyTrustProxy, type FastifyTrustProxyConfig } from './config/trust-proxy.js';
import { loggerOptions } from './infrastructure/logger/index.js';

// Plugins
import securityPlugin from './plugins/security.js';
import corsPlugin from './plugins/cors.js';
import rateLimitPlugin, { type RateLimitPluginOptions } from './plugins/rate-limit.js';
import swaggerPlugin from './plugins/swagger.js';
import authPlugin from './plugins/auth.js';
import errorHandlerPlugin from './plugins/error-handler.js';

// Routes
import { healthRoutes } from './modules/health/health.routes.js';
import { authRoutes } from './modules/auth/presentation/auth.routes.js';
import { classificationRoutes } from './modules/classifications/presentation/classification.routes.js';
import { profileRoutes } from './modules/profiles/presentation/profile.routes.js';
import { verificationRoutes } from './modules/verifications/presentation/verification.routes.js';
import { offeringRoutes } from './modules/offerings/presentation/offering.routes.js';
import { discoveryRoutes } from './modules/discovery/presentation/discovery.routes.js';
import { serviceRequestRoutes } from './modules/service-requests/presentation/service-request.routes.js';
import { schedulingRoutes } from './modules/scheduling/presentation/scheduling.routes.js';
import { notificationRoutes } from './modules/notifications/presentation/notification.routes.js';

// ---------------------------------------------------------------------------
// Application factory
// ---------------------------------------------------------------------------
// Separating construction from startup allows tests to create the app
// without binding to a port (using app.inject()).
// ---------------------------------------------------------------------------

export interface BuildAppOptions {
  swaggerEnabled?: boolean | undefined;
  trustProxy?: FastifyTrustProxyConfig | undefined;
  rateLimit?: RateLimitPluginOptions | undefined;
}

export async function buildApp(options?: BuildAppOptions): Promise<FastifyInstance> {
  const trustProxy =
    options?.trustProxy ?? resolveFastifyTrustProxy(env.TRUST_PROXY, env.TRUST_PROXY_HOPS);

  const app = Fastify({
    // Structured logging via Pino with secure redaction
    logger: loggerOptions,

    // Generate a unique ID for every request — critical for log correlation
    genReqId: (req) => {
      // Honour an upstream request ID if present (e.g., from a load balancer)
      const upstream = req.headers['x-request-id'];
      if (typeof upstream === 'string' && upstream.length > 0) {
        return upstream;
      }
      // Generate a simple unique ID — no external dependency needed here
      return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    },

    // Explicit proxy trust configuration (never wildcard `true` from NODE_ENV)
    trustProxy,

    // Request body size limit
    bodyLimit: MAX_BODY_SIZE_BYTES,

    // Return a 400 when route schema validation fails (strict mode)
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
        allErrors: true,
      },
    },
  });

  // -------------------------------------------------------------------------
  // Plugin registration order matters:
  // 1. Security / HTTP headers first (helmet must run before any responses)
  // 2. CORS (must process before route handlers)
  // 3. Rate limiting
  // 4. Swagger (adds schema support before routes are registered)
  // 5. Authentication & JWT
  // 6. Error handler (captures errors from all downstream plugins/routes)
  // 7. Routes
  // -------------------------------------------------------------------------

  await app.register(securityPlugin);
  await app.register(corsPlugin);
  if (options?.rateLimit) {
    await app.register(rateLimitPlugin, options.rateLimit);
  } else {
    await app.register(rateLimitPlugin);
  }
  await app.register(swaggerPlugin, { enabled: options?.swaggerEnabled });
  await app.register(authPlugin);
  await app.register(errorHandlerPlugin);

  // -------------------------------------------------------------------------
  // Route registration — each module registers under the API prefix (/api/v1)
  // -------------------------------------------------------------------------
  await app.register(
    async (prefixedApp) => {
      await prefixedApp.register(authRoutes, { prefix: '/auth' });
      await prefixedApp.register(classificationRoutes);
      await prefixedApp.register(profileRoutes);
      await prefixedApp.register(verificationRoutes);
      await prefixedApp.register(offeringRoutes);
      await prefixedApp.register(discoveryRoutes);
      await prefixedApp.register(serviceRequestRoutes);
      await prefixedApp.register(schedulingRoutes);
      await prefixedApp.register(notificationRoutes);

      // In test mode, register a protected test endpoint to verify RBAC authorization
      if (env.NODE_ENV === 'test') {
        prefixedApp.get(
          '/test/admin-only',
          {
            preHandler: [app.authenticate, app.authorize('ADMIN')],
          },
          async (_req, reply) => {
            return reply.send({ success: true, message: 'Welcome Admin' });
          },
        );
      }
    },
    { prefix: env.API_PREFIX },
  );

  // Health checks are at the root level, not under /api/v1
  await app.register(healthRoutes, { prefix: '/health' });

  // -------------------------------------------------------------------------
  // Ensure the Swagger spec is compiled before the app is ready
  // -------------------------------------------------------------------------
  await app.ready();

  return app;
}
