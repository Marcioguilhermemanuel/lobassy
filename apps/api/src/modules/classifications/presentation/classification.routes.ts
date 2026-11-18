import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { classificationUseCases } from '../application/classification.use-cases.js';
import {
  CreateCategorySchema,
  CreateSpecialtySchema,
  DeactivateClassificationSchema,
  ListSpecialtiesQuerySchema,
  UpdateCategorySchema,
  UpdateSpecialtySchema,
  UuidParamSchema,
} from './classification.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'body',
    message: e.message,
  }));
}

export function classificationRoutes(app: FastifyInstance): Promise<void> {
  // =========================================================================
  // Discovery Endpoints (Available Categories & Specialties)
  // =========================================================================

  app.get(
    '/categories',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Classifications'],
        summary: 'List active professional categories',
        description: 'Returns all active professional categories and their active specialties.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const categories = await classificationUseCases.listAvailableCategories(true);
      return reply.status(200).send(createSuccessResponse({ categories }, req.id));
    },
  );

  app.get(
    '/specialties',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Classifications'],
        summary: 'List active professional specialties',
        description:
          'Returns all active professional specialties, optionally filtered by categoryId.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const queryParse = ListSpecialtiesQuerySchema.safeParse(req.query ?? {});
      if (!queryParse.success) {
        throw new ValidationError(
          'Invalid query parameters',
          mapZodIssues(queryParse.error.errors),
        );
      }

      const specialties = await classificationUseCases.listAvailableSpecialties(
        queryParse.data.categoryId,
      );
      return reply.status(200).send(createSuccessResponse({ specialties }, req.id));
    },
  );

  // =========================================================================
  // Administrative Endpoints (ADMIN only)
  // =========================================================================

  app.get(
    '/admin/categories',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'List all categories (Admin)',
        description:
          'Returns all categories (active and inactive) with specialties and associated professional counts.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const categories = await classificationUseCases.listAllCategoriesAdmin();
      return reply.status(200).send(createSuccessResponse({ categories }, req.id));
    },
  );

  app.post(
    '/admin/categories',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Create professional category (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateCategorySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Category validation failed', mapZodIssues(parsed.error.errors));
      }

      const category = await classificationUseCases.createCategory({
        name: parsed.data.name,
        slug: parsed.data.slug,
        description: parsed.data.description,
        actorId: req.user.id,
        actorType: req.user.role,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(201).send(createSuccessResponse({ category }, req.id));
    },
  );

  app.patch(
    '/admin/categories/:id',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Update professional category (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = UuidParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid category ID', mapZodIssues(paramParse.error.errors));
      }

      const bodyParse = UpdateCategorySchema.safeParse(req.body);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Category update validation failed',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const category = await classificationUseCases.updateCategory({
        id: paramParse.data.id,
        name: bodyParse.data.name,
        slug: bodyParse.data.slug,
        description: bodyParse.data.description,
        isActive: bodyParse.data.isActive,
        actorId: req.user.id,
        actorType: req.user.role,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ category }, req.id));
    },
  );

  const handleDeactivateCategory = async (req: FastifyRequest, reply: FastifyReply) => {
    const paramParse = UuidParamSchema.safeParse(req.params);
    if (!paramParse.success) {
      throw new ValidationError('Invalid category ID', mapZodIssues(paramParse.error.errors));
    }

    const bodyParse = DeactivateClassificationSchema.safeParse(req.body ?? {});
    if (!bodyParse.success) {
      throw new ValidationError(
        'Invalid deactivation options',
        mapZodIssues(bodyParse.error.errors),
      );
    }

    const result = await classificationUseCases.deactivateCategory({
      id: paramParse.data.id,
      strategy: bodyParse.data.strategy,
      actorId: req.user.id,
      actorType: req.user.role,
      ipAddress: req.ip,
      requestId: req.id,
    });

    return reply.status(200).send(createSuccessResponse(result, req.id));
  };

  app.patch(
    '/admin/categories/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Deactivate professional category (Admin)',
      },
    },
    handleDeactivateCategory,
  );

  app.post(
    '/admin/categories/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Deactivate professional category (Admin)',
      },
    },
    handleDeactivateCategory,
  );

  // -------------------------------------------------------------------------
  // Admin — Specialties
  // -------------------------------------------------------------------------

  app.get(
    '/admin/specialties',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'List all specialties (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const queryParse = ListSpecialtiesQuerySchema.safeParse(req.query ?? {});
      if (!queryParse.success) {
        throw new ValidationError(
          'Invalid query parameters',
          mapZodIssues(queryParse.error.errors),
        );
      }

      const specialties = await classificationUseCases.listAllSpecialtiesAdmin(
        queryParse.data.categoryId,
      );
      return reply.status(200).send(createSuccessResponse({ specialties }, req.id));
    },
  );

  app.post(
    '/admin/specialties',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Create professional specialty (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateSpecialtySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Specialty validation failed', mapZodIssues(parsed.error.errors));
      }

      const specialty = await classificationUseCases.createSpecialty({
        categoryId: parsed.data.categoryId,
        name: parsed.data.name,
        slug: parsed.data.slug,
        description: parsed.data.description,
        actorId: req.user.id,
        actorType: req.user.role,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(201).send(createSuccessResponse({ specialty }, req.id));
    },
  );

  app.patch(
    '/admin/specialties/:id',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Update professional specialty (Admin)',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const paramParse = UuidParamSchema.safeParse(req.params);
      if (!paramParse.success) {
        throw new ValidationError('Invalid specialty ID', mapZodIssues(paramParse.error.errors));
      }

      const bodyParse = UpdateSpecialtySchema.safeParse(req.body);
      if (!bodyParse.success) {
        throw new ValidationError(
          'Specialty update validation failed',
          mapZodIssues(bodyParse.error.errors),
        );
      }

      const specialty = await classificationUseCases.updateSpecialty({
        id: paramParse.data.id,
        categoryId: bodyParse.data.categoryId,
        name: bodyParse.data.name,
        slug: bodyParse.data.slug,
        description: bodyParse.data.description,
        isActive: bodyParse.data.isActive,
        actorId: req.user.id,
        actorType: req.user.role,
        ipAddress: req.ip,
        requestId: req.id,
      });

      return reply.status(200).send(createSuccessResponse({ specialty }, req.id));
    },
  );

  const handleDeactivateSpecialty = async (req: FastifyRequest, reply: FastifyReply) => {
    const paramParse = UuidParamSchema.safeParse(req.params);
    if (!paramParse.success) {
      throw new ValidationError('Invalid specialty ID', mapZodIssues(paramParse.error.errors));
    }

    const bodyParse = DeactivateClassificationSchema.safeParse(req.body ?? {});
    if (!bodyParse.success) {
      throw new ValidationError(
        'Invalid deactivation options',
        mapZodIssues(bodyParse.error.errors),
      );
    }

    const result = await classificationUseCases.deactivateSpecialty({
      id: paramParse.data.id,
      strategy: bodyParse.data.strategy,
      actorId: req.user.id,
      actorType: req.user.role,
      ipAddress: req.ip,
      requestId: req.id,
    });

    return reply.status(200).send(createSuccessResponse(result, req.id));
  };

  app.patch(
    '/admin/specialties/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Deactivate professional specialty (Admin)',
      },
    },
    handleDeactivateSpecialty,
  );

  app.post(
    '/admin/specialties/:id/deactivate',
    {
      preHandler: [app.authenticate, app.authorize('ADMIN')],
      schema: {
        tags: ['Admin - Classifications'],
        summary: 'Deactivate professional specialty (Admin)',
      },
    },
    handleDeactivateSpecialty,
  );

  return Promise.resolve();
}
