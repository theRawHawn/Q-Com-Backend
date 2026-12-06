-- Migration 037: Sprint 16.7 — End-to-End COD-Only Pilot Readiness & Operational Safety Gate
-- Forward-only migration compatible with PostgreSQL 16 + PostGIS and pg-mem unit test adapter.

-- 1. Seed COA 2090 (Customer Refund Payable - Manual COD Disbursement) when COA rows exist
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM general_ledger_accounts LIMIT 1) THEN
        INSERT INTO general_ledger_accounts (account_code, account_name, category, normal_balance, description)
        VALUES (
            '2090',
            'Customer Refund Payable (Manual COD Disbursement)',
            'LIABILITY',
            'CREDIT',
            'Approved COD customer refunds awaiting manual finance bank/UPI UTR disbursement before cash leaves Bank 1020'
        )
        ON CONFLICT (account_code) DO NOTHING;
    END IF;
END $$;

-- 2. Manual COD Refund Disbursement Tracking & Duplicate UTR Prevention on refunds table
ALTER TABLE refunds
    ADD COLUMN IF NOT EXISTS manual_utr_number VARCHAR(80),
    ADD COLUMN IF NOT EXISTS manual_disbursement_channel VARCHAR(30),
    ADD COLUMN IF NOT EXISTS disbursed_by UUID REFERENCES users(id),
    ADD COLUMN IF NOT EXISTS disbursement_notes TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_manual_utr
    ON refunds(manual_utr_number)
    WHERE manual_utr_number IS NOT NULL;
