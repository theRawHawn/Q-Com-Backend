# Runbook 05 — Seller Settlement Recovery & Payout Reversal

**Triggers:**
- `FINANCIAL_LEDGER_DISCREPANCIES` (`CRITICAL`, `metrics.queues.financialLedgerDiscrepancies > 0`)
- Reconciliation discrepancies in seller payouts (`SELLER_SETTLEMENT_DRIFT`, `UNBALANCED_JOURNAL_BATCH`, `COA_5040_SUBSIDY_DRIFT`)
- Stuck `seller_payouts` in `PROCESSING` / `SCHEDULED` / `FAILED` / `REVERSED`

---

## 1. Accounting & State Invariants
- **FIFO Allocation (`sellerSettlementService.ts`):** Seller payouts allocate settled payable balances strictly FIFO across eligible orders using decimal-safe arithmetic and row-level locks (`SELECT ... FOR UPDATE`).
- **Statutory Withholding:** Section 194-O / Sec 393 TDS and Section 52 GST-TCS withholdings are tracked per payout batch (`seller_payout_batches` & `statutory_withholding_rules`).
- **Immutability:** `LEDGER_IMMUTABLE` database triggers block all `UPDATE`/`DELETE` on `ledger_journal_batches` and `general_ledger_entries`. Reversals MUST post compensating journal entries (`1040 -> 2020` clawback / reversal), never mutate prior lines.

---

## 2. Diagnosis Steps
1. Inspect problematic payout batches and individual payouts via `qcom_readonly`:
   ```sql
   SELECT sp.id, sp.payout_reference, sp.merchant_id, sp.amount, sp.status,
          sp.failure_reason, sp.journal_batch_id, sp.created_at, sp.updated_at
   FROM seller_payouts sp
   WHERE sp.status IN ('PROCESSING', 'SCHEDULED', 'FAILED', 'REVERSED')
   ORDER BY sp.created_at DESC
   LIMIT 50;
   ```
2. Verify whether general ledger batches balance (`SUM(DEBIT) = SUM(CREDIT)`):
   ```sql
   SELECT gle.journal_batch_id, gle.transaction_reference, gle.transaction_type,
          SUM(CASE WHEN gle.entry_side = 'DEBIT' THEN gle.amount ELSE 0 END) AS total_debit,
          SUM(CASE WHEN gle.entry_side = 'CREDIT' THEN gle.amount ELSE 0 END) AS total_credit
   FROM general_ledger_entries gle
   WHERE gle.transaction_type IN ('MERCHANT_SETTLEMENT', 'ADJUSTMENT')
   GROUP BY 1, 2, 3
   HAVING SUM(CASE WHEN gle.entry_side = 'DEBIT' THEN gle.amount ELSE 0 END)
       <> SUM(CASE WHEN gle.entry_side = 'CREDIT' THEN gle.amount ELSE 0 END);
   ```

---

## 3. Mitigation & Recovery
1. **Stuck `PROCESSING` payout:** Trigger recovery worker cycle or confirm external bank/transfer UTR before issuing a retry with the original payout `idempotency_key` (enforced by Migration 019 unique constraints).
2. **Post-`PAID` bank reversal / bounce:** Process via the authenticated financial webhook/reversal handler (`financialWebhookService.ts`), which atomically marks `REVERSED`, unwinds FIFO `settled_amount` allocations, and posts balanced reversal/clawback ledger lines.
3. **Never alter `settled_amount` or `general_ledger_entries` via SQL console.** Any manual adjustment requires an authorized Finance Admin compensating journal batch linked to a ticket ID.

---

## 4. Verification Before Closing
- All payout discrepancies in `reconciliation_discrepancies` are `RESOLVED` with documented audit trail.
- Zero unbalanced GL batches exist in `ledger_journal_batches` / `general_ledger_entries`.
