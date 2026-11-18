import type { UserRole } from '@prisma/client';
import { env } from '../../../config/env.js';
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
  offeringRepository,
  type OfferingRepository,
} from '../../offerings/infrastructure/offering.repository.js';
import { isProfessionalPubliclyEligible } from '../../profiles/domain/profile.types.js';
import {
  profileRepository,
  type ProfileRepository,
} from '../../profiles/infrastructure/profile.repository.js';
import {
  computeAppointmentEndAt,
  validateIntervalAgainstWeeklyAvailability,
} from '../../scheduling/domain/scheduling.types.js';
import {
  schedulingRepository,
  type SchedulingRepository,
} from '../../scheduling/infrastructure/scheduling.repository.js';
import {
  buildImmutableServiceSnapshot,
  computeServiceRequestExpiresAt,
  DEFAULT_SERVICE_REQUEST_LIMIT,
  DEFAULT_SERVICE_REQUEST_PAGE,
  isServiceRequestOverdue,
  MAX_SERVICE_REQUEST_LIMIT,
  toAdminServiceRequestView,
  toPatientServiceRequestView,
  toProfessionalServiceRequestView,
  validateRequestedCoverageLocation,
  validateServiceRequestStateTransition,
  type AdminServiceRequestView,
  type PatientServiceRequestView,
  type ProfessionalServiceRequestView,
  type ServiceRequestStatus,
} from '../domain/service-request.types.js';
import {
  serviceRequestRepository,
  type ServiceRequestRepository,
} from '../infrastructure/service-request.repository.js';

