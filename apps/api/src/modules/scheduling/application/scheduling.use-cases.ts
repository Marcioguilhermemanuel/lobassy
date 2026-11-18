import type { UserRole } from '@prisma/client';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { auditService, type AuditService } from '../../audit/audit.service.js';
import {
  buildPaginationMetadata,
  type DiscoveryPaginationMetadata,
} from '../../discovery/domain/discovery.types.js';
import {
  DEFAULT_TIMEZONE,
  isProfessionalServiceValidAndActiveForProfile,
} from '../../offerings/domain/offering.types.js';
import {
  offeringRepository,
  type OfferingRepository,
} from '../../offerings/infrastructure/offering.repository.js';
import { isProfessionalPubliclyEligible } from '../../profiles/domain/profile.types.js';
import {
  profileRepository,
  type ProfileRepository,
} from '../../profiles/infrastructure/profile.repository.js';
import {
  AVAILABLE_SLOTS_STEP_MINUTES,
  computeAvailableSlots,
  DEFAULT_APPOINTMENT_LIMIT,
  DEFAULT_APPOINTMENT_PAGE,
  MAX_APPOINTMENT_LIMIT,
  MAX_AVAILABLE_SLOTS_RANGE_DAYS,
  MAX_AVAILABLE_SLOTS_RANGE_MS,
  MAX_BLOCK_REASON_LENGTH,
  MAX_CALENDAR_QUERY_RANGE_DAYS,
  MIN_BLOCK_REASON_LENGTH,
  toPatientAppointmentView,
  toProfessionalAppointmentView,
  toProfessionalCalendarBlockView,
  validateCalendarBlockInterval,
  type AppointmentStatus,
  type AvailableSlotsResultView,
  type CalendarBlockType,
  type PatientAppointmentView,
  type ProfessionalAppointmentView,
  type ProfessionalCalendarBlockView,
} from '../domain/scheduling.types.js';
import {
  schedulingRepository,
  type SchedulingRepository,
} from '../infrastructure/scheduling.repository.js';

const ONE_DAY_MS = 86_400_000;

