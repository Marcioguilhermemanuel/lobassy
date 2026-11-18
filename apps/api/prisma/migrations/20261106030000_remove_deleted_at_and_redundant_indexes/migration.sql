-- Migration: 20261106030000_remove_deleted_at_and_redundant_indexes
--
-- Purpose:
--   1. Remove the `deleted_at` column from `users`.
--      Rationale: no soft-delete policy exists in the codebase. The column was
--      declared speculatively and never read by any query or business rule.
--      Removing it eliminates ambiguity and prevents accidental misuse in
--      Phase 03 when user-profile relations are introduced.
--
--   2. Drop three redundant B-tree indexes that duplicate existing UNIQUE indexes:
--      - users_email_idx         → redundant with users_email_key (UNIQUE)
--      - refresh_sessions_token_hash_idx   → redundant with refresh_sessions_token_hash_key (UNIQUE)
--      - password_reset_tokens_token_hash_idx → redundant with password_reset_tokens_token_hash_key (UNIQUE)
--
--      PostgreSQL automatically creates a B-tree index to enforce a UNIQUE
--      constraint. Having a separate @@index on the same column doubles the
--      write overhead and storage for no additional query benefit.
--
-- Safety:
--   - UNIQUE constraints (and their backing unique indexes) are preserved.
--   - No data is lost: DROP COLUMN only removes the column, which was always NULL.
--   - Operations are non-destructive to existing rows.
--   - This migration is safe to apply to a live database with no downtime risk
--     on typical table sizes (index drops are fast; column drop is a metadata
--     operation in PostgreSQL 11+).

-- DropIndex: redundant B-tree index on users.email (covered by UNIQUE constraint)
DROP INDEX IF EXISTS "users_email_idx";

-- DropIndex: redundant B-tree index on refresh_sessions.token_hash (covered by UNIQUE constraint)
DROP INDEX IF EXISTS "refresh_sessions_token_hash_idx";

-- DropIndex: redundant B-tree index on password_reset_tokens.token_hash (covered by UNIQUE constraint)
DROP INDEX IF EXISTS "password_reset_tokens_token_hash_idx";

-- AlterTable: remove the unused soft-delete column from users
ALTER TABLE "users" DROP COLUMN IF EXISTS "deleted_at";