export interface CreateServiceRequestInput {
  actorUserId: string;
  actorRole: UserRole;
  professionalProfileId: string;
  serviceId: string;
  municipality: string;
  zone: string;
  addressReference?: string | null | undefined;
  preferredDate?: Date | null | undefined;
  patientNotes?: string | null | undefined;
  idempotencyKey?: string | null | undefined;
  now?: Date | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface ListRoleServiceRequestsInput {
  actorUserId: string;
  actorRole: UserRole;
  status?: ServiceRequestStatus | undefined;
  fromDate?: Date | undefined;
  toDate?: Date | undefined;
  page?: number | undefined;
  limit?: number | undefined;
  now?: Date | undefined;
}

export interface ListAdminServiceRequestsInput extends ListRoleServiceRequestsInput {
  patientProfileId?: string | undefined;
  professionalProfileId?: string | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface GetServiceRequestByIdInput {
  actorUserId: string;
  actorRole: UserRole;
  serviceRequestId: string;
  now?: Date | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface TransitionServiceRequestInput {
  actorUserId: string;
  actorRole: UserRole;
  serviceRequestId: string;
  reason?: string | null | undefined;
  now?: Date | undefined;
  ipAddress?: string | null | undefined;
  requestId?: string | null | undefined;
}

function normalizePagination(page?: number, limit?: number): { page: number; limit: number } {
  const resolvedPage = page ?? DEFAULT_SERVICE_REQUEST_PAGE;
  const resolvedLimit = limit ?? DEFAULT_SERVICE_REQUEST_LIMIT;

  if (!Number.isInteger(resolvedPage) || resolvedPage < 1) {
    throw new ValidationError('Invalid page parameter: must be an integer >= 1', [
      { field: 'page', message: 'page must be an integer greater than or equal to 1' },
    ]);
  }

  if (
    !Number.isInteger(resolvedLimit) ||
    resolvedLimit < 1 ||
    resolvedLimit > MAX_SERVICE_REQUEST_LIMIT
  ) {
    throw new ValidationError(
      `Invalid limit parameter: must be an integer between 1 and ${MAX_SERVICE_REQUEST_LIMIT.toString()}`,
      [
        {
          field: 'limit',
          message: `limit must be between 1 and ${MAX_SERVICE_REQUEST_LIMIT.toString()}`,
        },
      ],
    );
  }

  return { page: resolvedPage, limit: resolvedLimit };
}

export class ServiceRequestUseCases {
  private readonly requests: ServiceRequestRepository;
  private readonly profiles: ProfileRepository;
  private readonly offerings: OfferingRepository;
  private readonly audit: AuditService;
  private readonly scheduling: SchedulingRepository;

  constructor(
    requests: ServiceRequestRepository = serviceRequestRepository,
    profiles: ProfileRepository = profileRepository,
    offerings: OfferingRepository = offeringRepository,
    audit: AuditService = auditService,
    scheduling: SchedulingRepository = schedulingRepository,
  ) {
    this.requests = requests;
    this.profiles = profiles;
    this.offerings = offerings;
    this.audit = audit;
    this.scheduling = scheduling;
  }

  // ===========================================================================
  // Patient Operations
  // ===========================================================================

  async createServiceRequest(input: CreateServiceRequestInput): Promise<{
    serviceRequest: PatientServiceRequestView;
    idempotentReplay: boolean;
  }> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only authenticated patients can create service requests');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    if (patientProfile.user.status !== 'ACTIVE') {
      throw new ForbiddenError('Suspended patient accounts cannot create service requests');
    }

    const professional = await this.profiles.findProfessionalProfileByIdOrUserId(
      input.professionalProfileId,
    );
    if (!professional) {
      throw new NotFoundError('Professional profile not found');
    }

    if (professional.userId === input.actorUserId) {
      throw new ValidationError('Cannot create a service request directed to yourself', [
        {
          field: 'professionalProfileId',
          message: 'Patient and professional cannot be the same user',
        },
      ]);
    }

    // Explicit checks for suspension, administrative deactivation, voluntary inactivation, and full public eligibility
    if (professional.user.status === 'SUSPENDED') {
      throw new ConflictError('Professional is suspended and cannot receive new service requests');
    }

    if (professional.isAdminDeactivated ?? false) {
      throw new ConflictError(
        'Professional is administratively deactivated and cannot receive new service requests',
      );
    }

    if (!(professional.isActive ?? true)) {
      throw new ConflictError(
        'Professional is currently inactive and cannot receive new service requests',
      );
    }

    if (!isProfessionalPubliclyEligible(professional)) {
      throw new ConflictError('Professional is not publicly eligible to receive service requests');
    }

    // Validate selected service belongs to the professional and is active
    const service = await this.offerings.findServiceById(input.serviceId);
    if (!service) {
      throw new NotFoundError('Professional service not found');
    }

    if (service.professionalProfileId !== professional.id) {
      throw new ValidationError('Selected service does not belong to the specified professional', [
        {
          field: 'serviceId',
          message: 'Service does not belong to the selected professional',
        },
      ]);
    }

    if (!service.isActive) {
      throw new ConflictError('Selected service is inactive and cannot be requested');
    }

    if (
      service.categoryId !== professional.categoryId ||
      service.specialtyId !== professional.specialtyId
    ) {
      throw new ConflictError(
        'Selected service is no longer aligned with the professional classification',
      );
    }

    // Validate geographic coverage (municipality & zone) against active zones or primary profile location
    const validatedLocation = validateRequestedCoverageLocation({
      municipality: input.municipality,
      zone: input.zone,
      professional,
    });

    // Build immutable service snapshot from persistence (never trust client price/duration)
    const snapshot = buildImmutableServiceSnapshot(service);

    const now = input.now ?? new Date();
    const cleanAddressReference = input.addressReference ? input.addressReference.trim() : null;
    const cleanPatientNotes = input.patientNotes ? input.patientNotes.trim() : null;
    const cleanIdempotencyKey = input.idempotencyKey ? input.idempotencyKey.trim() : null;

    if (cleanIdempotencyKey) {
      const existingByKey = await this.requests.findByIdempotencyKey(
        patientProfile.userId,
        cleanIdempotencyKey,
      );
      if (existingByKey) {
        return {
          serviceRequest: toPatientServiceRequestView(existingByKey),
          idempotentReplay: true,
        };
      }
    }

    if (!input.preferredDate) {
      throw new ValidationError('preferredDate is required to create a service request', [
        {
          field: 'preferredDate',
          message: 'preferredDate is required',
        },
      ]);
    }

    if (input.preferredDate.getTime() < now.getTime() - 60_000) {
      throw new ValidationError('preferredDate cannot be in the past', [
        {
          field: 'preferredDate',
          message: 'Preferred date must not be in the past',
        },
      ]);
    }

    const requestedEndAt = computeAppointmentEndAt(
      input.preferredDate,
      snapshot.serviceDurationMinutes,
    );
    const availabilitySlots = await this.offerings.listAvailabilitySlotsByProfileId(
      professional.id,
    );
    validateIntervalAgainstWeeklyAvailability({
      startAt: input.preferredDate,
      endAt: requestedEndAt,
      slots: availabilitySlots.filter((slot) => slot.isActive),
    });

    const [overlappingBlock, overlappingAppointment] = await Promise.all([
      this.scheduling.findOverlappingActiveCalendarBlock({
        professionalProfileId: professional.id,
        startAt: input.preferredDate,
        endAt: requestedEndAt,
      }),
      this.scheduling.findOverlappingActiveAppointment({
        professionalProfileId: professional.id,
        startAt: input.preferredDate,
        endAt: requestedEndAt,
      }),
    ]);

    if (overlappingBlock) {
      throw new ConflictError(
        'Requested attendance interval conflicts with a professional calendar block',
        [
          {
            field: 'preferredDate',
            message: 'Professional calendar is blocked for the requested interval',
          },
        ],
        'CALENDAR_BLOCK_CONFLICT',
      );
    }

    if (overlappingAppointment) {
      throw new ConflictError(
        'Requested attendance interval overlaps with an existing active appointment',
        [
          {
            field: 'preferredDate',
            message: 'Professional already has a conflicting appointment in this interval',
          },
        ],
        'APPOINTMENT_CONFLICT',
      );
    }

    const expiresAt = computeServiceRequestExpiresAt(now, env.SERVICE_REQUEST_TTL_HOURS);

    const { request, idempotentReplay } = await this.requests.createServiceRequestAtomic({
      patientProfileId: patientProfile.id,
      patientUserId: patientProfile.userId,
      professionalProfileId: professional.id,
      professionalUserId: professional.userId,
      serviceId: snapshot.serviceId,
      serviceName: snapshot.serviceName,
      serviceDescription: snapshot.serviceDescription,
      servicePriceAmount: snapshot.servicePriceAmount,
      serviceCurrency: snapshot.serviceCurrency,
      serviceDurationMinutes: snapshot.serviceDurationMinutes,
      categoryId: snapshot.categoryId,
      specialtyId: snapshot.specialtyId,
      municipality: validatedLocation.municipality,
      zone: validatedLocation.zone,
      normalizedZoneKey: validatedLocation.normalizedZoneKey,
      addressReference: cleanAddressReference,
      preferredDate: input.preferredDate,
      patientNotes: cleanPatientNotes,
      idempotencyKey: cleanIdempotencyKey,
      now,
      expiresAt,
    });

    if (!idempotentReplay) {
      await this.audit.record({
        eventType: 'SERVICE_REQUEST_CREATED',
        entityType: 'ServiceRequest',
        entityId: request.id,
        actorId: input.actorUserId,
        actorType: 'PATIENT',
        ipAddress: input.ipAddress,
        requestId: input.requestId,
        metadata: {
          professionalProfileId: professional.id,
          serviceId: snapshot.serviceId,
          servicePriceAmount: snapshot.servicePriceAmount,
          serviceCurrency: snapshot.serviceCurrency,
          municipality: validatedLocation.municipality,
          zone: validatedLocation.zone,
          expiresAt: expiresAt.toISOString(),
        },
      });
    }

    return {
      serviceRequest: toPatientServiceRequestView(request),
      idempotentReplay,
    };
  }

