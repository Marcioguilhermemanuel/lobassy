import type {
  Appointment,
  AppointmentStatus as PrismaAppointmentStatus,
  CalendarBlockType as PrismaCalendarBlockType,
  PatientProfile,
  ProfessionalAvailabilitySlot,
  ProfessionalCalendarBlock,
  ProfessionalCategory,
  ProfessionalProfile,
  ProfessionalService,
  ProfessionalSpecialty,
  ServiceRequest,
  User,
  UserRole,
} from '@prisma/client';
import { ConflictError, ValidationError } from '../../../shared/errors/index.js';
import {
  DAYS_OF_WEEK_ORDER,
  DEFAULT_TIMEZONE,
  isAvailabilitySlotValidAndActive,
  validateServiceDurationMinutes,
  type DayOfWeek,
} from '../../offerings/domain/offering.types.js';

export type AppointmentStatus = PrismaAppointmentStatus;
export const AppointmentStatus = {
  SCHEDULED: 'SCHEDULED' as const,
  IN_PROGRESS: 'IN_PROGRESS' as const,
  COMPLETED: 'COMPLETED' as const,
  CANCELLED: 'CANCELLED' as const,
};

export const ACTIVE_APPOINTMENT_STATUSES: readonly AppointmentStatus[] = [
  'SCHEDULED',
  'IN_PROGRESS',
] as const;

export type CalendarBlockType = PrismaCalendarBlockType;
export const CalendarBlockType = {
  MANUAL_BLOCK: 'MANUAL_BLOCK' as const,
  UNAVAILABLE: 'UNAVAILABLE' as const,
  VACATION: 'VACATION' as const,
  EXTERNAL_APPOINTMENT: 'EXTERNAL_APPOINTMENT' as const,
};

export const DEFAULT_APPOINTMENT_PAGE = 1;
export const DEFAULT_APPOINTMENT_LIMIT = 20;
export const MAX_APPOINTMENT_LIMIT = 50;
export const MIN_BLOCK_REASON_LENGTH = 3;
export const MAX_BLOCK_REASON_LENGTH = 500;
export const MAX_CALENDAR_QUERY_RANGE_DAYS = 180;
export const AVAILABLE_SLOTS_STEP_MINUTES = 15;
export const MAX_AVAILABLE_SLOTS_RANGE_DAYS = 14;

const ONE_DAY_MS = 86_400_000;
const AVAILABLE_SLOTS_STEP_MS = AVAILABLE_SLOTS_STEP_MINUTES * 60_000;
export const MAX_AVAILABLE_SLOTS_RANGE_MS = MAX_AVAILABLE_SLOTS_RANGE_DAYS * ONE_DAY_MS;

export type AppointmentWithRelations = Appointment & {
  serviceRequest: ServiceRequest & {
    service?: ProfessionalService;
  };
  patientProfile: PatientProfile & {
    user: User;
  };
  professionalProfile: ProfessionalProfile & {
    user: User;
    category?: ProfessionalCategory | null;
    specialty?: ProfessionalSpecialty | null;
  };
};

export interface AppointmentServiceSummaryView {
  serviceId: string;
  name: string;
  priceAmount: number;
  currency: string;
  durationMinutes: number;
}

export interface AppointmentLocationSummaryView {
  municipality: string;
  zone: string;
  addressReference: string | null;
}

