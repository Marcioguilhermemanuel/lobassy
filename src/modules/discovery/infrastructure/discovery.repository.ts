import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  DEFAULT_CURRENCY,
  DEFAULT_TIMEZONE,
  filterCompatibleActiveServices,
  MAX_SERVICE_DURATION_MINUTES,
  MAX_SERVICE_PRICE_AOA,
  MIN_SERVICE_DURATION_MINUTES,
  MIN_SERVICE_PRICE_AOA,
} from '../../offerings/domain/offering.types.js';
import type { ProfessionalProfileWithRelations } from '../../profiles/domain/profile.types.js';
import type { SearchProfessionalsFilter } from '../domain/discovery.types.js';

export interface PaginatedProfessionalsQueryResult {
  items: ProfessionalProfileWithRelations[];
  total: number;
}

/**
 * Builds the base Prisma WHERE clause that mirrors `isProfessionalPubliclyEligible`
 * for unit inspection. Note: Prisma's typed `WhereInput` cannot express
 * correlated column equality (`svc.category_id = pp.category_id AND
 * svc.specialty_id = pp.specialty_id`), which is enforced in SQL by
 * `buildPublicEligibilitySqlWhereClause()` inside `searchPublicProfessionals()`.
 */
export function buildPublicEligibilityWhereClause(): Prisma.ProfessionalProfileWhereInput {
  return {
    verificationStatus: 'APPROVED',
    isActive: true,
    isAdminDeactivated: false,
    categoryId: { not: null },
    specialtyId: { not: null },
    municipality: { not: null },
    zone: { not: null },
    NOT: [{ municipality: '' }, { zone: '' }],
    user: {
      status: 'ACTIVE',
      role: 'PROFESSIONAL',
    },
    category: {
      isActive: true,
    },
    specialty: {
      isActive: true,
    },
    services: {
      some: {
        isActive: true,
        currency: DEFAULT_CURRENCY,
        priceAmount: {
          gte: MIN_SERVICE_PRICE_AOA,
          lte: MAX_SERVICE_PRICE_AOA,
        },
        durationMinutes: {
          gte: MIN_SERVICE_DURATION_MINUTES,
          lte: MAX_SERVICE_DURATION_MINUTES,
        },
        category: {
          isActive: true,
        },
        specialty: {
          isActive: true,
        },
      },
    },
    availabilitySlots: {
      some: {
        isActive: true,
        timezone: DEFAULT_TIMEZONE,
      },
    },
  };
}

/**
 * Builds the parameterized Prisma WHERE clause for professional discovery.
 */