  async listMyPatientServiceRequests(input: ListRoleServiceRequestsInput): Promise<{
    serviceRequests: PatientServiceRequestView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only patients can list patient service requests');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    const { page, limit } = normalizePagination(input.page, input.limit);
    const now = input.now ?? new Date();

    if (input.fromDate && input.toDate && input.fromDate.getTime() > input.toDate.getTime()) {
      throw new ValidationError('fromDate cannot be later than toDate', [
        { field: 'fromDate', message: 'fromDate must be earlier than or equal to toDate' },
      ]);
    }

    // Materialize expiration for overdue PENDING requests of this patient before querying
    await this.requests.expireOverdueRequestsAtomic({
      patientProfileId: patientProfile.id,
      now,
    });

    const { items, total } = await this.requests.listByPatientProfile(patientProfile.id, {
      status: input.status,
      fromDate: input.fromDate,
      toDate: input.toDate,
      page,
      limit,
    });

    return {
      serviceRequests: items.map((item) => toPatientServiceRequestView(item)),
      pagination: buildPaginationMetadata({ total, page, limit }),
    };
  }

  async getMyPatientServiceRequestById(
    input: GetServiceRequestByIdInput,
  ): Promise<PatientServiceRequestView> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only patients can access this endpoint');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    const now = input.now ?? new Date();
    await this.requests.expireOverdueRequestsAtomic({
      requestId: input.serviceRequestId,
      now,
    });

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    if (
      request.patientUserId !== input.actorUserId ||
      request.patientProfileId !== patientProfile.id
    ) {
      throw new ForbiddenError('Access denied: you do not own this service request');
    }

