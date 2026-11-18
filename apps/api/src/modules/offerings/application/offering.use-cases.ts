import type { UserRole } from '@prisma/client';
import {
  auditService as defaultAuditService,
  type AuditService,
} from '../../audit/audit.service.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors/index.js';
import {
  isProfessionalPubliclyEligible,
  toProfessionalProfilePublicView,
  type ProfessionalProfileWithRelations,
} from '../../profiles/domain/profile.types.js';
import {
  profileRepository as defaultProfileRepository,
  type ProfileRepository,
} from '../../profiles/infrastructure/profile.repository.js';
import {
  assertServiceCompatibleWithCurrentProfile,
  DEFAULT_CURRENCY,
  DEFAULT_TIMEZONE,
  doTimeIntervalsOverlap,
  filterCompatibleActiveServices,
  normalizeServiceName,
  normalizeZoneKey,
  parseAndValidateTimeInterval,
  toProfessionalAvailabilitySlotView,
  toProfessionalServiceView,
  toProfessionalServiceZoneView,
  toWeeklyAvailabilityView,
  validateServiceClassificationCompatibility,
  validateServiceDurationMinutes,
  validateServicePriceAmount,
  type DayOfWeek,
  type ProfessionalAvailabilitySlotView,
  type ProfessionalServiceView,
  type ProfessionalServiceZoneView,
  type PublicProfessionalOfferingView,
  type WeeklyAvailabilityView,
} from '../domain/offering.types.js';
import {
  offeringRepository as defaultOfferingRepository,
  type CreateAvailabilitySlotData,
  type OfferingRepository,
} from '../infrastructure/offering.repository.js';

export interface OfferingActor {
  userId: string;
  role: UserRole;
}

export interface OfferingAuditContext {
  ipAddress?: string | undefined;
  userAgent?: string | undefined;
  requestId?: string | undefined;
}

export interface CreateServiceInput {
  name: string;
  description?: string | null | undefined;
  priceAmount: number;
  durationMinutes: number;
  categoryId?: string | undefined;
  specialtyId?: string | undefined;
  isActive?: boolean | undefined;
}

export interface UpdateServiceInput {
  name?: string | undefined;
  description?: string | null | undefined;
  priceAmount?: number | undefined;
  durationMinutes?: number | undefined;
  categoryId?: string | undefined;
  specialtyId?: string | undefined;
  isActive?: boolean | undefined;
}

export interface CreateZoneInput {
  municipality: string;
  zone: string;
  isActive?: boolean | undefined;
}

export interface UpdateZoneInput {
  municipality?: string | undefined;
  zone?: string | undefined;
  isActive?: boolean | undefined;
}

export interface CreateAvailabilitySlotInput {
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  timezone?: string | undefined;
  isActive?: boolean | undefined;
}

export interface UpdateAvailabilitySlotInput {
  dayOfWeek?: DayOfWeek | undefined;
  startTime?: string | undefined;
  endTime?: string | undefined;
  timezone?: string | undefined;
  isActive?: boolean | undefined;
}

export interface ReplaceWeeklyAvailabilityInput {
  timezone?: string | undefined;
  slots: CreateAvailabilitySlotInput[];
}

export class OfferingUseCases {
  private readonly offeringRepo: OfferingRepository;
  private readonly profileRepo: ProfileRepository;
  private readonly audit: AuditService;

  constructor(
    offeringRepo: OfferingRepository = defaultOfferingRepository,
    profileRepo: ProfileRepository = defaultProfileRepository,
    audit: AuditService = defaultAuditService,
  ) {
    this.offeringRepo = offeringRepo;
    this.profileRepo = profileRepo;
    this.audit = audit;
  }

  private async requireOwnProfessionalProfile(
    actor: OfferingActor,
  ): Promise<ProfessionalProfileWithRelations> {
    if (actor.role !== 'PROFESSIONAL') {
      throw new ForbiddenError(
        'Access denied: only PROFESSIONAL accounts can manage professional services, zones, and availability',
      );
    }

    const profile = await this.profileRepo.findProfessionalProfileByUserId(actor.userId);
    if (!profile) {
      throw new NotFoundError('Professional profile not found');
    }

    if (profile.user.status !== 'ACTIVE') {
      throw new ForbiddenError('Suspended accounts cannot manage services or availability');
    }

    return profile;
  }

