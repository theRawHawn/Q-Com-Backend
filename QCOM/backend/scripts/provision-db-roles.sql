-- ==============================================================================
-- QCOM Sprint 16.2: PostgreSQL 16 Least-Privilege Role Provisioning Template
-- ==============================================================================
-- Separates database ownership/DDL from runtime application execution and
-- read-only reporting/reconciliation inspection.
--
-- Roles defined:
--   1. qcom_migrator    : Schema/database owner used ONLY during CI/deploy migrations
--   2. qcom_app_runtime : Least-privilege runtime role (NO SUPERUSER, NO CREATEDB,
--                         NO CREATEROLE, NO BYPASSRLS, NO DDL, NO ledger UPDATE/DELETE/TRUNCATE)
--   3. qcom_readonly    : Read-only reporting & reconciliation role (SELECT only on
--                         non-credential business/financial tables)
--
-- NOTE: In real environments, substitute passwords via psql -v or use
-- scripts/provision-db-roles.ts which generates/injects parameterized passwords.
-- ==============================================================================

-- Revoke implicit public schema object creation from PUBLIC
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Revoke destructive ledger privileges from PUBLIC
DO $$
BEGIN
    IF to_regclass('public.general_ledger_entries') IS NOT NULL THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON
            public.general_ledger_entries,
            public.ledger_journal_batches,
            public.seller_ledgers,
            public.rider_ledgers
        FROM PUBLIC;
    END IF;
END $$;