    return toPatientServiceRequestView(request);
  }

  async cancelServiceRequestByPatient(
    input: TransitionServiceRequestInput,
  ): Promise<PatientServiceRequestView> {
    if (input.actorRole !== 'PATIENT') {
      throw new ForbiddenError('Only patients can cancel a service request via this endpoint');
    }

    const patientProfile = await this.profiles.findPatientProfileByUserId(input.actorUserId);
    if (!patientProfile) {
      throw new NotFoundError('Patient profile not found');
    }

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    if (
      request.patientUserId !== input.actorUserId ||
      request.patientProfileId !== patientProfile.id
    ) {
      throw new ForbiddenError('Access denied: you do not own this service request');
    }

    const now = input.now ?? new Date();

    if (isServiceRequestOverdue(request.status, request.expiresAt, now)) {
      await this.requests.expireOverdueRequestsAtomic({
        requestId: request.id,
        now,
      });
      throw new ConflictError('Service request has expired and can no longer be cancelled');
    }

    const validated = validateServiceRequestStateTransition({
      currentStatus: request.status,
      targetStatus: 'CANCELLED',
      actorType: 'PATIENT',
      now,
      expiresAt: request.expiresAt,
      reason: input.reason,
    });

    const updated = await this.requests.transitionStatusAtomic({
      requestId: request.id,
      professionalProfileId: request.professionalProfileId,
      expectedCurrentStatus: validated.previousStatus,
      expectedVersion: request.version,
      newStatus: validated.newStatus,
      eventType: validated.eventType,
      actorUserId: input.actorUserId,
      actorType: 'PATIENT',
      cancelledByRole: 'PATIENT',
      reason: validated.normalizedReason,
      now,
    });

    await this.audit.record({
      eventType: 'SERVICE_REQUEST_CANCELLED_BY_PATIENT',
      entityType: 'ServiceRequest',
      entityId: updated.id,
      actorId: input.actorUserId,
      actorType: 'PATIENT',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        previousStatus: validated.previousStatus,
        newStatus: validated.newStatus,
      },
    });

