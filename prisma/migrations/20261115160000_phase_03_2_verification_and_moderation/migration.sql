-- Phase 03.2: Document Verification & Administrative Moderation
-- Incremental migration: creates enums, tables, constraints, and indexes for private verification documents, submissions, and moderation decisions.

-- 1. Create Enums
CREATE TYPE "verification_document_types" AS ENUM (
    'IDENTITY_CARD',
    'PROFESSIONAL_LICENSE',
    'TRAINING_CERTIFICATE',
    'PASSPORT_PHOTO'
);

CREATE TYPE "verification_submission_statuses" AS ENUM (
    'PENDING',
    'APPROVED',
    'REJECTED'
);

CREATE TYPE "verification_decision_types" AS ENUM (
    'APPROVED',
    'REJECTED'
);

CREATE TYPE "verification_rejection_reasons" AS ENUM (
    'DOCUMENT_ILLEGIBLE',
    'DOCUMENT_MISSING',
    'DOCUMENT_INVALID_OR_EXPIRED',
    'CATEGORY_INCOMPATIBLE',
    'CERTIFICATE_INCOMPATIBLE',
    'INCONSISTENT_INFORMATION',
    'INADEQUATE_PHOTO',
    'OTHER'
);

-- 2. Create Table: verification_documents
CREATE TABLE "verification_documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "document_type" "verification_document_types" NOT NULL,
    "version" INTEGER NOT NULL,
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "storage_key" VARCHAR(500) NOT NULL,
    "original_file_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "checksum_sha256" VARCHAR(64) NOT NULL,
    "uploaded_by_user_id" UUID NOT NULL,
    "replaced_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_documents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "verification_documents_version_positive_check" CHECK ("version" >= 1),
    CONSTRAINT "verification_documents_size_bounds_check" CHECK ("size_bytes" > 0 AND "size_bytes" <= 10485760),
    CONSTRAINT "verification_documents_mime_type_check" CHECK ("mime_type" IN ('application/pdf', 'image/jpeg', 'image/png'))
);

-- 3. Create Table: verification_submissions
CREATE TABLE "verification_submissions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "professional_profile_id" UUID NOT NULL,
    "submitted_by_user_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "status" "verification_submission_statuses" NOT NULL DEFAULT 'PENDING',
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMPTZ(6),
    "review_duration_seconds" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "verification_submissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "verification_submissions_attempt_positive_check" CHECK ("attempt_number" >= 1),
    CONSTRAINT "verification_submissions_review_duration_check" CHECK ("review_duration_seconds" IS NULL OR "review_duration_seconds" >= 0)
);

-- 4. Create Table: verification_submission_documents
CREATE TABLE "verification_submission_documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "submission_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "document_type" "verification_document_types" NOT NULL,
    "document_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_submission_documents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "verification_submission_documents_version_check" CHECK ("document_version" >= 1)
);

-- 5. Create Table: verification_decisions
CREATE TABLE "verification_decisions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "submission_id" UUID NOT NULL,
    "professional_profile_id" UUID NOT NULL,
    "decided_by_admin_id" UUID NOT NULL,
    "decision" "verification_decision_types" NOT NULL,
    "rejection_reason" "verification_rejection_reasons",
    "rejection_explanation" VARCHAR(2000),
    "notes" VARCHAR(2000),
    "checklist_bi_valid" BOOLEAN NOT NULL,
    "checklist_license_valid" BOOLEAN NOT NULL,
    "checklist_certificate_valid" BOOLEAN NOT NULL,
    "checklist_photo_valid" BOOLEAN NOT NULL,
    "checklist_consistent" BOOLEAN NOT NULL,
    "decided_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "verification_decisions_integrity_check" CHECK (
        (
            "decision" = 'APPROVED'
            AND "rejection_reason" IS NULL
            AND "rejection_explanation" IS NULL
            AND "checklist_bi_valid" = true
            AND "checklist_license_valid" = true
            AND "checklist_certificate_valid" = true
            AND "checklist_photo_valid" = true
            AND "checklist_consistent" = true
        )
        OR
        (
            "decision" = 'REJECTED'
            AND "rejection_reason" IS NOT NULL
            AND "rejection_explanation" IS NOT NULL
            AND length(btrim("rejection_explanation")) > 0
        )
    )
);

