-- ============================================================
-- Migration: 20261115150000_phase_03_1_profiles_and_classifications
-- Phase 03.1: PatientProfile, ProfessionalProfile,
--             ProfessionalCategory & ProfessionalSpecialty
-- ============================================================

-- CreateEnum
CREATE TYPE "verification_statuses" AS ENUM ('NOT_SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED');

-- CreateTable: patient_profiles
CREATE TABLE "patient_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "municipality" VARCHAR(120),
    "zone" VARCHAR(120),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable: professional_categories
CREATE TABLE "professional_categories" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(120) NOT NULL,
    "slug" VARCHAR(140) NOT NULL,
    "description" VARCHAR(500),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "professional_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable: professional_specialties
CREATE TABLE "professional_specialties" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "category_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "slug" VARCHAR(140) NOT NULL,
    "description" VARCHAR(500),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "professional_specialties_pkey" PRIMARY KEY ("id")
);

-- CreateTable: professional_profiles
CREATE TABLE "professional_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "category_id" UUID,
    "specialty_id" UUID,
    "municipality" VARCHAR(120),
    "zone" VARCHAR(120),
    "years_of_experience" INTEGER,
    "public_photo_url" VARCHAR(500),
    "public_contact_enabled" BOOLEAN NOT NULL DEFAULT false,
    "verification_status" "verification_statuses" NOT NULL DEFAULT 'NOT_SUBMITTED',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "professional_profiles_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "professional_profiles_classification_pair_check" CHECK (
        ("category_id" IS NULL AND "specialty_id" IS NULL)
        OR ("category_id" IS NOT NULL AND "specialty_id" IS NOT NULL)
    ),
    CONSTRAINT "professional_profiles_years_of_experience_check" CHECK (
        "years_of_experience" IS NULL OR ("years_of_experience" >= 0 AND "years_of_experience" <= 80)
    )
);

-- CreateIndex (Unique 1:1 on patient_profiles.user_id)
CREATE UNIQUE INDEX "patient_profiles_user_id_key" ON "patient_profiles"("user_id");

-- CreateIndex (Location lookup on patient_profiles)
CREATE INDEX "patient_profiles_municipality_zone_idx" ON "patient_profiles"("municipality", "zone");

-- CreateIndex (Unique constraints on professional_categories)
CREATE UNIQUE INDEX "professional_categories_name_key" ON "professional_categories"("name");
CREATE UNIQUE INDEX "professional_categories_slug_key" ON "professional_categories"("slug");
CREATE INDEX "professional_categories_is_active_idx" ON "professional_categories"("is_active");

-- CreateIndex (Unique & operational indexes on professional_specialties)
CREATE UNIQUE INDEX "professional_specialties_slug_key" ON "professional_specialties"("slug");
CREATE UNIQUE INDEX "professional_specialties_category_id_name_key" ON "professional_specialties"("category_id", "name");
CREATE UNIQUE INDEX "professional_specialties_id_category_id_key" ON "professional_specialties"("id", "category_id");
CREATE INDEX "professional_specialties_category_id_idx" ON "professional_specialties"("category_id");
CREATE INDEX "professional_specialties_is_active_idx" ON "professional_specialties"("is_active");

-- CreateIndex (Unique 1:1 and operational indexes on professional_profiles)
CREATE UNIQUE INDEX "professional_profiles_user_id_key" ON "professional_profiles"("user_id");
CREATE INDEX "professional_profiles_category_id_idx" ON "professional_profiles"("category_id");
CREATE INDEX "professional_profiles_specialty_id_idx" ON "professional_profiles"("specialty_id");
CREATE INDEX "professional_profiles_verification_status_idx" ON "professional_profiles"("verification_status");
CREATE INDEX "professional_profiles_municipality_zone_idx" ON "professional_profiles"("municipality", "zone");

-- AddForeignKey
ALTER TABLE "patient_profiles"
    ADD CONSTRAINT "patient_profiles_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "professional_specialties"
    ADD CONSTRAINT "professional_specialties_category_id_fkey"
    FOREIGN KEY ("category_id") REFERENCES "professional_categories"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "professional_profiles"
    ADD CONSTRAINT "professional_profiles_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "professional_profiles"
    ADD CONSTRAINT "professional_profiles_category_id_fkey"
    FOREIGN KEY ("category_id") REFERENCES "professional_categories"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (Composite FK enforces specialty belongs to selected category)
ALTER TABLE "professional_profiles"
    ADD CONSTRAINT "professional_profiles_specialty_id_category_id_fkey"
    FOREIGN KEY ("specialty_id", "category_id") REFERENCES "professional_specialties"("id", "category_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
