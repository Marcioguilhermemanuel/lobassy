import {
  Prisma,
  type Notification,
  type NotificationCategory as PrismaNotificationCategory,
  type NotificationChannel as PrismaNotificationChannel,
  type NotificationPreference,
  type OutboxAggregateType as PrismaOutboxAggregateType,
  type OutboxEvent,
  type OutboxEventStatus as PrismaOutboxEventStatus,
  type OutboxEventType as PrismaOutboxEventType,
  type UserStatus,
} from '@prisma/client';
import { z } from 'zod';
import { ForbiddenError } from '../../../shared/errors/index.js';

export type OutboxEventStatus = PrismaOutboxEventStatus;
export const OutboxEventStatus = {
  PENDING: 'PENDING' as const,
  PROCESSING: 'PROCESSING' as const,
  PROCESSED: 'PROCESSED' as const,
  DEAD: 'DEAD' as const,
};

export type OutboxAggregateType = PrismaOutboxAggregateType;
export const OutboxAggregateType = {
  SERVICE_REQUEST: 'SERVICE_REQUEST' as const,
  APPOINTMENT: 'APPOINTMENT' as const,
  VERIFICATION_SUBMISSION: 'VERIFICATION_SUBMISSION' as const,
  PROFESSIONAL_PROFILE: 'PROFESSIONAL_PROFILE' as const,
};

export type OutboxEventType = PrismaOutboxEventType;
export const OutboxEventType = {
  SERVICE_REQUEST_CREATED: 'SERVICE_REQUEST_CREATED' as const,
  SERVICE_REQUEST_ACCEPTED: 'SERVICE_REQUEST_ACCEPTED' as const,
  SERVICE_REQUEST_REJECTED: 'SERVICE_REQUEST_REJECTED' as const,
  SERVICE_REQUEST_CANCELLED: 'SERVICE_REQUEST_CANCELLED' as const,
  SERVICE_REQUEST_EXPIRED: 'SERVICE_REQUEST_EXPIRED' as const,
  APPOINTMENT_STARTED: 'APPOINTMENT_STARTED' as const,
  APPOINTMENT_COMPLETED: 'APPOINTMENT_COMPLETED' as const,
  PROFESSIONAL_VERIFICATION_APPROVED: 'PROFESSIONAL_VERIFICATION_APPROVED' as const,
  PROFESSIONAL_VERIFICATION_REJECTED: 'PROFESSIONAL_VERIFICATION_REJECTED' as const,
  PROFESSIONAL_ACCOUNT_DEACTIVATED: 'PROFESSIONAL_ACCOUNT_DEACTIVATED' as const,
  PROFESSIONAL_ACCOUNT_REACTIVATED: 'PROFESSIONAL_ACCOUNT_REACTIVATED' as const,
  PROFESSIONAL_ACCOUNT_SUSPENDED: 'PROFESSIONAL_ACCOUNT_SUSPENDED' as const,
  PROFESSIONAL_ACCOUNT_UNSUSPENDED: 'PROFESSIONAL_ACCOUNT_UNSUSPENDED' as const,
};

export type NotificationChannel = PrismaNotificationChannel;
export const NotificationChannel = {
  IN_APP: 'IN_APP' as const,
};

export type NotificationCategory = PrismaNotificationCategory;
export const NotificationCategory = {
  BOOKING_CRITICAL: 'BOOKING_CRITICAL' as const,
  ATTENDANCE_PROGRESS: 'ATTENDANCE_PROGRESS' as const,
  EXPIRATION_NOTICES: 'EXPIRATION_NOTICES' as const,
  VERIFICATION_DECISIONS: 'VERIFICATION_DECISIONS' as const,
  ACCOUNT_MODERATION: 'ACCOUNT_MODERATION' as const,
};

export const CURRENT_OUTBOX_SCHEMA_VERSION = 1 as const;
export const DEFAULT_OUTBOX_BATCH_SIZE = 10;
export const DEFAULT_OUTBOX_LEASE_MS = 60_000;
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 30_000;
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 900_000;

export const DEFAULT_NOTIFICATION_PAGE = 1;
export const DEFAULT_NOTIFICATION_LIMIT = 20;
export const MAX_NOTIFICATION_LIMIT = 50;

// ===========================================================================
// Notification Categories & Preference Policy
// ===========================================================================

