import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { env } from '../config/env.js';
import { APP_DESCRIPTION, APP_NAME, API_VERSION } from '../config/constants.js';

export interface SwaggerPluginOptions {
  enabled?: boolean | undefined;
}

/**
 * Registers @fastify/swagger and @fastify/swagger-ui to expose an OpenAPI 3.0
 * specification and interactive documentation UI.
 *
 * The docs UI is only registered when SWAGGER_ENABLED=true (or overridden via options).
 * In production it should be disabled or protected behind auth.
 */
async function swaggerPlugin(app: FastifyInstance, options: SwaggerPluginOptions): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: APP_NAME,
        description: APP_DESCRIPTION,
        version: API_VERSION,
        contact: {
          name: 'Lobasy Engineering',
        },
      },
      tags: [
        { name: 'Health', description: 'Application health and readiness endpoints' },
        { name: 'Auth', description: 'Authentication and session management (Phase 02)' },
        { name: 'Patients', description: 'Patient profiles (Phase 03.1)' },
        { name: 'Professionals', description: 'Professional profiles (Phase 03.1)' },
        {
          name: 'Classifications',
          description: 'Professional categories and specialties (Phase 03.1)',
        },
        {
          name: 'Admin - Classifications',
          description: 'Administrative management of categories and specialties (Phase 03.1)',
        },
        {
          name: 'Verification',
          description: 'Professional document verification and submission (Phase 03.2)',
        },
        {
          name: 'Admin - Verifications',
          description: 'Administrative moderation of professional verifications (Phase 03.2)',
        },
        {
          name: 'Services & Availability',
          description:
            'Professional services, pricing in Kwanza (AOA), coverage zones, and weekly availability (Phase 03.3)',
        },
        {
          name: 'Discovery & Search',
          description:
            'Public search and discovery of eligible healthcare professionals with filtering, sorting, and pagination (Phase 04)',
        },
        {
          name: 'Service Requests',
          description:
            'Transactional healthcare service requests, immutable service snapshots, state transitions, expiration, and append-only domain event log (Phase 05)',
        },
        {
          name: 'Appointments & Calendar',
          description:
            'Real calendar scheduling, 1:1 confirmed appointments from accepted service requests, professional calendar blocks, and concurrency-safe conflict prevention (Phase 06)',
        },
        {
          name: 'Notifications',
          description:
            'Transactional internal notifications and user communication category preferences backed by PostgreSQL Transactional Outbox (Phase 07)',
        },
        {
          name: 'Admin Moderation',
          description:
            'Administrative moderation of professional profiles (deactivation/reactivation, suspension/unsuspension) and service request oversight (Phase 05)',
        },
      ],
      components: {
        schemas: {
          ErrorResponse: {
            type: 'object',
            required: ['success', 'error'],
            properties: {
              success: { type: 'boolean', enum: [false] },
              error: {
                type: 'object',
                required: ['code', 'message'],
                properties: {
                  code: { type: 'string', example: 'VALIDATION_ERROR' },
                  message: { type: 'string', example: 'Validation failed' },
                  details: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        field: { type: 'string' },
                        message: { type: 'string' },
                      },
                    },
                  },
                },
              },
              requestId: { type: 'string', example: 'req-abc123' },
            },
          },
        },
      },
    },
    // Disable internal Swagger validation logging in tests
    hideUntagged: false,
  });

  const isEnabled = options.enabled ?? env.SWAGGER_ENABLED;

  if (isEnabled) {
    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
        persistAuthorization: true,
      },
      staticCSP: true,
    });
  }
}

export default fp(swaggerPlugin, {
  fastify: '5.x',
  name: 'swagger',
});