export interface ListAppointmentsInput {
  actorUserId: string;
  actorRole: UserRole;
  status?: AppointmentStatus | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface GetAppointmentByIdInput {
  actorUserId: string;
  actorRole: UserRole;
  appointmentId: string;
}

export interface CreateCalendarBlockInput {
  actorUserId: string;
  actorRole: UserRole;
  startAt: Date;
  endAt: Date;
  timezone?: string | undefined;
  type?: CalendarBlockType | undefined;
  reason?: string | null | undefined;
  now?: Date | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface ListCalendarBlocksInput {
  actorUserId: string;
  actorRole: UserRole;
  from?: Date | undefined;
  to?: Date | undefined;
  onlyActive?: boolean | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface DeactivateCalendarBlockInput {
  actorUserId: string;
  actorRole: UserRole;
  blockId: string;
  now?: Date | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface GetAvailableSlotsInput {
  professionalIdOrUserId: string;
  serviceId: string;
  from: Date;
  to: Date;
  now?: Date | undefined;
}

function normalizePagination(page?: number, limit?: number): { page: number; limit: number } {
  const resolvedPage = page ?? DEFAULT_APPOINTMENT_PAGE;
  const resolvedLimit = limit ?? DEFAULT_APPOINTMENT_LIMIT;

  if (!Number.isInteger(resolvedPage) || resolvedPage < 1) {
    throw new ValidationError('Invalid page parameter: must be an integer >= 1', [
      { field: 'page', message: 'page must be an integer greater than or equal to 1' },
    ]);
  }

  if (
    !Number.isInteger(resolvedLimit) ||
    resolvedLimit < 1 ||
    resolvedLimit > MAX_APPOINTMENT_LIMIT
  ) {
    throw new ValidationError(
      `Invalid limit parameter: must be an integer between 1 and ${MAX_APPOINTMENT_LIMIT.toString()}`,
      [
        {
          field: 'limit',
          message: `limit must be between 1 and ${MAX_APPOINTMENT_LIMIT.toString()}`,
        },
      ],
    );
  }

  return { page: resolvedPage, limit: resolvedLimit };
}

function validateDateRange(from?: Date, to?: Date): void {
  if (from && to) {
    if (from.getTime() > to.getTime()) {
      throw new ValidationError('Invalid date range: from cannot be later than to', [
        { field: 'from', message: 'from must be earlier than or equal to to' },
      ]);
    }
    const maxRangeMs = MAX_CALENDAR_QUERY_RANGE_DAYS * ONE_DAY_MS;
    if (to.getTime() - from.getTime() > maxRangeMs) {
      throw new ValidationError(
        `Date range cannot exceed ${MAX_CALENDAR_QUERY_RANGE_DAYS.toString()} days`,
        [
          {
            field: 'to',
            message: `Query range cannot exceed ${MAX_CALENDAR_QUERY_RANGE_DAYS.toString()} days`,
          },
        ],
      );
    }
  }
}

function normalizeBlockReason(reason?: string | null): string | null {
  if (reason === undefined || reason === null) {
    return null;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length < MIN_BLOCK_REASON_LENGTH) {
    throw new ValidationError(
      `Calendar block reason must be at least ${MIN_BLOCK_REASON_LENGTH.toString()} characters when provided`,
      [
        {
          field: 'reason',
          message: `reason must be at least ${MIN_BLOCK_REASON_LENGTH.toString()} characters`,
        },
      ],
    );
  }
  if (trimmed.length > MAX_BLOCK_REASON_LENGTH) {
    throw new ValidationError(
      `Calendar block reason cannot exceed ${MAX_BLOCK_REASON_LENGTH.toString()} characters`,
      [
        {
          field: 'reason',
          message: `reason cannot exceed ${MAX_BLOCK_REASON_LENGTH.toString()} characters`,
        },
      ],
    );
  }
  return trimmed;
}

export class SchedulingUseCases {
  private readonly scheduling: SchedulingRepository;
  private readonly profiles: ProfileRepository;
  private readonly audit: AuditService;
  private readonly offerings: OfferingRepository;

  constructor(
    scheduling: SchedulingRepository,
    profiles: ProfileRepository,
    audit: AuditService,
    offerings: OfferingRepository,
  ) {
    this.scheduling = scheduling;
    this.profiles = profiles;
    this.audit = audit;
    this.offerings = offerings;
  }

  // ===========================================================================
  // Public Available Slots Query (Informational, Eligibility-Gated)
  // ===========================================================================

  async getProfessionalAvailableSlots(
    input: GetAvailableSlotsInput,
  ): Promise<AvailableSlotsResultView> {
    if (input.from.getTime() >= input.to.getTime()) {
      throw new ValidationError('from must be strictly earlier than to', [
        { field: 'from', message: 'from must be strictly earlier than to' },
      ]);
    }

    if (input.to.getTime() - input.from.getTime() > MAX_AVAILABLE_SLOTS_RANGE_MS) {
      throw new ValidationError(
        `Query range cannot exceed ${MAX_AVAILABLE_SLOTS_RANGE_DAYS.toString()} days`,
        [
          {
            field: 'to',
            message: `Query range cannot exceed ${MAX_AVAILABLE_SLOTS_RANGE_DAYS.toString()} days`,
          },
        ],
      );
    }

    const profile = await this.profiles.findProfessionalProfileByIdOrUserId(
      input.professionalIdOrUserId,
    );
    if (!profile || !isProfessionalPubliclyEligible(profile)) {
      throw new NotFoundError('Professional profile not found or not publicly available');
    }

    const service = await this.offerings.findServiceById(input.serviceId);
    if (service?.professionalProfileId !== profile.id) {
      throw new NotFoundError('Professional service not found');
    }

    if (!service.isActive) {
      throw new ConflictError('Selected service is inactive and cannot be scheduled');
    }

    if (
      !profile.categoryId ||
      !profile.specialtyId ||
      service.categoryId !== profile.categoryId ||
      service.specialtyId !== profile.specialtyId
    ) {
      throw new ConflictError(
        'Selected service is no longer aligned with the professional classification',
        [
          {
            field: 'serviceId',
            message: 'Selected service does not match the professional current classification',
          },
        ],
        'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
      );
    }

    if (
      !isProfessionalServiceValidAndActiveForProfile(
        service,
        profile.categoryId,
        profile.specialtyId,
      )
    ) {
      throw new ConflictError(
        'Selected service configuration is invalid for scheduling (invalid price, duration, or currency)',
      );
    }

    const now = input.now ?? new Date();
    const effectiveFromMs = Math.max(input.from.getTime(), now.getTime());

    if (effectiveFromMs >= input.to.getTime()) {
      return {
        professionalProfileId: profile.id,
        service: {
          id: service.id,
          name: service.name,
          durationMinutes: service.durationMinutes,
        },
        timezone: DEFAULT_TIMEZONE,
        range: {
          from: input.from,
          to: input.to,
        },
        stepMinutes: AVAILABLE_SLOTS_STEP_MINUTES,
        slots: [],
      };
    }

    const effectiveFrom = new Date(effectiveFromMs);
    const durationMs = service.durationMinutes * 60_000;
    const occupancyQueryEnd = new Date(input.to.getTime() + durationMs);

    const [weeklySlots, appointments, calendarBlocks] = await Promise.all([
      this.offerings.listAvailabilitySlotsByProfileId(profile.id, { onlyActive: true }),
      this.scheduling.findActiveAppointmentsInRange({
        professionalProfileId: profile.id,
        startAt: effectiveFrom,
        endAt: occupancyQueryEnd,
      }),
      this.scheduling.findActiveCalendarBlocksInRange({
        professionalProfileId: profile.id,
        startAt: effectiveFrom,
        endAt: occupancyQueryEnd,
      }),
    ]);

    const slots = computeAvailableSlots({
      from: input.from,
      to: input.to,
      now,
      durationMinutes: service.durationMinutes,
      availabilitySlots: weeklySlots,
      appointments,
      calendarBlocks,
    });

    return {
      professionalProfileId: profile.id,
      service: {
        id: service.id,
        name: service.name,
        durationMinutes: service.durationMinutes,
      },
      timezone: DEFAULT_TIMEZONE,
      range: {
        from: input.from,
        to: input.to,
      },
      stepMinutes: AVAILABLE_SLOTS_STEP_MINUTES,
      slots,
    };
  }

  // ===========================================================================
  // Professional Agenda & Calendar Block Operations
  // ===========================================================================

  async listMyProfessionalAppointments(input: ListAppointmentsInput): Promise<{
    appointments: ProfessionalAppointmentView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can access their professional agenda');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    validateDateRange(input.from, input.to);
    const { page, limit } = normalizePagination(input.page, input.limit);

    const { items, total } = await this.scheduling.listAppointmentsByProfessionalProfile(
      profProfile.id,
      {
        status: input.status,
        from: input.from,
        to: input.to,
        page,
        limit,
      },
    );

    return {
      appointments: items.map(toProfessionalAppointmentView),
      pagination: buildPaginationMetadata({ page, limit, total }),
    };
  }

  async getMyProfessionalAppointmentById(
    input: GetAppointmentByIdInput,
  ): Promise<ProfessionalAppointmentView> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can view professional appointment details');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    const appointment = await this.scheduling.findAppointmentByIdWithRelations(input.appointmentId);
    if (!appointment) {
      throw new NotFoundError('Appointment not found');
    }

    if (
      appointment.professionalUserId !== input.actorUserId ||
      appointment.professionalProfileId !== profProfile.id
    ) {
      throw new ForbiddenError('Access denied: this appointment does not belong to you');
    }

    return toProfessionalAppointmentView(appointment);
  }

  async createCalendarBlock(
    input: CreateCalendarBlockInput,
  ): Promise<ProfessionalCalendarBlockView> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can create calendar blocks');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    if (profProfile.user.status !== 'ACTIVE') {
      throw new ForbiddenError('Suspended professionals cannot manage calendar blocks');
    }

    const validatedInterval = validateCalendarBlockInterval({
      startAt: input.startAt,
      endAt: input.endAt,
      timezone: input.timezone ?? DEFAULT_TIMEZONE,
    });
    const normalizedReason = normalizeBlockReason(input.reason);
    const now = input.now ?? new Date();

    const block = await this.scheduling.createCalendarBlockAtomic({
      professionalProfileId: profProfile.id,
      professionalUserId: profProfile.userId,
      startAt: validatedInterval.startAt,
      endAt: validatedInterval.endAt,
      timezone: validatedInterval.timezone,
      type: input.type ?? 'MANUAL_BLOCK',
      reason: normalizedReason,
      now,
    });

    await this.audit.record({
      eventType: 'CALENDAR_BLOCK_CREATED',
      entityType: 'ProfessionalCalendarBlock',
      entityId: block.id,
      actorId: input.actorUserId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: profProfile.id,
        startAt: block.startAt.toISOString(),
        endAt: block.endAt.toISOString(),
        type: block.type,
      },
    });

