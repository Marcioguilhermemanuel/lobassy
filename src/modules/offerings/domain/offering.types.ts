import type {
  DayOfWeek as PrismaDayOfWeek,
  ProfessionalAvailabilitySlot,
  ProfessionalService,
  ProfessionalServiceZone,
} from '@prisma/client';
import { ConflictError, ValidationError } from '../../../shared/errors/index.js';
import type {
  ProfessionalProfilePublicView,
  ProfessionalProfileWithRelations,
} from '../../profiles/domain/profile.types.js';

export type DayOfWeek = PrismaDayOfWeek;
export const DayOfWeek = {
  MONDAY: 'MONDAY' as const,
  TUESDAY: 'TUESDAY' as const,
  WEDNESDAY: 'WEDNESDAY' as const,
  THURSDAY: 'THURSDAY' as const,
  FRIDAY: 'FRIDAY' as const,
  SATURDAY: 'SATURDAY' as const,
  SUNDAY: 'SUNDAY' as const,
};

export const DAYS_OF_WEEK_ORDER: readonly DayOfWeek[] = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
] as const;

export const DEFAULT_CURRENCY = 'AOA' as const;
export const DEFAULT_TIMEZONE = 'Africa/Luanda' as const;
export const RECURRING_SCHEDULE_TYPE = 'RECURRING_WEEKLY' as const;
export const RECURRING_SCHEDULE_NOTE =
  'Disponibilidade semanal habitual em Africa/Luanda. Não representa confirmação de vaga livre em tempo real.' as const;

export const MIN_SERVICE_PRICE_AOA = 1;
export const MAX_SERVICE_PRICE_AOA = 100_000_000;
export const MIN_SERVICE_DURATION_MINUTES = 15;
export const MAX_SERVICE_DURATION_MINUTES = 720;

