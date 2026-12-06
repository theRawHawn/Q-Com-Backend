# QCOM Order Lifecycle & State Machine Specification

**Document Version:** 3.1.0 (Sprint 16.7 COD-Only Pilot Readiness Audit — December 2026)  
**Lifecycle Model:** Deterministic Finite State Automaton (FSA) backed by PostgreSQL Row Locks  
**SLA Target:** 15 to 30 Minutes End-to-End Delivery  

---

## 1. Canonical Order Statuses & Transitions (`orders.status CHECK`, Migration `031`)

Allowed PostgreSQL `orders.status` values:
`'placed' | 'accepted' | 'picking' | 'packed' | 'out_for_delivery' | 'arriving' | 'delivered' | 'cancelled' | 'return_requested' | 'return_approved' | 'return_rejected' | 'return_picked_up' | 'partially_returned' | 'returned'`

```text
       [Customer Checkouts (COD / Online)]
                │ (COD aliases normalized -> 'Pay on Delivery';
                │  COD_ONLY_MODE=true / PAYMENT_MODE=none blocks online -> 503 before writes)
                ▼
           ┌──────────┐   (Customer / Seller / Admin Cancel)
           │  placed  ├─────────────────────────────────────────────┐
           └────┬─────┘                                             │
                │ (Seller Pack / Dispatch Offer Accept / Admin Assign)│
                ▼                                                   │
     ┌────────────────────┐                                         │
     │ accepted / picking │─────────────────────────────────────────┤
     └──────────┬─────────┘                                         │
                │ (Staff Packs & Seals Bag -> PK-XXXX Generated)    │
                ▼                                                   │
           ┌──────────┐                                             │
           │  packed  ├─────────────────────────────────────────────┤
           └────┬─────┘                                             │
                │ (Rider Confirms Pickup -> Delivery Trip PICKED_UP) ▼
                ▼                                            ┌───────────┐
      ┌──────────────────┐  (-> optional arriving)           │ cancelled │
      │ out_for_delivery │────────────────────────┐          └───────────┘
      └─────────┬────────┘                        │
                │ (Rider Enters Customer 6-Digit  │
                │  Numeric OTP -> verify-otp)     │
                ▼                                 ▼
          ┌───────────┐
          │ delivered │  (Terminal for forward delivery; creates 1:1 cod_collections on COD)
          └─────┬─────┘
                │ (Post-Delivery Return Workflow: returnService.ts)
                ▼
     return_requested -> return_approved / return_rejected -> return_picked_up -> partially_returned / returned
```

---

## 2. Order Creation & Authoritative Concurrency Invariants

1. **Geographic Lock DAG & Under-Lock Revalidation (`orderService.ts` + `serviceabilityService.ts`)**:
   - Acquires `cities FOR SHARE -> operational_zones FOR SHARE -> delivery_areas FOR UPDATE -> store_delivery_area_assignments FOR SHARE -> merchants FOR SHARE` before inventory or coupon commits.
   - Rejects inactive/out-of-hours/at-capacity areas (`422`), stale boundary/store quotes (`409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`), and non-COD checkout under `COD_ONLY_MODE=true` or `PAYMENT_MODE=none` (`503`) prior to mutating `idempotency_keys`, inventory, or coupons.
2. **Row-Locked PostgreSQL Inventory Decrement (CAS)**:
   - Duplicate line items are merged by `productId` before locking `store_inventory FOR UPDATE`.
   - COD checkout deducts available stock immediately; expired online `RESERVED` rows are released safely by `reapExpiredReservations()` (never deducting physical stock for already-cancelled COD orders).
3. **Database Failure Handling (Zero Uncommitted Orders in Redis)**:
   - If PostgreSQL fails, checkout never queues uncommitted orders in Redis/BullMQ and returns `503`. Safe client retries reuse the PostgreSQL `idempotency_keys` record with SHA-256 canonical payload fingerprint checking.
4. **Tip & Dynamic Withholding Snapshot**:
   - Order stores `tip_amount`, `platform_tip_commission` (`₹0.00`), `rider_tip_payable`, `withholding_amount`, `withholding_rule_id`, `withholding_law`, `withholding_provision`, `withholding_table_item`, `tax_year`, `gst_tcs_amount`, and `gst_tcs_rule_id`.

---

## 3. Delivery Handshake, Cancellation & Returns (`deliveryCompletionService.ts` / `returnService.ts`)

1. **Delivery Verification (`POST /api/tasks/:id/verify-otp`)**:
   - Generates a uniform **6-digit numeric OTP** (`crypto.randomInt(100000, 1000000)`) stored in `orders.delivery_otp` (`VARCHAR(6)`).
   - Validated atomically with constant-time comparison (`constantTimeCompare`) under row lock (`FOR UPDATE`), blocking duplicate completions with `409` and posting `1:1` `cod_collections` + ledger/settlement entries on COD delivery.
2. **Cancellation Restitution (`cancellationService.ts`)**:
   - Restores inventory once (`cancellation_restored` / idempotency guard), releases delivery area capacity (`bumpGeoCacheIfCapacityCapped`), releases coupon/promo slots (`RELEASED`), and initiates refund intents only for captured online orders (never on unpaid COD cancellations).
3. **Returns & COD Refund Staging (`returnService.ts`)**:
   - Customer return workflow routes through `/api/orders/:orderId/returns`, `/api/returns/:returnId/review`, `receive`, and `qc-inspect`.
   - Passed QC issues proportional GST credit notes (`uq_credit_notes_return_type`), reverses platform subsidy (`5040`), and for COD orders creates a `PENDING` refund (`MANUAL_COD_BANK_TRANSFER`) staged in COA `2090` until Finance Admin records manual bank transfer UTR via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement`.