export interface NotificationCategoryPolicy {
  category: NotificationCategory;
  essential: boolean;
  defaultEnabled: boolean;
  description: string;
}

export const NOTIFICATION_CATEGORY_POLICIES: Record<
  NotificationCategory,
  NotificationCategoryPolicy
> = {
  BOOKING_CRITICAL: {
    category: 'BOOKING_CRITICAL',
    essential: true,
    defaultEnabled: true,
    description:
      'Essential updates on service requests, acceptances, rejections, cancellations, and patient request expirations.',
  },
  VERIFICATION_DECISIONS: {
    category: 'VERIFICATION_DECISIONS',
    essential: true,
    defaultEnabled: true,
    description: 'Essential administrative decisions on professional verification submissions.',
  },
  ACCOUNT_MODERATION: {
    category: 'ACCOUNT_MODERATION',
    essential: true,
    defaultEnabled: true,
    description: 'Essential account suspension, deactivation, or reactivation notices.',
  },
  ATTENDANCE_PROGRESS: {
    category: 'ATTENDANCE_PROGRESS',
    essential: false,
    defaultEnabled: true,
    description: 'Informative updates when an attendance starts or is completed.',
  },
  EXPIRATION_NOTICES: {
    category: 'EXPIRATION_NOTICES',
    essential: false,
    defaultEnabled: true,
    description: 'Informative notices to professionals when an unanswered service request expires.',
  },
};

export const ALL_NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = [
  'BOOKING_CRITICAL',
  'ATTENDANCE_PROGRESS',
  'EXPIRATION_NOTICES',
  'VERIFICATION_DECISIONS',
  'ACCOUNT_MODERATION',
] as const;

export function isEssentialNotificationCategory(category: NotificationCategory): boolean {
  return NOTIFICATION_CATEGORY_POLICIES[category].essential;
}

export function assertPreferenceUpdateAllowed(
  category: NotificationCategory,
  enabled: boolean,
): void {
  if (!enabled && isEssentialNotificationCategory(category)) {
    throw new ForbiddenError(`Essential notification category "${category}" cannot be disabled`);
  }
}

export function isNotificationEnabledForPreference(
  category: NotificationCategory,
  storedPreference?: { enabled: boolean } | null,
): boolean {
  if (isEssentialNotificationCategory(category)) {
    return true;
  }
  if (storedPreference !== undefined && storedPreference !== null) {
    return storedPreference.enabled;
  }
  return NOTIFICATION_CATEGORY_POLICIES[category].defaultEnabled;
}

// ===========================================================================
// Recipient Delivery Eligibility Policy (Including Account Moderation)
// ===========================================================================

export type RecipientEligibilityResult =
  { deliver: true } | { deliver: false; skipReason: 'RECIPIENT_SUSPENDED_NON_MODERATION' };

/**
 * Moderation events (suspension, unsuspension, deactivation, reactivation) MUST be
 * persisted as internal notifications even when the recipient account is currently SUSPENDED
 * or administratively deactivated. Non-moderation operational events are skipped if a user
 * account is SUSPENDED.
 */
export function evaluateRecipientDeliveryPolicy(params: {
  userStatus: UserStatus;
  category: NotificationCategory;
}): RecipientEligibilityResult {
  if (params.category === 'ACCOUNT_MODERATION') {
    return { deliver: true };
  }
  if (params.userStatus !== 'ACTIVE') {
    return { deliver: false, skipReason: 'RECIPIENT_SUSPENDED_NON_MODERATION' };
  }
  return { deliver: true };
}

// ===========================================================================
// Occurrence-Based Idempotency Key Builders
// ===========================================================================

export function buildServiceRequestOutboxKey(params: {
  serviceRequestId: string;
  serviceRequestEventId: string;
  version: number;
  recipientUserId: string;
  eventType: OutboxEventType;
  channel?: NotificationChannel;
}): string {
  const ch = params.channel ?? NotificationChannel.IN_APP;
  return `sr:${params.serviceRequestId}:v:${String(params.version)}:evt:${params.serviceRequestEventId}:rcp:${params.recipientUserId}:ch:${ch}:${params.eventType}`;
}

export function buildVerificationOutboxKey(params: {
  submissionId: string;
  decisionId: string;
  recipientUserId: string;
  eventType: OutboxEventType;
  channel?: NotificationChannel;
}): string {
  const ch = params.channel ?? NotificationChannel.IN_APP;
  return `ver:${params.submissionId}:dec:${params.decisionId}:rcp:${params.recipientUserId}:ch:${ch}:${params.eventType}`;
}

