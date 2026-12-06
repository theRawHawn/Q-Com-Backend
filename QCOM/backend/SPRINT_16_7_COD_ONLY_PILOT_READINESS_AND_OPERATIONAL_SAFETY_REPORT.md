# Sprint 16.7 — End-to-End COD-Only Pilot Readiness & Operational Safety Report

**Sprint:** 16.7 — End-to-End COD-Only Pilot Readiness & Operational Safety Gate  
**Target Repository:** `https://github.com/theRawHawn/Q-Com-Backend.git` (`branch: main`, directory: `QCOM/backend`)  
**Previous Verified Baseline:** `2519c85bc4ed98a957cfe5eb8700795d6f8bb0c9` (Sprint 16.6.1; verified direct ancestor)  
**Verified Code + Real-Service CI Commit SHA:** `7271aed74b4b339391b6b357a805d45067777ca6`  
**Verified GitHub Actions CI Run:** `47609788512` (Job `145956589069` & Job `145956589240` — both `completed: success`)  
**Migration Introduced:** `037_sprint16_7_cod_pilot_safety.sql` (forward-only; `001–036` untouched)  
**Final Pilot-Readiness Decision:** **Gate B — APPROVED WITH CONDITIONS — STAGING ONLY**  
*(Backend COD-only pilot safety, financial accounting, concurrency, PostGIS geo-control, RBAC, and multi-instance CI checks pass. Commercial pilot launch remains blocked on: (1) customer-app & admin-portal UI compatibility sprint, (2) Cloud Staging + Managed PostgreSQL/PostGIS/PITR + HA Redis + live external webhook & telephony verification, (3) Founder commercial policy approvals [Section W], and (4) CA/Tax/Legal sign-offs [Section X].)*

---

## Verification Evidence Taxonomy (Strict Separation of Proof Levels)

| Proof Category | Exact Verified Scope in Sprint 16.7 |
| :--- | :--- |
| **Implemented** | Migration `037` (COA `2090` + `refunds.manual_utr_number` / `uq_refunds_manual_utr`), COA `2090` manual COD bank-transfer staging & finance UTR confirmation (`confirmManualCodRefundDisbursement`), replacement of fake `200 OK` refund/dispute stubs in `adminCompatibilityRoutes.ts`, transactional `orders -> delivery_trips -> riders FOR UPDATE` rider assignment (`dispatchService.ts` + `adminCompatibilityRoutes.ts`), COD alias normalization in `orderService.ts`, unified 7-alias COD predicates (`deliveryCompletionService.ts`, `cancellationService.ts`, `inventoryService.ts`, `paymentService.ts`, `paymentReconciliationService.ts`), fail-closed `COD_ONLY_MODE` / `PAYMENT_MODE=none` route gate prior to `idempotency_keys` (`orderRoutes.ts`), `/ready` `payments.codOnlyMode` exposure (`app.ts`), 80-char `audit_logs.entity_id` guard in `rbac.ts`, Sprint 16.7 audit test suite (`tests/sprint16-7-cod-only-pilot-audit.test.ts`), real-services multi-instance COD pilot gate (`tests/integration/real-services.test.ts`), reconciled backend docs & runbooks (`04`, `06`), and this readiness report. |
| **Unit tested** | All **67** suites in `QCOM/backend/tests/run-all-tests.ts` executed in `75.44s` (`Job 145956589069`), including `sprint16-7-cod-only-pilot-audit.test.ts` (**7/7 groups**) and updated `sprint15-9-cod-cash-accountability.test.ts` (**8/8 groups**). |
| **Integration tested** | Cross-module Express + RBAC + Geo Lock DAG + COD Checkout + Dispatch/OTP + 3-stage SoD Remittance + Prorated Return QC + COA `2090`/`1020` UTR Refund + Double-Entry GL (`0.00` trial balance) executed across `run-all-tests.ts` (`Job 145956589069`) and real-DB/Redis integration (`Job 145956589240`). |
| **Real-service tested** | Executed live on isolated `postgis/postgis:16-3.4-alpine` (**PostgreSQL 16.4**, **PostGIS 3.4.3**) and `redis:7.0.15-alpine` (**Redis 7.0.15**) in CI Run `47609788512`, Job `145956589240`: Migrations `001–037`, `qcom_app_runtime` (`NOSUPERUSER`) runtime execution, `50/10` COD inventory race (`10` orders, `0` stock left), `100/20` capacity race (`20` admitted), emergency suspension race, duplicate 5-way `verify-otp` (`1 x 200`, `4 x 409`, `1` `cod_collections` row), return QC `PENDING` on `2090` -> concurrent UTR disbursement `[200, 409]`, 3-stage SoD remittance, Redis closed-connection PG fallback + reconnect recovery, PostGIS unforced planner (`239`/`1,000`/`10,000` polygons), `pg_dump`/`pg_restore`, and isolated PG `16.4` PITR drill. |
| **Multi-instance tested** | Executed live with **2 independent Express HTTP child processes** (`COD_ONLY_MODE=true`, `PAYMENT_MODE=none`) sharing live **PostgreSQL 16.4 + PostGIS 3.4.3** and **Redis 7.0.15** across `[PG16-16.7]` scenarios (`Job 145956589240`) and Sprint 16.6 Scenarios `8A–8K`. |
| **Docker verified** | Built `qcom-backend:ci-check` multi-stage `node:22-alpine` non-root (`USER node`) image (`Job 145956589069`): `0` npm prod audit vulnerabilities, `CONTAINER_MIGRATIONS_COUNT=37`, `CONTAINER_ESM_AND_IOREDIS_OK`, live `GET /health/ready` `200 READY` reporting `"codOnlyMode":true,"onlinePaymentsAvailable":false`, and `SIGTERM` graceful exit `0`. |
| **CI verified** | Verified GitHub Actions Run **`47609788512`** on commit `7271aed74b4b339391b6b357a805d45067777ca6`: both **`145956589069`** (`All 66 Test Suites & Infrastructure Verification` [executing 67 suites]) and **`145956589240`** (`Real-Services Integration Harness (PG 16 & Redis 7.0.15)`) finished with **`conclusion: "success"`**. |
| **Cloud staging verified** | **NOT VERIFIED.** No live cloud staging environment (Managed RDS/Cloud SQL + Multi-AZ PostGIS + Managed HA Redis + HTTPS ingress + external `ALERT_WEBHOOK_URL` sink + live telephony) was provisioned or exercised. |
| **Production verified** | **NOT VERIFIED.** Live production remains undeployed; `PAYMENT_MODE=none` and zero active commercial polygons remain enforced by policy. |

---

## A. Repository Baseline and Git History

- **Official Remote & Branch:** `https://github.com/theRawHawn/Q-Com-Backend.git`, branch `main`.
- **Verified Ancestor:** `2519c85bc4ed98a957cfe5eb8700795d6f8bb0c9` (Sprint 16.6.1 closure commit). No history rewrites, force-pushes, or destructive resets were executed (`git merge-base --is-ancestor 2519c85... HEAD` = `true`).
- **Workspace Discipline:** All modifications remained strictly confined to `QCOM/backend/**`. Zero edits occurred in protected frontend directories (`QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`), historical migrations (`001–036`), or `.github/workflows/ci.yml`.
- **Production Config Unchanged:** `PAYMENT_MODE=none` remains unchanged; `COD_ONLY_MODE` was only toggled inside isolated test harness execution (`sprint16-7-cod-only-pilot-audit.test.ts` and `real-services.test.ts` multi-instance workers) and never activated in production defaults.

