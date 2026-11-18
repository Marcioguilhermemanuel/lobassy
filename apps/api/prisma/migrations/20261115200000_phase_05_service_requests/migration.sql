-- Phase 05: Service Requests & Append-Only Domain Event History
-- Incremental migration: adds administrative deactivation flag (is_admin_deactivated) on professional_profiles,
-- creates service request enums, and creates service_requests and service_request_events tables with strict constraints.

-- 1. Add administrative deactivation flag (is_admin_deactivated) to professional_profiles
ALTER TABLE "professional_profiles"
    ADD COLUMN "is_admin_deactivated" BOOLEAN NOT NULL DEFAULT false;

-- 2. Create Enums for Service Requests
CREATE TYPE "service_request_statuses" AS ENUM (
    'PENDING',
    'ACCEPTED',
    'REJECTED',
    'CANCELLED',
    'EXPIRED',
    'IN_PROGRESS',
    'COMPLETED'
);

CREATE TYPE "service_request_event_types" AS ENUM (
    'CREATED',
    'ACCEPTED',
    'REJECTED',
    'CANCELLED',
    'EXPIRED',
    'STARTED',
    'COMPLETED'
);

CREATE TYPE "service_request_actor_types" AS ENUM (
    'PATIENT',
    'PROFESSIONAL',
    'ADMIN',
    'SYSTEM'
);

-- 3. Create Table: service_requests
CREATE TABLE "service_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "patient_profile_id" UUID NOT NULL,
    "patient_user_id" UUID NOT NULL,
    "professional_profile_id" UUID NOT NULL,
    "professional_user_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "service_name" VARCHAR(150) NOT NULL,
    "service_description" VARCHAR(1000),
    "service_price_amount" INTEGER NOT NULL,
    "service_currency" VARCHAR(3) NOT NULL DEFAULT 'AOA',
    "service_duration_minutes" INTEGER NOT NULL,
    "category_id" UUID NOT NULL,
    "specialty_id" UUID NOT NULL,
    "municipality" VARCHAR(120) NOT NULL,
    "zone" VARCHAR(120) NOT NULL,
    "normalized_zone_key" VARCHAR(250) NOT NULL,
    "address_reference" VARCHAR(300),
    "preferred_date" TIMESTAMPTZ(6),
    "patient_notes" VARCHAR(500),
    "status" "service_request_statuses" NOT NULL DEFAULT 'PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "idempotency_key" VARCHAR(100),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "accepted_at" TIMESTAMPTZ(6),
    "rejected_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "expired_at" TIMESTAMPTZ(6),
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "rejection_reason" VARCHAR(500),
    "cancellation_reason" VARCHAR(500),
    "cancelled_by_role" "user_roles",
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "service_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "service_requests_service_name_non_empty_check" CHECK (length(btrim("service_name")) > 0),
    CONSTRAINT "service_requests_price_positive_check" CHECK ("service_price_amount" > 0 AND "service_price_amount" <= 100000000),
    CONSTRAINT "service_requests_currency_aoa_check" CHECK ("service_currency" = 'AOA'),
    CONSTRAINT "service_requests_duration_bounds_check" CHECK ("service_duration_minutes" >= 15 AND "service_duration_minutes" <= 720),
    CONSTRAINT "service_requests_location_non_empty_check" CHECK (length(btrim("municipality")) >= 2 AND length(btrim("zone")) >= 2),
    CONSTRAINT "service_requests_version_positive_check" CHECK ("version" >= 1),
    CONSTRAINT "service_requests_distinct_actors_check" CHECK ("patient_user_id" <> "professional_user_id")
);

-- 4. Create Table: service_request_events (append-only domain event log)
CREATE TABLE "service_request_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "service_request_id" UUID NOT NULL,
    "previous_status" "service_request_statuses",
    "new_status" "service_request_statuses" NOT NULL,
    "event_type" "service_request_event_types" NOT NULL,
    "actor_user_id" UUID,
    "actor_type" "service_request_actor_types" NOT NULL,
    "reason" VARCHAR(500),
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_request_events_pkey" PRIMARY KEY ("id")
);

-- 5. Create Unique Constraints & Composite Indexes
CREATE UNIQUE INDEX "service_requests_patient_user_id_idempotency_key_key"
    ON "service_requests"("patient_user_id", "idempotency_key");

CREATE INDEX "service_requests_patient_profile_id_status_created_at_idx"
    ON "service_requests"("patient_profile_id", "status", "created_at");

CREATE INDEX "service_requests_professional_profile_id_status_created_at_idx"
    ON "service_requests"("professional_profile_id", "status", "created_at");

CREATE INDEX "service_requests_status_expires_at_idx"
    ON "service_requests"("status", "expires_at");

CREATE INDEX "service_requests_created_at_idx"
    ON "service_requests"("created_at");

CREATE INDEX "service_request_events_service_request_id_created_at_idx"
    ON "service_request_events"("service_request_id", "created_at");

CREATE INDEX "service_request_events_actor_user_id_idx"
    ON "service_request_events"("actor_user_id");

-- 6. Add Foreign Keys
ALTER TABLE "service_requests"
    ADD CONSTRAINT "service_requests_patient_profile_id_fkey"
    FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_requests"
    ADD CONSTRAINT "service_requests_patient_user_id_fkey"
    FOREIGN KEY ("patient_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_requests"
    ADD CONSTRAINT "service_requests_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_requests"
    ADD CONSTRAINT "service_requests_professional_user_id_fkey"
    FOREIGN KEY ("professional_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_requests"
    ADD CONSTRAINT "service_requests_service_id_fkey"
    FOREIGN KEY ("service_id") REFERENCES "professional_services"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_request_events"
    ADD CONSTRAINT "service_request_events_service_request_id_fkey"
    FOREIGN KEY ("service_request_id") REFERENCES "service_requests"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "service_request_events"
    ADD CONSTRAINT "service_request_events_actor_user_id_fkey"
    FOREIGN KEY ("actor_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
