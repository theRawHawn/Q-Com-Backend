-- Migration 033: Sprint 16.2 — Operational Resilience, DPDP Privacy/Consent/Erasure & Role Privilege Isolation
-- Forward-only migration compatible with PostgreSQL 16 and pg-mem test adapter.

-- 1. DPDP User Deletion & Anonymization Metadata (preserves statutory financial/tax rows)
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

-- 2. Granular Privacy Consent Ledger (current state + immutable history)
CREATE TABLE IF NOT EXISTS user_privacy_consents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose VARCHAR(64) NOT NULL CHECK (
        purpose IN (
            'ORDER_FULFILLMENT',
            'DELIVERY_COMMUNICATION',
            'PROMOTIONAL_MARKETING',
            'ANALYTICS_OPTIMIZATION'
        )
    ),
    granted BOOLEAN NOT NULL,
    consent_version VARCHAR(32) NOT NULL DEFAULT '1.0',
    source VARCHAR(64) NOT NULL DEFAULT 'APP_PROFILE',
    ip_address VARCHAR(64),
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, purpose)
);

CREATE INDEX IF NOT EXISTS idx_user_privacy_consents_user
    ON user_privacy_consents (user_id);

CREATE TABLE IF NOT EXISTS user_privacy_consent_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose VARCHAR(64) NOT NULL CHECK (
        purpose IN (
            'ORDER_FULFILLMENT',
            'DELIVERY_COMMUNICATION',
            'PROMOTIONAL_MARKETING',
            'ANALYTICS_OPTIMIZATION'
        )
    ),
    granted BOOLEAN NOT NULL,
    consent_version VARCHAR(32) NOT NULL DEFAULT '1.0',
    source VARCHAR(64) NOT NULL DEFAULT 'APP_PROFILE',
    ip_address VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_privacy_consent_history_user
    ON user_privacy_consent_history (user_id, created_at DESC);

-- 3. DPDP Account Erasure Request & Retention Verification Registry
CREATE TABLE IF NOT EXISTS user_erasure_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status VARCHAR(40) NOT NULL CHECK (
        status IN ('PENDING', 'COMPLETED', 'BLOCKED_ACTIVE_LIABILITIES')
    ),
    reason TEXT,
    blocked_reason TEXT,
    retained_financial_record_count INTEGER NOT NULL DEFAULT 0,
    anonymized_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    requested_ip VARCHAR(64),
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_user_erasure_requests_user_status
    ON user_erasure_requests (user_id, status);

-- 4. Operational Outbox Observability Indexes
CREATE INDEX IF NOT EXISTS idx_outbox_status_next_attempt
    ON outbox_events (status, next_attempt_at, created_at);

-- 5. PostgreSQL Least-Privilege Isolation & Restricted Internal Schema
-- Executed only on live PostgreSQL engines (no-op in pg-mem unit harness).
DO $$
BEGIN
    -- Create restricted internal schema unreachable by qcom_app_runtime / qcom_readonly
    CREATE SCHEMA IF NOT EXISTS qcom_internal;
    REVOKE ALL ON SCHEMA qcom_internal FROM PUBLIC;

    CREATE TABLE IF NOT EXISTS qcom_internal.security_privilege_canary (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        marker VARCHAR(120) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM PUBLIC;

    -- Harden public schema creation privileges
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;

    -- Synchronize least-privilege grants when Sprint 16.2 roles are provisioned
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_app_runtime') THEN
        REVOKE ALL ON SCHEMA qcom_internal FROM qcom_app_runtime;
        REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM qcom_app_runtime;

        GRANT USAGE ON SCHEMA public TO qcom_app_runtime;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO qcom_app_runtime;
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO qcom_app_runtime;

        -- Enforce privilege-level append-only immutability on financial ledger tables
        REVOKE UPDATE, DELETE, TRUNCATE ON
            public.general_ledger_entries,
            public.ledger_journal_batches,
            public.seller_ledgers,
            public.rider_ledgers
        FROM qcom_app_runtime;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_readonly') THEN
        REVOKE ALL ON SCHEMA qcom_internal FROM qcom_readonly;
        REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM qcom_readonly;

        GRANT USAGE ON SCHEMA public TO qcom_readonly;
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM qcom_readonly;
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO qcom_readonly;
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO qcom_readonly;

        -- Exclude credential / session token tables from reporting read-only access
        REVOKE ALL ON
            public.auth_sessions,
            public.otp_challenges,
            public.refresh_tokens
        FROM qcom_readonly;
    END IF;
END $$;