    return toPatientServiceRequestView(updated);
  }

  // ===========================================================================
  // Professional Operations
  // ===========================================================================

  async listMyProfessionalServiceRequests(input: ListRoleServiceRequestsInput): Promise<{
    serviceRequests: ProfessionalServiceRequestView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can list received service requests');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    const { page, limit } = normalizePagination(input.page, input.limit);
    const now = input.now ?? new Date();

    if (input.fromDate && input.toDate && input.fromDate.getTime() > input.toDate.getTime()) {
      throw new ValidationError('fromDate cannot be later than toDate', [
        { field: 'fromDate', message: 'fromDate must be earlier than or equal to toDate' },
      ]);
    }

    // Materialize expiration for overdue PENDING requests directed to this professional
    await this.requests.expireOverdueRequestsAtomic({
      professionalProfileId: profProfile.id,
      now,
    });

    const { items, total } = await this.requests.listByProfessionalProfile(profProfile.id, {
      status: input.status,
      fromDate: input.fromDate,
      toDate: input.toDate,
      page,
      limit,
    });

    return {
      serviceRequests: items.map((item) => toProfessionalServiceRequestView(item)),
      pagination: buildPaginationMetadata({ total, page, limit }),
    };
  }

  async getMyProfessionalServiceRequestById(
    input: GetServiceRequestByIdInput,
  ): Promise<ProfessionalServiceRequestView> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can access this endpoint');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    const now = input.now ?? new Date();
    await this.requests.expireOverdueRequestsAtomic({
      requestId: input.serviceRequestId,
      now,
    });

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    if (
      request.professionalUserId !== input.actorUserId ||
      request.professionalProfileId !== profProfile.id
    ) {
      throw new ForbiddenError('Access denied: this service request is not directed to you');
    }

    return toProfessionalServiceRequestView(request);
  }

  async acceptServiceRequest(
    input: TransitionServiceRequestInput,
  ): Promise<ProfessionalServiceRequestView> {
    return this.executeProfessionalTransition(input, 'ACCEPTED', 'SERVICE_REQUEST_ACCEPTED');
  }

  async rejectServiceRequest(
    input: TransitionServiceRequestInput,
  ): Promise<ProfessionalServiceRequestView> {
    return this.executeProfessionalTransition(input, 'REJECTED', 'SERVICE_REQUEST_REJECTED');
  }

  async cancelServiceRequestByProfessional(
    input: TransitionServiceRequestInput,
  ): Promise<ProfessionalServiceRequestView> {
    return this.executeProfessionalTransition(
      input,
      'CANCELLED',
      'SERVICE_REQUEST_CANCELLED_BY_PROFESSIONAL',
    );
  }

  async startServiceRequest(
    input: TransitionServiceRequestInput,
  ): Promise<ProfessionalServiceRequestView> {
    return this.executeProfessionalTransition(input, 'IN_PROGRESS', 'SERVICE_REQUEST_STARTED');
  }

  async completeServiceRequest(
    input: TransitionServiceRequestInput,
  ): Promise<ProfessionalServiceRequestView> {
    return this.executeProfessionalTransition(input, 'COMPLETED', 'SERVICE_REQUEST_COMPLETED');
  }

  private async executeProfessionalTransition(
    input: TransitionServiceRequestInput,
    targetStatus: 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'IN_PROGRESS' | 'COMPLETED',
    auditEventType: string,
  ): Promise<ProfessionalServiceRequestView> {
    if (input.actorRole !== 'PROFESSIONAL') {
      throw new ForbiddenError('Only professionals can execute this service request action');
    }

    const profProfile = await this.profiles.findProfessionalProfileByUserId(input.actorUserId);
    if (!profProfile) {
      throw new NotFoundError('Professional profile not found');
    }

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    if (
      request.professionalUserId !== input.actorUserId ||
      request.professionalProfileId !== profProfile.id
    ) {
      throw new ForbiddenError('Access denied: this service request is not directed to you');
    }

    const now = input.now ?? new Date();

    if (isServiceRequestOverdue(request.status, request.expiresAt, now)) {
      await this.requests.expireOverdueRequestsAtomic({
        requestId: request.id,
        now,
      });
      throw new ConflictError('Service request has expired and can no longer be decided');
    }

    const validated = validateServiceRequestStateTransition({
      currentStatus: request.status,
      targetStatus,
      actorType: 'PROFESSIONAL',
      now,
      expiresAt: request.expiresAt,
      reason: input.reason,
      professionalUserStatus: profProfile.user.status,
      professionalVerificationStatus: profProfile.verificationStatus,
    });

    let updated;
    if (targetStatus === 'ACCEPTED') {
      if (!request.preferredDate) {
        throw new ConflictError(
          'Service request has no scheduled preferredDate and cannot create an appointment',
          [
            {
              field: 'preferredDate',
              message: 'Service request requires a valid preferredDate to be accepted',
            },
          ],
          'SERVICE_REQUEST_MISSING_SCHEDULE_DATE',
        );
      }

      updated = await this.requests.acceptServiceRequestAndReserveAppointmentAtomic({
        requestId: request.id,
        expectedVersion: request.version,
        professionalProfileId: profProfile.id,
        actorUserId: input.actorUserId,
        reason: validated.normalizedReason,
        now,
      });
    } else {
      updated = await this.requests.transitionStatusAtomic({
        requestId: request.id,
        professionalProfileId: profProfile.id,
        expectedCurrentStatus: validated.previousStatus,
        expectedVersion: request.version,
        newStatus: validated.newStatus,
        eventType: validated.eventType,
        actorUserId: input.actorUserId,
        actorType: 'PROFESSIONAL',
        cancelledByRole: targetStatus === 'CANCELLED' ? 'PROFESSIONAL' : null,
        reason: validated.normalizedReason,
        now,
      });
    }

    await this.audit.record({
      eventType: auditEventType,
      entityType: 'ServiceRequest',
      entityId: updated.id,
      actorId: input.actorUserId,
      actorType: 'PROFESSIONAL',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        previousStatus: validated.previousStatus,
        newStatus: validated.newStatus,
        ...(updated.appointment
          ? {
              appointmentId: updated.appointment.id,
              appointmentStartAt: updated.appointment.startAt.toISOString(),
              appointmentEndAt: updated.appointment.endAt.toISOString(),
            }
          : {}),
      },
    });

    return toProfessionalServiceRequestView(updated);
  }

  // ===========================================================================
  // Administrative Inspection Operations (ADMIN role only, Audited)
  // ===========================================================================

  async listAdminServiceRequests(input: ListAdminServiceRequestsInput): Promise<{
    serviceRequests: AdminServiceRequestView[];
    pagination: DiscoveryPaginationMetadata;
  }> {
    if (input.actorRole !== 'ADMIN') {
      throw new ForbiddenError('Only administrators can access this endpoint');
    }

    const { page, limit } = normalizePagination(input.page, input.limit);
    const now = input.now ?? new Date();

    if (input.fromDate && input.toDate && input.fromDate.getTime() > input.toDate.getTime()) {
      throw new ValidationError('fromDate cannot be later than toDate', [
        { field: 'fromDate', message: 'fromDate must be earlier than or equal to toDate' },
      ]);
    }

    await this.requests.expireOverdueRequestsAtomic({
      ...(input.patientProfileId ? { patientProfileId: input.patientProfileId } : {}),
      ...(input.professionalProfileId
        ? { professionalProfileId: input.professionalProfileId }
        : {}),
      now,
    });

    const { items, total } = await this.requests.listAllForAdmin({
      status: input.status,
      patientProfileId: input.patientProfileId,
      professionalProfileId: input.professionalProfileId,
      fromDate: input.fromDate,
      toDate: input.toDate,
      page,
      limit,
    });

    await this.audit.record({
      eventType: 'ADMIN_SERVICE_REQUESTS_LISTED',
      entityType: 'ServiceRequest',
      actorId: input.actorUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        status: input.status ?? null,
        patientProfileId: input.patientProfileId ?? null,
        professionalProfileId: input.professionalProfileId ?? null,
        page,
        limit,
      },
    });

    return {
      serviceRequests: items.map((item) => toAdminServiceRequestView(item)),
      pagination: buildPaginationMetadata({ total, page, limit }),
    };
  }

  async getAdminServiceRequestById(
    input: GetServiceRequestByIdInput,
  ): Promise<AdminServiceRequestView> {
    if (input.actorRole !== 'ADMIN') {
      throw new ForbiddenError('Only administrators can access this endpoint');
    }

    const now = input.now ?? new Date();
    await this.requests.expireOverdueRequestsAtomic({
      requestId: input.serviceRequestId,
      now,
    });

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    await this.audit.record({
      eventType: 'ADMIN_SERVICE_REQUEST_VIEWED',
      entityType: 'ServiceRequest',
      entityId: request.id,
      actorId: input.actorUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        status: request.status,
      },
    });

    return toAdminServiceRequestView(request);
  }

  async cancelServiceRequestByAdmin(
    input: TransitionServiceRequestInput,
  ): Promise<AdminServiceRequestView> {
    if (input.actorRole !== 'ADMIN') {
      throw new ForbiddenError('Only administrators can cancel service requests via this endpoint');
    }

    const request = await this.requests.findByIdWithRelations(input.serviceRequestId);
    if (!request) {
      throw new NotFoundError('Service request not found');
    }

    const now = input.now ?? new Date();

    if (isServiceRequestOverdue(request.status, request.expiresAt, now)) {
      await this.requests.expireOverdueRequestsAtomic({
        requestId: request.id,
        now,
      });
      throw new ConflictError('Service request has expired and can no longer be cancelled');
    }

    const validated = validateServiceRequestStateTransition({
      currentStatus: request.status,
      targetStatus: 'CANCELLED',
      actorType: 'ADMIN',
      now,
      expiresAt: request.expiresAt,
      reason: input.reason,
    });

    const updated = await this.requests.transitionStatusAtomic({
      requestId: request.id,
      professionalProfileId: request.professionalProfileId,
      expectedCurrentStatus: validated.previousStatus,
      expectedVersion: request.version,
      newStatus: validated.newStatus,
      eventType: validated.eventType,
      actorUserId: input.actorUserId,
      actorType: 'ADMIN',
      cancelledByRole: 'ADMIN',
      reason: validated.normalizedReason,
      now,
    });

    await this.audit.record({
      eventType: 'SERVICE_REQUEST_CANCELLED_BY_ADMIN',
      entityType: 'ServiceRequest',
      entityId: updated.id,
      actorId: input.actorUserId,
      actorType: 'ADMIN',
      ipAddress: input.ipAddress,
      requestId: input.requestId,
      metadata: {
        previousStatus: validated.previousStatus,
        newStatus: validated.newStatus,
      },
    });

    return toAdminServiceRequestView(updated);
  }
}

export const serviceRequestUseCases = new ServiceRequestUseCases();