export interface ProfessionalAppointmentView {
  id: string;
  serviceRequestId: string;
  status: AppointmentStatus;
  startAt: Date;
  endAt: Date;
  timezone: string;
  service: AppointmentServiceSummaryView;
  location: AppointmentLocationSummaryView;
  patient: {
    profileId: string;
    publicName: string;
    phone: string | null;
  };
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  cancelledByRole: UserRole | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PatientAppointmentView {
  id: string;
  serviceRequestId: string;
  status: AppointmentStatus;
  startAt: Date;
  endAt: Date;
  timezone: string;
  service: AppointmentServiceSummaryView;
  location: AppointmentLocationSummaryView;
  professional: {
    profileId: string;
    userId: string;
    publicName: string;
    publicPhone: string | null;
    publicPhotoUrl: string | null;
    municipality: string | null;
    zone: string | null;
  };
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  cancelledByRole: UserRole | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProfessionalCalendarBlockView {
  id: string;
  professionalProfileId: string;
  startAt: Date;
  endAt: Date;
  timezone: string;
  type: CalendarBlockType;
  reason: string | null;
  isActive: boolean;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AfricaLuandaDateTimeParts {
  timezone: typeof DEFAULT_TIMEZONE;
  dayOfWeek: DayOfWeek;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  minuteOfDay: number;
  offsetFromMidnightMs: number;
}

const luandaFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: DEFAULT_TIMEZONE,
  weekday: 'long',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * Extracts deterministic Africa/Luanda local calendar and time components from a UTC Date.
 * Never depends on the host OS / Node process local timezone.
 */
export function getAfricaLuandaDateTimeParts(date: Date): AfricaLuandaDateTimeParts {
  const parts = luandaFormatter.formatToParts(date);
  const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const weekdayRaw = getPart('weekday').toUpperCase();
  const dayOfWeek: DayOfWeek = DAYS_OF_WEEK_ORDER.find((d) => d === weekdayRaw) ?? 'MONDAY';

  const year = Number(getPart('year'));
  const month = Number(getPart('month'));
  const day = Number(getPart('day'));
  const hourRaw = Number(getPart('hour'));
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number(getPart('minute'));
  const second = Number(getPart('second'));
  const millisecond = date.getUTCMilliseconds();

  const minuteOfDay = hour * 60 + minute;
  const offsetFromMidnightMs = (hour * 3600 + minute * 60 + second) * 1000 + millisecond;

  return {
    timezone: DEFAULT_TIMEZONE,
    dayOfWeek,
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
    minuteOfDay,
    offsetFromMidnightMs,
  };
}

/**
 * Computes the concrete end timestamp of an appointment from startAt and the immutable
 * snapshot durationMinutes.
 */
export function computeAppointmentEndAt(startAt: Date, durationMinutes: number): Date {
  const validDuration = validateServiceDurationMinutes(durationMinutes);
  return new Date(startAt.getTime() + validDuration * 60_000);
}

/**
 * Checks whether two half-open intervals [startA, endA) and [startB, endB) overlap.
 * Adjacent intervals (endA === startB or endB === startA) do NOT overlap.
 */
export function doDateIntervalsOverlap(
  startA: Date,
  endA: Date,
  startB: Date,
  endB: Date,
): boolean {
  return startA.getTime() < endB.getTime() && startB.getTime() < endA.getTime();
}

/**
 * Validates that [startAt, endAt) falls strictly inside an active recurring
 * weekly availability slot of the professional in Africa/Luanda local time.
 *
 * Handles:
 * - UTC -> Africa/Luanda day-of-week shift (e.g., 23:30 UTC Sunday is 00:30 Luanda Monday).
 * - Multi-interval days (e.g., 08:00-12:00 and 14:00-18:00).
 * - Partial boundary overshoot (e.g., 11:30-12:30 when slot ends at 12:00).
 * - Midnight boundary (e.g., 23:00-00:00 fits 20:00-24:00, whereas 23:30-00:30 crosses midnight).
 */
export function validateIntervalAgainstWeeklyAvailability(params: {
  startAt: Date;
  endAt: Date;
  slots: readonly ProfessionalAvailabilitySlot[];
}): { coveredBySlotId: string; dayOfWeek: DayOfWeek } {
  const { startAt, endAt, slots } = params;

  const durationMs = endAt.getTime() - startAt.getTime();
  if (durationMs <= 0) {
    throw new ValidationError('Appointment interval startAt must be earlier than endAt', [
      { field: 'preferredDate', message: 'Start time must be strictly earlier than end time' },
    ]);
  }

  const localStart = getAfricaLuandaDateTimeParts(startAt);
  const endOffsetInStartDayMs = localStart.offsetFromMidnightMs + durationMs;

  if (endOffsetInStartDayMs > ONE_DAY_MS) {
    throw new ConflictError(
      'Requested interval crosses midnight outside a single-day availability window in Africa/Luanda',
      [
        {
          field: 'preferredDate',
          message: 'Appointment cannot cross midnight past 24:00 Africa/Luanda',
        },
      ],
      'OUTSIDE_AVAILABILITY_SCHEDULE',
    );
  }

  const activeDaySlots = slots.filter(
    (s) => s.isActive && s.dayOfWeek === localStart.dayOfWeek && s.timezone === DEFAULT_TIMEZONE,
  );

  const matchingSlot = activeDaySlots.find((s) => {
    const slotStartMs = s.startMinuteOfDay * 60_000;
    const slotEndMs = s.endMinuteOfDay * 60_000;
    return localStart.offsetFromMidnightMs >= slotStartMs && endOffsetInStartDayMs <= slotEndMs;
  });

  if (!matchingSlot) {
    throw new ConflictError(
      `Requested interval is outside the professional's active weekly availability on ${localStart.dayOfWeek} (${DEFAULT_TIMEZONE})`,
      [
        {
          field: 'preferredDate',
          message: `Requested attendance time is outside active weekly availability on ${localStart.dayOfWeek}`,
        },
      ],
      'OUTSIDE_AVAILABILITY_SCHEDULE',
    );
  }

  return {
    coveredBySlotId: matchingSlot.id,
    dayOfWeek: localStart.dayOfWeek,
  };
}

/**
 * Validates that a calendar block interval [startAt, endAt) is strictly positive and in Africa/Luanda reference.
 */
export function validateCalendarBlockInterval(params: {
  startAt: Date;
  endAt: Date;
  timezone?: string | undefined;
}): { startAt: Date; endAt: Date; timezone: typeof DEFAULT_TIMEZONE } {
  const tz = params.timezone ?? DEFAULT_TIMEZONE;
  if (tz !== DEFAULT_TIMEZONE) {
    throw new ValidationError(
      `Unsupported timezone "${tz}". Only "${DEFAULT_TIMEZONE}" is supported`,
      [{ field: 'timezone', message: `Timezone must be "${DEFAULT_TIMEZONE}"` }],
    );
  }

  if (params.startAt.getTime() >= params.endAt.getTime()) {
    throw new ValidationError('Calendar block startAt must be strictly earlier than endAt', [
      { field: 'startAt', message: 'startAt must be strictly earlier than endAt' },
    ]);
  }

  return {
    startAt: params.startAt,
    endAt: params.endAt,
    timezone: DEFAULT_TIMEZONE,
  };
}

export function isAppointmentActive(status: AppointmentStatus): boolean {
  return status === 'SCHEDULED' || status === 'IN_PROGRESS';
}

export function toProfessionalAppointmentView(
  entity: AppointmentWithRelations,
): ProfessionalAppointmentView {
  const sr = entity.serviceRequest;
  const pat = entity.patientProfile;
  const canSeePatientPhone = entity.status === 'SCHEDULED' || entity.status === 'IN_PROGRESS';

  return {
    id: entity.id,
    serviceRequestId: entity.serviceRequestId,
    status: entity.status,
    startAt: entity.startAt,
    endAt: entity.endAt,
    timezone: entity.timezone,
    service: {
      serviceId: sr.serviceId,
      name: sr.serviceName,
      priceAmount: sr.servicePriceAmount,
      currency: sr.serviceCurrency,
      durationMinutes: sr.serviceDurationMinutes,
    },
    location: {
      municipality: sr.municipality,
      zone: sr.zone,
      addressReference: sr.addressReference,
    },
    patient: {
      profileId: pat.id,
      publicName: pat.user.name,
      phone: canSeePatientPhone ? pat.user.phone : null,
    },
    startedAt: entity.startedAt,
    completedAt: entity.completedAt,
    cancelledAt: entity.cancelledAt,
    cancellationReason: entity.cancellationReason,
    cancelledByRole: entity.cancelledByRole,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toPatientAppointmentView(entity: AppointmentWithRelations): PatientAppointmentView {
  const sr = entity.serviceRequest;
  const prof = entity.professionalProfile;

  return {
    id: entity.id,
    serviceRequestId: entity.serviceRequestId,
    status: entity.status,
    startAt: entity.startAt,
    endAt: entity.endAt,
    timezone: entity.timezone,
    service: {
      serviceId: sr.serviceId,
      name: sr.serviceName,
      priceAmount: sr.servicePriceAmount,
      currency: sr.serviceCurrency,
      durationMinutes: sr.serviceDurationMinutes,
    },
    location: {
      municipality: sr.municipality,
      zone: sr.zone,
      addressReference: sr.addressReference,
    },
    professional: {
      profileId: prof.id,
      userId: prof.userId,
      publicName: prof.user.name,
      publicPhone: prof.publicContactEnabled ? prof.user.phone : null,
      publicPhotoUrl: prof.publicPhotoUrl,
      municipality: prof.municipality,
      zone: prof.zone,
    },
    startedAt: entity.startedAt,
    completedAt: entity.completedAt,
    cancelledAt: entity.cancelledAt,
    cancellationReason: entity.cancellationReason,
    cancelledByRole: entity.cancelledByRole,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toProfessionalCalendarBlockView(
  entity: ProfessionalCalendarBlock,
): ProfessionalCalendarBlockView {
  return {
    id: entity.id,
    professionalProfileId: entity.professionalProfileId,
    startAt: entity.startAt,
    endAt: entity.endAt,
    timezone: entity.timezone,
    type: entity.type,
    reason: entity.reason,
    isActive: entity.isActive,
    cancelledAt: entity.cancelledAt,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

// =============================================================================
// Available Slots Domain Engine (Pure & Deterministic in Africa/Luanda)
// =============================================================================

export interface TimeInterval {
  startAt: Date;
  endAt: Date;
}

export interface AvailableSlotView {
  startAt: Date;
  endAt: Date;
  localDate: string;
  localStartTime: string;
  localEndTime: string;
}

export interface AvailableSlotsResultView {
  professionalProfileId: string;
  service: {
    id: string;
    name: string;
    durationMinutes: number;
  };
  timezone: typeof DEFAULT_TIMEZONE;
  range: {
    from: Date;
    to: Date;
  };
  stepMinutes: typeof AVAILABLE_SLOTS_STEP_MINUTES;
  slots: AvailableSlotView[];
}

export interface ComputeAvailableSlotsInput {
  from: Date;
  to: Date;
  now: Date;
  durationMinutes: number;
  availabilitySlots: readonly ProfessionalAvailabilitySlot[];
  appointments: readonly TimeInterval[];
  calendarBlocks: readonly TimeInterval[];
}

interface NumericInterval {
  startMs: number;
  endMs: number;
}

function formatMinutesOfDayHHMM(minuteOfDay: number): string {
  const hours = Math.floor(minuteOfDay / 60);
  const minutes = minuteOfDay % 60;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
}

/**
 * Resolves the exact UTC Date corresponding to local 00:00:00.000 in Africa/Luanda
 * for the given civil calendar date (year, month 1-12, day 1-31).
 * Independent of the host OS / Node process local timezone.
 */
export function getAfricaLuandaMidnightUtc(
  year: number,
  month: number,
  day: number,
): {
  midnightUtc: Date;
  localDate: string;
  dayOfWeek: DayOfWeek;
} {
  // Africa/Luanda is UTC+01:00; anchor estimate and verify via Intl formatter
  let candidateMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - 3_600_000;
  const parts = getAfricaLuandaDateTimeParts(new Date(candidateMs));

  if (
    parts.year !== year ||
    parts.month !== month ||
    parts.day !== day ||
    parts.offsetFromMidnightMs !== 0
  ) {
    const targetUtcEquiv = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const actualUtcEquiv = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      parts.millisecond,
    );
    candidateMs += targetUtcEquiv - actualUtcEquiv;
  }

  const midnightUtc = new Date(candidateMs);
  const verified = getAfricaLuandaDateTimeParts(midnightUtc);
  const localDate = `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;

  return {
    midnightUtc,
    localDate,
    dayOfWeek: verified.dayOfWeek,
  };
}

function mergeBusyIntervals(intervals: readonly TimeInterval[]): NumericInterval[] {
  const numeric = intervals
    .map((i) => ({ startMs: i.startAt.getTime(), endMs: i.endAt.getTime() }))
    .filter((i) => i.endMs > i.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const merged: NumericInterval[] = [];
  for (const current of numeric) {
    const last = merged[merged.length - 1];
    if (!last || current.startMs > last.endMs) {
      merged.push({ ...current });
    } else if (current.endMs > last.endMs) {
      last.endMs = current.endMs;
    }
  }
  return merged;
}

function subtractBusyIntervals(
  winStartMs: number,
  winEndMs: number,
  mergedBusy: readonly NumericInterval[],
): NumericInterval[] {
  const free: NumericInterval[] = [];
  let cursor = winStartMs;

  for (const busy of mergedBusy) {
    if (busy.endMs <= cursor) {
      continue;
    }
    if (busy.startMs >= winEndMs) {
      break;
    }
    if (busy.startMs > cursor) {
      free.push({
        startMs: cursor,
        endMs: Math.min(busy.startMs, winEndMs),
      });
    }
    cursor = Math.max(cursor, busy.endMs);
    if (cursor >= winEndMs) {
      break;
    }
  }

  if (cursor < winEndMs) {
    free.push({ startMs: cursor, endMs: winEndMs });
  }

  return free;
}

/**
 * Pure deterministic calculator for available service start slots in Africa/Luanda.
 * - Fixed 15-minute grid anchored at 00:00 local time in Africa/Luanda.
 * - Half-open query interval [from, to) for candidateStart (from inclusive, to exclusive).
 * - Strictly enforces candidateStart > now, no buffer, no midnight crossing.
 * - Processes each ProfessionalAvailabilitySlot independently (never merges contiguous slots).
 */
export function computeAvailableSlots(input: ComputeAvailableSlotsInput): AvailableSlotView[] {
  const fromMs = input.from.getTime();
  const toMs = input.to.getTime();
  const nowMs = input.now.getTime();

  if (fromMs >= toMs) {
    throw new ValidationError('from must be strictly earlier than to', [
      { field: 'from', message: 'from must be strictly earlier than to' },
    ]);
  }

  if (toMs - fromMs > MAX_AVAILABLE_SLOTS_RANGE_MS) {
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

  const durationMinutes = validateServiceDurationMinutes(input.durationMinutes);
  const durationMs = durationMinutes * 60_000;

  const activeWeeklySlots = input.availabilitySlots
    .filter((slot) => isAvailabilitySlotValidAndActive(slot))
    .sort((a, b) => a.startMinuteOfDay - b.startMinuteOfDay);

  if (activeWeeklySlots.length === 0) {
    return [];
  }

  const effectiveFromMs = Math.max(fromMs, nowMs);
  if (effectiveFromMs >= toMs) {
    return [];
  }

  const mergedBusy = mergeBusyIntervals([...input.appointments, ...input.calendarBlocks]);
  const slotsByDay = new Map<DayOfWeek, ProfessionalAvailabilitySlot[]>();
  for (const slot of activeWeeklySlots) {
    const existing = slotsByDay.get(slot.dayOfWeek);
    if (existing) {
      existing.push(slot);
    } else {
      slotsByDay.set(slot.dayOfWeek, [slot]);
    }
  }

  const startLocal = getAfricaLuandaDateTimeParts(new Date(effectiveFromMs));
  const endLocal = getAfricaLuandaDateTimeParts(new Date(toMs - 1));

  let dayCursorUtcMs = Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day);
  const endDayUtcMs = Date.UTC(endLocal.year, endLocal.month - 1, endLocal.day);

  const generated: AvailableSlotView[] = [];
  const seenStarts = new Set<number>();

  while (dayCursorUtcMs <= endDayUtcMs) {
    const dayRef = new Date(dayCursorUtcMs);
    const year = dayRef.getUTCFullYear();
    const month = dayRef.getUTCMonth() + 1;
    const day = dayRef.getUTCDate();

    const { midnightUtc, localDate, dayOfWeek } = getAfricaLuandaMidnightUtc(year, month, day);
    const dayMidnightMs = midnightUtc.getTime();
    const daySlots = slotsByDay.get(dayOfWeek) ?? [];

    // Process each weekly availability slot individually; never merge contiguous slots
    for (const weeklySlot of daySlots) {
      const slotStartMs = dayMidnightMs + weeklySlot.startMinuteOfDay * 60_000;
      const slotEndMs = dayMidnightMs + weeklySlot.endMinuteOfDay * 60_000;

      const winStart = Math.max(slotStartMs, effectiveFromMs);
      const winEnd = slotEndMs;

      if (winEnd - winStart < durationMs || winStart >= toMs) {
        continue;
      }

      const freeWindows = subtractBusyIntervals(winStart, winEnd, mergedBusy);

      for (const freeWindow of freeWindows) {
        if (freeWindow.endMs - freeWindow.startMs < durationMs || freeWindow.startMs >= toMs) {
          continue;
        }

        const offsetFromMidnight = freeWindow.startMs - dayMidnightMs;
        const firstGridOffset =
          Math.ceil(offsetFromMidnight / AVAILABLE_SLOTS_STEP_MS) * AVAILABLE_SLOTS_STEP_MS;
        let candidateStart = dayMidnightMs + firstGridOffset;

        // Strict inequality: candidateStart > now
        if (candidateStart <= nowMs) {
          candidateStart += AVAILABLE_SLOTS_STEP_MS;
        }

        while (candidateStart < toMs && candidateStart + durationMs <= freeWindow.endMs) {
          if (!seenStarts.has(candidateStart)) {
            seenStarts.add(candidateStart);
            const startMinOfDay = Math.round((candidateStart - dayMidnightMs) / 60_000);
            const endMinOfDay = startMinOfDay + durationMinutes;

            generated.push({
              startAt: new Date(candidateStart),
              endAt: new Date(candidateStart + durationMs),
              localDate,
              localStartTime: formatMinutesOfDayHHMM(startMinOfDay),
              localEndTime: formatMinutesOfDayHHMM(endMinOfDay),
            });
          }

          candidateStart += AVAILABLE_SLOTS_STEP_MS;
        }
      }
    }

    dayCursorUtcMs += ONE_DAY_MS;
  }

  generated.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  return generated;
}