-- 6. Create Unique Constraints & Indexes
CREATE UNIQUE INDEX "verification_documents_storage_key_key"
    ON "verification_documents"("storage_key");

CREATE UNIQUE INDEX "verification_documents_professional_profile_id_document_type_version_key"
    ON "verification_documents"("professional_profile_id", "document_type", "version");

-- Partial unique index: at most ONE current document per (professional_profile_id, document_type)
CREATE UNIQUE INDEX "verification_documents_current_unique_idx"
    ON "verification_documents"("professional_profile_id", "document_type")
    WHERE "is_current" = true;

CREATE INDEX "verification_documents_professional_profile_id_document_type_is_current_idx"
    ON "verification_documents"("professional_profile_id", "document_type", "is_current");

CREATE INDEX "verification_documents_uploaded_by_user_id_idx"
    ON "verification_documents"("uploaded_by_user_id");

CREATE UNIQUE INDEX "verification_submissions_professional_profile_id_attempt_number_key"
    ON "verification_submissions"("professional_profile_id", "attempt_number");

-- Partial unique index: at most ONE pending submission per professional profile at any time
CREATE UNIQUE INDEX "verification_submissions_one_pending_idx"
    ON "verification_submissions"("professional_profile_id")
    WHERE "status" = 'PENDING';

CREATE INDEX "verification_submissions_status_submitted_at_idx"
    ON "verification_submissions"("status", "submitted_at");

CREATE INDEX "verification_submissions_professional_profile_id_submitted_at_idx"
    ON "verification_submissions"("professional_profile_id", "submitted_at");

CREATE UNIQUE INDEX "verification_submission_documents_submission_id_document_type_key"
    ON "verification_submission_documents"("submission_id", "document_type");

CREATE UNIQUE INDEX "verification_submission_documents_submission_id_document_id_key"
    ON "verification_submission_documents"("submission_id", "document_id");

CREATE INDEX "verification_submission_documents_document_id_idx"
    ON "verification_submission_documents"("document_id");

CREATE UNIQUE INDEX "verification_decisions_submission_id_key"
    ON "verification_decisions"("submission_id");

CREATE INDEX "verification_decisions_professional_profile_id_decided_at_idx"
    ON "verification_decisions"("professional_profile_id", "decided_at");

CREATE INDEX "verification_decisions_decided_by_admin_id_idx"
    ON "verification_decisions"("decided_by_admin_id");

-- 7. Add Foreign Keys
ALTER TABLE "verification_documents"
    ADD CONSTRAINT "verification_documents_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "verification_documents"
    ADD CONSTRAINT "verification_documents_uploaded_by_user_id_fkey"
    FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "verification_submissions"
    ADD CONSTRAINT "verification_submissions_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "verification_submissions"
    ADD CONSTRAINT "verification_submissions_submitted_by_user_id_fkey"
    FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "verification_submission_documents"
    ADD CONSTRAINT "verification_submission_documents_submission_id_fkey"
    FOREIGN KEY ("submission_id") REFERENCES "verification_submissions"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "verification_submission_documents"
    ADD CONSTRAINT "verification_submission_documents_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "verification_documents"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "verification_decisions"
    ADD CONSTRAINT "verification_decisions_submission_id_fkey"
    FOREIGN KEY ("submission_id") REFERENCES "verification_submissions"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "verification_decisions"
    ADD CONSTRAINT "verification_decisions_professional_profile_id_fkey"
    FOREIGN KEY ("professional_profile_id") REFERENCES "professional_profiles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "verification_decisions"
    ADD CONSTRAINT "verification_decisions_decided_by_admin_id_fkey"
    FOREIGN KEY ("decided_by_admin_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