export function buildModerationOutboxKey(params: {
  professionalProfileId: string;
  occurrenceId: string;
  recipientUserId: string;
  eventType: OutboxEventType;
  channel?: NotificationChannel;
}): string {
  const ch = params.channel ?? NotificationChannel.IN_APP;
  return `mod:${params.professionalProfileId}:occ:${params.occurrenceId}:rcp:${params.recipientUserId}:ch:${ch}:${params.eventType}`;
}

// ===========================================================================
// Error Classification & Exponential Backoff Policy
// ===========================================================================

export class PermanentOutboxError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PermanentOutboxError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class TransientOutboxError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TransientOutboxError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type OutboxErrorClassification =
  | { kind: 'PERMANENT'; code: string; sanitizedMessage: string }
  | { kind: 'TRANSIENT'; code: string; sanitizedMessage: string }
  | { kind: 'UNKNOWN_RETRYABLE'; code: string; sanitizedMessage: string };

const TRANSIENT_PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2034']);
const PERMANENT_PRISMA_CODES = new Set(['P2003', 'P2004', 'P2005', 'P2006', 'P2007', 'P2011']);
const PERMANENT_PG_STATES = new Set(['22P02', '23502', '23503', '23514']);
const TRANSIENT_PG_STATES = new Set(['40001', '40P01', '57P01', '08001', '08006']);

export function sanitizeOutboxErrorMessage(raw: string): string {
  // Remove potential email addresses, bearer tokens, or excessive multiline traces
  const collapsed = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .trim();

  if (collapsed.length <= 500) {
    return collapsed || 'Unknown processing failure';
  }
  return `${collapsed.slice(0, 497)}...`;
}

export function classifyOutboxProcessingError(err: unknown): OutboxErrorClassification {
  if (err instanceof PermanentOutboxError) {
    return {
      kind: 'PERMANENT',
      code: err.code,
      sanitizedMessage: sanitizeOutboxErrorMessage(err.message),
    };
  }

  if (err instanceof TransientOutboxError) {
    return {
      kind: 'TRANSIENT',
      code: err.code,
      sanitizedMessage: sanitizeOutboxErrorMessage(err.message),
    };
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (TRANSIENT_PRISMA_CODES.has(err.code)) {
      return {
        kind: 'TRANSIENT',
        code: `PRISMA_${err.code}`,
        sanitizedMessage: sanitizeOutboxErrorMessage(`Transient database error (${err.code})`),
      };
    }
    if (PERMANENT_PRISMA_CODES.has(err.code)) {
      return {
        kind: 'PERMANENT',
        code: `PRISMA_${err.code}`,
        sanitizedMessage: sanitizeOutboxErrorMessage(`Permanent database constraint (${err.code})`),
      };
    }
  }

  if (err instanceof Error) {
    const msg = err.message;
    for (const pgState of TRANSIENT_PG_STATES) {
      if (msg.includes(pgState)) {
        return {
          kind: 'TRANSIENT',
          code: `PG_${pgState}`,
          sanitizedMessage: sanitizeOutboxErrorMessage(`Transient PostgreSQL error (${pgState})`),
        };
      }
    }
    for (const pgState of PERMANENT_PG_STATES) {
      if (msg.includes(pgState)) {
        return {
          kind: 'PERMANENT',
          code: `PG_${pgState}`,
          sanitizedMessage: sanitizeOutboxErrorMessage(
            `Permanent PostgreSQL constraint (${pgState})`,
          ),
        };
      }
    }
    if (
      msg.includes('could not serialize access') ||
      msg.includes("Can't reach database server") ||
      msg.includes('ECONNRESET') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('Connection terminated')
    ) {
      return {
        kind: 'TRANSIENT',
        code: 'TRANSIENT_DB_CONNECTION',
        sanitizedMessage: sanitizeOutboxErrorMessage(msg),
      };
    }

    return {
      kind: 'UNKNOWN_RETRYABLE',
      code: 'UNKNOWN_PROCESSING_ERROR',
      sanitizedMessage: sanitizeOutboxErrorMessage(msg),
    };
  }

  return {
    kind: 'UNKNOWN_RETRYABLE',
    code: 'UNKNOWN_PROCESSING_ERROR',
    sanitizedMessage: 'Non-Error exception during outbox processing',
  };
}

