-- Phase 07: Transactional Outbox, Persistent Notifications & User Notification Preferences
-- Incremental migration: creates outbox/notification enums, tables, CHECK constraints,
-- unique idempotency keys, foreign keys (ON DELETE RESTRICT), and partial operational indexes.

-- 1. Create Enums
CREATE TYPE "outbox_event_statuses" AS ENUM (
    'PENDING',
    'PROCESSING',
    'PROCESSED',
    'DEAD'
);

CREATE TYPE "outbox_aggregate_types" AS ENUM (
    'SERVICE_REQUEST',
    'APPOINTMENT',
    'VERIFICATION_SUBMISSION',
    'PROFESSIONAL_PROFILE'
);

CREATE TYPE "outbox_event_types" AS ENUM (
    'SERVICE_REQUEST_CREATED',
    'SERVICE_REQUEST_ACCEPTED',
    'SERVICE_REQUEST_REJECTED',
    'SERVICE_REQUEST_CANCELLED',
    'SERVICE_REQUEST_EXPIRED',
    'APPOINTMENT_STARTED',
    'APPOINTMENT_COMPLETED',
    'PROFESSIONAL_VERIFICATION_APPROVED',
    'PROFESSIONAL_VERIFICATION_REJECTED',
    'PROFESSIONAL_ACCOUNT_DEACTIVATED',
    'PROFESSIONAL_ACCOUNT_REACTIVATED',
    'PROFESSIONAL_ACCOUNT_SUSPENDED',
    'PROFESSIONAL_ACCOUNT_UNSUSPENDED'
);

CREATE TYPE "notification_channels" AS ENUM (
    'IN_APP'
);

CREATE TYPE "notification_categories" AS ENUM (
    'BOOKING_CRITICAL',
    'ATTENDANCE_PROGRESS',
    'EXPIRATION_NOTICES',
    'VERIFICATION_DECISIONS',
    'ACCOUNT_MODERATION'
);

-- 2. Create Table: outbox_events
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_type" "outbox_event_types" NOT NULL,
    "aggregate_type" "outbox_aggregate_types" NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "recipient_user_id" UUID NOT NULL,
    "category" "notification_categories" NOT NULL,
    "channel" "notification_channels" NOT NULL DEFAULT 'IN_APP',
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "payload" JSONB NOT NULL,
    "idempotency_key" VARCHAR(220) NOT NULL,
    "status" "outbox_event_statuses" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "available_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMPTZ(6),
    "locked_by" VARCHAR(120),
    "lease_expires_at" TIMESTAMPTZ(6),
    "processed_at" TIMESTAMPTZ(6),
    "dead_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(100),
    "last_error" VARCHAR(1000),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outbox_events_attempts_check" CHECK ("attempts" >= 0 AND "max_attempts" >= 1),
    CONSTRAINT "outbox_events_schema_version_check" CHECK ("schema_version" >= 1),
    CONSTRAINT "outbox_events_processed_consistency_check" CHECK ("status" <> 'PROCESSED' OR "processed_at" IS NOT NULL),
    CONSTRAINT "outbox_events_dead_consistency_check" CHECK ("status" <> 'DEAD' OR "dead_at" IS NOT NULL),
    CONSTRAINT "outbox_events_processing_lease_check" CHECK (
        "status" <> 'PROCESSING'
        OR ("locked_at" IS NOT NULL AND "locked_by" IS NOT NULL AND "lease_expires_at" IS NOT NULL)
    )
);

-- 3. Create Table: notifications
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "recipient_user_id" UUID NOT NULL,
    "source_event_id" UUID NOT NULL,
    "category" "notification_categories" NOT NULL,
    "type" "outbox_event_types" NOT NULL,
    "channel" "notification_channels" NOT NULL DEFAULT 'IN_APP',
    "title" VARCHAR(160) NOT NULL,
    "body" VARCHAR(500) NOT NULL,
    "data" JSONB,
    "read_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- 4. Create Table: notification_preferences
CREATE TABLE "notification_preferences" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "category" "notification_categories" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

-- 5. Unique Constraints & Indexes
CREATE UNIQUE INDEX "outbox_events_idempotency_key_key"
    ON "outbox_events"("idempotency_key");

CREATE INDEX "outbox_events_status_available_at_created_at_idx"
    ON "outbox_events"("status", "available_at", "created_at");

CREATE INDEX "outbox_events_status_lease_expires_at_idx"
    ON "outbox_events"("status", "lease_expires_at");

CREATE INDEX "outbox_events_aggregate_type_aggregate_id_idx"
    ON "outbox_events"("aggregate_type", "aggregate_id");

CREATE INDEX "outbox_events_recipient_user_id_created_at_idx"
    ON "outbox_events"("recipient_user_id", "created_at");

-- Partial indexes for worker acquisition and expired lease recovery
CREATE INDEX "outbox_events_pending_poll_idx"
    ON "outbox_events"("available_at", "created_at")
    WHERE "status" = 'PENDING';

CREATE INDEX "outbox_events_processing_lease_idx"
    ON "outbox_events"("lease_expires_at")
    WHERE "status" = 'PROCESSING';

-- Physical uniqueness preventing duplicate notification delivery per event, recipient, and channel
CREATE UNIQUE INDEX "notifications_source_event_id_recipient_user_id_channel_key"
    ON "notifications"("source_event_id", "recipient_user_id", "channel");

CREATE INDEX "notifications_recipient_user_id_created_at_id_idx"
    ON "notifications"("recipient_user_id", "created_at", "id");

CREATE INDEX "notifications_recipient_user_id_type_created_at_idx"
    ON "notifications"("recipient_user_id", "type", "created_at");

-- Partial index for unread listing and unread counts
CREATE INDEX "notifications_unread_recipient_idx"
    ON "notifications"("recipient_user_id", "created_at" DESC, "id" DESC)
    WHERE "read_at" IS NULL;

CREATE UNIQUE INDEX "notification_preferences_user_id_category_key"
    ON "notification_preferences"("user_id", "category");

-- 6. Foreign Keys (ON DELETE RESTRICT preserves communication & outbox audit history)
ALTER TABLE "outbox_events"
    ADD CONSTRAINT "outbox_events_recipient_user_id_fkey"
    FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "notifications"
    ADD CONSTRAINT "notifications_recipient_user_id_fkey"
    FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "notifications"
    ADD CONSTRAINT "notifications_source_event_id_fkey"
    FOREIGN KEY ("source_event_id") REFERENCES "outbox_events"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "notification_preferences"
    ADD CONSTRAINT "notification_preferences_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