export function buildDiscoveryWhereClause(
  filter: SearchProfessionalsFilter,
): Prisma.ProfessionalProfileWhereInput {
  const andConditions: Prisma.ProfessionalProfileWhereInput[] = [
    buildPublicEligibilityWhereClause(),
  ];

  // 1. Public Name Search (only searches User.name — never email, phone, or documents)
  if (filter.q !== undefined) {
    const tokens = filter.q.split(' ').filter((t) => t.length > 0);
    for (const token of tokens) {
      andConditions.push({
        user: {
          name: {
            contains: token,
            mode: 'insensitive',
          },
        },
      });
    }
  }

  // 2. Category Filter
  if (filter.categoryId !== undefined) {
    andConditions.push({
      categoryId: filter.categoryId,
    });
  }

  // 3. Specialty Filter
  if (filter.specialtyId !== undefined) {
    andConditions.push({
      specialtyId: filter.specialtyId,
    });
  }

  // 4. Location Filters (primary profile location OR active service coverage zone)
  if (filter.municipality !== undefined && filter.zone !== undefined) {
    andConditions.push({
      OR: [
        {
          AND: [
            { municipality: { equals: filter.municipality, mode: 'insensitive' } },
            { zone: { equals: filter.zone, mode: 'insensitive' } },
          ],
        },
        {
          serviceZones: {
            some: {
              isActive: true,
              municipality: { equals: filter.municipality, mode: 'insensitive' },
              zone: { equals: filter.zone, mode: 'insensitive' },
            },
          },
        },
      ],
    });
  } else if (filter.municipality !== undefined) {
    andConditions.push({
      OR: [
        { municipality: { equals: filter.municipality, mode: 'insensitive' } },
        {
          serviceZones: {
            some: {
              isActive: true,
              municipality: { equals: filter.municipality, mode: 'insensitive' },
            },
          },
        },
      ],
    });
  } else if (filter.zone !== undefined) {
    andConditions.push({
      OR: [
        { zone: { equals: filter.zone, mode: 'insensitive' } },
        {
          serviceZones: {
            some: {
              isActive: true,
              zone: { equals: filter.zone, mode: 'insensitive' },
            },
          },
        },
      ],
    });
  }

  // 5. Service Filters (only active services belonging to the professional)
  if (filter.serviceId !== undefined) {
    andConditions.push({
      services: {
        some: {
          id: filter.serviceId,
          isActive: true,
        },
      },
    });
  }

  if (filter.service !== undefined) {
    andConditions.push({
      services: {
        some: {
          isActive: true,
          normalizedName: {
            contains: filter.service,
          },
        },
      },
    });
  }

  return {
    AND: andConditions,
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toLikeContainsPattern(raw: string): string {
  const escaped = raw.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
  return `%${escaped}%`;
}

function buildCompatibleServiceExistsSql(extraPredicate?: Prisma.Sql): Prisma.Sql {
  const extraClause = extraPredicate ? Prisma.sql`AND ${extraPredicate}` : Prisma.empty;
  return Prisma.sql`
    EXISTS (
      SELECT 1
      FROM "professional_services" svc
      WHERE svc."professional_profile_id" = pp."id"
        AND svc."is_active" = true
        AND svc."category_id" = pp."category_id"
        AND svc."specialty_id" = pp."specialty_id"
        AND svc."currency" = ${DEFAULT_CURRENCY}
        AND svc."price_amount" >= ${MIN_SERVICE_PRICE_AOA}
        AND svc."price_amount" <= ${MAX_SERVICE_PRICE_AOA}
        AND svc."duration_minutes" >= ${MIN_SERVICE_DURATION_MINUTES}
        AND svc."duration_minutes" <= ${MAX_SERVICE_DURATION_MINUTES}
        ${extraClause}
    )
  `;
}

/**
 * Builds the base parameterized PostgreSQL WHERE condition enforcing public
 * eligibility, including correlated category/specialty equality between
 * `professional_profiles` and active `professional_services`.
 */
export function buildPublicEligibilitySqlWhereClause(): Prisma.Sql {
  const whitespaceChars = ' \t\r\n';
  return Prisma.sql`
    pp."verification_status" = 'APPROVED'
    AND pp."is_active" = true
    AND pp."is_admin_deactivated" = false
    AND pp."category_id" IS NOT NULL
    AND pp."specialty_id" IS NOT NULL
    AND pp."municipality" IS NOT NULL
    AND char_length(btrim(pp."municipality", ${whitespaceChars})) >= 2
    AND pp."zone" IS NOT NULL
    AND char_length(btrim(pp."zone", ${whitespaceChars})) >= 2
    AND u."status" = 'ACTIVE'
    AND u."role" = 'PROFESSIONAL'
    AND pc."is_active" = true
    AND ps_spec."is_active" = true
    AND ps_spec."category_id" = pp."category_id"
    AND ${buildCompatibleServiceExistsSql()}
    AND EXISTS (
      SELECT 1
      FROM "professional_availability_slots" slot
      WHERE slot."professional_profile_id" = pp."id"
        AND slot."is_active" = true
        AND slot."timezone" = ${DEFAULT_TIMEZONE}
        AND slot."start_minute_of_day" >= 0
        AND slot."end_minute_of_day" <= 1440
        AND slot."start_minute_of_day" < slot."end_minute_of_day"
    )
  `;
}

/**
 * Builds the parameterized PostgreSQL WHERE condition for professional discovery,
 * binding all user-supplied filters strictly via Prisma.sql parameters.
 */
export function buildDiscoverySqlWhereClause(filter: SearchProfessionalsFilter): Prisma.Sql {
  const conditions: Prisma.Sql[] = [buildPublicEligibilitySqlWhereClause()];

  // 1. Public Name Search (only searches User.name — never email, phone, or documents)
  if (filter.q !== undefined) {
    const tokens = filter.q.split(' ').filter((t) => t.length > 0);
    for (const token of tokens) {
      conditions.push(Prisma.sql`u."name" ILIKE ${toLikeContainsPattern(token)} ESCAPE '!'`);
    }
  }

  // 2. Category Filter
  if (filter.categoryId !== undefined) {
    conditions.push(
      UUID_PATTERN.test(filter.categoryId)
        ? Prisma.sql`pp."category_id" = ${filter.categoryId}::uuid`
        : Prisma.sql`FALSE`,
    );
  }

  // 3. Specialty Filter
  if (filter.specialtyId !== undefined) {
    conditions.push(
      UUID_PATTERN.test(filter.specialtyId)
        ? Prisma.sql`pp."specialty_id" = ${filter.specialtyId}::uuid`
        : Prisma.sql`FALSE`,
    );
  }

  // 4. Location Filters (primary profile location OR active service coverage zone)
  if (filter.municipality !== undefined && filter.zone !== undefined) {
    conditions.push(Prisma.sql`
      (
        (
          LOWER(pp."municipality") = LOWER(${filter.municipality})
          AND LOWER(pp."zone") = LOWER(${filter.zone})
        )
        OR EXISTS (
          SELECT 1
          FROM "professional_service_zones" sz
          WHERE sz."professional_profile_id" = pp."id"
            AND sz."is_active" = true
            AND LOWER(sz."municipality") = LOWER(${filter.municipality})
            AND LOWER(sz."zone") = LOWER(${filter.zone})
        )
      )
    `);
  } else if (filter.municipality !== undefined) {
    conditions.push(Prisma.sql`
      (
        LOWER(pp."municipality") = LOWER(${filter.municipality})
        OR EXISTS (
          SELECT 1
          FROM "professional_service_zones" sz
          WHERE sz."professional_profile_id" = pp."id"
            AND sz."is_active" = true
            AND LOWER(sz."municipality") = LOWER(${filter.municipality})
        )
      )
    `);
  } else if (filter.zone !== undefined) {
    conditions.push(Prisma.sql`
      (
        LOWER(pp."zone") = LOWER(${filter.zone})
        OR EXISTS (
          SELECT 1
          FROM "professional_service_zones" sz
          WHERE sz."professional_profile_id" = pp."id"
            AND sz."is_active" = true
            AND LOWER(sz."zone") = LOWER(${filter.zone})
        )
      )
    `);
  }

  // 5. Service Filters (only active, classification-compatible services)
  if (filter.serviceId !== undefined) {
    conditions.push(
      buildCompatibleServiceExistsSql(
        UUID_PATTERN.test(filter.serviceId)
          ? Prisma.sql`svc."id" = ${filter.serviceId}::uuid`
          : Prisma.sql`FALSE`,
      ),
    );
  }

  if (filter.service !== undefined) {
    conditions.push(
      buildCompatibleServiceExistsSql(
        Prisma.sql`svc."normalized_name" ILIKE ${toLikeContainsPattern(filter.service)} ESCAPE '!'`,
      ),
    );
  }

  return Prisma.join(
    conditions.map((cond) => Prisma.sql`(${cond})`),
    ' AND ',
  );
}

function buildDiscoverySqlOrderByClause(
  filter: Pick<SearchProfessionalsFilter, 'sortBy' | 'sortOrder'>,
): Prisma.Sql {
  if (filter.sortBy === 'createdAt') {
    return filter.sortOrder === 'desc'
      ? Prisma.sql`ORDER BY pp."created_at" DESC, pp."id" ASC`
      : Prisma.sql`ORDER BY pp."created_at" ASC, pp."id" ASC`;
  }
  return filter.sortOrder === 'desc'
    ? Prisma.sql`ORDER BY u."name" DESC, pp."id" ASC`
    : Prisma.sql`ORDER BY u."name" ASC, pp."id" ASC`;
}

const DISCOVERY_BASE_FROM_SQL = Prisma.sql`
  FROM "professional_profiles" pp
  INNER JOIN "users" u ON u."id" = pp."user_id"
  INNER JOIN "professional_categories" pc ON pc."id" = pp."category_id"
  INNER JOIN "professional_specialties" ps_spec
    ON ps_spec."id" = pp."specialty_id"
    AND ps_spec."category_id" = pp."category_id"
`;

/**
 * Builds deterministic Prisma ORDER BY with secondary tie-breaker (`id: 'asc'`).
 */
export function buildDiscoveryOrderByClause(
  filter: Pick<SearchProfessionalsFilter, 'sortBy' | 'sortOrder'>,
): Prisma.ProfessionalProfileOrderByWithRelationInput[] {
  if (filter.sortBy === 'createdAt') {
    return [{ createdAt: filter.sortOrder }, { id: 'asc' }];
  }
  return [{ user: { name: filter.sortOrder } }, { id: 'asc' }];
}

export class DiscoveryRepository {
  private readonly db: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.db = client;
  }

  async searchPublicProfessionals(
    filter: SearchProfessionalsFilter,
  ): Promise<PaginatedProfessionalsQueryResult> {
    const whereSql = buildDiscoverySqlWhereClause(filter);
    const orderBySql = buildDiscoverySqlOrderByClause(filter);
    const skip = (filter.page - 1) * filter.limit;
    const take = filter.limit;

    const [countRows, pageRows] = await Promise.all([
      this.db.$queryRaw<{ total: number }[]>(Prisma.sql`
        SELECT COUNT(*)::int AS "total"
        ${DISCOVERY_BASE_FROM_SQL}
        WHERE ${whereSql}
      `),
      this.db.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT pp."id" AS "id"
        ${DISCOVERY_BASE_FROM_SQL}
        WHERE ${whereSql}
        ${orderBySql}
        LIMIT ${take}
        OFFSET ${skip}
      `),
    ]);

    const total = countRows[0]?.total ?? 0;
    const pageIds = pageRows.map((row) => row.id);
    if (pageIds.length === 0) {
      return { items: [], total };
    }

    const hydratedProfiles = await this.db.professionalProfile.findMany({
      where: {
        id: {
          in: pageIds,
        },
      },
      include: {
        user: true,
        category: true,
        specialty: true,
        services: {
          where: { isActive: true },
          orderBy: { name: 'asc' },
        },
        serviceZones: {
          where: { isActive: true },
          orderBy: [{ municipality: 'asc' }, { zone: 'asc' }],
        },
        availabilitySlots: {
          where: { isActive: true },
          orderBy: { startMinuteOfDay: 'asc' },
        },
      },
    });

    const profilesById = new Map<string, ProfessionalProfileWithRelations>(
      hydratedProfiles.map((profile) => [profile.id, profile]),
    );
    const items = pageIds
      .map((id) => profilesById.get(id))
      .filter((profile): profile is ProfessionalProfileWithRelations => profile !== undefined)
      .map((profile) => ({
        ...profile,
        services: filterCompatibleActiveServices(
          profile.services ?? [],
          profile.categoryId,
          profile.specialtyId,
        ),
      }));

    return { items, total };
  }
}

export const discoveryRepository = new DiscoveryRepository();