    return toProfessionalCalendarBlockView(block);
  }

  async listMyCalendarBlocks(input: ListCalendarBlocksInput): Promise<{
    calendarBlocks: ProfessionalCalendarBlockView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can access their calendar blocks');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    validateDateRange(input.from, input.to);
    const { page, limit } = normalizePagination(input.page, input.limit);

    const { items, total } = await this.scheduling.listCalendarBlocksByProfessionalProfile(
      profProfile.id,
      {
        from: input.from,
        to: input.to,
        onlyActive: input.onlyActive,
        page,
        limit,
      },
    );

    return {
      calendarBlocks: items.map(toProfessionalCalendarBlockView),
      pagination: buildPaginationMetadata({ page, limit, total }),
    };
  }

  async deactivateCalendarBlock(
    input: DeactivateCalendarBlockInput,
  ): Promise<ProfessionalCalendarBlockView> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can deactivate calendar blocks');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    if (profProfile.user.status !== 'ACTIVE') {
      throw new ForbiddenError('Suspended professionals cannot manage calendar blocks');
    }

    const existing = await this.scheduling.findCalendarBlockById(input.blockId);
    if (!existing) {
      throw new NotFoundError('Calendar block not found');
    }

    if (existing.professionalProfileId !== profProfile.id) {
      throw new ForbiddenError(
        'Access denied: cannot deactivate another professional calendar block',
      );
    }

    const now = input.now ?? new Date();
    const updated = await this.scheduling.deactivateCalendarBlockAtomic({
      blockId: existing.id,
      professionalProfileId: profProfile.id,
      now,
    });

    await this.audit.record({
      eventType: 'CALENDAR_BLOCK_DEACTIVATED',
      entityType: 'ProfessionalCalendarBlock',
      entityId: updated.id,
      actorId: input.actorUserId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        professionalProfileId: profProfile.id,
        startAt: updated.startAt.toISOString(),
        endAt: updated.endAt.toISOString(),
        type: updated.type,
      },
    });

    return toProfessionalCalendarBlockView(updated);
  }

  // ===========================================================================
  // Patient Agenda Operations (Segregated: never exposes blocks or peers)
  // ===========================================================================

  async listMyPatientAppointments(input: ListAppointmentsInput): Promise<{
    appointments: PatientAppointmentView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only patients can access their patient appointments');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    validateDateRange(input.from, input.to);
    const { page, limit } = normalizePagination(input.page, input.limit);

    const { items, total } = await this.scheduling.listAppointmentsByPatientProfile(
      patientProfile.id,
      {
        status: input.status,
        from: input.from,
        to: input.to,
        page,
        limit,
      },
    );

    return {
      appointments: items.map(toPatientAppointmentView),
      pagination: buildPaginationMetadata({ page, limit, total }),
    };
  }

  async getMyPatientAppointmentById(
    input: GetAppointmentByIdInput,
  ): Promise<PatientAppointmentView> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only patients can view patient appointment details');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    const appointment = await this.scheduling.findAppointmentByIdWithRelations(input.appointmentId);
    if (!appointment) {
      throw new NotFoundError('Appointment not found');
    }

    if (
      appointment.patientUserId !== input.actorUserId ||
      appointment.patientProfileId !== patientProfile.id
    ) {
      throw new ForbiddenError('Access denied: this appointment does not belong to you');
    }

    return toPatientAppointmentView(appointment);
  }
}

export const schedulingUseCases = new SchedulingUseCases(
  schedulingRepository,
  profileRepository,
  auditService,
  offeringRepository,
);
