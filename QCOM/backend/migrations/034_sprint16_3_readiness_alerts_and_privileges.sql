-- Migration 034: Sprint 16.3 — Production Readiness Alerting Durability & PostgreSQL Least-Privilege Hardening
-- Forward-only migration compatible with PostgreSQL 16 and pg-mem test adapter.

-- 1. Durable Operational Alert Events & Anti-Storm Cooldown Deduplication Log
CREATE TABLE IF NOT EXISTS operational_alert_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dedupe_key VARCHAR(160) NOT NULL UNIQUE,
    alert_code VARCHAR(80) NOT NULL,
    category VARCHAR(48) NOT NULL CHECK (
        category IN ('INFRASTRUCTURE', 'WORKER', 'FINANCIAL', 'SECURITY', 'BACKUP_DR')
    ),
    severity VARCHAR(16) NOT NULL CHECK (severity IN ('WARNING', 'CRITICAL')),
    status VARCHAR(24) NOT NULL DEFAULT 'FIRING' CHECK (status IN ('FIRING', 'RESOLVED')),
    current_value DOUBLE PRECISION NOT NULL DEFAULT 0,
    threshold DOUBLE PRECISION NOT NULL DEFAULT 0,
    message TEXT NOT NULL,
    runbook VARCHAR(255) NOT NULL,
    escalation_tier VARCHAR(64) NOT NULL DEFAULT 'ONCALL_BACKEND',
    delivery_status VARCHAR(32) NOT NULL DEFAULT 'UNCONFIGURED' CHECK (
        delivery_status IN ('UNCONFIGURED', 'DELIVERED', 'SUPPRESSED_COOLDOWN', 'FAILED')
    ),
    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    suppressed_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_dispatched_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_operational_alert_events_status_severity
    ON operational_alert_events (status, severity, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_operational_alert_events_code
    ON operational_alert_events (alert_code, created_at DESC);

-- 2. PostgreSQL Least-Privilege Closure (Synchronizes database privileges with DEPLOYMENT.md & SECURITY.md)
-- Executed only on live PostgreSQL engines (no-op in pg-mem unit harness).
DO $$
DECLARE
    tbl TEXT;
    protected_runtime_tables TEXT[] := ARRAY[
        'orders',
        'invoices',
        'credit_notes',
        'audit_logs',
        'payment_intents',
        'refunds',
        'cod_collections',
        'cod_remittances'
    ];
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_app_runtime') THEN
        -- Prevent runtime deletion/truncation on statutory/financial record tables
        FOREACH tbl IN ARRAY protected_runtime_tables LOOP
            IF to_regclass('public.' || tbl) IS NOT NULL THEN
                EXECUTE format('REVOKE DELETE, TRUNCATE ON public.%I FROM PUBLIC', tbl);
                EXECUTE format('REVOKE DELETE, TRUNCATE ON public.%I FROM qcom_app_runtime', tbl);
            END IF;
        END LOOP;

        -- Prevent runtime access to migration registry
        IF to_regclass('public.schema_migrations') IS NOT NULL THEN
            REVOKE ALL ON public.schema_migrations FROM qcom_app_runtime;
        END IF;

        -- Allow runtime alert durability writes without DELETE/TRUNCATE
        IF to_regclass('public.operational_alert_events') IS NOT NULL THEN
            GRANT SELECT, INSERT, UPDATE ON public.operational_alert_events TO qcom_app_runtime;
            REVOKE DELETE, TRUNCATE ON public.operational_alert_events FROM qcom_app_runtime;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_readonly') THEN
        -- Exclude webhook secret/payload records from read-only reporting access
        IF to_regclass('public.webhook_events') IS NOT NULL THEN
            REVOKE ALL ON public.webhook_events FROM qcom_readonly;
        END IF;

        -- Restrict users SELECT to non-credential, non-secret columns only
        IF to_regclass('public.users') IS NOT NULL THEN
            REVOKE SELECT ON public.users FROM qcom_readonly;
            GRANT SELECT (id, name, account_type, is_suspended, created_at, updated_at, deleted_at, anonymized_at)
                ON public.users TO qcom_readonly;
        END IF;

        IF to_regclass('public.operational_alert_events') IS NOT NULL THEN
            GRANT SELECT ON public.operational_alert_events TO qcom_readonly;
        END IF;
    END IF;
END $$;
