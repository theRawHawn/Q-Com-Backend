# Runbook 04 — Stuck & Failed Refund Recovery

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `STALE_PROCESSING_REFUNDS` (`CRITICAL`, `metrics.queues.staleProcessingRefunds > 0` or `failedRefundsRequiringReview > 0`)
- `CRITICAL_RECONCILIATION_DISCREPANCIES` (`CRITICAL`, high/critical discrepancies or stuck payment intents > 5m)

---

## 1. Financial Invariants
- QCOM enforces **3-phase crash-safe return/refund processing** (`returnService.ts`, `refundService.ts`, `financialRecoveryWorker.ts`).
- `refunds` rows store `reason_code`, `refund_type` (`FULL` / `PARTIAL`), `idempotency_key`, and lease metadata (`payment_intent_recovery_leases`).
- Return GST `credit_notes` carry `uq_credit_notes_return_type` uniqueness and proportional COA `5040` subsidy unwind (`reversed_platform_subsidy`) inside the committed settlement transaction — **never re-run return GL journals manually**.
- Payment gateway neutrality: production stays in `PAYMENT_MODE=none` (mock sandbox `PAYMENT_MODE=mock` only in dev/test).

---

## 2. Diagnosis Steps
1. Identify stale or failed refunds using `qcom_readonly`:
   ```sql
   SELECT r.id, r.order_id, r.payment_intent_id, r.amount, r.status, r.refund_type,
          r.reason_code, r.created_at, r.updated_at, r.failure_reason
   FROM refunds r
   WHERE r.status IN ('PROCESSING', 'FAILED') OR COALESCE(r.requires_manual_review, FALSE) = TRUE
   ORDER BY r.created_at ASC
   LIMIT 50;
   ```
2. Check associated `payment_intent_recovery_leases` and `reconciliation_discrepancies`:
   ```sql
   SELECT * FROM payment_intent_recovery_leases WHERE lease_expires_at > NOW() - INTERVAL '1 hour';
   SELECT discrepancy_key, category, severity, status, order_id, refund_id, expected_amount, actual_amount, detected_at
   FROM reconciliation_discrepancies
   WHERE (refund_id IS NOT NULL OR category LIKE 'REFUND_%')
     AND status IN ('OPEN', 'REQUIRES_REVIEW')
   ORDER BY detected_at DESC
   LIMIT 50;
   ```

---

## 3. Mitigation & Safe Recovery
1. **Stale `PROCESSING` refund (crash mid-call):**
   - Wait for `financialRecoveryWorker` (`computeWorkerBackoff` up to 30m max, 5m lease window) OR verify provider status against authoritative reference before manually transitioning state.
   - Retry via the idempotent refund/return endpoint using the same `returnId`/`idempotencyKey` — existing `COMPLETED` refunds are reused cleanly without double-refunding.
2. **Manual COD Return Refunds (`MANUAL_COD_BANK_TRANSFER`, COA `2090`):**
   - Return QC stages COD refunds in `PENDING` status crediting COA `2090` (`Customer Refund Payable (Manual COD Disbursement)`). Never treat them as paid or mark `COMPLETED` without executing the actual NEFT/IMPS/RTGS/UPI bank transfer.
   - Once Treasury/Finance completes the manual transfer, confirm with unique UTR via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement` (`Dr 2090 / Cr 1020`, `COMPLETED`, audited as `MANUAL_COD_REFUND_DISBURSED`). Duplicate UTRs are blocked by `uq_refunds_manual_utr`.
3. **Post-`PAID` settlement collision or shortfall:**
   - Verify whether seller payout clawback (`1040 -> 2020`) was automatically created in `general_ledger_entries`. Never delete `refunds` or `credit_notes` rows.
4. **Never write raw `UPDATE refunds SET status = 'COMPLETED'`** without matching balanced ledger entries (`ledger_journal_batches` / `general_ledger_entries`).

---

## 4. Verification Before Closing
- `metrics.queues.staleProcessingRefunds === 0` (`STALE_PROCESSING_REFUNDS` clears).
- Run reconciliation (`POST /api/v1/admin/reconciliation/payments/run`) and confirm zero `UNBALANCED_JOURNAL_BATCH` or `CREDIT_NOTE_INTEGRITY_DRIFT` findings for the affected `order_id`.
