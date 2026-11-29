# QCOM Platform — Feature Matrix & Implementation Status (FEATURES)

| Feature Domain | Capability | Status | Implementation Evidence |
| :--- | :--- | :--- | :--- |
| **Authentication** | Phone OTP Authentication | **IMPLEMENTED** | `src/modules/auth/authService.ts`, `src/routes/authRoutes.ts` |
| **Authentication** | Session Management & Logout | **IMPLEMENTED** | `auth_sessions` table, active revocation endpoint |
| **Authentication** | Scrypt Password Hashing & DoS Bounds | **IMPLEMENTED** | `src/modules/auth/crypto.ts`, standard crypt `$scrypt$N=16384,r=8,p=1$` |
| **Authentication** | Account Lockout Protection | **IMPLEMENTED** | 5 failed attempts = 15m lockout on `users.password_locked_until` |
| **Authentication** | Per-Challenge OTP Salt & Concurrency | **IMPLEMENTED** | Migration 024 (`otp_challenges.salt`), `FOR UPDATE` single-use consumption |
| **RBAC** | Multi-Role & Tenant Isolation | **IMPLEMENTED** | `src/modules/rbac/rbacService.ts`, permission guards |
| **Catalog** | Geofenced Product Browsing | **IMPLEMENTED** | `src/routes/pricingRoutes.ts`, coordinate bounding |
| **Pricing Engine** | Decimal-Safe Indian GST, Cess & Dynamic POS | **IMPLEMENTED** | `src/modules/pricing/taxEngine.ts`, `money.ts` (`bignumber.js`), `indian_states`, `tax_inclusive`/`tax_exclusive`, fail-closed `422` |
| **Pricing Engine** | Concurrency-Safe Coupons & Promotions | **IMPLEMENTED** | `couponPromotionService.ts`, `users` + coupon/promo `FOR UPDATE` slots, `PROMOTION_INACTIVE` guard, deterministic remainder sweep, `FREE_DELIVERY` preservation |
| **Pricing Engine** | DB Cart & Checkout Price-Drift Guard | **IMPLEMENTED** | `cartService.ts` (`/api/v1/cart`), single-use `quoteId` (`converted_at`), ownership/merchant/`409 PRICE_CHANGED`/`QUOTE_EXPIRED` in `orderService.ts` |
| **Invoices & Returns** | GST Credit Notes & Prorated Return Refunds | **IMPLEMENTED** | `invoiceService.ts`, `returnService.ts` (`uq_credit_notes_return_type`, parent invoice auto-link, final-step sequential clamp, crash-safe QC refund idempotency) |
| **Inventory** | Selective Stock Reservation | **IMPLEMENTED** | `inventory_reservations` table with expiration TTL |
| **Inventory** | Zero-Oversell Serialization | **IMPLEMENTED** | Row-level locks (`SELECT ... FOR UPDATE`), check constraints, duplicate-line merge before stock check |
| **Inventory** | Back-in-Stock Alerts | **IMPLEMENTED** | Outbox events, `stockNotificationConsumer.ts` |
| **Orders** | Full Order Lifecycle | **IMPLEMENTED** | `src/modules/orders/orderService.ts`, canonical idempotency payload fingerprint, state machine |
| **Orders** | Idempotent Cancellation | **IMPLEMENTED** | Single-release stock restoration, terminal state locks, atomic coupon/promo slot release (`RELEASED` irreversible by late webhooks) |
| **Payments** | Provider-Agnostic Abstraction | **IMPLEMENTED** | `PaymentProvider` interface, no gateway selected (by design), `MockPaymentProvider` sandbox |
| **Payments** | Webhook Deduplication | **IMPLEMENTED** | `financialWebhookService.ts`, unique `event_id` constraints |
| **Payments** | Distributed Recovery Worker | **IMPLEMENTED** | `financialRecoveryWorker.ts`, lease fencing, `computeWorkerBackoff` bounded jitter (`5s–30m`) & `metricsService.recordWorkerFailure()` |
| **Settlement** | Double-Entry General Ledger | **IMPLEMENTED** | `ledgerService.ts`, balanced `journal_entries`, COA `5040` grant + proportional return reversal (`reversed_platform_subsidy`), `LEDGER_IMMUTABLE` triggers |
| **Settlement** | Statutory Withholding (TDS/TCS)| **IMPLEMENTED**| Section 194-O / Sec 393 & Section 52 GST-TCS |
| **Settlement** | Idempotent Payout, FIFO & Reversal | **IMPLEMENTED** | `sellerSettlementService.ts`, `riderPayoutService.ts`, FIFO `settled_amount`/`refunded_amount`, post-`PAID` reversal webhooks & `1040->2020` clawback offset |
| **Reconciliation** | Automated Audit Checks (1–14J) | **IMPLEMENTED** | `paymentReconciliationService.ts` via read-only `getReportingPool()` (payments, COD `13–13F`, pricing/GST/coupons `14A–14D`, invoice/CN/refund/COA5040/GL `14E–14J`) |
| **Dispatch** | Trip Broadcasting & Claiming | **IMPLEMENTED** | Atomic `UPDATE ... WHERE status = 'BROADCASTING'` |
| **Delivery** | Doorstep OTP Handshake | **IMPLEMENTED** | Constant-time verification via `orders.delivery_otp`, server-derived COD collection (`partnerCompatibilityRoutes.ts`) |
| **Realtime** | WebSocket Event Streaming | **IMPLEMENTED** | `/ws/v1`, channel authorization (`order:<id>`) |
| **Realtime** | Ephemeral GPS Telemetry | **IMPLEMENTED** | 1-second ping memory/Redis broadcast (0 PG writes) |
| **Database Security** | Least-Privilege Role Isolation | **IMPLEMENTED** | `Migration 033`, `scripts/provision-db-roles.ts` (`qcom_migrator`, `qcom_app_runtime` `NOSUPERUSER`, `qcom_readonly`), `qcom_internal` canary isolation |
| **Backup & PITR** | Logical Dump/Restore & Staging WAL | **IMPLEMENTED** | `backup-postgres.sh`, `restore-postgres.sh`, `backup-restore-verify.ts`, `docker-compose.staging.yml` (`archive_mode=on`) |
| **Auth & Privacy** | Zero-Downtime JWT Rotation & DPDP | **IMPLEMENTED** | `JWT_ACCESS_SECRET_PREVIOUS` overlap (`jwt.ts`), `customerService.ts` consents/data-export/erasure with active-liability blocking & deleted-account auth blocks |
| **Observability** | Health, Drain, Metrics, Alerts & Runbooks | **IMPLEMENTED** | `/health/live`, `/ready` (`503 DRAINING` & prod redaction), `/api/v1/admin/observability/*`, `requestLogger`/`auditService` redaction, `runbooks/01–10` |
| **External Payment**| Live Production Gateway Call | **NOT IMPLEMENTED**| By design (`PAYMENT_MODE=none`). Mock sandbox active; live keys unconfigured |
| **e-Invoicing (IRP)** | Live NIC IRP IRN Submission | **NOT IMPLEMENTED**| `EINVOICING_ENABLED=false` yields `irn: null` & `NOT_APPLICABLE` (no fake IRN hashes) |
| **MCP** | Model Context Protocol Server | **NOT IMPLEMENTED**| Not detected or implemented in codebase |