export function computeOutboxRetryDelayMs(
  attempt: number,
  options?: {
    baseDelayMs?: number | undefined;
    maxDelayMs?: number | undefined;
    jitterRatio?: number | undefined;
    randomFn?: (() => number) | undefined;
  },
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_OUTBOX_MAX_BACKOFF_MS;
  const jitterRatio = options?.jitterRatio ?? 0.2;
  const randomFn = options?.randomFn ?? Math.random;

  const exponential = Math.min(baseDelayMs * Math.pow(2, safeAttempt - 1), maxDelayMs);
  const jitter = Math.floor(exponential * jitterRatio * Math.min(1, Math.max(0, randomFn())));
  return Math.min(exponential + jitter, maxDelayMs);
}

// ===========================================================================
// Versioned Outbox Payload Schemas & Notification Builder Registry
// ===========================================================================

const UuidString = z.string().uuid();
const ShortLabel = z.string().trim().min(1).max(160);
const IsoDateString = z.string().datetime({ offset: true });

const ServiceRequestCreatedV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    serviceName: ShortLabel,
    municipality: ShortLabel,
    zone: ShortLabel,
    preferredDate: IsoDateString.nullable().optional(),
  })
  .strict();

const ServiceRequestAcceptedV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    appointmentId: UuidString,
    serviceName: ShortLabel,
    startAt: IsoDateString,
    endAt: IsoDateString,
    timezone: z.literal('Africa/Luanda'),
  })
  .strict();

const ServiceRequestRejectedV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    serviceName: ShortLabel,
  })
  .strict();

const ServiceRequestCancelledV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    serviceName: ShortLabel,
    cancelledByRole: z.enum(['PATIENT', 'PROFESSIONAL', 'ADMIN']),
    hadAppointment: z.boolean(),
  })
  .strict();

const ServiceRequestExpiredV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    serviceName: ShortLabel,
    recipientRole: z.enum(['PATIENT', 'PROFESSIONAL']),
  })
  .strict();

const AppointmentLifecycleV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceRequestId: UuidString,
    serviceRequestEventId: UuidString,
    appointmentId: UuidString.nullable(),
    serviceName: ShortLabel,
  })
  .strict();

const VerificationDecisionV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    submissionId: UuidString,
    decisionId: UuidString,
    attemptNumber: z.number().int().min(1),
    rejectionReason: z.string().max(80).nullable().optional(),
  })
  .strict();

const AccountModerationV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    professionalProfileId: UuidString,
    occurrenceId: UuidString,
    action: z.enum(['DEACTIVATED', 'REACTIVATED', 'SUSPENDED', 'UNSUSPENDED']),
  })
  .strict();

export interface BuiltNotificationContent {
  title: string;
  body: string;
  data: Record<string, unknown>;
}

