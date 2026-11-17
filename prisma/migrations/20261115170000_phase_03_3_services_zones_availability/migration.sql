-- Phase 03.3: Professional Services, Service Zones & Weekly Availability
-- Incremental migration: adds voluntary activity flag on professional_profiles, creates days_of_week enum, and creates professional_services, professional_service_zones, and professional_availability_slots tables.

-- 1. Add voluntary activity flag (is_active) to professional_profiles
ALTER TABLE "professional_profiles"
    ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true;

DROP INDEX IF EXISTS "professional_profiles_verification_status_idx";

CREATE INDEX "professional_profiles_verification_status_is_active_idx"
    ON "professional_profiles"("verification_status", "is_active");

-- 2. Create Enum: days_of_week
CREATE TYPE "days_of_week" AS ENUM (
    'MONDAY',
    'TUESDAY',
    'WEDNESDAY',
    'THURSDAY',
    'FRIDAY',
    'SATURDAY',
    'SUNDAY'
);

-- 3. Create Table: professional_services
CREATE TABLE "professional_services" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "specialty_id" UUID NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "normalized_name" VARCHAR(150) NOT NULL,
    "description" VARCHAR(1000),
    "price_amount" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'AOA',
    "duration_minutes" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "professional_services_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "professional_services_name_non_empty_check" CHECK (length(btrim("name")) > 0),
    CONSTRAINT "professional_services_price_positive_check" CHECK ("price_amount" > 0 AND "price_amount" <= 100000000),
    CONSTRAINT "professional_services_currency_aoa_check" CHECK ("currency" = 'AOA'),
    CONSTRAINT "professional_services_duration_bounds_check" CHECK ("duration_minutes" >= 15 AND "duration_minutes" <= 720)
);

-- 4. Create Table: professional_service_zones
CREATE TABLE "professional_service_zones" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "municipality" VARCHAR(120) NOT NULL,
    "zone" VARCHAR(120) NOT NULL,
    "normalized_key" VARCHAR(250) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "professional_service_zones_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "professional_service_zones_non_empty_check" CHECK (
        length(btrim("municipality")) >= 2 AND length(btrim("zone")) >= 2
    )
);

-- 5. Create Table: professional_availability_slots
CREATE TABLE "professional_availability_slots" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "day_of_week" "days_of_week" NOT NULL,
    "start_time" VARCHAR(5) NOT NULL,
    "end_time" VARCHAR(5) NOT NULL,
    "start_minute_of_day" INTEGER NOT NULL,
    "end_minute_of_day" INTEGER NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Africa/Luanda',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "professional_availability_slots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "professional_availability_slots_minutes_bounds_check" CHECK (
        "start_minute_of_day" >= 0
        AND "end_minute_of_day" <= 1440
        AND "start_minute_of_day" < "end_minute_of_day"
    ),
    CONSTRAINT "professional_availability_slots_timezone_check" CHECK ("timezone" = 'Africa/Luanda')
);

-- 6. Create Unique Constraints & Indexes
CREATE UNIQUE INDEX "professional_services_professional_profile_id_normalized_name_key"
    ON "professional_services"("professional_profile_id", "normalized_name");

CREATE INDEX "professional_services_professional_profile_id_is_active_idx"
    ON "professional_services"("professional_profile_id", "is_active");

CREATE INDEX "professional_services_category_id_specialty_id_idx"
    ON "professional_services"("category_id", "specialty_id");

CREATE UNIQUE INDEX "professional_service_zones_professional_profile_id_normalized_key_key"
    ON "professional_service_zones"("professional_profile_id", "normalized_key");

CREATE INDEX "professional_service_zones_professional_profile_id_is_active_idx"
    ON "professional_service_zones"("professional_profile_id", "is_active");

CREATE INDEX "professional_service_zones_municipality_zone_idx"
    ON "professional_service_zones"("municipality", "zone");

CREATE UNIQUE INDEX "professional_availability_slots_profile_day_start_end_key"
    ON "professional_availability_slots"("professional_profile_id", "day_of_week", "start_minute_of_day", "end_minute_of_day");

CREATE INDEX "professional_availability_slots_professional_profile_id_day_of_week_is_active_idx"
    ON "professional_availability_slots"("professional_profile_id", "day_of_week", "is_active");

-- 7. Add Foreign Keys
ALTER TABLE "professional_services"
    ADD CONSTRAINT "professional_services_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "professional_services"
    ADD CONSTRAINT "professional_services_category_id_fkey"
    FOREIGN KEY ("category_id") REFERENCES "professional_categories"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- Composite FK: guarantees at DB level that the service's specialty belongs to its category
ALTER TABLE "professional_services"
    ADD CONSTRAINT "professional_services_specialty_id_category_id_fkey"
    FOREIGN KEY ("specialty_id", "category_id") REFERENCES "professional_specialties"("id", "category_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "professional_service_zones"
    ADD CONSTRAINT "professional_service_zones_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "professional_availability_slots"
    ADD CONSTRAINT "professional_availability_slots_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
