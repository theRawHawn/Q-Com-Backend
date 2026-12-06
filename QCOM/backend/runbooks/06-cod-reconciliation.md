# Runbook 06 — COD Cash Accountability & Financial Reconciliation

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `OPEN_RECONCILIATION_DISCREPANCIES` (`WARNING`, `metrics.queues.openReconciliationDiscrepancies > 0`)
- `COD_REMITTANCE_DISCREPANCIES` (`CRITICAL`, open `COD_*` discrepancies or open `cod_cash_disputes`)
- `STALE_COD_REMITTANCE_BACKLOG` (`WARNING`, `metrics.queues.staleUnverifiedCodRemittances > 0` — remittances pending verification > 4h)

---

## 1. COD & Reconciliation Invariants
- **Authoritative Liability Formula:**
  `Closing Liability = Opening Liability + COD Collections - Verified Remittances +/- Authorized Adjustments`
  (Hub `RECEIVED` status NEVER reduces rider financial liability; only `VERIFIED` clearance posts GL `1050`/`2080` reductions.)
- **Separation of Duties (`Migration 030`):** A rider who submitted a remittance cannot receive or verify their own remittance (`chk_cod_remit_receiver_not_submitter`, `chk_cod_remit_verifier_not_submitter`, `chk_cod_remit_verifier_not_receiver` + service-level RBAC).
- **Unified COD Payment Method Detection & Manual COD Refund Payable (`Migration 037`):** Reconciliation SQL checks (`13–13F`) match all recognized COD aliases (`Pay on Delivery`, `cod`, `cash`, `cash on delivery`, `cash_on_delivery`, `pay on jobsite`, `pay on address`). Pending manual COD return refunds remain in COA `2090` (`Customer Refund Payable`) until confirmed with unique UTR via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement` (`Dr 2090 / Cr 1020`).
- **Check Coverage (`Checks 1–14J`):** Covers payments, COD collection/journal/remittance/shortage/excess (`13–13F`), pricing/GST/coupons (`14A–14D`), and invoice/CN/refund/COA `5040`/GL balance (`14E–14J`).
- **Read-Only Reporting:** `listDiscrepancies()` uses `getReportingPool()` (`qcom_readonly`) so reporting reads never mutate ledger or inventory state.

---

## 2. Diagnosis Steps
1. Fetch open discrepancies via API (`GET /api/v1/admin/reconciliation/discrepancies`) or `qcom_readonly`:
   ```sql
   SELECT discrepancy_key, category, severity, order_id, rider_id, remittance_id,
          expected_amount, actual_amount, status, details, detected_at
   FROM reconciliation_discrepancies
   WHERE status IN ('OPEN', 'REQUIRES_REVIEW')
   ORDER BY detected_at DESC
   LIMIT 100;
   ```
2. For stale COD remittances (> 4h SLA):
   ```sql
   SELECT id, remittance_reference, rider_id, submitted_amount, received_amount, verified_amount,
          shortage_amount, excess_amount, status, submitted_at, received_at
   FROM cod_remittances
   WHERE status IN ('SUBMITTED', 'RECEIVED', 'VERIFICATION_PENDING')
   ORDER BY COALESCE(submitted_at, created_at) ASC;
   ```
3. Check unresolved shortages/disputes in `cod_cash_disputes` and rider `floating_cash_balance`.

---

## 3. Mitigation & Safe Resolution
1. **Stale Remittance:** Escalate to hub cash supervisor (NOT the submitting or receiving user) to physically count and call `POST /api/settlements/cod/remittances/:remittanceId/verify` with exact verified amount. Shortages remain tracked on rider liability / `cod_cash_disputes` (`5030`); excess remains quarantined in suspense (`2080`).
2. **Reconciliation Discrepancies (`14E–14J`, `13–13F`):**
   - Never run direct SQL `UPDATE`/`DELETE` against `ledger_journal_batches`, `general_ledger_entries`, `cod_collections`, or `credit_notes`.
   - Investigate root cause, resolve COD dispute via `POST /api/settlements/cod/disputes/:disputeId/resolve` if applicable, then mark discrepancy resolved via `POST /api/v1/admin/reconciliation/discrepancies/:discrepancyId/resolve`.

---

## 4. Verification Before Closing
- Re-run reconciliation (`POST /api/v1/admin/reconciliation/payments/run`) and confirm affected checks pass cleanly.
- `OPEN_RECONCILIATION_DISCREPANCIES`, `COD_REMITTANCE_DISCREPANCIES`, and `STALE_COD_REMITTANCE_BACKLOG` clear (`triggered: false`).