const VALID_LUA_TIME_FORMATTER = new Intl.DateTimeFormat('pt-AO', {
  timeZone: 'Africa/Luanda',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatLuandaTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${VALID_LUA_TIME_FORMATTER.format(date)} (WAT)`;
}

type VersionedBuilder = (payload: unknown) => BuiltNotificationContent;

const OUTBOX_BUILDER_REGISTRY: Record<string, Record<number, VersionedBuilder>> = {
  SERVICE_REQUEST_CREATED: {
    1: (raw) => {
      const parsed = ServiceRequestCreatedV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid SERVICE_REQUEST_CREATED v1 payload',
        );
      }
      const p = parsed.data;
      const dateHint = p.preferredDate ? ` para ${formatLuandaTimestamp(p.preferredDate)}` : '';
      return {
        title: 'Novo pedido de atendimento',
        body: `Recebeu um pedido para "${p.serviceName}" em ${p.municipality}, ${p.zone}${dateHint}.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          serviceName: p.serviceName,
          municipality: p.municipality,
          zone: p.zone,
          preferredDate: p.preferredDate ?? null,
        },
      };
    },
  },
  SERVICE_REQUEST_ACCEPTED: {
    1: (raw) => {
      const parsed = ServiceRequestAcceptedV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid SERVICE_REQUEST_ACCEPTED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Pedido aceite e atendimento agendado',
        body: `O pedido para "${p.serviceName}" foi aceite e agendado para ${formatLuandaTimestamp(p.startAt)}.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          appointmentId: p.appointmentId,
          serviceName: p.serviceName,
          startAt: p.startAt,
          endAt: p.endAt,
          timezone: p.timezone,
        },
      };
    },
  },
  SERVICE_REQUEST_REJECTED: {
    1: (raw) => {
      const parsed = ServiceRequestRejectedV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid SERVICE_REQUEST_REJECTED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Pedido de atendimento recusado',
        body: `O pedido para "${p.serviceName}" não foi aceite pelo profissional.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          serviceName: p.serviceName,
        },
      };
    },
  },
  SERVICE_REQUEST_CANCELLED: {
    1: (raw) => {
      const parsed = ServiceRequestCancelledV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid SERVICE_REQUEST_CANCELLED v1 payload',
        );
      }
      const p = parsed.data;
      const actorLabel =
        p.cancelledByRole === 'ADMIN'
          ? 'pela administração'
          : p.cancelledByRole === 'PROFESSIONAL'
            ? 'pelo profissional'
            : 'pelo paciente';
      const subjectLabel = p.hadAppointment ? 'O agendamento' : 'O pedido';
      return {
        title: p.hadAppointment ? 'Agendamento cancelado' : 'Pedido de atendimento cancelado',
        body: `${subjectLabel} referente a "${p.serviceName}" foi cancelado ${actorLabel}.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          serviceName: p.serviceName,
          cancelledByRole: p.cancelledByRole,
          hadAppointment: p.hadAppointment,
        },
      };
    },
  },
  SERVICE_REQUEST_EXPIRED: {
    1: (raw) => {
      const parsed = ServiceRequestExpiredV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid SERVICE_REQUEST_EXPIRED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Pedido de atendimento expirado',
        body:
          p.recipientRole === 'PATIENT'
            ? `O pedido para "${p.serviceName}" expirou sem resposta dentro do prazo.`
            : `Um pedido pendente para "${p.serviceName}" expirou por falta de resposta dentro do prazo.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          serviceName: p.serviceName,
          recipientRole: p.recipientRole,
        },
      };
    },
  },
  APPOINTMENT_STARTED: {
    1: (raw) => {
      const parsed = AppointmentLifecycleV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid APPOINTMENT_STARTED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Atendimento iniciado',
        body: `O seu atendimento para "${p.serviceName}" foi marcado como iniciado.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          appointmentId: p.appointmentId,
          serviceName: p.serviceName,
        },
      };
    },
  },
  APPOINTMENT_COMPLETED: {
    1: (raw) => {
      const parsed = AppointmentLifecycleV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid APPOINTMENT_COMPLETED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Atendimento concluído',
        body: `O seu atendimento para "${p.serviceName}" foi concluído.`,
        data: {
          schemaVersion: 1,
          serviceRequestId: p.serviceRequestId,
          appointmentId: p.appointmentId,
          serviceName: p.serviceName,
        },
      };
    },
  },
  PROFESSIONAL_VERIFICATION_APPROVED: {
    1: (raw) => {
      const parsed = VerificationDecisionV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_VERIFICATION_APPROVED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Verificação profissional aprovada',
        body: 'A sua documentação profissional foi aprovada. O seu perfil encontra-se elegível para descoberta.',
        data: {
          schemaVersion: 1,
          submissionId: p.submissionId,
          decisionId: p.decisionId,
          attemptNumber: p.attemptNumber,
        },
      };
    },
  },
  PROFESSIONAL_VERIFICATION_REJECTED: {
    1: (raw) => {
      const parsed = VerificationDecisionV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_VERIFICATION_REJECTED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Verificação profissional rejeitada',
        body: 'A sua submissão documental foi rejeitada. Consulte o detalhe da verificação para submeter novos documentos.',
        data: {
          schemaVersion: 1,
          submissionId: p.submissionId,
          decisionId: p.decisionId,
          attemptNumber: p.attemptNumber,
          rejectionReason: p.rejectionReason ?? null,
        },
      };
    },
  },
  PROFESSIONAL_ACCOUNT_DEACTIVATED: {
    1: (raw) => {
      const parsed = AccountModerationV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_ACCOUNT_DEACTIVATED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Perfil profissional desativado',
        body: 'O seu perfil profissional foi desativado administrativamente e deixou de aceitar novos pedidos.',
        data: {
          schemaVersion: 1,
          professionalProfileId: p.professionalProfileId,
          action: p.action,
        },
      };
    },
  },
  PROFESSIONAL_ACCOUNT_REACTIVATED: {
    1: (raw) => {
      const parsed = AccountModerationV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_ACCOUNT_REACTIVATED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Perfil profissional reativado',
        body: 'A desativação administrativa do seu perfil profissional foi removida.',
        data: {
          schemaVersion: 1,
          professionalProfileId: p.professionalProfileId,
          action: p.action,
        },
      };
    },
  },
  PROFESSIONAL_ACCOUNT_SUSPENDED: {
    1: (raw) => {
      const parsed = AccountModerationV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_ACCOUNT_SUSPENDED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Conta profissional suspensa',
        body: 'A sua conta foi suspensa administrativamente. O acesso operacional encontra-se restringido.',
        data: {
          schemaVersion: 1,
          professionalProfileId: p.professionalProfileId,
          action: p.action,
        },
      };
    },
  },
  PROFESSIONAL_ACCOUNT_UNSUSPENDED: {
    1: (raw) => {
      const parsed = AccountModerationV1Schema.safeParse(raw);
      if (!parsed.success) {
        throw new PermanentOutboxError(
          'INVALID_OUTBOX_PAYLOAD',
          'Invalid PROFESSIONAL_ACCOUNT_UNSUSPENDED v1 payload',
        );
      }
      const p = parsed.data;
      return {
        title: 'Suspensão de conta levantada',
        body: 'A sua conta profissional foi reativada e encontra-se novamente ativa.',
        data: {
          schemaVersion: 1,
          professionalProfileId: p.professionalProfileId,
          action: p.action,
        },
      };
    },
  },
};

export function buildNotificationFromOutboxEvent(params: {
  eventType: string;
  schemaVersion: number;
  payload: unknown;
}): BuiltNotificationContent {
  const versionMap = OUTBOX_BUILDER_REGISTRY[params.eventType];
  if (!versionMap) {
    throw new PermanentOutboxError(
      'UNSUPPORTED_EVENT_TYPE',
      `Unsupported outbox event type: ${params.eventType}`,
    );
  }

  const builder = versionMap[params.schemaVersion];
  if (!builder) {
    throw new PermanentOutboxError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported schemaVersion ${String(params.schemaVersion)} for event type ${params.eventType}`,
    );
  }

  return builder(params.payload);
}