  private async requirePubliclyEligibleProfessional(
    idOrUserId: string,
  ): Promise<ProfessionalProfileWithRelations> {
    const profile = await this.profileRepo.findProfessionalProfileByIdOrUserId(idOrUserId);
    if (!profile || !isProfessionalPubliclyEligible(profile)) {
      throw new NotFoundError('Professional offering not found or not publicly available');
    }
    return profile;
  }

  // ===========================================================================
  // Etapa A — Gestão de Serviços Profissionais (Authenticated Professional)
  // ===========================================================================

  async createMyService(
    actor: OfferingActor,
    input: CreateServiceInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceView> {
    const profile = await this.requireOwnProfessionalProfile(actor);

    const trimmedName = input.name.trim();
    if (trimmedName.length < 2 || trimmedName.length > 150) {
      throw new ValidationError('Service name must be between 2 and 150 characters', [
        { field: 'name', message: 'Service name must be between 2 and 150 characters' },
      ]);
    }

    const classification = validateServiceClassificationCompatibility({
      profile,
      requestedCategoryId: input.categoryId,
      requestedSpecialtyId: input.specialtyId,
      serviceName: trimmedName,
      serviceDescription: input.description,
    });

    if (!profile.category?.isActive || !profile.specialty?.isActive) {
      throw new ValidationError(
        'Cannot register service because the professional category or specialty is inactive',
        [
          {
            field: 'classification',
            message: 'Category and specialty must be active',
          },
        ],
      );
    }

    const priceAmount = validateServicePriceAmount(input.priceAmount);
    const durationMinutes = validateServiceDurationMinutes(input.durationMinutes);
    const normalizedName = normalizeServiceName(trimmedName);

    const existing = await this.offeringRepo.findServiceByNormalizedName(
      profile.id,
      normalizedName,
    );
    if (existing) {
      throw new ConflictError('A service with this name already exists for this professional');
    }

    const created = await this.offeringRepo.createService({
      professionalProfileId: profile.id,
      categoryId: classification.categoryId,
      specialtyId: classification.specialtyId,
      name: trimmedName,
      normalizedName,
      description: input.description,
      priceAmount,
      currency: DEFAULT_CURRENCY,
      durationMinutes,
      isActive: input.isActive ?? true,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_SERVICE_CREATED',
      entityType: 'PROFESSIONAL_SERVICE',
      entityId: created.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        categoryId: created.categoryId,
        specialtyId: created.specialtyId,
        priceAmount: created.priceAmount,
        currency: created.currency,
        durationMinutes: created.durationMinutes,
        isActive: created.isActive,
      },
    });

    return toProfessionalServiceView(created);
  }