---

## B. Complete Order Lifecycle Map (`orders.status` CHECK, Migration `031`)

PostgreSQL constraint `orders_status_check` (defined in `031_sprint16_0_pricing_gst_coupons_promotions.sql`) permits **14 distinct lifecycle states**:

```text
  [Checkout: POST /api/orders/create or /api/checkout]
     ├─ Pre-TX Gates: COD_ONLY_MODE / PAYMENT_MODE=none 503 gate (before idempotency_keys)
     ├─ COD Alias Norm: 'Pay on Delivery' | 'Cash on Delivery' | 'cash_on_delivery' | 'Pay on Jobsite' | 'cod' -> 'Pay on Delivery'
     ├─ Lock DAG: cities(SHARE) -> zones(SHARE) -> delivery_areas(UPDATE) -> sdaa(SHARE) -> merchants(SHARE)
     ├─ Inventory: store_inventory FOR UPDATE (COD deducts available stock immediately; online reserves)
     ▼
  placed
     ├──► cancelled        [cancellationService.ts: customer / seller / admin; restores stock & capacity once; 0 refund on unpaid COD]
     ▼ (seller accept / dispatch offer accept / admin assign-rider)
  accepted ──► picking ──► packed   (all transitionable to cancelled prior to delivery)
     ▼ (rider pickup confirm; trip PICKED_UP)
  out_for_delivery ──► arriving     (optional arrival leg)
     ▼ (rider POST /api/tasks/:taskId/verify-otp with 6-digit constantTimeCompare under row lock)
  delivered                         [terminal forward state; posts 1:1 cod_collections + Dr 1030 / Cr 2010 + rider floating cash]
     ▼ (POST /api/orders/:orderId/returns)
  return_requested
     ├──► return_rejected  [POST /api/returns/:returnId/review rejected]
     ▼ (POST /api/returns/:returnId/review approved)
  return_approved
     ▼ (POST /api/returns/:returnId/receive)
  return_picked_up
     ▼ (POST /api/returns/:returnId/qc-inspect -> 3-phase crash-safe QC)
  partially_returned / returned     [issues GST Credit Note + reverses subsidy 5040 + stages MANUAL_COD_BANK_TRANSFER PENDING on COA 2090]
     ▼ (Finance Admin: POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement with unique UTR)
  Refund COMPLETED                  [Dr 2090 / Cr 1020]
```

**Verified Transition & Financial Sync Properties:**
- **Row-Lock Order State Enforcement:** `orderService`, `cancellationService`, `dispatchService`, `deliveryCompletionService`, and `returnService` lock `orders` before dependent entities and respect top-down ordering (`orders -> delivery_trips -> riders`).
- **6-Digit Delivery OTP:** Generated via `crypto.randomInt(100000, 1000000)` on `orders.delivery_otp`, verified via `constantTimeCompare`, replay-blocked (`409`) after delivery.
- **Historical Financial Preservation:** Cancelled COD orders never trigger artificial bank/gateway refunds; delivered COD orders remain immutable against late cancellation races.

---

## C. Checkout and Serviceability Findings

- **Single-Source Authoritative Geo Resolution:** `serviceabilityService.assertCheckoutServiceable()` ignores client distance/zone claims and resolves strictly from WGS84 `(latitude, longitude)` against `cities -> operational_zones -> delivery_areas -> store_delivery_area_assignments -> merchants` using PostGIS `ST_Covers` and `ST_Distance`.
- **TOCTOU Lock DAG Integrity:** Quote-to-order drift (area version, boundary version, merchant assignment, capacity limit, or active status change) acquires `delivery_areas FOR UPDATE` and rejects stale quotes with `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED` before modifying inventory or coupon slots.
- **Zero-Trust Pricing Revalidation:** Unit prices, delivery/handling fees, coupon/promotion splits, and GST rules (`taxEngine.ts` + `bignumber.js`) are recalculated server-side with `409 PRICE_CHANGED` / `409 QUOTE_EXPIRED` enforcement.
- **Zero Pre-Activated Commercial Zones:** No real Bengaluru commercial boundaries exist in migrations or seeds; all verification uses synthetic isolated polygons.

---

## D. COD-Only Configuration Findings

