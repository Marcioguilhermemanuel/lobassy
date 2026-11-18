import type {
  Appointment,
  AppointmentStatus,
  PatientProfile,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalServiceZone,
  ProfessionalSpecialty,
  ServiceRequest,
  ServiceRequestActorType as PrismaServiceRequestActorType,
  ServiceRequestEvent,
  ServiceRequestEventType as PrismaServiceRequestEventType,
  ServiceRequestStatus as PrismaServiceRequestStatus,
  User,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import { ConflictError, ForbiddenError, ValidationError } from '../../../shared/errors/index.js';
import {
  DEFAULT_CURRENCY,
  normalizeZoneKey,
  validateServiceDurationMinutes,
  validateServicePriceAmount,
} from '../../offerings/domain/offering.types.js';
import type { ProfessionalProfileWithRelations } from '../../profiles/domain/profile.types.js';

export type ServiceRequestStatus = PrismaServiceRequestStatus;
export const ServiceRequestStatus = {
  PENDING: 'PENDING' as const,
  ACCEPTED: 'ACCEPTED' as const,
  REJECTED: 'REJECTED' as const,
  CANCELLED: 'CANCELLED' as const,
  EXPIRED: 'EXPIRED' as const,
  IN_PROGRESS: 'IN_PROGRESS' as const,
  COMPLETED: 'COMPLETED' as const,
};

export type ServiceRequestEventType = PrismaServiceRequestEventType;
export const ServiceRequestEventType = {
  CREATED: 'CREATED' as const,
  ACCEPTED: 'ACCEPTED' as const,
  REJECTED: 'REJECTED' as const,
  CANCELLED: 'CANCELLED' as const,
  EXPIRED: 'EXPIRED' as const,
  STARTED: 'STARTED' as const,
  COMPLETED: 'COMPLETED' as const,
};

export type ServiceRequestActorType = PrismaServiceRequestActorType;
export const ServiceRequestActorType = {
  PATIENT: 'PATIENT' as const,
  PROFESSIONAL: 'PROFESSIONAL' as const,
  ADMIN: 'ADMIN' as const,
  SYSTEM: 'SYSTEM' as const,
};

export const TERMINAL_SERVICE_REQUEST_STATUSES: readonly ServiceRequestStatus[] = [
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'COMPLETED',
] as const;

export const DEFAULT_SERVICE_REQUEST_TTL_HOURS = 24;
export const DEFAULT_SERVICE_REQUEST_PAGE = 1;
export const DEFAULT_SERVICE_REQUEST_LIMIT = 10;
export const MAX_SERVICE_REQUEST_LIMIT = 50;

export const MAX_PATIENT_NOTES_LENGTH = 500;
export const MAX_ADDRESS_REFERENCE_LENGTH = 300;
export const MAX_REASON_LENGTH = 500;
export const MIN_REASON_LENGTH = 3;
export const MIN_ACCEPTED_CANCEL_REASON_LENGTH = 5;

export type ServiceRequestWithRelations = ServiceRequest & {
  patientProfile: PatientProfile & {
    user: User;
  };
  professionalProfile: ProfessionalProfile & {
    user: User;
    category?: ProfessionalCategory | null;
    specialty?: ProfessionalSpecialty | null;
    serviceZones?: ProfessionalServiceZone[];
  };
  service: ProfessionalService;
  events?: ServiceRequestEvent[];
  appointment?: Appointment | null;
};

export interface ServiceRequestAppointmentSummaryView {
  id: string;
  status: AppointmentStatus;
  startAt: Date;
  endAt: Date;
  timezone: string;
}

export interface ServiceSnapshotView {
  serviceId: string;
  name: string;
  description: string | null;
  priceAmount: number;
  currency: string;
  durationMinutes: number;
  categoryId: string;
  specialtyId: string;
}

export interface ServiceRequestLocationView {
  municipality: string;
  zone: string;
  addressReference: string | null;
}

export interface ServiceRequestEventView {
  id: string;
  serviceRequestId: string;
  previousStatus: ServiceRequestStatus | null;
  newStatus: ServiceRequestStatus;
  eventType: ServiceRequestEventType;
  actorType: ServiceRequestActorType;
  reason: string | null;
  createdAt: Date;
}

export interface PatientServiceRequestProfessionalSummary {
  profileId: string;
  userId: string;
  publicName: string;
  publicPhone: string | null;
  publicPhotoUrl: string | null;
  municipality: string | null;
  zone: string | null;
}

export interface PatientServiceRequestView {
  id: string;
  status: ServiceRequestStatus;
  version: number;
  serviceSnapshot: ServiceSnapshotView;
  location: ServiceRequestLocationView;
  preferredDate: Date | null;
  patientNotes: string | null;
  professional: PatientServiceRequestProfessionalSummary;
  expiresAt: Date;
  acceptedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  expiredAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  rejectionReason: string | null;
  cancellationReason: string | null;
  cancelledByRole: UserRole | null;
  appointment: ServiceRequestAppointmentSummaryView | null;
  events: ServiceRequestEventView[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ProfessionalServiceRequestPatientSummary {
  profileId: string;
  publicName: string;
  phone: string | null;
}

export interface ProfessionalServiceRequestView {
  id: string;
  status: ServiceRequestStatus;
  version: number;
  serviceSnapshot: ServiceSnapshotView;
  location: ServiceRequestLocationView;
  preferredDate: Date | null;
  patientNotes: string | null;
  patient: ProfessionalServiceRequestPatientSummary;
  expiresAt: Date;
  acceptedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  expiredAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  rejectionReason: string | null;
  cancellationReason: string | null;
  cancelledByRole: UserRole | null;
  appointment: ServiceRequestAppointmentSummaryView | null;
  events: ServiceRequestEventView[];
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminServiceRequestView {
  id: string;
  status: ServiceRequestStatus;
  version: number;
  idempotencyKey: string | null;
  serviceSnapshot: ServiceSnapshotView;
  location: ServiceRequestLocationView;
  preferredDate: Date | null;
  patientNotes: string | null;
  patient: {
    profileId: string;
    userId: string;
    name: string;
  };
  professional: {
    profileId: string;
    userId: string;
    publicName: string;
    userStatus: UserStatus;
    verificationStatus: VerificationStatus;
    isActive: boolean;
    isAdminDeactivated: boolean;
  };
  expiresAt: Date;
  acceptedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  expiredAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  rejectionReason: string | null;
  cancellationReason: string | null;
  cancelledByRole: UserRole | null;
  appointment: ServiceRequestAppointmentSummaryView | null;
  events: (ServiceRequestEventView & { actorUserId: string | null })[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Checks whether a service request status is terminal and immutable.
 */
export function isTerminalServiceRequestStatus(status: ServiceRequestStatus): boolean {
  return TERMINAL_SERVICE_REQUEST_STATUSES.includes(status);
}

/**
 * Determines whether a PENDING service request has passed its server expiration timestamp.
 */
export function isServiceRequestOverdue(
  status: ServiceRequestStatus,
  expiresAt: Date,
  now: Date = new Date(),
): boolean {
  return status === 'PENDING' && now.getTime() >= expiresAt.getTime();
}

/**
 * Computes the expiration timestamp for a newly created PENDING request.
 */
export function computeServiceRequestExpiresAt(
  now: Date = new Date(),
  ttlHours: number = DEFAULT_SERVICE_REQUEST_TTL_HOURS,
): Date {
  const safeHours =
    Number.isInteger(ttlHours) && ttlHours >= 1 && ttlHours <= 720
      ? ttlHours
      : DEFAULT_SERVICE_REQUEST_TTL_HOURS;
  return new Date(now.getTime() + safeHours * 3_600_000);
}

/**
 * Builds an immutable service snapshot from the persisted ProfessionalService entity.
 * Never trusts client-provided prices, durations, or currencies.
 */
export function buildImmutableServiceSnapshot(service: ProfessionalService): {
  serviceId: string;
  serviceName: string;
  serviceDescription: string | null;
  servicePriceAmount: number;
  serviceCurrency: string;
  serviceDurationMinutes: number;
  categoryId: string;
  specialtyId: string;
} {
  const validatedPrice = validateServicePriceAmount(service.priceAmount);
  const validatedDuration = validateServiceDurationMinutes(service.durationMinutes);
  const currency = service.currency === DEFAULT_CURRENCY ? DEFAULT_CURRENCY : 'AOA';

  return {
    serviceId: service.id,
    serviceName: service.name.trim(),
    serviceDescription: service.description ? service.description.trim() : null,
    servicePriceAmount: validatedPrice,
    serviceCurrency: currency,
    serviceDurationMinutes: validatedDuration,
    categoryId: service.categoryId,
    specialtyId: service.specialtyId,
  };
}

/**
 * Validates that the requested (municipality, zone) is covered by the professional's
 * primary location or at least one active ProfessionalServiceZone.
 */
export function validateRequestedCoverageLocation(params: {
  municipality: string;
  zone: string;
  professional: ProfessionalProfileWithRelations;
}): {
  municipality: string;
  zone: string;
  normalizedZoneKey: string;
} {
  const cleanMunicipality = params.municipality.trim().replace(/\s+/g, ' ');
  const cleanZone = params.zone.trim().replace(/\s+/g, ' ');

  if (cleanMunicipality.length < 2 || cleanMunicipality.length > 120) {
    throw new ValidationError('Invalid municipality for service request', [
      {
        field: 'municipality',
        message: 'Municipality must be between 2 and 120 characters',
      },
    ]);
  }

  if (cleanZone.length < 2 || cleanZone.length > 120) {
    throw new ValidationError('Invalid zone for service request', [
      {
        field: 'zone',
        message: 'Zone must be between 2 and 120 characters',
      },
    ]);
  }

  const requestedKey = normalizeZoneKey(cleanMunicipality, cleanZone);

  // Check primary location of the professional profile
  const primaryMatches =
    Boolean(params.professional.municipality && params.professional.zone) &&
    normalizeZoneKey(params.professional.municipality ?? '', params.professional.zone ?? '') ===
      requestedKey;

  // Check active coverage zones of the professional
  const activeZones = (params.professional.serviceZones ?? []).filter((z) => z.isActive);
  const zoneMatches = activeZones.some(
    (z) =>
      (z.normalizedKey && z.normalizedKey === requestedKey) ||
      normalizeZoneKey(z.municipality, z.zone) === requestedKey,
  );

  if (!primaryMatches && !zoneMatches) {
    throw new ValidationError(
      'Requested location (municipality and zone) is not covered by this professional',
      [
        {
          field: 'zone',
          message: `The professional does not cover "${cleanMunicipality} - ${cleanZone}"`,
        },
      ],
    );
  }

  return {
    municipality: cleanMunicipality,
    zone: cleanZone,
    normalizedZoneKey: requestedKey,
  };
}

export interface ValidateStateTransitionInput {
  currentStatus: ServiceRequestStatus;
  targetStatus: ServiceRequestStatus;
  actorType: ServiceRequestActorType;
  now?: Date | undefined;
  expiresAt: Date;
  reason?: string | null | undefined;
  professionalUserStatus?: UserStatus | undefined;
  professionalVerificationStatus?: VerificationStatus | undefined;
}

export interface ValidatedTransitionResult {
  previousStatus: ServiceRequestStatus;
  newStatus: ServiceRequestStatus;
  eventType: ServiceRequestEventType;
  normalizedReason: string | null;
}

/**
 * Pure, deterministic state machine validator for ServiceRequest transitions.
 * Enforces actor permissions, terminal state immutability, expiration cutoffs,
 * professional suspension rules, and mandatory cancellation reasons after acceptance.
 */
export function validateServiceRequestStateTransition(
  input: ValidateStateTransitionInput,
): ValidatedTransitionResult {
  const now = input.now ?? new Date();
  const { currentStatus, targetStatus, actorType, expiresAt } = input;
  const trimmedReason = input.reason ? input.reason.trim() : null;

  if (currentStatus === targetStatus) {
    throw new ConflictError(`Service request is already in ${currentStatus} status`);
  }

  if (isTerminalServiceRequestStatus(currentStatus)) {
    throw new ConflictError(
      `Cannot transition service request from terminal status ${currentStatus} to ${targetStatus}`,
    );
  }

  if (trimmedReason !== null && trimmedReason.length > MAX_REASON_LENGTH) {
    throw new ValidationError(`Reason cannot exceed ${MAX_REASON_LENGTH.toString()} characters`, [
      {
        field: 'reason',
        message: `Reason cannot exceed ${MAX_REASON_LENGTH.toString()} characters`,
      },
    ]);
  }

  // ---------------------------------------------------------------------------
  // Transitions from PENDING
  // ---------------------------------------------------------------------------
  if (currentStatus === 'PENDING') {
    if (targetStatus === 'EXPIRED') {
      if (actorType !== 'SYSTEM') {
        throw new ForbiddenError('Only the system can transition a request to EXPIRED');
      }
      if (now.getTime() < expiresAt.getTime()) {
        throw new ConflictError(
          'Cannot expire a PENDING service request before its expiresAt time',
        );
      }
      return {
        previousStatus: 'PENDING',
        newStatus: 'EXPIRED',
        eventType: 'EXPIRED',
        normalizedReason: trimmedReason ?? 'Service request expired after reaching TTL deadline',
      };
    }

    // For any non-expiration transition from PENDING, verify it has not expired yet
    if (now.getTime() >= expiresAt.getTime()) {
      throw new ConflictError(
        'Service request has expired and can no longer be accepted, rejected, or cancelled',
      );
    }

    if (targetStatus === 'ACCEPTED') {
      if (actorType !== 'PROFESSIONAL') {
        throw new ForbiddenError(
          'Only the target professional can accept a PENDING service request',
        );
      }
      if (input.professionalUserStatus === 'SUSPENDED') {
        throw new ForbiddenError('Suspended professionals cannot accept pending service requests');
      }
      if (
        input.professionalVerificationStatus !== undefined &&
        input.professionalVerificationStatus !== 'APPROVED'
      ) {
        throw new ForbiddenError(
          'Only verified (APPROVED) professionals can accept pending service requests',
        );
      }
      return {
        previousStatus: 'PENDING',
        newStatus: 'ACCEPTED',
        eventType: 'ACCEPTED',
        normalizedReason: trimmedReason,
      };
    }

    if (targetStatus === 'REJECTED') {
      if (actorType !== 'PROFESSIONAL') {
        throw new ForbiddenError(
          'Only the target professional can reject a PENDING service request',
        );
      }
      if (input.professionalUserStatus === 'SUSPENDED') {
        throw new ForbiddenError('Suspended professionals cannot decide pending service requests');
      }
      if (trimmedReason !== null && trimmedReason.length < MIN_REASON_LENGTH) {
        throw new ValidationError(
          `Rejection reason must be at least ${MIN_REASON_LENGTH.toString()} characters when provided`,
          [
            {
              field: 'reason',
              message: `Reason must be at least ${MIN_REASON_LENGTH.toString()} characters`,
            },
          ],
        );
      }
      return {
        previousStatus: 'PENDING',
        newStatus: 'REJECTED',
        eventType: 'REJECTED',
        normalizedReason: trimmedReason,
      };
    }

    if (targetStatus === 'CANCELLED') {
      if (actorType !== 'PATIENT' && actorType !== 'ADMIN') {
        throw new ForbiddenError(
          'Only the patient or an administrator can cancel a PENDING service request',
        );
      }
      if (
        actorType === 'ADMIN' &&
        (trimmedReason === null || trimmedReason.length < MIN_ACCEPTED_CANCEL_REASON_LENGTH)
      ) {
        throw new ValidationError(
          `Administrative cancellation reason must be at least ${MIN_ACCEPTED_CANCEL_REASON_LENGTH.toString()} characters`,
          [
            {
              field: 'reason',
              message: `Administrative cancellation reason is required (minimum ${MIN_ACCEPTED_CANCEL_REASON_LENGTH.toString()} characters)`,
            },
          ],
        );
      }
      if (trimmedReason !== null && trimmedReason.length < MIN_REASON_LENGTH) {
        throw new ValidationError(
          `Cancellation reason must be at least ${MIN_REASON_LENGTH.toString()} characters when provided`,
          [
            {
              field: 'reason',
              message: `Reason must be at least ${MIN_REASON_LENGTH.toString()} characters`,
            },
          ],
        );
      }
      return {
        previousStatus: 'PENDING',
        newStatus: 'CANCELLED',
        eventType: 'CANCELLED',
        normalizedReason: trimmedReason,
      };
    }

    throw new ConflictError(`Invalid state transition from ${currentStatus} to ${targetStatus}`);
  }

  // ---------------------------------------------------------------------------
  // Transitions from ACCEPTED
  // ---------------------------------------------------------------------------
  if (currentStatus === 'ACCEPTED') {
    if (targetStatus === 'CANCELLED') {
      if (actorType !== 'PATIENT' && actorType !== 'PROFESSIONAL' && actorType !== 'ADMIN') {
        throw new ForbiddenError(
          'Only the patient, the target professional, or an administrator can cancel an ACCEPTED service request',
        );
      }
      if (actorType === 'PROFESSIONAL' && input.professionalUserStatus === 'SUSPENDED') {
        throw new ForbiddenError('Suspended professionals cannot modify service requests');
      }
      if (trimmedReason === null || trimmedReason.length < MIN_ACCEPTED_CANCEL_REASON_LENGTH) {
        throw new ValidationError(
          `A cancellation reason of at least ${MIN_ACCEPTED_CANCEL_REASON_LENGTH.toString()} characters is mandatory when cancelling an ACCEPTED service request`,
          [
            {
              field: 'reason',
              message: `Cancellation reason is required (minimum ${MIN_ACCEPTED_CANCEL_REASON_LENGTH.toString()} characters) after request acceptance`,
            },
          ],
        );
      }
      return {
        previousStatus: 'ACCEPTED',
        newStatus: 'CANCELLED',
        eventType: 'CANCELLED',
        normalizedReason: trimmedReason,
      };
    }

    if (targetStatus === 'IN_PROGRESS') {
      if (actorType !== 'PROFESSIONAL') {
        throw new ForbiddenError(
          'Only the target professional can start an ACCEPTED service request',
        );
      }
      if (input.professionalUserStatus === 'SUSPENDED') {
        throw new ForbiddenError('Suspended professionals cannot start service requests');
      }
      return {
        previousStatus: 'ACCEPTED',
        newStatus: 'IN_PROGRESS',
        eventType: 'STARTED',
        normalizedReason: trimmedReason,
      };
    }

    throw new ConflictError(`Invalid state transition from ${currentStatus} to ${targetStatus}`);
  }

  // ---------------------------------------------------------------------------
  // Transitions from IN_PROGRESS
  // ---------------------------------------------------------------------------
  if (currentStatus === 'IN_PROGRESS') {
    if (targetStatus === 'COMPLETED') {
      if (actorType !== 'PROFESSIONAL') {
        throw new ForbiddenError(
          'Only the target professional can complete an IN_PROGRESS service request',
        );
      }
      if (input.professionalUserStatus === 'SUSPENDED') {
        throw new ForbiddenError('Suspended professionals cannot complete service requests');
      }
      return {
        previousStatus: 'IN_PROGRESS',
        newStatus: 'COMPLETED',
        eventType: 'COMPLETED',
        normalizedReason: trimmedReason,
      };
    }

    throw new ConflictError(`Invalid state transition from ${currentStatus} to ${targetStatus}`);
  }

  throw new ConflictError(`Invalid state transition from ${currentStatus} to ${targetStatus}`);
}

export function toServiceSnapshotView(entity: ServiceRequest): ServiceSnapshotView {
  return {
    serviceId: entity.serviceId,
    name: entity.serviceName,
    description: entity.serviceDescription,
    priceAmount: entity.servicePriceAmount,
    currency: entity.serviceCurrency,
    durationMinutes: entity.serviceDurationMinutes,
    categoryId: entity.categoryId,
    specialtyId: entity.specialtyId,
  };
}

export function toServiceRequestLocationView(entity: ServiceRequest): ServiceRequestLocationView {
  return {
    municipality: entity.municipality,
    zone: entity.zone,
    addressReference: entity.addressReference,
  };
}

export function toServiceRequestEventView(event: ServiceRequestEvent): ServiceRequestEventView {
  return {
    id: event.id,
    serviceRequestId: event.serviceRequestId,
    previousStatus: event.previousStatus,
    newStatus: event.newStatus,
    eventType: event.eventType,
    actorType: event.actorType,
    reason: event.reason,
    createdAt: event.createdAt,
  };
}

export function toServiceRequestAppointmentSummary(
  appointment: Appointment | null | undefined,
): ServiceRequestAppointmentSummaryView | null {
  if (!appointment) return null;
  return {
    id: appointment.id,
    status: appointment.status,
    startAt: appointment.startAt,
    endAt: appointment.endAt,
    timezone: appointment.timezone,
  };
}

/**
 * Maps a ServiceRequest entity to the sanitized DTO seen by the PATIENT owner.
 * Never exposes professional private documents, email, passwordHash, or internal flags.
 */
export function toPatientServiceRequestView(
  entity: ServiceRequestWithRelations,
): PatientServiceRequestView {
  const prof = entity.professionalProfile;
  const events = [...(entity.events ?? [])]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((e) => toServiceRequestEventView(e));

  return {
    id: entity.id,
    status: entity.status,
    version: entity.version,
    serviceSnapshot: toServiceSnapshotView(entity),
    location: toServiceRequestLocationView(entity),
    preferredDate: entity.preferredDate,
    patientNotes: entity.patientNotes,
    professional: {
      profileId: prof.id,
      userId: prof.userId,
      publicName: prof.user.name,
      publicPhone: prof.publicContactEnabled ? prof.user.phone : null,
      publicPhotoUrl: prof.publicPhotoUrl,
      municipality: prof.municipality,
      zone: prof.zone,
    },
    expiresAt: entity.expiresAt,
    acceptedAt: entity.acceptedAt,
    rejectedAt: entity.rejectedAt,
    cancelledAt: entity.cancelledAt,
    expiredAt: entity.expiredAt,
    startedAt: entity.startedAt,
    completedAt: entity.completedAt,
    rejectionReason: entity.rejectionReason,
    cancellationReason: entity.cancellationReason,
    cancelledByRole: entity.cancelledByRole,
    appointment: toServiceRequestAppointmentSummary(entity.appointment),
    events,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

/**
 * Maps a ServiceRequest entity to the sanitized DTO seen by the target PROFESSIONAL.
 * Protects patient privacy: never exposes patient email; only exposes patient phone
 * while the request is in ACCEPTED or IN_PROGRESS status.
 */
export function toProfessionalServiceRequestView(
  entity: ServiceRequestWithRelations,
): ProfessionalServiceRequestView {
  const pat = entity.patientProfile;
  const canSeePatientPhone = entity.status === 'ACCEPTED' || entity.status === 'IN_PROGRESS';
  const events = [...(entity.events ?? [])]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((e) => toServiceRequestEventView(e));

  return {
    id: entity.id,
    status: entity.status,
    version: entity.version,
    serviceSnapshot: toServiceSnapshotView(entity),
    location: toServiceRequestLocationView(entity),
    preferredDate: entity.preferredDate,
    patientNotes: entity.patientNotes,
    patient: {
      profileId: pat.id,
      publicName: pat.user.name,
      phone: canSeePatientPhone ? pat.user.phone : null,
    },
    expiresAt: entity.expiresAt,
    acceptedAt: entity.acceptedAt,
    rejectedAt: entity.rejectedAt,
    cancelledAt: entity.cancelledAt,
    expiredAt: entity.expiredAt,
    startedAt: entity.startedAt,
    completedAt: entity.completedAt,
    rejectionReason: entity.rejectionReason,
    cancellationReason: entity.cancellationReason,
    cancelledByRole: entity.cancelledByRole,
    appointment: toServiceRequestAppointmentSummary(entity.appointment),
    events,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

/**
 * Maps a ServiceRequest entity to the operational DTO seen by an ADMIN.
 */
export function toAdminServiceRequestView(
  entity: ServiceRequestWithRelations,
): AdminServiceRequestView {
  const pat = entity.patientProfile;
  const prof = entity.professionalProfile;
  const events = [...(entity.events ?? [])]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((e) => ({
      ...toServiceRequestEventView(e),
      actorUserId: e.actorUserId,
    }));

  return {
    id: entity.id,
    status: entity.status,
    version: entity.version,
    idempotencyKey: entity.idempotencyKey,
    serviceSnapshot: toServiceSnapshotView(entity),
    location: toServiceRequestLocationView(entity),
    preferredDate: entity.preferredDate,
    patientNotes: entity.patientNotes,
    patient: {
      profileId: pat.id,
      userId: pat.userId,
      name: pat.user.name,
    },
    professional: {
      profileId: prof.id,
      userId: prof.userId,
      publicName: prof.user.name,
      userStatus: prof.user.status,
      verificationStatus: prof.verificationStatus,
      isActive: (prof as { isActive?: boolean }).isActive ?? true,
      isAdminDeactivated: (prof as { isAdminDeactivated?: boolean }).isAdminDeactivated ?? false,
    },
    expiresAt: entity.expiresAt,
    acceptedAt: entity.acceptedAt,
    rejectedAt: entity.rejectedAt,
    cancelledAt: entity.cancelledAt,
    expiredAt: entity.expiredAt,
    startedAt: entity.startedAt,
    completedAt: entity.completedAt,
    rejectionReason: entity.rejectionReason,
    cancellationReason: entity.cancellationReason,
    cancelledByRole: entity.cancelledByRole,
    appointment: toServiceRequestAppointmentSummary(entity.appointment),
    events,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}