  async listMyServices(
    actor: OfferingActor,
    options?: { onlyActive?: boolean | undefined },
  ): Promise<ProfessionalServiceView[]> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const services = await this.offeringRepo.listServicesByProfessionalProfileId(
      profile.id,
      options,
    );
    return services.map((s) => toProfessionalServiceView(s));
  }

  async getMyServiceById(
    actor: OfferingActor,
    serviceId: string,
  ): Promise<ProfessionalServiceView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const service = await this.offeringRepo.findServiceById(serviceId);

    if (!service) {
      throw new NotFoundError('Professional service not found');
    }

    if (service.professionalProfileId !== profile.id) {
      throw new ForbiddenError('Access denied: cannot access another professional service');
    }

    return toProfessionalServiceView(service);
  }

  async updateMyService(
    actor: OfferingActor,
    serviceId: string,
    input: UpdateServiceInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const existing = await this.offeringRepo.findServiceById(serviceId);

    if (!existing) {
      throw new NotFoundError('Professional service not found');
    }

    if (existing.professionalProfileId !== profile.id) {
      throw new ForbiddenError('Access denied: cannot modify another professional service');
    }

    const isDeactivateOnly =
      input.isActive === false &&
      input.name === undefined &&
      input.description === undefined &&
      input.priceAmount === undefined &&
      input.durationMinutes === undefined &&
      input.categoryId === undefined &&
      input.specialtyId === undefined;

    assertServiceCompatibleWithCurrentProfile({
      service: existing,
      profile,
      targetIsActive: input.isActive,
      isDeactivateOnly,
    });

    if (!isDeactivateOnly) {
      validateServiceClassificationCompatibility({
        profile,
        requestedCategoryId: input.categoryId,
        requestedSpecialtyId: input.specialtyId,
        serviceName: input.name ?? existing.name,
        serviceDescription:
          input.description !== undefined ? input.description : existing.description,
      });
    }

    let normalizedName: string | undefined;
    if (input.name !== undefined) {
      const trimmedName = input.name.trim();
      if (trimmedName.length < 2 || trimmedName.length > 150) {
        throw new ValidationError('Service name must be between 2 and 150 characters', [
          { field: 'name', message: 'Service name must be between 2 and 150 characters' },
        ]);
      }
      normalizedName = normalizeServiceName(trimmedName);
      if (normalizedName !== existing.normalizedName) {
        const duplicate = await this.offeringRepo.findServiceByNormalizedName(
          profile.id,
          normalizedName,
        );
        if (duplicate && duplicate.id !== existing.id) {
          throw new ConflictError(
            'Another service with this name already exists for this professional',
          );
        }
      }
    }

    const priceAmount =
      input.priceAmount !== undefined ? validateServicePriceAmount(input.priceAmount) : undefined;
    const durationMinutes =
      input.durationMinutes !== undefined
        ? validateServiceDurationMinutes(input.durationMinutes)
        : undefined;

    const updated = await this.offeringRepo.updateService(serviceId, {
      name: input.name,
      normalizedName,
      description: input.description,
      priceAmount,
      durationMinutes,
      isActive: input.isActive,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_SERVICE_UPDATED',
      entityType: 'PROFESSIONAL_SERVICE',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        updatedFields: Object.keys(input).filter(
          (k) => input[k as keyof UpdateServiceInput] !== undefined,
        ),
      },
    });

    return toProfessionalServiceView(updated);
  }

  async setMyServiceActiveStatus(
    actor: OfferingActor,
    serviceId: string,
    isActive: boolean,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const existing = await this.offeringRepo.findServiceById(serviceId);

    if (!existing) {
      throw new NotFoundError('Professional service not found');
    }

    if (existing.professionalProfileId !== profile.id) {
      throw new ForbiddenError('Access denied: cannot modify another professional service');
    }

    assertServiceCompatibleWithCurrentProfile({
      service: existing,
      profile,
      targetIsActive: isActive,
      isDeactivateOnly: !isActive,
    });

    const updated = await this.offeringRepo.updateService(serviceId, { isActive });

    await this.audit.record({
      eventType: isActive ? 'PROFESSIONAL_SERVICE_ACTIVATED' : 'PROFESSIONAL_SERVICE_DEACTIVATED',
      entityType: 'PROFESSIONAL_SERVICE',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        isActive,
      },
    });

    return toProfessionalServiceView(updated);
  }

  // ===========================================================================
  // Etapa B.1 — Zonas de Atendimento (Authenticated Professional)
  // ===========================================================================

  async createMyZone(
    actor: OfferingActor,
    input: CreateZoneInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceZoneView> {
    const profile = await this.requireOwnProfessionalProfile(actor);

    const municipality = input.municipality.trim();
    const zone = input.zone.trim();

    if (municipality.length < 2 || zone.length < 2) {
      throw new ValidationError('Municipality and zone must have at least 2 characters', [
        { field: 'municipality', message: 'Municipality and zone must be valid non-empty strings' },
      ]);
    }

    const normalizedKey = normalizeZoneKey(municipality, zone);
    const existing = await this.offeringRepo.findZoneByNormalizedKey(profile.id, normalizedKey);
    if (existing) {
      throw new ConflictError('This service zone is already configured for this professional');
    }

    const created = await this.offeringRepo.createZone({
      professionalProfileId: profile.id,
      municipality,
      zone,
      normalizedKey,
      isActive: input.isActive ?? true,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_ZONE_CREATED',
      entityType: 'PROFESSIONAL_SERVICE_ZONE',
      entityId: created.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        municipality: created.municipality,
        zone: created.zone,
        isActive: created.isActive,
      },
    });

    return toProfessionalServiceZoneView(created);
  }

  async listMyZones(
    actor: OfferingActor,
    options?: { onlyActive?: boolean | undefined },
  ): Promise<ProfessionalServiceZoneView[]> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const zones = await this.offeringRepo.listZonesByProfessionalProfileId(profile.id, options);
    return zones.map((z) => toProfessionalServiceZoneView(z));
  }

  async updateMyZone(
    actor: OfferingActor,
    zoneId: string,
    input: UpdateZoneInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceZoneView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const existing = await this.offeringRepo.findZoneById(zoneId);

    if (!existing) {
      throw new NotFoundError('Service zone not found');
    }

    if (existing.professionalProfileId !== profile.id) {
      throw new ForbiddenError('Access denied: cannot modify another professional service zone');
    }

    const nextMunicipality =
      input.municipality !== undefined ? input.municipality.trim() : existing.municipality;
    const nextZone = input.zone !== undefined ? input.zone.trim() : existing.zone;

    if (nextMunicipality.length < 2 || nextZone.length < 2) {
      throw new ValidationError('Municipality and zone must have at least 2 characters', [
        { field: 'municipality', message: 'Municipality and zone must have at least 2 characters' },
      ]);
    }

    const nextNormalizedKey = normalizeZoneKey(nextMunicipality, nextZone);
    if (nextNormalizedKey !== existing.normalizedKey) {
      const duplicate = await this.offeringRepo.findZoneByNormalizedKey(
        profile.id,
        nextNormalizedKey,
      );
      if (duplicate && duplicate.id !== existing.id) {
        throw new ConflictError(
          'Another service zone with this municipality and zone already exists',
        );
      }
    }

    const updated = await this.offeringRepo.updateZone(zoneId, {
      municipality: input.municipality !== undefined ? nextMunicipality : undefined,
      zone: input.zone !== undefined ? nextZone : undefined,
      normalizedKey: nextNormalizedKey !== existing.normalizedKey ? nextNormalizedKey : undefined,
      isActive: input.isActive,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_ZONE_UPDATED',
      entityType: 'PROFESSIONAL_SERVICE_ZONE',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        municipality: updated.municipality,
        zone: updated.zone,
        isActive: updated.isActive,
      },
    });

    return toProfessionalServiceZoneView(updated);
  }

  async setMyZoneActiveStatus(
    actor: OfferingActor,
    zoneId: string,
    isActive: boolean,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalServiceZoneView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const existing = await this.offeringRepo.findZoneById(zoneId);

    if (!existing) {
      throw new NotFoundError('Service zone not found');
    }

    if (existing.professionalProfileId !== profile.id) {
      throw new ForbiddenError('Access denied: cannot modify another professional service zone');
    }

    const updated = await this.offeringRepo.updateZone(zoneId, { isActive });

    await this.audit.record({
      eventType: isActive ? 'PROFESSIONAL_ZONE_ACTIVATED' : 'PROFESSIONAL_ZONE_DEACTIVATED',
      entityType: 'PROFESSIONAL_SERVICE_ZONE',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        isActive,
      },
    });

    return toProfessionalServiceZoneView(updated);
  }

  // ===========================================================================
  // Etapa B.2 — Disponibilidade Semanal (Authenticated Professional)
  // ===========================================================================

  async getMyWeeklyAvailability(
    actor: OfferingActor,
    options?: { onlyActive?: boolean | undefined },
  ): Promise<WeeklyAvailabilityView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const slots = await this.offeringRepo.listAvailabilitySlotsByProfileId(profile.id, {
      onlyActive: options?.onlyActive,
    });
    return toWeeklyAvailabilityView(profile.id, slots, {
      onlyActiveInDays: options?.onlyActive ?? false,
    });
  }

  async createMyAvailabilitySlot(
    actor: OfferingActor,
    input: CreateAvailabilitySlotInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalAvailabilitySlotView> {
    const profile = await this.requireOwnProfessionalProfile(actor);

    const parsed = parseAndValidateTimeInterval({
      startTime: input.startTime,
      endTime: input.endTime,
      timezone: input.timezone,
    });

    const created = await this.offeringRepo.createAvailabilitySlotAtomic({
      professionalProfileId: profile.id,
      dayOfWeek: input.dayOfWeek,
      startTime: parsed.startTime,
      endTime: parsed.endTime,
      startMinuteOfDay: parsed.startMinuteOfDay,
      endMinuteOfDay: parsed.endMinuteOfDay,
      timezone: parsed.timezone,
      isActive: input.isActive ?? true,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_AVAILABILITY_SLOT_CREATED',
      entityType: 'PROFESSIONAL_AVAILABILITY_SLOT',
      entityId: created.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        dayOfWeek: created.dayOfWeek,
        startTime: created.startTime,
        endTime: created.endTime,
        timezone: created.timezone,
        isActive: created.isActive,
      },
    });

    return toProfessionalAvailabilitySlotView(created);
  }

  async updateMyAvailabilitySlot(
    actor: OfferingActor,
    slotId: string,
    input: UpdateAvailabilitySlotInput,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalAvailabilitySlotView> {
    const profile = await this.requireOwnProfessionalProfile(actor);
    const existing = await this.offeringRepo.findAvailabilitySlotById(slotId);

    if (!existing) {
      throw new NotFoundError('Availability slot not found');
    }

    if (existing.professionalProfileId !== profile.id) {
      throw new ForbiddenError(
        'Access denied: cannot modify another professional availability slot',
      );
    }

    const nextStartTime = input.startTime ?? existing.startTime;
    const nextEndTime = input.endTime ?? existing.endTime;
    const parsed = parseAndValidateTimeInterval({
      startTime: nextStartTime,
      endTime: nextEndTime,
      timezone: input.timezone ?? existing.timezone,
    });

    const updated = await this.offeringRepo.updateAvailabilitySlotAtomic(slotId, profile.id, {
      dayOfWeek: input.dayOfWeek,
      startTime: parsed.startTime,
      endTime: parsed.endTime,
      startMinuteOfDay: parsed.startMinuteOfDay,
      endMinuteOfDay: parsed.endMinuteOfDay,
      isActive: input.isActive,
    });

    await this.audit.record({
      eventType: 'PROFESSIONAL_AVAILABILITY_SLOT_UPDATED',
      entityType: 'PROFESSIONAL_AVAILABILITY_SLOT',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        dayOfWeek: updated.dayOfWeek,
        startTime: updated.startTime,
        endTime: updated.endTime,
        isActive: updated.isActive,
      },
    });

    return toProfessionalAvailabilitySlotView(updated);
  }

  async setMyAvailabilitySlotActiveStatus(
    actor: OfferingActor,
    slotId: string,
    isActive: boolean,
    ctx: OfferingAuditContext,
  ): Promise<ProfessionalAvailabilitySlotView> {
    const profile = await this.requireOwnProfessionalProfile(actor);

    const updated = await this.offeringRepo.updateAvailabilitySlotAtomic(slotId, profile.id, {
      isActive,
    });

    await this.audit.record({
      eventType: isActive
        ? 'PROFESSIONAL_AVAILABILITY_SLOT_ACTIVATED'
        : 'PROFESSIONAL_AVAILABILITY_SLOT_DEACTIVATED',
      entityType: 'PROFESSIONAL_AVAILABILITY_SLOT',
      entityId: updated.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        dayOfWeek: updated.dayOfWeek,
        startTime: updated.startTime,
        endTime: updated.endTime,
        isActive: updated.isActive,
      },
    });

    return toProfessionalAvailabilitySlotView(updated);
  }

  async replaceMyWeeklyAvailability(
    actor: OfferingActor,
    input: ReplaceWeeklyAvailabilityInput,
    ctx: OfferingAuditContext,
  ): Promise<WeeklyAvailabilityView> {
    const profile = await this.requireOwnProfessionalProfile(actor);

    if (input.timezone !== undefined && input.timezone !== DEFAULT_TIMEZONE) {
      throw new ValidationError(
        `Unsupported timezone "${input.timezone}". Only "${DEFAULT_TIMEZONE}" is supported`,
        [{ field: 'timezone', message: `Timezone must be "${DEFAULT_TIMEZONE}"` }],
      );
    }

    const preparedSlots: CreateAvailabilitySlotData[] = [];

    for (const rawSlot of input.slots) {
      const parsed = parseAndValidateTimeInterval({
        startTime: rawSlot.startTime,
        endTime: rawSlot.endTime,
        timezone: rawSlot.timezone ?? input.timezone,
      });

      const isActive = rawSlot.isActive ?? true;

      // Check against already validated slots in the same payload
      const sameDayPrepared = preparedSlots.filter((s) => s.dayOfWeek === rawSlot.dayOfWeek);

      const exactDuplicate = sameDayPrepared.find(
        (s) =>
          s.startMinuteOfDay === parsed.startMinuteOfDay &&
          s.endMinuteOfDay === parsed.endMinuteOfDay,
      );
      if (exactDuplicate) {
        throw new ConflictError(
          `Duplicate availability interval ${parsed.startTime}-${parsed.endTime} on ${rawSlot.dayOfWeek} in request payload`,
        );
      }

      if (isActive) {
        const overlapping = sameDayPrepared.find(
          (s) =>
            (s.isActive ?? true) &&
            doTimeIntervalsOverlap(
              parsed.startMinuteOfDay,
              parsed.endMinuteOfDay,
              s.startMinuteOfDay,
              s.endMinuteOfDay,
            ),
        );
        if (overlapping) {
          throw new ConflictError(
            `Availability interval ${parsed.startTime}-${parsed.endTime} overlaps with ${overlapping.startTime}-${overlapping.endTime} on ${rawSlot.dayOfWeek}`,
          );
        }
      }

      preparedSlots.push({
        professionalProfileId: profile.id,
        dayOfWeek: rawSlot.dayOfWeek,
        startTime: parsed.startTime,
        endTime: parsed.endTime,
        startMinuteOfDay: parsed.startMinuteOfDay,
        endMinuteOfDay: parsed.endMinuteOfDay,
        timezone: parsed.timezone,
        isActive,
      });
    }

    const allSlotsAfterReplace = await this.offeringRepo.replaceWeeklyAvailabilityAtomic(
      profile.id,
      preparedSlots,
    );

    await this.audit.record({
      eventType: 'PROFESSIONAL_WEEKLY_AVAILABILITY_REPLACED',
      entityType: 'PROFESSIONAL_PROFILE',
      entityId: profile.id,
      actorId: actor.userId,
      actorType: actor.role,
      ipAddress: ctx.ipAddress,
      requestId: ctx.requestId,
      metadata: {
        professionalProfileId: profile.id,
        configuredSlotCount: preparedSlots.length,
        timezone: DEFAULT_TIMEZONE,
      },
    });

    return toWeeklyAvailabilityView(profile.id, allSlotsAfterReplace, {
      onlyActiveInDays: true,
    });
  }

  // ===========================================================================
  // Consulta Pública / Paciente (Eligibility-Gated)
  // ===========================================================================

  async getPublicProfessionalServices(idOrUserId: string): Promise<ProfessionalServiceView[]> {
    const profile = await this.requirePubliclyEligibleProfessional(idOrUserId);
    const activeServices = await this.offeringRepo.listServicesByProfessionalProfileId(profile.id, {
      onlyActive: true,
    });
    return filterCompatibleActiveServices(
      activeServices,
      profile.categoryId,
      profile.specialtyId,
    ).map((s) => toProfessionalServiceView(s));
  }

  async getPublicProfessionalZones(idOrUserId: string): Promise<ProfessionalServiceZoneView[]> {
    const profile = await this.requirePubliclyEligibleProfessional(idOrUserId);
    const activeZones = await this.offeringRepo.listZonesByProfessionalProfileId(profile.id, {
      onlyActive: true,
    });
    return activeZones.map((z) => toProfessionalServiceZoneView(z));
  }

  async getPublicProfessionalAvailability(idOrUserId: string): Promise<WeeklyAvailabilityView> {
    const profile = await this.requirePubliclyEligibleProfessional(idOrUserId);
    const activeSlots = await this.offeringRepo.listAvailabilitySlotsByProfileId(profile.id, {
      onlyActive: true,
    });
    return toWeeklyAvailabilityView(profile.id, activeSlots, {
      onlyActiveInDays: true,
    });
  }

  async getPublicProfessionalOffering(idOrUserId: string): Promise<PublicProfessionalOfferingView> {
    const profile = await this.requirePubliclyEligibleProfessional(idOrUserId);

    const [activeServices, activeZones, activeSlots] = await Promise.all([
      this.offeringRepo.listServicesByProfessionalProfileId(profile.id, { onlyActive: true }),
      this.offeringRepo.listZonesByProfessionalProfileId(profile.id, { onlyActive: true }),
      this.offeringRepo.listAvailabilitySlotsByProfileId(profile.id, { onlyActive: true }),
    ]);

    return {
      professional: toProfessionalProfilePublicView(profile),
      services: filterCompatibleActiveServices(
        activeServices,
        profile.categoryId,
        profile.specialtyId,
      ).map((s) => toProfessionalServiceView(s)),
      zones: activeZones.map((z) => toProfessionalServiceZoneView(z)),
      weeklyAvailability: toWeeklyAvailabilityView(profile.id, activeSlots, {
        onlyActiveInDays: true,
      }),
    };
  }
}

export const offeringUseCases = new OfferingUseCases();
