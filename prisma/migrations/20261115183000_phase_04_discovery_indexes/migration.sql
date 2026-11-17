-- ============================================================
-- Lobasy — Phase 04 Migration
-- Professional Search & Discovery Composite Indexes
-- ============================================================

-- 1. Composite index on professional_profiles(verification_status, is_active, created_at)
-- Optimizes public discovery filtering by eligible status and ordering by creation date.
CREATE INDEX "professional_profiles_verification_status_is_active_created_idx"
ON "professional_profiles"("verification_status", "is_active", "created_at");

-- 2. Composite index on professional_services(is_active, normalized_name)
-- Optimizes filtering eligible professionals by active service name.
CREATE INDEX "professional_services_is_active_normalized_name_idx"
ON "professional_services"("is_active", "normalized_name");

-- 3. Composite index on professional_service_zones(is_active, municipality, zone)
-- Optimizes filtering eligible professionals by active coverage municipality and zone.
CREATE INDEX "professional_service_zones_is_active_municipality_zone_idx"
ON "professional_service_zones"("is_active", "municipality", "zone");
