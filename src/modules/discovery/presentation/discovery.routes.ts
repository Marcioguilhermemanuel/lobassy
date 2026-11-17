import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSuccessResponse } from '../../../shared/contracts/index.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { discoveryUseCases } from '../application/discovery.use-cases.js';
import { SearchProfessionalsQuerySchema } from './discovery.schemas.js';

function mapZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { field: string; message: string }[] {
  return issues.map((e) => ({
    field: e.path.join('.') || 'query',
    message: e.message,
  }));
}

export function discoveryRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/professionals',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Discovery & Search'],
        summary: 'Search and discover publicly eligible healthcare professionals',
        description:
          'Searches verified, active, and complete healthcare professionals by public name, categoryId, specialtyId, municipality, zone (primary profile location or active coverage zones), and active services. Weekly availability represents recurring weekly hours in Africa/Luanda and does NOT confirm real-time slot availability.',
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = SearchProfessionalsQuerySchema.safeParse(req.query ?? {});
      if (!parsed.success) {
        throw new ValidationError(
          'Professional search query validation failed',
          mapZodIssues(parsed.error.errors),
        );
      }

      const result = await discoveryUseCases.searchPublicProfessionals(parsed.data);

      return reply.status(200).send(createSuccessResponse(result, req.id));
    },
  );

  return Promise.resolve();
}
