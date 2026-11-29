# Runbook 06 — COD Cash Accountability & Financial Reconciliation

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `OPEN_RECONCILIATION_DISCREPANCIES` (`WARNING`, `metrics.queues.openReconciliationDiscrepancies > 0`)
- `STALE_COD_REMITTANCE_BACKLOG` (`WARNING`, `metrics.queues.staleUnverifiedCodRemittances > 0` — remittances pending verification > 4h)

---

## 1. COD & Reconciliation Invariants
- **Authoritative Liability Formula:**
  `Closing Liability = Opening Liability + COD Collections - Verified Remittances +/- Authorized Adjustments`
  (Hub `ACKNOWLEDGED` status NEVER reduces rider financial liability; only `VERIFIED` clearance posts GL `1050`/`2080` reductions.)
- **Separation of Duties (`Migration 030`):** A rider who submitted a remittance cannot verify/acknowledge their own remittance (`chk_cod_remittance_sep_duties` + service-level RBAC).
- **Check Coverage (`Checks 1–14J`):** Covers payments, COD collection/journal/remittance/shortage/excess (`13–13F`), pricing/GST/coupons (`14A–14D`), and invoice/CN/refund/COA `5040`/GL balance (`14E–14J`).
- **Read-Only Reporting:** `listDiscrepancies()` uses `getReportingPool()` (`qcom_readonly`) so reporting reads never mutate ledger or inventory state.

---

## 2. Diagnosis Steps
1. Fetch open discrepancies via API or `qcom_readonly`:
   ```sql
   SELECT check_code, severity, entity_type, entity_id, expected_amount, actual_amount,
          status, details, created_at
   FROM reconciliation_discrepancies
   WHERE status IN ('OPEN', 'REQUIRES_REVIEW')
   ORDER BY created_at DESC
   LIMIT 100;
   ```
2. For stale COD remittances (> 4h SLA):
   ```sql
   SELECT id, rider_id, submitted_amount, received_amount, verified_amount,
          shortage_amount, excess_amount, status, submitted_at, acknowledged_at
   FROM cod_remittances
   WHERE status IN ('SUBMITTED', 'RECEIVED', 'VERIFICATION_PENDING')
   ORDER BY submitted_at ASC;
   ```
3. Check unresolved shortages/disputes in `cod_cash_disputes` and rider `floating_cash_balance`.

---

## 3. Mitigation & Safe Resolution
1. **Stale Remittance:** Escalate to hub cash supervisor (NOT the submitting rider) to physically count and call `POST /api/v1/admin/cod/remittances/:id/verify` with exact `receivedAmount` and `verifiedAmount`. Shortages remain tracked on rider liability / `cod_cash_disputes` (`5030`); excess remains quarantined in suspense (`2080`).
2. **Reconciliation Discrepancies (`14E–14J`, `13–13F`):**
   - Never run direct SQL `UPDATE`/`DELETE` against `journal_entries`, `journal_lines`, `cod_collections`, or `credit_notes`.
   - Investigate root cause, post an authorized compensating/adjusting entry via admin adjustment endpoint if required by Finance Controller, then mark discrepancy `RESOLVED` with reference ticket.

---

## 4. Verification Before Closing
- Re-run reconciliation (`POST /api/v1/admin/reconciliation/run`) and confirm affected checks pass cleanly.
- `OPEN_RECONCILIATION_DISCREPANCIES` and `STALE_COD_REMITTANCE_BACKLOG` clear (`triggered: false`).
