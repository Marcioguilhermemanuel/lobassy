import { ValidationError } from '../../../shared/errors/index.js';
import {
  isProfessionalPubliclyEligible,
  toProfessionalProfilePublicView,
  type ProfessionalProfilePublicView,
} from '../../profiles/domain/profile.types.js';
import {
  profileUseCases as defaultProfileUseCases,
  type ProfileUseCases,
} from '../../profiles/application/profile.use-cases.js';
import {
  buildPaginationMetadata,
  DEFAULT_DISCOVERY_LIMIT,
  DEFAULT_DISCOVERY_PAGE,
  DISCOVERY_SORT_FIELDS,
  DISCOVERY_SORT_ORDERS,
  MAX_DISCOVERY_LIMIT,
  MAX_DISCOVERY_PAGE,
  normalizeAndValidateLocationFilter,
  normalizeAndValidateSearchTerm,
  normalizeAndValidateServiceFilter,
  type DiscoverySortField,
  type DiscoverySortOrder,
  type SearchProfessionalsFilter,
  type SearchProfessionalsResultView,
} from '../domain/discovery.types.js';
import {
  discoveryRepository as defaultDiscoveryRepository,
  type DiscoveryRepository,
} from '../infrastructure/discovery.repository.js';

export interface SearchProfessionalsInput {
  q?: string | undefined;
  search?: string | undefined;
  categoryId?: string | undefined;
  specialtyId?: string | undefined;
  municipality?: string | undefined;
  zone?: string | undefined;
  serviceId?: string | undefined;
  service?: string | undefined;
  sortBy?: DiscoverySortField | undefined;
  sortOrder?: DiscoverySortOrder | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export class DiscoveryUseCases {
  private readonly discoveryRepo: DiscoveryRepository;
  private readonly profiles: ProfileUseCases;

  constructor(
    discoveryRepo: DiscoveryRepository = defaultDiscoveryRepository,
    profiles: ProfileUseCases = defaultProfileUseCases,
  ) {
    this.discoveryRepo = discoveryRepo;
    this.profiles = profiles;
  }

  async searchPublicProfessionals(
    input: SearchProfessionalsInput = {},
  ): Promise<SearchProfessionalsResultView> {
    const rawSearch = input.q ?? input.search;
    const searchFieldName = input.q !== undefined ? 'q' : 'search';
    const normalizedQ =
      rawSearch !== undefined
        ? normalizeAndValidateSearchTerm(rawSearch, searchFieldName)
        : undefined;

    const normalizedMunicipality =
      input.municipality !== undefined
        ? normalizeAndValidateLocationFilter(input.municipality, 'municipality')
        : undefined;

    const normalizedZone =
      input.zone !== undefined ? normalizeAndValidateLocationFilter(input.zone, 'zone') : undefined;

    const normalizedService =
      input.service !== undefined ? normalizeAndValidateServiceFilter(input.service) : undefined;

    const sortBy = input.sortBy ?? 'name';
    if (!DISCOVERY_SORT_FIELDS.includes(sortBy)) {
      throw new ValidationError('Invalid sortBy parameter. Allowed values: name, createdAt', [
        { field: 'sortBy', message: 'sortBy must be "name" or "createdAt"' },
      ]);
    }

    const sortOrder = input.sortOrder ?? 'asc';
    if (!DISCOVERY_SORT_ORDERS.includes(sortOrder)) {
      throw new ValidationError('Invalid sortOrder parameter. Allowed values: asc, desc', [
        { field: 'sortOrder', message: 'sortOrder must be "asc" or "desc"' },
      ]);
    }

    const page = input.page ?? DEFAULT_DISCOVERY_PAGE;
    if (!Number.isInteger(page) || page < 1 || page > MAX_DISCOVERY_PAGE) {
      throw new ValidationError(
        `Invalid page parameter. Must be an integer between 1 and ${MAX_DISCOVERY_PAGE.toString()}`,
        [
          {
            field: 'page',
            message: `page must be an integer between 1 and ${MAX_DISCOVERY_PAGE.toString()}`,
          },
        ],
      );
    }

    const limit = input.limit ?? DEFAULT_DISCOVERY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DISCOVERY_LIMIT) {
      throw new ValidationError(
        `Invalid limit parameter. Must be an integer between 1 and ${MAX_DISCOVERY_LIMIT.toString()}`,
        [
          {
            field: 'limit',
            message: `limit must be an integer between 1 and ${MAX_DISCOVERY_LIMIT.toString()}`,
          },
        ],
      );
    }

    const filter: SearchProfessionalsFilter = {
      q: normalizedQ,
      categoryId: input.categoryId,
      specialtyId: input.specialtyId,
      municipality: normalizedMunicipality,
      zone: normalizedZone,
      serviceId: input.serviceId,
      service: normalizedService,
      sortBy,
      sortOrder,
      page,
      limit,
    };

    const { items, total } = await this.discoveryRepo.searchPublicProfessionals(filter);

    // Defense-in-depth: strictly enforce domain public eligibility before mapping to DTO
    const eligibleItems = items.filter((entity) => isProfessionalPubliclyEligible(entity));
    const professionals = eligibleItems.map((entity) => toProfessionalProfilePublicView(entity));

    return {
      professionals,
      pagination: buildPaginationMetadata({
        total,
        page,
        limit,
      }),
      filtersApplied: {
        q: normalizedQ ?? null,
        categoryId: input.categoryId ?? null,
        specialtyId: input.specialtyId ?? null,
        municipality: normalizedMunicipality ?? null,
        zone: normalizedZone ?? null,
        serviceId: input.serviceId ?? null,
        service: normalizedService ?? null,
        sortBy,
        sortOrder,
      },
    };
  }

  async getPublicProfessionalById(idOrUserId: string): Promise<ProfessionalProfilePublicView> {
    return this.profiles.getPublicProfessionalProfile(idOrUserId);
  }
}

export const discoveryUseCases = new DiscoveryUseCases();
