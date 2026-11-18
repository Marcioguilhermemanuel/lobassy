-- Phase 06: Appointments, Calendar Blocks, Composite Referential Integrity & Exclusion Constraints
-- Incremental migration: enables btree_gist, adds composite unique keys on parent tables,
-- creates appointment/block enums and tables, and adds GIST exclusion constraint on active appointments.

-- 1. Enable btree_gist extension (verified available v1.8 on NeonDB) for (UUID WITH =, tstzrange WITH &&)
CREATE EXTENSION IF NOT EXISTS "btree_gist";

-- 2. Add composite unique constraints on parent tables to enforce relational actor consistency
CREATE UNIQUE INDEX "patient_profiles_id_user_id_key"
    ON "patient_profiles"("id", "user_id");

CREATE UNIQUE INDEX "professional_profiles_id_user_id_key"
    ON "professional_profiles"("id", "user_id");

CREATE UNIQUE INDEX "service_requests_id_patient_profile_id_patient_user_id_prof_key"
    ON "service_requests"(
        "id",
        "patient_profile_id",
        "patient_user_id",
        "professional_profile_id",
        "professional_user_id"
    );

-- 3. Create Enums for Appointments and Calendar Blocks
CREATE TYPE "appointment_statuses" AS ENUM (
    'SCHEDULED',
    'IN_PROGRESS',
    'COMPLETED',
    'CANCELLED'
);

CREATE TYPE "calendar_block_types" AS ENUM (
    'MANUAL_BLOCK',
    'UNAVAILABLE',
    'VACATION',
    'EXTERNAL_APPOINTMENT'
);

-- 4. Create Table: appointments
CREATE TABLE "appointments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "service_request_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "patient_user_id" UUID NOT NULL,
    "professional_profile_id" UUID NOT NULL,
    "professional_user_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Africa/Luanda',
    "status" "appointment_statuses" NOT NULL DEFAULT 'SCHEDULED',
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancellation_reason" VARCHAR(500),
    "cancelled_by_role" "user_roles",
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "appointments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "appointments_interval_bounds_check" CHECK ("start_at" < "end_at"),
    CONSTRAINT "appointments_timezone_check" CHECK ("timezone" = 'Africa/Luanda'),
    CONSTRAINT "appointments_distinct_actors_check" CHECK ("patient_user_id" <> "professional_user_id")
);

-- 5. Create Table: professional_calendar_blocks
CREATE TABLE "professional_calendar_blocks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "professional_user_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Africa/Luanda',
    "type" "calendar_block_types" NOT NULL DEFAULT 'MANUAL_BLOCK',
    "reason" VARCHAR(500),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "cancelled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "professional_calendar_blocks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "professional_calendar_blocks_interval_bounds_check" CHECK ("start_at" < "end_at"),
    CONSTRAINT "professional_calendar_blocks_timezone_check" CHECK ("timezone" = 'Africa/Luanda')
);

-- 6. Create Unique Constraints & Operational Indexes
CREATE UNIQUE INDEX "appointments_service_request_id_key"
    ON "appointments"("service_request_id");

CREATE UNIQUE INDEX "appointments_service_request_id_actors_key"
    ON "appointments"(
        "service_request_id",
        "patient_profile_id",
        "patient_user_id",
        "professional_profile_id",
        "professional_user_id"
    );

CREATE INDEX "appointments_professional_profile_id_status_start_at_idx"
    ON "appointments"("professional_profile_id", "status", "start_at");

CREATE INDEX "appointments_professional_user_id_status_start_at_idx"
    ON "appointments"("professional_user_id", "status", "start_at");

CREATE INDEX "appointments_patient_profile_id_status_start_at_idx"
    ON "appointments"("patient_profile_id", "status", "start_at");

CREATE INDEX "appointments_patient_user_id_status_start_at_idx"
    ON "appointments"("patient_user_id", "status", "start_at");

CREATE INDEX "professional_calendar_blocks_prof_profile_active_start_idx"
    ON "professional_calendar_blocks"("professional_profile_id", "is_active", "start_at");

CREATE INDEX "professional_calendar_blocks_prof_user_active_start_idx"
    ON "professional_calendar_blocks"("professional_user_id", "is_active", "start_at");

-- 7. Add Composite & Direct Foreign Keys (Guarantees actors on Appointment always match parent ServiceRequest)
ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_service_request_composite_fkey"
    FOREIGN KEY (
        "service_request_id",
        "patient_profile_id",
        "patient_user_id",
        "professional_profile_id",
        "professional_user_id"
    )
    REFERENCES "service_requests"(
        "id",
        "patient_profile_id",
        "patient_user_id",
        "professional_profile_id",
        "professional_user_id"
    )
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_patient_profile_composite_fkey"
    FOREIGN KEY ("patient_profile_id", "patient_user_id")
    REFERENCES "patient_profiles"("id", "user_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_patient_user_id_fkey"
    FOREIGN KEY ("patient_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_professional_profile_composite_fkey"
    FOREIGN KEY ("professional_profile_id", "professional_user_id")
    REFERENCES "professional_profiles"("id", "user_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_professional_user_id_fkey"
    FOREIGN KEY ("professional_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "professional_calendar_blocks"
    ADD CONSTRAINT "professional_calendar_blocks_profile_composite_fkey"
    FOREIGN KEY ("professional_profile_id", "professional_user_id")
    REFERENCES "professional_profiles"("id", "user_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "professional_calendar_blocks"
    ADD CONSTRAINT "professional_calendar_blocks_professional_user_id_fkey"
    FOREIGN KEY ("professional_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- 8. Physical PostgreSQL Overlap Prevention for Active Appointments (Half-Open [start_at, end_at))
-- Cancelled and Completed historical appointments do not block future reservations; adjacent intervals [10:00,11:00) and [11:00,12:00) are permitted.
-- Note: Calendar blocks are intentionally NOT constrained against each other (overlapping blocks such as vacation + manual block are allowed).
ALTER TABLE "appointments"
    ADD CONSTRAINT "appointments_no_overlapping_active_slot"
    EXCLUDE USING GIST (
        "professional_user_id" WITH =,
        tstzrange("start_at", "end_at", '[)') WITH &&
    )
    WHERE ("status" IN ('SCHEDULED', 'IN_PROGRESS'));