// ===========================================================================
// DTO Views (Strict Privacy & Minimized Output)
// ===========================================================================

export interface NotificationView {
  id: string;
  category: NotificationCategory;
  type: OutboxEventType;
  channel: NotificationChannel;
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  readAt: Date | null;
  isRead: boolean;
  createdAt: Date;
}

export interface NotificationPreferenceView {
  category: NotificationCategory;
  enabled: boolean;
  essential: boolean;
  defaultEnabled: boolean;
  description: string;
  updatedAt: Date | null;
}

export interface OutboxMetricsView {
  pendingCount: number;
  processingCount: number;
  processedCount: number;
  deadCount: number;
  oldestPendingAgeSeconds: number | null;
  averageAttemptsProcessed: number;
}

export function toNotificationView(entity: Notification): NotificationView {
  const safeData =
    entity.data !== null && typeof entity.data === 'object' && !Array.isArray(entity.data)
      ? (entity.data as Record<string, unknown>)
      : null;

  return {
    id: entity.id,
    category: entity.category,
    type: entity.type,
    channel: entity.channel,
    title: entity.title,
    body: entity.body,
    data: safeData,
    readAt: entity.readAt,
    isRead: entity.readAt !== null,
    createdAt: entity.createdAt,
  };
}

export function buildMergedPreferenceViews(
  stored: NotificationPreference[],
): NotificationPreferenceView[] {
  const byCategory = new Map(stored.map((item) => [item.category, item]));

  return ALL_NOTIFICATION_CATEGORIES.map((category) => {
    const policy = NOTIFICATION_CATEGORY_POLICIES[category];
    const row = byCategory.get(category);
    return {
      category,
      enabled: policy.essential ? true : (row?.enabled ?? policy.defaultEnabled),
      essential: policy.essential,
      defaultEnabled: policy.defaultEnabled,
      description: policy.description,
      updatedAt: policy.essential ? null : (row?.updatedAt ?? null),
    };
  });
}

export type OutboxEventRecord = OutboxEvent;
