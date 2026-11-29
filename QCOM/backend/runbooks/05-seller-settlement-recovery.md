# Runbook 05 — Seller Settlement Recovery & Payout Reversal

**Triggers:**
- Reconciliation discrepancies in seller payouts (`SELLER_SETTLEMENT_DRIFT`, `UNALLOCATED_SELLER_PAYOUT`, `REVERSED_PAYOUT_UNRECONCILED`)
- Stuck `seller_payouts` in `PROCESSING` / `INITIATED` / `FAILED` / `REVERSED`

---

## 1. Accounting & State Invariants
- **FIFO Allocation (`sellerSettlementService.ts`):** Seller payouts allocate settled payable balances strictly FIFO across eligible orders using decimal-safe arithmetic and row-level locks (`SELECT ... FOR UPDATE`).
- **Statutory Withholding:** Section 194-O / Sec 393 TDS and Section 52 GST-TCS withholdings are locked per payout batch (`statutory_withholding_rules`).
- **Immutability:** `LEDGER_IMMUTABLE` database triggers block all `UPDATE`/`DELETE` on `journal_entries` and `journal_lines`. Reversals MUST post compensating journal entries (`1040 -> 2020` clawback / reversal), never mutate prior lines.

---

## 2. Diagnosis Steps
1. Inspect problematic payout batches via `qcom_readonly`:
   ```sql
   SELECT id, merchant_id, gross_amount, tds_amount, tcs_amount, net_payout_amount,
          status, failure_reason, created_at, updated_at
   FROM seller_payouts
   WHERE status IN ('PROCESSING', 'INITIATED', 'FAILED', 'REVERSED', 'RECONCILIATION_REQUIRED')
   ORDER BY created_at DESC
   LIMIT 50;
   ```
2. Verify whether general ledger batches balance (`SUM(debit) = SUM(credit)`):
   ```sql
   SELECT je.id, je.reference_type, je.reference_id,
          SUM(jl.debit_amount) AS total_debit, SUM(jl.credit_amount) AS total_credit
   FROM journal_entries je
   JOIN journal_lines jl ON jl.journal_entry_id = je.id
   WHERE je.reference_type IN ('SELLER_PAYOUT', 'SELLER_PAYOUT_REVERSAL')
   GROUP BY 1, 2, 3
   HAVING SUM(jl.debit_amount) <> SUM(jl.credit_amount);
   ```

---

## 3. Mitigation & Recovery
1. **Stuck `PROCESSING` payout:** Trigger recovery worker cycle or confirm external bank/transfer UTR before issuing a retry with the original payout `idempotency_key` (enforced by Migration 019 unique constraints).
2. **Post-`PAID` bank reversal / bounce:** Process via the authenticated financial webhook/reversal handler (`financialWebhookService.ts`), which atomically marks `REVERSED`, unwinds FIFO `settled_amount` allocations, and posts balanced reversal/clawback ledger lines.
3. **Never alter `settled_amount` or `journal_lines` via SQL console.** Any manual adjustment requires an authorized Finance Admin compensating journal batch linked to a ticket ID.

---

## 4. Verification Before Closing
- All payout discrepancies in `reconciliation_discrepancies` are `RESOLVED` with documented audit trail.
- Zero unbalanced GL batches exist across `SELLER_PAYOUT` and `SELLER_PAYOUT_REVERSAL`.