- **Posture Audit (`src/config/env.ts`, `src/routes/orderRoutes.ts`, `src/modules/orders/orderService.ts`, `src/app.ts`):**
  - **Production Default (`PAYMENT_MODE=none`, `COD_ONLY_MODE=false`):** Unchanged in default configuration.
  - **Defect Found & Remediated (`DEF-16.7-05` & `DEF-16.7-03`):**
    1. Previously, `COD_ONLY_MODE=true` or `PAYMENT_MODE=none` rejections inside `orderService.createOrder()` occurred *after* `orderRoutes.ts` claimed a durable `idempotency_keys` record. Fixed in `orderRoutes.ts` so `evaluateCheckoutPaymentPolicy()` rejects non-COD attempts (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY` / `503 PAYMENT_GATEWAY_NOT_CONFIGURED`) *before* `idempotency_keys`, inventory, or coupon writes.
    2. Previously, `orderService.ts` stored raw client COD strings like `'cash_on_delivery'` (used by `customer-app`) without normalizing to `'Pay on Delivery'`, risking `orders` check/downstream filter mismatches. Normalized all recognized COD aliases (`isCodPaymentMethod`) to `'Pay on Delivery'` prior to `orders` insert.
    3. Added `payments.codOnlyMode` boolean to `/ready` and `/health/ready` readiness payloads (`src/app.ts`) so ops/clients can inspect active checkout posture cleanly without leaking internal secrets.
- **Gateway Neutrality Preserved:** Zero PSP SDKs added; `validateProductionSecurity()` still forbids `PAYMENT_MODE=mock` in `NODE_ENV=production`.

---

## E. COD Collection and Rider Cash Accountability

`codCashAccountabilityService.ts` + `deliveryCompletionService.ts` strictly separate the 9 business events required by Section 7:

1. **Customer COD Obligation:** `orders.payment_method = 'Pay on Delivery'` (server-normalized) and `orders.total_amount`.
2. **Actual Cash Collected (`cod_collections`):** Created 1:1 with `order_id` (`uq_cod_collections_order_id`) inside `completeDeliveryWithOtp` ONLY after valid 6-digit OTP verification and **server-derived** `orders.total_amount` (`allowPartial: true` rejected with `400 PARTIAL_COD_NOT_SUPPORTED`; client-supplied amounts ignored).
3. **Cash Held by Rider:** Materialized `riders.floating_cash_balance` reconciled by Check `13`–`13F` against COA `1030` net balance.
4. **Cash Submitted to Hub (`SUBMITTED`):** `cod_remittances` row linked via `cod_remittance_allocations`; liability (`floating_cash_balance` & COA `1030`) is **not** reduced on submission.
5. **Hub-Acknowledged Cash (`RECEIVED`):** Recorded by an independent operations/hub operator distinct from submitter/rider.
6. **Finance-Verified Remittance (`LIABILITY_CLEARED | SHORTAGE | EXCESS`):** Verified by a Finance/Super Admin distinct from both submitter and receiver; clears allocations and posts `Dr 1020 / Cr 1030`.
7. **Outstanding Rider Receivable (`1050`):** Created on escalated shortage disputes (`ESCALATED_TO_RECEIVABLE`).
8. **Disputed Amounts (`cod_cash_disputes`):** Tracks open `SHORTAGE` / `EXCESS` records; `active_cod_dispute_count > 0` blocks new COD dispatches (`409 RIDER_COD_RESTRICTED`).
9. **Reversed Transactions:** `POST /api/v1/settlements/cod/remittances/:id/reverse` posts compensating `COD_REVERSAL` batches without deleting/updating historical records.

- **Defect Remediated (`DEF-16.7-04`):** Unified 7-alias COD detection (`isCodPaymentMethod`) across `deliveryCompletionService.ts`, `cancellationService.ts`, `inventoryService.ts`, `paymentService.ts`, and `paymentReconciliationService.ts` (including SQL predicates in Checks `13`, `13B`, `13C`, `13F`) so `'cash_on_delivery'`, `'Pay on Jobsite'`, and `'cod'` receive identical COD collection, stock, cancellation, and reconciliation enforcement.

---

## F. Remittance and Separation-of-Duties Findings

- **Strict 3-Role SoD Enforced in Service + DB Constraints (`Migration 029/030` & `codCashAccountabilityService.ts`):**
  - Rider/Submitter cannot acknowledge physical hub receipt (`403 SELF_RECEIPT_FORBIDDEN`).
  - Submitter cannot verify (`403 SELF_VERIFICATION_FORBIDDEN`).
  - Hub receiver cannot verify (`403 RECEIVER_VERIFICATION_CONFLICT`).
  - One rider cannot submit collections belonging to another rider (`403` / collection ownership validation).
- **Shortage / Excess Accounting Verified:** Shortages credit only `verifiedAmount` against COA `1030` and leave shortfall on rider liability (`SHORTAGE` dispute -> `RECOVERED_CASH`, `RECOVERED_FROM_WALLET`, `ESCALATED_TO_RECEIVABLE` [`Dr 1050 / Cr 1030`], or `WRITTEN_OFF` [`Dr 5030`]); excesses credit `2080` Suspense (`EXCESS_RETURNED` / `EXCESS_ALLOCATED_TO_COLLECTION`).
- **Remittance Idempotency:** Protected by fail-closed Redis `codRemittanceRateLimiter` (`15 req/min`) and `uq_cod_remittances_idempotency`.

---

## G. Rider Dispatch and Delivery Findings

- **Defect Found & Remediated (`DEF-16.7-02B`):** Administrative manual assignment (`POST /api/admin/orders/:orderId/assign-rider` in `adminCompatibilityRoutes.ts` & `dispatchService.ts`) previously lacked a single-transaction top-down `FOR UPDATE` chain covering `orders`, `delivery_trips`, and `riders`, risking duplicate dispatch races or stale COD restriction checks.
  - **Fix Applied:** Wrapped admin manual assignment in a transaction locking `orders FOR UPDATE -> delivery_trips FOR UPDATE -> riders FOR UPDATE`, enforcing COD eligibility (`cod_restricted = FALSE`, `active_cod_dispute_count = 0`, ceiling / active override valid, `409 RIDER_COD_RESTRICTED` / `409 RIDER_CASH_LIMIT_EXCEEDED`), and rejecting terminal/unassignable order states cleanly.
- **Broadcast Claim & Reassignment Safety:** Rider app trip claims use atomic `UPDATE delivery_trips SET rider_id = $1, status = 'ACCEPTED' WHERE id = $2 AND rider_id IS NULL`. Reassignment preserves `cod_collections` 1:1 uniqueness on `order_id`, and a non-assigned rider cannot submit `verify-otp` (`403`).
- **Concurrent Delivery Completion Verified:** 5 parallel `verify-otp` requests against real PG16 produced strictly `1 x 200 OK` and `4 x 409 CONFLICT`, writing exactly `1` `cod_collections` row (`Job 145956589240`).

---

## H. Inventory and Capacity Concurrency Findings

- **COD Physical Stock Deduction & Reaper Defect Remediated (`DEF-16.7-04`):** `inventoryService.reapExpiredReservations()` was hardened so stale `RESERVED` records belonging to already-cancelled COD orders never corrupt physical inventory counts; duplicate line items merge deterministically before `store_inventory FOR UPDATE`.
- **Real PostgreSQL 16 + Multi-Instance Benchmarks (`Job 145956589240`, `[PG16-16.7]`):**
  - **50/10 COD Inventory Race:** `50` concurrent buyers competing across 2 Express HTTP workers (`COD_ONLY_MODE=true`) for `stock_count = 10` -> strictly `10` orders created, `0` remaining available stock, zero oversell.
  - **100/20 Delivery Area Capacity Race:** `100` concurrent COD checkouts competing across 2 Express HTTP workers for `max_concurrent_orders = 20` -> strictly `20` admitted (`200/201`), `80` rejected (`422 DELIVERY_CAPACITY_EXHAUSTED`), zero oversubscription (`wallMs=965.3ms`).
  - **Duplicate Cancellation Race:** Concurrent cancellations on the same COD order restore stock and area capacity strictly once.
  - **Redis Outage Fallback:** During simulated Redis disconnect (`client.disconnect()`), `serviceabilityService.checkServiceability()` fell back cleanly to authoritative PG16 PostGIS queries without corrupting stock or capacity, while sensitive rate limiters stayed fail-closed (`503`).

---

## I. Cancellation and Refund Integrity Findings

- **Critical P0 Defect Found & Remediated (`DEF-16.7-01`):**
  - **Root Cause:** `refundService.ts`, `ledgerService.ts`, and `sellerSettlementService.ts` previously minted synthetic `providerRefundId = 'cod_bank_rfnd_*'`, marked COD return refunds immediately `'COMPLETED'`, and credited Bank Operating `1020` (`COD_REFUND` / unwind batch) automatically during QC even though **no payout gateway is integrated (`PAYMENT_MODE=none`)**.
  - **Business Risk:** Ledger `1020` cash balance dropped immediately before any real bank transfer occurred, misstating bank cash and falsely reporting completed refunds to finance/customers.
  - **Remediation Implemented (`Migration 037`, `refundService.ts`, `ledgerService.ts`, `sellerSettlementService.ts`, `refundRoutes.ts`):**
    1. Added COA **`2090`** (*Customer Refund Payable — Manual COD Disbursement*, `LIABILITY`, `CREDIT`) and `refunds.{manual_utr_number, manual_disbursement_channel, disbursed_by, disbursement_notes}` + partial unique index `uq_refunds_manual_utr`.
    2. Return QC on collected COD orders now stages refund as `status = 'PENDING'`, `provider_id = 'MANUAL_COD_BANK_TRANSFER'`, crediting **`2090`** inside the return unwind journal batch instead of `1020`. Uncollected COD cancellations/non-delivered orders issue zero cash refunds.
    3. Finance/Super Admin executes real external NEFT/IMPS/UPI payout offline and confirms via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement` (or `/api/admin/refunds/:id/approve` with `{ utrNumber }`), transitioning `PENDING -> COMPLETED`, recording `disbursed_by`, enforcing unique `utrNumber` (`409 DUPLICATE_UTR_NUMBER` on reuse), and posting balanced `Dr 2090 / Cr 1020`.
- **Critical P0 Defect Found & Remediated (`DEF-16.7-02A`):**
  - **Root Cause:** Legacy admin compatibility routes (`POST /api/admin/refunds/:id/{approve,reject,hold,retry}` and dispute resolution in `adminCompatibilityRoutes.ts`) returned static `{ success: true }` `200 OK` responses without touching PostgreSQL `refunds` or `cod_cash_disputes`.
  - **Remediation Implemented:** Replaced stubs with authoritative transactional validation (`400 MISSING_UTR_NUMBER` when approving manual COD refund without UTR; real state persistence & conflict checks for reject/hold/retry/disputes).
- **Concurrency Proof (`Job 145956589240`):** Simultaneous `confirm-cod-disbursement` calls with same/distinct keys against real PG16 produced strictly `[200, 409]`, zero double-payout, and exact clearing of COA `2090`.

---

## J. Financial Ledger Integrity Findings

- **Double-Entry Invariant (`Total Debits == Total Credits`):** Verified across all unit/integration suites (`67/67`) and after the full multi-instance `[PG16-16.7]` concurrency workload (`glTrialBalanceDiff = 0`).
- **Immutability Enforced (`LEDGER_IMMUTABLE` + `NOSUPERUSER qcom_app_runtime`):** `UPDATE`, `DELETE`, and `TRUNCATE` rejected by trigger + privilege revocations (`42501`) on `ledger_journal_batches`, `general_ledger_entries`, `seller_ledgers`, and `rider_ledgers`.
- **COA Accounts Verified End-to-End:** `1020` (Bank Operating), `1030` (Rider COD Cash), `1040` (Seller Clawback), `1050` (Rider Shortage Receivable), `2010` (Customer Escrow/COD Payable), `2020` (Seller Payable), `2030` (Rider Wallet), `2040` (GST-TCS Sec 52), `2050` (TDS Sec 393/194-O), `2060` (Logistics TDS), `2070` (Output GST Fee), `2080` (Excess COD Suspense), `2090` (Manual COD Refund Payable), `4010/4020/4030` (Revenues), `5010` (Logistics Expense), `5030` (Cash Variance Write-Off), `5040` (Platform Coupon Subsidy Grant/Reversal).
- **Check `1–14J` Reconciliation (`getReportingPool()`):** Read-only checks verify COD custody, GL vs rider balance drift, invoice/credit-note GST accuracy, COA `5040` subsidy unwinds, and `2090` liability integrity across all 7 COD aliases.

---

## K. Emergency Operational Controls

- **Hierarchy Controls Audited:**
  - City suspension (`SUPER_ADMIN`, `POST /api/v1/admin/geo/cities/:cityId/status`).
  - Zone & Delivery-Area suspension (`POST /api/v1/admin/geo/delivery-areas/:areaId/status`).
  - Store deactivation/pause (`DELETE /api/admin/sellers/:id`, `POST /api/admin/sellers/:id/suspend`, `PATCH /api/v1/admin/geo/delivery-areas/:areaId/stores/:merchantId`).
  - Dynamic capacity tightening (`maxConcurrentOrders`), rider `cod_restricted`, and `COD_ONLY_MODE`.
- **Concurrent Checkout + Emergency Suspension Race (`Job 145956589240`):**
  - While `8` concurrent COD checkouts executed across 2 workers, an admin suspended the delivery area (`SUSPENDED`). Every checkout completing after suspension lock acquisition was deterministically rejected (`422 DELIVERY_AREA_INACTIVE`), `geo:catalog_version` incremented immediately across both HTTP instances, existing active/in-flight orders remained undisturbed, stock/capacity of prior orders remained intact, and the suspension event persisted in `geographic_audit_events`.

---

## L. Administrative Security and Auditability Findings

- **Zero-Trust Auth & Isolation:** JWT `token_version` + `auth_sessions` check on HTTP and `/ws/v1`, fail-closed `allowedCityIds` scoping (`403 FORBIDDEN_CITY_ACCESS`), `SUPER_ADMIN`/`FINANCE_ADMIN` restriction on `confirm-cod-disbursement`, object ownership (`requireOrderOwnership`, `requireMerchantOwnership`, `requireRiderOwnership`), and UUID validation (`400 INVALID_ID`).
- **Defect Found & Remediated (`DEF-16.7-06`, `src/middleware/rbac.ts`):**
  - **Root Cause:** `rbac.ts` wrote full endpoint paths (e.g., `/admin/refunds/<36-char-uuid>/confirm-cod-disbursement`) directly into `audit_logs.entity_id VARCHAR(80)` when logging unauthorized RBAC denials. Strings exceeding 80 characters failed `VARCHAR(80)` validation cleanly inside catch, silently dropping the denial audit row.
  - **Fix Applied:** Truncated `entityId` to `.slice(0, 80)` while keeping full endpoint/request metadata in `audit_logs.new_state` / `metadata` (verified in `sprint16-7-cod-only-pilot-audit.test.ts` Group 5/6).
- **Sensitive Redaction Verified:** Logs and `audit_logs` scrub OTPs, passwords, tokens, PANs, bank accounts, and UPI VPAs automatically.

---

## M. Frontend / API Compatibility Findings (Read-Only Inspection — Zero Frontend Files Modified)

Read-only inspection of `QCOM/customer-app/src/**`, `QCOM/admin-portal/src/**`, and `QCOM/delivery-app/**` identified **6 compatibility blockers** requiring a dedicated frontend alignment sprint prior to commercial pilot launch (backend protection verified in place for all 6):

| App | Observed File & Line | UI Expectation / Behavior | Backend Actual Contract | Risk & Mitigation Status |
| :--- | :--- | :--- | :--- | :--- |
| **Customer App** | `QCOM/customer-app/src/components/CartPage.tsx:84`, `CartDrawer.tsx:58,346` | Defaults checkout `paymentMethod` to `'Instant UPI'` and renders `'Corporate Card'` / `'Trade Credit (Net 30)'` without checking `GET /ready` (`payments.codOnlyMode`). | Backend `COD_ONLY_MODE=true` / `PAYMENT_MODE=none` rejects non-COD checkout with `503 ONLINE_PAYMENT_DISABLED_COD_ONLY`. | **Commercial Blocker:** Customers hitting default Pay fail at checkout unless frontend hides online methods when `codOnlyMode === true`. Backend safe (`503`). |
| **Customer App** | `QCOM/customer-app/src/App.tsx:636` | Maps `'Pay on Jobsite'` to `'cash_on_delivery'` and everything else to `'online'`. | `orderService.ts` now normalizes `'cash_on_delivery'` / `'Pay on Jobsite'` to `'Pay on Delivery'` (fixed `DEF-16.7-03`), while `'online'` is safely blocked (`503`). | Backend COD placement fixed; non-COD `'online'` blocked cleanly until UI restricts choices. |
| **Customer App** | `QCOM/customer-app/src/components/OrderTrackingModal.tsx:688` | Falls back to `'4614'` (4-digit placeholder) if `order.deliveryOtp` is absent. | Backend enforces uniform **6-digit numeric OTP** (`crypto.randomInt(100000, 1000000)`). | UI display discrepancy; must remove `'4614'` fallback and render backend 6-digit OTP verbatim. |
| **Customer App** | `QCOM/customer-app/src/components/OrderHistoryPage.tsx:387` | Unconditionally displays `"Paid ₹{order.total} via {order.paymentMethod}"`. | Unpaid `Pay on Delivery` orders are unpaid cash obligations until OTP delivery + `cod_collections`. | Misleading UX copy on unpaid/cancelled COD orders; UI should distinguish `"Cash on Delivery due"` vs paid. |
| **Admin Portal** | `QCOM/admin-portal/src/components/admin/ServiceAreasConfig.tsx:95,131,199` | Calls legacy static `/api/admin/service-areas` routes instead of `/api/v1/admin/geo/{cities,zones,delivery-areas}`. | PostGIS 4-tier hierarchy and emergency suspension live at `/api/v1/admin/geo/*`. | Admin UI cannot manage PostGIS geofences or suspend zones via UI without updating API client. |
| **Admin Portal** | `QCOM/admin-portal/src/components/admin/PaymentsAndRefunds.tsx:141,519`, `RefundActionModal.tsx:222` | Uses status `'REJECTED'` and lacks a bank `utrNumber` input field on manual COD refund approvals. | Backend refund status uses `'FAILED'` and rejects manual COD approval without `utrNumber` (`400 MISSING_UTR_NUMBER`). | **Safely Gated:** Real admin cannot accidentally fake-complete a COD refund from UI; UI update needed to capture `utrNumber`. |
| **Delivery App** | `QCOM/delivery-app/` (`architect.md`, `design.md`, `index.html`, `memory.md`) | Planning specs only; no React application source directory exists in repo yet. | Rider APIs (`/api/qrider/*`, `/api/tasks/:taskId/verify-otp`, `/api/v1/settlements/cod/remittances`) are implemented in backend. | Delivery rider client runtime must be built/verified against backend endpoints before field rollout. |

---

## N. Idempotency and Retry Verification

- **PostgreSQL `idempotency_keys` (`payload_hash` SHA-256 fingerprint):** Verified on `POST /api/orders/create`, `POST /api/v1/settlements/cod/remittances`, `POST /api/v1/admin/refunds/issue`, and `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement`.
- **Fail-Closed Pre-Check Ordering:** Online-rejected attempts (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY`) never consume or poison caller `Idempotency-Key` records (`orderRoutes.ts`).
- **At-Least-Once Financial Safety:** Duplicate HTTP retries with matching fingerprint replay exact original response; conflicting body throws `422 IDEMPOTENCY_PAYLOAD_MISMATCH`; concurrent `verify-otp` throws `409`; concurrent `confirm-cod-disbursement` throws `409 REFUND_ALREADY_DISBURSED` / `409 DUPLICATE_UTR_NUMBER`; ledger journal batches enforce `transaction_reference` + `payload_hash` uniqueness.

---

## O. Performance and Resilience Results (Synthetic CI — NOT Production Capacity)

*Disclaimer: The throughput and latency metrics below were measured on shared GitHub Actions runners against local Docker PG 16.4 and Redis 7.0.15 containers with synthetic fixtures. They demonstrate absence of lock leaks, connection starvation, and memory growth under controlled test contention—they do **not** represent production cloud SLA capacity.*

| Benchmark Suite (`Job 145956589240`) | Concurrency / Volume | Throughput (`rps`) | `p50` | `p95` | `p99` | Errors / Invariant Outcome |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`[PG16-16.7]` 100/20 COD Capacity Race (2 Express Workers)** | `100` reqs vs cap `20` | `103.6 rps` (`965.3ms` wall) | `924.17ms` | `954.11ms` | `958.65ms` | `20` admitted (`200/201`), `80` rejected `422`, `0` 5xx |
| **`[PG16-16.6]` Unforced PostGIS Planner @ `239` Polygons** | `48` uncached (`conc=12`) | `880.4 rps` | `8.82ms` | `20.23ms` | `22.71ms` | `idx_geo_boundary_versions_geom_gist` + `idx_delivery_areas_active_boundary` (`0.13ms` DB exec) |
| **`[PG16-16.6]` Unforced PostGIS Planner @ `1,000` Polygons** | `48` uncached (`conc=12`) | `948.3 rps` | `9.07ms` | `20.23ms` | `20.23ms` | Unforced GiST `Index Scan` (`0.17ms` DB exec, `0` seq scans) |
| **`[PG16-16.6]` Unforced PostGIS Planner @ `10,000` Polygons** | `48` uncached (`conc=12`) | `866.4 rps` | `9.48ms` | `19.65ms` | `21.22ms` | Unforced GiST `Index Scan` (`0.225ms` DB exec, `0` seq scans) |
| **`[PG16-16.5]` 220-Polygon Serviceability** | `120` concurrent checks | — | `8.3ms` | `17.95ms` | `61.0ms` | GiST EXPLAIN `0.092ms` |
| **`[PG16-16.4]` Load / Burst / Soak** | `150` base / `180` burst (`conc=45`) / `5,477` soak (`3.2s`) | `1,200` / `1,208` / `1,697 rps` | `10.73ms` / `20.27ms` | `23.43ms` / `128.32ms` | `32.39ms` / `132.25ms` | `0` 5xx, `leakDetected=false`, `poolExhaustionDetected=false`, `glTrialBalanceDiff=0` |
| **`[PG16-16.3]` Outbox Batch & HTTP Baseline** | `120` reqs (`conc=15`), `50` outbox events | `750 rps` / `714.29 ev/s` | `13.85ms` | `54.55ms` | `66.69ms` | `0` 5xx (`http5xxCount=0`) |

- **Rate Limiter & Backpressure Controls Verified:** Sensitive mutations (`auth`, `otpVerify`, `order`, `paymentMutation`, `codRemittanceVerification`, `pricingCouponReturn`, `adminSensitive`) use fail-closed Redis sliding-window limiters returning `503 RATE_LIMIT_UNAVAILABLE` if Redis fails; PG `statement_timeout` (`57014`), explicit `pg.Pool` timeouts (`max=10`, `idle=30s`, `acquire=5s`), `HTTP_REQUEST_TIMEOUT_MS=30000`, and `SHUTDOWN_DRAIN_TIMEOUT_MS=15000` prevent unbounded queueing.

---

## P. Real PostgreSQL 16.4 / PostGIS 3.4.3 / Redis 7.0.15 Test Evidence

All executed live in CI **Run `47609788512`, Job `145956589240`** (`Real-Services Integration Harness`):

1. **Multi-Instance COD-Only Gate (`[PG16-16.7]` — 2 Express HTTP Workers, `COD_ONLY_MODE=true`, `PAYMENT_MODE=none`):**
   - `/ready` & `/health/ready`: `payments.codOnlyMode === true`, `onlinePaymentsAvailable === false`.
   - Non-COD `'Instant UPI'`: `503 ONLINE_PAYMENT_DISABLED_COD_ONLY` with zero DB side effects (`0` `idempotency_keys`, `0` stock/coupon writes).
   - `50/10` COD Inventory Race across workers -> `10` orders, `0` remaining stock.
   - `100/20` Delivery Area Capacity Race across workers -> `20` orders (`p50=924.17ms`, `p95=954.11ms`, `rps=103.6`).
   - Emergency Area Suspension (`SUSPENDED`) concurrent with `8` checkouts -> subsequent checkout fails deterministically with `422`.
   - Duplicate Delivery OTP (`5` parallel `verify-otp`) -> `1 x 200`, `4 x 409`, `1` `cod_collections` row.
   - Return QC (`RETURN_QC_IN_PROGRESS` -> `partially_returned`) + Manual COD Refund `PENDING` on COA `2090` + concurrent `confirm-cod-disbursement` -> `[200, 409]`, `1020` credited once, duplicate UTR blocked (`uq_refunds_manual_utr`).
   - 3-Stage SoD Remittance across separate actors/workers (`SUBMITTED -> RECEIVED -> LIABILITY_CLEARED`) + global PG16 GL trial balance check -> `diff === 0`.
   - Redis Closed Fallback -> `serviceabilityService.checkServiceability()` fell back cleanly to PG16, then Redis `7.0.15` reconnected cleanly.
2. **Database Roles, Migration & Backup/PITR (`[PG16-16.3]` & `[PG16-16.6]`):**
   - Fresh `NOSUPERUSER qcom_migrator` `001–037` bootstrap & explicit `035 -> 036/037` upgrade verified; `qcom_app_runtime` denied DDL & historical `DELETE`/`UPDATE` (`42501`).
   - PostGIS `pg_dump`/`pg_restore`: `568,953 bytes`, `bvCount=223`, `constraints=579`, `indexes=326`, `triggers=12`, `functions=782`, corrupted dump rejected cleanly.
   - Isolated PG `16.4` Container WAL/PITR Drill: `baseBackupDurationMs=2250`, `pitrRecoveryDurationMs=1778`, `walSegmentsArchivedCount=7`, `walArchiverFailedCount=0`, `postTargetBatchExcluded=true`, `glDoubleEntryBalanced=true`.

---

## Q. Docker and CI Results

- **GitHub Actions Run `47609788512` (Head Code Commit `7271aed74b4b339391b6b357a805d45067777ca6`):**
  - **Job `145956589069` (`All 66 Test Suites & Infrastructure Verification`):** `completed / success` (`2026-12-06T04:45:54Z` – `04:48:20Z`).
    - `npm audit --omit=dev --audit-level=high`: `found 0 vulnerabilities`.
    - Migrations `001–037` applied on PG `16.4` + PostGIS `3.4.3`, `run-all-tests.ts` passed **67/67 suites in `75.44s`**.
    - Root & backend `tsc --noEmit`, `lint`, `build`, `build:dist` passed.
    - Docker image (`QCOM/backend/Dockerfile`, `node:22-alpine`, non-root `USER node`): `CONTAINER_MIGRATIONS_COUNT=37`, `CONTAINER_ESM_AND_IOREDIS_OK`, live `GET /health/ready` returned `200 READY` (`"payments":{"status":"UNCONFIGURED","onlinePaymentsAvailable":false,"codOnlyMode":true}`), and `SIGTERM` shutdown exited cleanly with `CONTAINER_GRACEFUL_SHUTDOWN_EXIT_CODE=0`.
  - **Job `145956589240` (`Real-Services Integration Harness (PG 16 & Redis 7.0.15)`):** `completed / success` (`2026-12-06T04:45:54Z` – `04:47:22Z`).
- **Environment Scope Disclosure:**
  - `Cloud staging verified`: **NOT VERIFIED** (no live cloud staging deployment performed).
  - `Production verified`: **NOT VERIFIED** (no production cloud provisioning performed).

---

## R. Actual Defects Discovered

| ID | Priority | Exact Source File(s) | Defect & Root Cause | Business / Financial Impact |
| :--- | :--- | :--- | :--- | :--- |
| **`DEF-16.7-01`** | **P0** | `refundService.ts`, `ledgerService.ts`, `sellerSettlementService.ts`, `seedData.ts`, `037` | Collected COD return refunds immediately fabricated `cod_bank_rfnd_*` reference, set status `COMPLETED`, and credited Bank `1020` without any payout gateway or manual UTR proof. | Overstated bank cash payouts; falsely marked customer refunds completed before finance paid money. |
| **`DEF-16.7-02A`** | **P0** | `src/routes/adminCompatibilityRoutes.ts` | Legacy admin `/refunds/:id/{approve,reject,hold,retry}` and dispute resolution routes returned static `200 OK` mocks without mutating DB state or validating UTRs. | Admin operators could click refund/dispute actions believing DB updated while nothing changed or no UTR was captured. |
| **`DEF-16.7-02B`** | **P0/P2** | `src/modules/dispatch/dispatchService.ts`, `src/routes/adminCompatibilityRoutes.ts` | Manual `assign-rider` lacked single-transaction `orders -> delivery_trips -> riders FOR UPDATE` lock chain with COD restriction/cash-ceiling checks. | Concurrent admin assignments or rider restriction flips could double-assign or dispatch COD-blocked riders. |
| **`DEF-16.7-03`** | **P1** | `src/modules/orders/orderService.ts` | Customer app submits `'cash_on_delivery'` / `'Pay on Jobsite'`, which were stored unnormalized instead of canonical `'Pay on Delivery'`. | Risked downstream COD reporting/filter drift or constraint mismatches at checkout. |
| **`DEF-16.7-04`** | **P1** | `deliveryCompletionService.ts`, `cancellationService.ts`, `inventoryService.ts`, `paymentService.ts`, `paymentReconciliationService.ts` | Incomplete COD string alias checks across services and Check `13–13F` SQL queries; `reapExpiredReservations()` lacked guard for already-cancelled COD orders. | Inconsistent COD enforcement across valid COD aliases (`cod`, `Pay on Jobsite`, `cash_on_delivery`) and risk of stock drift on expired reservation sweeps. |
| **`DEF-16.7-05`** | **P1** | `src/routes/orderRoutes.ts`, `src/app.ts` | Non-COD checkout rejection under `COD_ONLY_MODE`/`PAYMENT_MODE=none` occurred *after* `idempotency_keys` insertion; `/ready` omitted `payments.codOnlyMode`. | Poisoned caller `Idempotency-Key` records on rejected online checkouts and hid `COD_ONLY_MODE` status from `/ready` probes. |
| **`DEF-16.7-06`** | **P3** | `src/middleware/rbac.ts` | Denial auditing passed unbounded UUID endpoint paths into `audit_logs.entity_id VARCHAR(80)`. | Silently dropped security denial audit entries on long routes such as `/admin/refunds/:uuid/confirm-cod-disbursement`. |
| **`DEF-16.7-07`** | **P3** | `QCOM/backend/*.md`, `runbooks/04,06` | Multiple backend docs still referenced `"4-digit delivery OTP"`, legacy status lists, `"instant COD bank refunds"`, or old `66` suite / `036` migration counts. | Operational & engineering ambiguity during manual COD refund/SOP triage. |

---

## S. Remediations Implemented

1. **Migration `037_sprint16_7_cod_pilot_safety.sql` + COA `2090` Manual COD Refund Workflow:** Seeded COA `2090` (`Customer Refund Payable (Manual COD Disbursement)`) in `037` and `seedData.ts`; added `manual_utr_number`, `manual_disbursement_channel`, `disbursed_by`, `disbursement_notes`, and partial unique index `uq_refunds_manual_utr`. Updated `refundService.ts`, `ledgerService.ts`, `sellerSettlementService.ts`, and `refundRoutes.ts` so COD return refunds stage as `PENDING` under `MANUAL_COD_BANK_TRANSFER` on COA `2090` and clear `Dr 2090 / Cr 1020` exclusively on `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement` (`SUPER_ADMIN`/`FINANCE_ADMIN` + unique UTR).
2. **Real Transactional Admin Refund/Dispute & Atomic `assign-rider` Endpoints (`adminCompatibilityRoutes.ts`, `dispatchService.ts`):** Eliminated fake `200 OK` stubs; `/admin/refunds/:id/approve` delegates to `refundService` requiring `utrNumber`; `/assign-rider` runs inside `orders -> delivery_trips -> riders FOR UPDATE` enforcing COD restriction & floating cash rules.
3. **Canonical COD Normalization & Pre-Idempotency Gate (`orderService.ts`, `orderRoutes.ts`, `app.ts`):** Normalized supported COD aliases to `'Pay on Delivery'`; enforced `503 ONLINE_PAYMENT_DISABLED_COD_ONLY` / `503 PAYMENT_GATEWAY_NOT_CONFIGURED` prior to `idempotency_keys` writes; surfaced `payments.codOnlyMode` on `/ready`.
4. **Unified 7-Alias COD Predicates & Reaper Safety:** Synchronized `isCodPaymentMethod` and all Check `13–13F` SQL predicates (`deliveryCompletionService.ts`, `cancellationService.ts`, `inventoryService.ts`, `paymentService.ts`, `paymentReconciliationService.ts`).
5. **RBAC Audit Entity Bound (`rbac.ts`):** Bounded `entityId` to 80 chars so unauthorized attempts against UUID admin endpoints persist reliably.
6. **Comprehensive Audit & Concurrency Regression Coverage:** Added `tests/sprint16-7-cod-only-pilot-audit.test.ts` (7 groups) and `[PG16-16.7]` 2-process Express harness in `tests/integration/real-services.test.ts`, and updated `tests/sprint15-9-cod-cash-accountability.test.ts` to assert COA `2090` staging & UTR confirmation.

---

## T. Exact Files and Migrations Modified (`QCOM/backend/**` Only)

Zero edits to `QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`, `.github/workflows/ci.yml`, or historical migrations `001–036`.

- **New Migration (1):**
  - `QCOM/backend/migrations/037_sprint16_7_cod_pilot_safety.sql`
- **Backend Source & Seed Updates (16):**
  - `QCOM/backend/seeds/seedData.ts`
  - `QCOM/backend/src/app.ts`
  - `QCOM/backend/src/middleware/rbac.ts`
  - `QCOM/backend/src/modules/delivery/deliveryCompletionService.ts`
  - `QCOM/backend/src/modules/dispatch/dispatchService.ts`
  - `QCOM/backend/src/modules/inventory/inventoryService.ts`
  - `QCOM/backend/src/modules/ledger/ledgerService.ts`
  - `QCOM/backend/src/modules/orders/cancellationService.ts`
  - `QCOM/backend/src/modules/orders/orderService.ts`
  - `QCOM/backend/src/modules/payments/paymentService.ts`
  - `QCOM/backend/src/modules/payments/refundService.ts`
  - `QCOM/backend/src/modules/reconciliation/paymentReconciliationService.ts`
  - `QCOM/backend/src/modules/settlements/sellerSettlementService.ts`
  - `QCOM/backend/src/routes/adminCompatibilityRoutes.ts`
  - `QCOM/backend/src/routes/orderRoutes.ts`
  - `QCOM/backend/src/routes/refundRoutes.ts`
- **Tests Added / Updated (4):**
  - `QCOM/backend/tests/sprint16-7-cod-only-pilot-audit.test.ts` *(Suite 67, Groups 1–7)*
  - `QCOM/backend/tests/sprint15-9-cod-cash-accountability.test.ts`
  - `QCOM/backend/tests/integration/real-services.test.ts`
  - `QCOM/backend/tests/run-all-tests.ts`
- **Documentation, Runbooks & Closure Report Updated (17):**
  - `QCOM/backend/PRD.md`, `ARCHITECTURE.md`, `DATABASE.md`, `API.md`, `AUTH.md`, `FEATURES.md`, `INTEGRATIONS.md`, `TESTING.md`, `DEBUGGING.md`, `DEPLOYMENT.md`, `orders.md`, `payments.md`, `settlement.md`, `delivery.md`
  - `QCOM/backend/runbooks/04-refund-recovery.md`, `QCOM/backend/runbooks/06-cod-reconciliation.md`
  - `QCOM/backend/SPRINT_16_7_COD_ONLY_PILOT_READINESS_AND_OPERATIONAL_SAFETY_REPORT.md` *(this report)*

---

## U. Git Commits and GitHub Actions Run IDs

| Commit SHA (`origin/main`) | Summary | Verified CI Run / Status |
| :--- | :--- | :--- |
| `2519c85bc4ed98a957cfe5eb8700795d6f8bb0c9` | Sprint 16.6.1 Baseline | Verified Baseline |
| `eefef5dd287affbc2a1d79c2fd55445e69bd2120` | Sprint 16.7 backend COD-only safety fixes, Migration `037`, audit suite (`67/67`), PG16 harness | Superseded by test-fixture fixes below |
| `5252cd64a08750a86a498ac7ae320fadcbc3128b` | Constrained test city `max_delivery_distance_meters <= 100000` & isolated synthetic rider | CI Run diagnosed `MERCH-BLR-01` coordinates & `GREEN` KYC constraint |
| `5b3f604` | Aligned synthetic rider `kyc_status = 'GREEN'` | Fixed rider constraint in integration setup |
| **`7271aed74b4b339391b6b357a805d45067777ca6`** | Reset `MERCH-BLR-01` PostGIS point to `(12.925, 77.705)` in `real-services.test.ts` | **CI Run `47609788512` — BOTH JOBS `completed: success`** (`Job 145956589069` & `Job 145956589240`) |
| *Docs & Report Sync Commit (Current)* | Reconciled 14 docs + 2 runbooks + this Sprint 16.7 Report | Pushed to `origin/main` and monitored cleanly |

---

## V. Remaining Technical Limitations

1. **Frontend Client Alignment Pending:** `customer-app` defaults to `'Instant UPI'`, displays `'4614'` OTP placeholder, and renders `'Paid ₹...'` on unpaid COD; `admin-portal` calls deprecated `/api/admin/service-areas`, lacks UTR capture on manual COD refund approval, and mismatches `'REJECTED'` vs `'FAILED'`; `delivery-app` has no React implementation in the repository yet.
2. **No Live Cloud Staging / Managed Infra Verified Here:** Real Managed Multi-AZ PostgreSQL 16 + PostGIS (`>= 3.4` + off-region encrypted WAL PITR), Managed HA Redis `>= 7.0.15`, HTTPS load-balancer termination, external `ALERT_WEBHOOK_URL` sink, and production SMS telephony provider remain unprovisioned.
3. **Gateway-Neutral Manual COD Refunds Only:** Returned COD orders require manual NEFT/IMPS/UPI bank disbursement by Finance Staff + manual UTR entry (`confirm-cod-disbursement`); no automated bank payout API is integrated (`PAYMENT_MODE=none`).
4. **Honest `irn: null` e-Invoicing:** `EINVOICING_ENABLED=false` emits `irn: null` unless NIC IRP credentials/onboarding are enabled per statutory turnover applicability.

---

## W. Founder Decisions Required — Explicit Business Policies Pending Approval

Do **not** launch commercially until the Founder and Operations Lead explicitly sign off on each missing commercial/operational policy below (zero arbitrary thresholds have been hardcoded as launch policy):

1. **Exact Bengaluru Pilot Polygon:** Approved GeoJSON boundary coordinates, launch city/zone/area codes, and inclusion/exclusion streets (`Runbook 14` dry-run).
2. **Participating Stores:** Approved dark stores / partner kirana merchant IDs, physical WGS84 coordinates, GSTIN/Composition verification, and opening catalogs.
3. **Initial Delivery Hours:** Authoritative operating window (`IST` start/end hours) per delivery area and holiday schedule.
4. **Maximum Order Volume & Operational Capacity:** Initial `maxConcurrentOrders` and rolling `maxOrdersPerWindow` per store/area during soft launch vs expansion.
5. **Maximum COD Order Value:** Per-order COD cart cap (INR) and cumulative open COD orders allowed per unverified customer.
6. **Rider Cash-Holding Limits:** Confirmation or revision of soft alert threshold (currently default `₹2,000`) and hard dispatch ceiling (`₹2,500`) plus temporary override governance.
7. **Cash Remittance Frequency:** Mandatory end-of-shift / 24-hour hub deposit cutoff times, overdue escalation SLAs, and hub cash-handling limits.
8. **Customer Cancellation Policy:** Cutoffs (`placed` vs `accepted`/`picking`/`packed` vs `out_for_delivery`), repeat COD cancellation velocity blocks, and cancellation fee rules (if any).
9. **Failed-Delivery Policy:** Customer-unavailable wait timer at doorstep, re-attempt vs mandatory RTS rule, and merchant return-to-shelf condition checks.
10. **COD Customer Refund Policy:** Manual bank transfer SLA (T+X business days), mandatory customer bank/VPA KYC collection mechanism, and minimum refund threshold / store-credit option (if ever offered).
11. **Seller Settlement Policy:** Payout cadence (`T+N` days post-delivery / post-return window), return clawback holdback percentage, and negative-balance dispute escalation.
12. **Customer Support Escalation Process:** Tier-1/Tier-2 refund, wrong-item, cash-dispute, and missing-rider escalation matrix and SLAs.
13. **Emergency Suspension Authority:** Named on-call roles authorized to suspend zones/cities/stores (`Runbook 14`), trigger `COD_ONLY_MODE` toggle, or freeze rider payouts.
14. **Initial Pilot Staffing & Operational Responsibilities:** Named City Ops Lead, Hub Cash Custodians, Independent Finance Verifiers (strictly separate people for SoD!), and Customer Support roster.

---

## X. CA / Tax / Legal Decisions Required

1. **GST on Cancelled / Uncollected / Failed-Delivery COD Orders:** Tax treatment of delivery/handling fee forfeiture (SAC `9968`/`9985`) or restocking fees when no COD cash is collected.
2. **Section 34 CGST Credit Notes & Return Tax Reversals:** Verification of sequential partial-return proration rounding, intra-state CGST+SGST vs inter-state IGST Place of Supply rules, and verified HSN/SAC master completeness across launch SKUs.
3. **Manual COD Return Refund Bank Transfers (COA `2090` -> `1020`):** Customer bank account / UPI VPA verification requirements, TDS/banking audit trail (`utrNumber` retention), and accounting policy / statutory limitation period for unclaimed `2090` COD refund payables.
4. **Section 194-O / Section 393 (Income-tax Act, 2025) & Section 52 CGST-TCS on COD:** Written CA confirmation on taxable base, gross GMV withholding computation, and monthly filing reconciliation for pure-COD marketplace flows settled between rider -> hub -> platform -> merchant.
5. **Rider Cash Shortages (`1050` / `5030`) & Wallet Recovery:** Labor/contractor legality and tax deductibility of employee/gig-partner cash variance deductions and write-offs (`Dr 5030`).
6. **e-Invoicing (IRP) Applicability:** Turnover threshold assessment under GST Notification rules (`EINVOICING_ENABLED=false` stays `irn: null` until statutory trigger applies).
7. **DPDP Act Retention & Privacy Notice:** Legal/DPO approval of COD collection receipts, dispute logs, UTR disbursement audit records, and statutory tax retention holds blocking immediate erasure under active liabilities (`409 ERASURE_BLOCKED_ACTIVE_LIABILITIES`).

---

## Y. Final Pilot-Readiness Decision

### **Gate B — APPROVED WITH CONDITIONS — STAGING ONLY**

**Decision Rationale (Strict Evidence Basis):**
1. **Why NOT Gate C (Not Approved):** Every backend business, financial ledger (`0.00` global trial balance, `LEDGER_IMMUTABLE`), COD 9-event cash accountability, 3-stage SoD remittance, manual COD return refund COA `2090 -> 1020` UTR staging, PostGIS serviceability Lock DAG, `50/10` stock & `100/20` capacity concurrency, emergency area suspension, RBAC/audit logging, and `PAYMENT_MODE=none` fail-closed guarantees passed all **67 suites** (`75.44s`), multi-instance **PostgreSQL 16.4 + PostGIS 3.4.3 + Redis 7.0.15** CI tests, `0`-vuln security audit, and live non-root Docker verification (`Run 47609788512`).
2. **Why Gate B Instead of Gate A Commercial Preparation:**
   - **Verified Only in Local & CI Test Infrastructure:** `Cloud staging verified = NOT VERIFIED` and `Production verified = NOT VERIFIED`. Managed cloud DB/PostGIS/PITR, HA Redis, external alert webhook sink, and real telephony are not yet deployed/tested.
   - **Customer & Admin UI Alignment Missing:** Because `QCOM/customer-app`, `QCOM/admin-portal`, and `QCOM/delivery-app` were frozen in this backend gate and retain concrete checkout/OTP/geo/UTR mismatches (Section M), the customer-facing end-to-end COD workflow is **not yet commercially usable** until the follow-up Frontend Alignment Sprint + Staging Integration tests execute against staging APIs.
   - **Commercial & Statutory Sign-Offs Pending:** Founder policies (Section W) and CA/Tax/Legal approvals (Section X) remain open prerequisites before activating any real Bengaluru pilot zone.
