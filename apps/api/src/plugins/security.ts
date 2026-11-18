import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import helmet from '@fastify/helmet';

/**
 * Registers @fastify/helmet to set security-related HTTP response headers.
 *
 * These headers protect against a range of common web vulnerabilities
 * including XSS, clickjacking, MIME-type sniffing, and others.
 *
 * Configured conservatively — tightened CSP and other policies are
 * left for specific environments once the frontend origin is known.
 */
async function securityPlugin(app: FastifyInstance): Promise<void> {
  await app.register(helmet, {
    // Content Security Policy — basic restrictive policy for an API
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Allow Swagger UI inline scripts only when docs are enabled
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
      },
    },
    // Disable X-Powered-By (prevents fingerprinting)
    hidePoweredBy: true,
    // Strict Transport Security — only meaningful behind TLS
    hsts: {
      maxAge: 31_536_000, // 1 year
      includeSubDomains: true,
      preload: true,
    },
    // Prevent embedding in frames
    frameguard: { action: 'deny' },
    // Prevent MIME-type sniffing
    noSniff: true,
    // Referrer policy
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    // Cross-origin opener policy
    crossOriginOpenerPolicy: { policy: 'same-origin' },
  });
}

export default fp(securityPlugin, {
  fastify: '5.x',
  name: 'security',
});