export interface ProfessionalServiceView {
  id: string;
  professionalProfileId: string;
  categoryId: string;
  specialtyId: string;
  name: string;
  description: string | null;
  priceAmount: number;
  currency: string;
  durationMinutes: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProfessionalServiceZoneView {
  id: string;
  professionalProfileId: string;
  municipality: string;
  zone: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProfessionalAvailabilitySlotView {
  id: string;
  professionalProfileId: string;
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  timezone: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface WeeklyAvailabilityDayView {
  dayOfWeek: DayOfWeek;
  hasActiveAvailability: boolean;
  intervals: ProfessionalAvailabilitySlotView[];
}

export interface WeeklyAvailabilityView {
  professionalProfileId: string;
  timezone: string;
  scheduleType: typeof RECURRING_SCHEDULE_TYPE;
  scheduleNote: string;
  days: WeeklyAvailabilityDayView[];
  slots: ProfessionalAvailabilitySlotView[];
}

export interface PublicProfessionalOfferingView {
  professional: ProfessionalProfilePublicView;
  services: ProfessionalServiceView[];
  zones: ProfessionalServiceZoneView[];
  weeklyAvailability: WeeklyAvailabilityView;
}

/**
 * Normalizes a service name for per-professional uniqueness comparisons.
 */
export function normalizeServiceName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Normalizes (municipality, zone) into a canonical key for duplicate detection.
 */
export function normalizeZoneKey(municipality: string, zone: string): string {
  const cleanMun = municipality.trim().replace(/\s+/g, ' ').toLowerCase();
  const cleanZone = zone.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${cleanMun}::${cleanZone}`;
}

/**
 * Validates integer price in Kwanza (AOA) without floating-point arithmetic.
 */
export function validateServicePriceAmount(priceAmount: number): number {
  if (
    !Number.isInteger(priceAmount) ||
    priceAmount < MIN_SERVICE_PRICE_AOA ||
    priceAmount > MAX_SERVICE_PRICE_AOA
  ) {
    throw new ValidationError(
      `Invalid service price: must be a positive integer in AOA between ${MIN_SERVICE_PRICE_AOA.toString()} and ${MAX_SERVICE_PRICE_AOA.toString()}`,
      [
        {
          field: 'priceAmount',
          message: 'Price must be a positive integer in Kwanza (AOA) without decimals',
        },
      ],
    );
  }
  return priceAmount;
}

/**
 * Validates estimated service duration in minutes.
 */
export function validateServiceDurationMinutes(durationMinutes: number): number {
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < MIN_SERVICE_DURATION_MINUTES ||
    durationMinutes > MAX_SERVICE_DURATION_MINUTES
  ) {
    throw new ValidationError(
      `Invalid service duration: must be an integer between ${MIN_SERVICE_DURATION_MINUTES.toString()} and ${MAX_SERVICE_DURATION_MINUTES.toString()} minutes`,
      [
        {
          field: 'durationMinutes',
          message: `Duration must be between ${MIN_SERVICE_DURATION_MINUTES.toString()} and ${MAX_SERVICE_DURATION_MINUTES.toString()} minutes`,
        },
      ],
    );
  }
  return durationMinutes;
}

/**
 * Validates that the professional has a valid classification and that the service
 * is compatible with the professional's category and specialty.
 */
export function validateServiceClassificationCompatibility(params: {
  profile: ProfessionalProfileWithRelations;
  requestedCategoryId?: string | undefined;
  requestedSpecialtyId?: string | undefined;
  serviceName: string;
  serviceDescription?: string | null | undefined;
}): { categoryId: string; specialtyId: string } {
  const { profile, requestedCategoryId, requestedSpecialtyId } = params;

  if (!profile.categoryId || !profile.specialtyId || !profile.category || !profile.specialty) {
    throw new ValidationError(
      'Professional must configure a valid category and specialty on their profile before registering or updating services',
      [
        {
          field: 'classification',
          message: 'Profile categoryId and specialtyId must be configured first',
        },
      ],
    );
  }

  if (requestedCategoryId !== undefined && requestedCategoryId !== profile.categoryId) {
    throw new ValidationError(
      'Service categoryId does not match the professional profile category',
      [
        {
          field: 'categoryId',
          message: 'Service must belong to the professional profile category',
        },
      ],
    );
  }

  if (requestedSpecialtyId !== undefined && requestedSpecialtyId !== profile.specialtyId) {
    throw new ValidationError(
      'Service specialtyId does not match the professional profile specialty',
      [
        {
          field: 'specialtyId',
          message: 'Service must belong to the professional profile specialty',
        },
      ],
    );
  }

  if (profile.specialty.categoryId !== profile.category.id) {
    throw new ValidationError(
      'Professional profile has an inconsistent category and specialty pair',
      [
        {
          field: 'specialtyId',
          message: 'Profile specialty does not belong to profile category',
        },
      ],
    );
  }

  return {
    categoryId: profile.categoryId,
    specialtyId: profile.specialtyId,
  };
}

export interface ServiceClassificationRef {
  id: string;
  name: string;
  categoryId: string;
  specialtyId: string;
  isActive: boolean;
}

/**
 * Validates that a persisted ProfessionalService is active and structurally valid
 * for the professional's current category and specialty.
 */
export function isProfessionalServiceValidAndActiveForProfile(
  service: Pick<
    ProfessionalService,
    'isActive' | 'categoryId' | 'specialtyId' | 'priceAmount' | 'durationMinutes' | 'currency'
  >,
  profileCategoryId: string,
  profileSpecialtyId: string,
): boolean {
  return (
    service.isActive &&
    service.categoryId === profileCategoryId &&
    service.specialtyId === profileSpecialtyId &&
    service.currency === DEFAULT_CURRENCY &&
    Number.isInteger(service.priceAmount) &&
    service.priceAmount >= MIN_SERVICE_PRICE_AOA &&
    service.priceAmount <= MAX_SERVICE_PRICE_AOA &&
    Number.isInteger(service.durationMinutes) &&
    service.durationMinutes >= MIN_SERVICE_DURATION_MINUTES &&
    service.durationMinutes <= MAX_SERVICE_DURATION_MINUTES
  );
}

/**
 * Filters a list of services down to active, valid offerings aligned with the
 * professional's current category and specialty.
 */
export function filterCompatibleActiveServices<
  T extends Pick<
    ProfessionalService,
    'isActive' | 'categoryId' | 'specialtyId' | 'priceAmount' | 'durationMinutes' | 'currency'
  >,
>(
  services: readonly T[],
  profileCategoryId: string | null | undefined,
  profileSpecialtyId: string | null | undefined,
): T[] {
  if (!profileCategoryId || !profileSpecialtyId) {
    return [];
  }
  return services.filter((service) =>
    isProfessionalServiceValidAndActiveForProfile(service, profileCategoryId, profileSpecialtyId),
  );
}

/**
 * Validates that a recurring availability slot is active and defines a valid
 * half-open interval in Africa/Luanda local time.
 */
export function isAvailabilitySlotValidAndActive(
  slot: Pick<
    ProfessionalAvailabilitySlot,
    'isActive' | 'startMinuteOfDay' | 'endMinuteOfDay' | 'timezone'
  >,
): boolean {
  return (
    slot.isActive &&
    slot.timezone === DEFAULT_TIMEZONE &&
    Number.isInteger(slot.startMinuteOfDay) &&
    Number.isInteger(slot.endMinuteOfDay) &&
    slot.startMinuteOfDay >= 0 &&
    slot.endMinuteOfDay <= 1440 &&
    slot.startMinuteOfDay < slot.endMinuteOfDay
  );
}

/**
 * Returns services belonging to a professional that are incompatible with a
 * target (categoryId, specialtyId) classification pair.
 */
export function findIncompatibleServicesForClassification<T extends ServiceClassificationRef>(
  services: readonly T[],
  targetCategoryId: string | null | undefined,
  targetSpecialtyId: string | null | undefined,
  options?: { onlyActive?: boolean | undefined },
): T[] {
  const onlyActive = options?.onlyActive ?? true;
  return services.filter((service) => {
    if (onlyActive && !service.isActive) {
      return false;
    }
    return service.categoryId !== targetCategoryId || service.specialtyId !== targetSpecialtyId;
  });
}

/**
 * Builds a structured 409 Conflict error explaining which active services prevent
 * a classification change so the client can instruct the professional to deactivate them first.
 */
export function buildClassificationChangeServiceConflictError(
  incompatibleServices: readonly Pick<ProfessionalService, 'id' | 'name'>[],
): ConflictError {
  return new ConflictError(
    `Cannot change professional classification while ${incompatibleServices.length.toString()} active service(s) belong to the previous classification. Deactivate incompatible active services first.`,
    [
      {
        field: 'services',
        message: `${incompatibleServices.length.toString()} active service(s) must be deactivated before changing category or specialty`,
      },
      ...incompatibleServices.map((svc) => ({
        field: `services.${svc.id}`,
        message: `Active service "${svc.name}" (id: ${svc.id}) belongs to a different category or specialty`,
      })),
    ],
    'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
  );
}

/**
 * Ensures an existing service cannot remain active, be reactivated, or be mutated
 * if its classification no longer matches the professional profile (except explicit
 * deactivation so outdated active services can be safely resolved).
 */
export function assertServiceCompatibleWithCurrentProfile(params: {
  service: Pick<ProfessionalService, 'id' | 'name' | 'categoryId' | 'specialtyId' | 'isActive'>;
  profile: {
    categoryId: string | null;
    specialtyId: string | null;
    category?: { isActive: boolean } | null | undefined;
    specialty?: { isActive: boolean; categoryId: string } | null | undefined;
  };
  targetIsActive?: boolean | undefined;
  isDeactivateOnly?: boolean | undefined;
}): void {
  const { service, profile, targetIsActive, isDeactivateOnly } = params;

  if (isDeactivateOnly === true && targetIsActive === false) {
    return;
  }

  if (
    !profile.categoryId ||
    !profile.specialtyId ||
    service.categoryId !== profile.categoryId ||
    service.specialtyId !== profile.specialtyId
  ) {
    throw new ConflictError(
      `Service "${service.name}" no longer matches the professional profile's current category and specialty`,
      [
        {
          field: `services.${service.id}`,
          message:
            'Service classification no longer matches the professional profile; deactivate it instead',
        },
      ],
      'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
    );
  }

  const effectiveActive = targetIsActive ?? service.isActive;
  if (effectiveActive && (!profile.category?.isActive || !profile.specialty?.isActive)) {
    throw new ConflictError(
      'Cannot activate or keep an active service while the professional category or specialty is inactive',
      [
        {
          field: 'classification',
          message: 'Professional category and specialty must both be active',
        },
      ],
      'PROFESSIONAL_SERVICE_CLASSIFICATION_CONFLICT',
    );
  }
}

const START_TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const END_TIME_REGEX = /^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/;

/**
 * Parses and validates HH:MM local time interval in Africa/Luanda timezone.
 */
export function parseAndValidateTimeInterval(params: {
  startTime: string;
  endTime: string;
  timezone?: string | undefined;
}): {
  startTime: string;
  endTime: string;
  startMinuteOfDay: number;
  endMinuteOfDay: number;
  timezone: typeof DEFAULT_TIMEZONE;
} {
  const tz = params.timezone ?? DEFAULT_TIMEZONE;
  if (tz !== DEFAULT_TIMEZONE) {
    throw new ValidationError(
      `Unsupported timezone "${tz}". Only "${DEFAULT_TIMEZONE}" is supported`,
      [{ field: 'timezone', message: `Timezone must be "${DEFAULT_TIMEZONE}"` }],
    );
  }

  const trimmedStart = params.startTime.trim();
  const trimmedEnd = params.endTime.trim();

  const startMatch = START_TIME_REGEX.exec(trimmedStart);
  if (!startMatch) {
    throw new ValidationError('Invalid startTime format. Expected HH:MM (00:00 to 23:59)', [
      { field: 'startTime', message: 'startTime must be in HH:MM 24-hour format (00:00 to 23:59)' },
    ]);
  }

  const endMatch = END_TIME_REGEX.exec(trimmedEnd);
  if (!endMatch) {
    throw new ValidationError('Invalid endTime format. Expected HH:MM (00:01 to 24:00)', [
      { field: 'endTime', message: 'endTime must be in HH:MM 24-hour format (00:01 to 24:00)' },
    ]);
  }

  const startHours = Number(startMatch[1]);
  const startMinutes = Number(startMatch[2]);
  const startMinuteOfDay = startHours * 60 + startMinutes;

  const endMinuteOfDay =
    trimmedEnd === '24:00' ? 1440 : Number(endMatch[1]) * 60 + Number(endMatch[2]);

  if (startMinuteOfDay >= endMinuteOfDay) {
    throw new ValidationError('startTime must be strictly earlier than endTime', [
      {
        field: 'startTime',
        message: `startTime (${trimmedStart}) must be earlier than endTime (${trimmedEnd})`,
      },
    ]);
  }

  return {
    startTime: trimmedStart,
    endTime: trimmedEnd,
    startMinuteOfDay,
    endMinuteOfDay,
    timezone: DEFAULT_TIMEZONE,
  };
}

/**
 * Checks if two half-open intervals [startA, endA) and [startB, endB) overlap.
 * Adjacent intervals (endA === startB or endB === startA) do NOT overlap.
 */
export function doTimeIntervalsOverlap(
  startA: number,
  endA: number,
  startB: number,
  endB: number,
): boolean {
  return startA < endB && startB < endA;
}

/**
 * Formats a UTC Date into Africa/Luanda (UTC+01:00) local components for reference.
 */
export function toAfricaLuandaLocalTimeInfo(date: Date = new Date()): {
  timezone: typeof DEFAULT_TIMEZONE;
  localTimeHHMM: string;
  dayOfWeek: DayOfWeek;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: DEFAULT_TIMEZONE,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const weekdayRaw = (parts.find((p) => p.type === 'weekday')?.value ?? 'Monday').toUpperCase();
  const hourRaw = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minuteRaw = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const normalizedHour = hourRaw === '24' ? '00' : hourRaw;

  const dayOfWeek: DayOfWeek = DAYS_OF_WEEK_ORDER.find((d) => d === weekdayRaw) ?? 'MONDAY';

  return {
    timezone: DEFAULT_TIMEZONE,
    localTimeHHMM: `${normalizedHour}:${minuteRaw}`,
    dayOfWeek,
  };
}

export function toProfessionalServiceView(entity: ProfessionalService): ProfessionalServiceView {
  return {
    id: entity.id,
    professionalProfileId: entity.professionalProfileId,
    categoryId: entity.categoryId,
    specialtyId: entity.specialtyId,
    name: entity.name,
    description: entity.description,
    priceAmount: entity.priceAmount,
    currency: entity.currency,
    durationMinutes: entity.durationMinutes,
    isActive: entity.isActive,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toProfessionalServiceZoneView(
  entity: ProfessionalServiceZone,
): ProfessionalServiceZoneView {
  return {
    id: entity.id,
    professionalProfileId: entity.professionalProfileId,
    municipality: entity.municipality,
    zone: entity.zone,
    isActive: entity.isActive,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toProfessionalAvailabilitySlotView(
  entity: ProfessionalAvailabilitySlot,
): ProfessionalAvailabilitySlotView {
  return {
    id: entity.id,
    professionalProfileId: entity.professionalProfileId,
    dayOfWeek: entity.dayOfWeek,
    startTime: entity.startTime,
    endTime: entity.endTime,
    startMinuteOfDay: entity.startMinuteOfDay,
    endMinuteOfDay: entity.endMinuteOfDay,
    timezone: entity.timezone,
    isActive: entity.isActive,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

export function toWeeklyAvailabilityView(
  professionalProfileId: string,
  slots: ProfessionalAvailabilitySlot[],
  options?: { onlyActiveInDays?: boolean | undefined },
): WeeklyAvailabilityView {
  const onlyActive = options?.onlyActiveInDays ?? true;
  const sortedSlots = [...slots].sort((a, b) => {
    const dayDiff =
      DAYS_OF_WEEK_ORDER.indexOf(a.dayOfWeek) - DAYS_OF_WEEK_ORDER.indexOf(b.dayOfWeek);
    if (dayDiff !== 0) return dayDiff;
    return a.startMinuteOfDay - b.startMinuteOfDay;
  });

  const slotViews = sortedSlots.map((s) => toProfessionalAvailabilitySlotView(s));

  const days: WeeklyAvailabilityDayView[] = DAYS_OF_WEEK_ORDER.map((day) => {
    const daySlots = slotViews.filter(
      (s) => s.dayOfWeek === day && (onlyActive ? s.isActive : true),
    );
    const activeCount = daySlots.filter((s) => s.isActive).length;
    return {
      dayOfWeek: day,
      hasActiveAvailability: activeCount > 0,
      intervals: daySlots,
    };
  });

  return {
    professionalProfileId,
    timezone: DEFAULT_TIMEZONE,
    scheduleType: RECURRING_SCHEDULE_TYPE,
    scheduleNote: RECURRING_SCHEDULE_NOTE,
    days,
    slots: slotViews,
  };
}
