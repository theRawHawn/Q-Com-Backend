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
| **Invoices & Returns** | GST Credit Notes & Prorated Return Refunds | **IMPLEMENTED** | `invoiceService.ts`, `returnService.ts`, `refundService.ts` (`uq_credit_notes_return_type`, parent invoice auto-link, final-step sequential clamp, crash-safe QC refund idempotency, manual COD refund staging `PENDING` on COA `2090` -> `COMPLETED` on `confirm-cod-disbursement` with `uq_refunds_manual_utr`) |
| **Inventory** | Selective Stock Reservation | **IMPLEMENTED** | `inventory_reservations` table with expiration TTL (`reapExpiredReservations` guards cancelled COD orders) |
| **Inventory** | Zero-Oversell Serialization | **IMPLEMENTED** | Row-level locks (`SELECT ... FOR UPDATE`), check constraints, duplicate-line merge before stock check |
| **Inventory** | Back-in-Stock Alerts | **IMPLEMENTED** | Outbox events, `stockNotificationConsumer.ts` |
| **Orders** | Full Order Lifecycle & COD-Only Gate | **IMPLEMENTED** | `src/modules/orders/orderService.ts`, `orderRoutes.ts`, canonical idempotency payload fingerprint, COD alias normalization (`isCodPaymentMethod` -> `'Pay on Delivery'`), fail-closed `COD_ONLY_MODE` / `PAYMENT_MODE=none` `503` guard prior to `idempotency_keys` allocation |
| **Orders** | Idempotent Cancellation | **IMPLEMENTED** | Single-release stock restoration, terminal state locks, atomic coupon/promo slot release (`RELEASED` irreversible by late webhooks) |
| **Payments** | Provider-Agnostic Abstraction | **IMPLEMENTED** | `PaymentProvider` interface, no gateway selected (by design; `PAYMENT_MODE=none` in production), `MockPaymentProvider` sandbox |
| **Payments** | Webhook Deduplication | **IMPLEMENTED** | `financialWebhookService.ts`, unique `event_id` constraints |
| **Payments** | Distributed Recovery Worker | **IMPLEMENTED** | `financialRecoveryWorker.ts`, lease fencing, `computeWorkerBackoff` bounded jitter (`5s–30m`) & `metricsService.recordWorkerFailure()` |
| **Settlement** | Double-Entry General Ledger | **IMPLEMENTED** | `ledgerService.ts`, balanced `ledger_journal_batches`/`general_ledger_entries`, COA `2090` manual COD return refunds payable + COA `5040` grant + proportional return reversal (`reversed_platform_subsidy`), `LEDGER_IMMUTABLE` triggers |
| **Settlement** | Statutory Withholding (TDS/TCS)| **IMPLEMENTED**| Section 194-O / Sec 393 & Section 52 GST-TCS |
| **Settlement** | Idempotent Payout, FIFO & Reversal | **IMPLEMENTED** | `sellerSettlementService.ts`, `riderPayoutService.ts`, FIFO `settled_amount`/`refunded_amount`, post-`PAID` reversal webhooks & `1040->2020` clawback offset |
| **Reconciliation** | Automated Audit Checks (1–14J) | **IMPLEMENTED** | `paymentReconciliationService.ts` via read-only `getReportingPool()` (payments, unified 7-alias COD `13–13F`, pricing/GST/coupons `14A–14D`, invoice/CN/refund/COA5040/GL `14E–14J`) |
| **Dispatch** | Trip Broadcasting & Atomic Assignment | **IMPLEMENTED** | Atomic `UPDATE ... WHERE status = 'BROADCASTING'` + transactional admin assignment (`dispatchService.ts` / `adminCompatibilityRoutes.ts`: `orders -> delivery_trips -> riders FOR UPDATE` with COD restriction checks) |
| **Delivery** | Doorstep OTP Handshake | **IMPLEMENTED** | Constant-time 6-digit verification via `orders.delivery_otp`, server-derived COD collection (`partnerCompatibilityRoutes.ts`, `deliveryCompletionService.ts`) |
| **Realtime** | WebSocket Event Streaming | **IMPLEMENTED** | `/ws/v1`, channel authorization (`order:<id>`) |
| **Realtime** | Ephemeral GPS Telemetry | **IMPLEMENTED** | 1-second ping memory/Redis broadcast (0 PG writes) |
| **Database Security** | Least-Privilege Role Isolation | **IMPLEMENTED** | `Migrations 033–037`, `scripts/provision-db-roles.ts` (`qcom_migrator`, `qcom_app_runtime` `NOSUPERUSER`, `qcom_readonly`), `qcom_internal` canary & `DELETE`/`TRUNCATE` revocations |
| **Backup & PITR** | Logical Dump/Restore & Real Container WAL/PITR | **IMPLEMENTED** | `backup-postgres.sh`, `restore-postgres.sh`, `backup-restore-verify.ts`, `pitr-verify.ts` (real container `pg_basebackup` + WAL cutoff), `docker-compose.staging.yml` (`archive_mode=on`); cloud PITR still external |
| **Auth & Privacy** | Zero-Downtime JWT Rotation, Strict Env & DPDP | **IMPLEMENTED** | `JWT_ACCESS_SECRET_PREVIOUS` overlap (`jwt.ts`), Zod v4 (`^4.6.7`, 0 high/crit vulns) & strict production validation (`env.ts`), HSTS/`Permissions-Policy`, `customerService.ts` DPDP consents/export/erasure |
| **Observability** | Health, Drain, Metrics, 21 Alerts, History & Runbooks | **IMPLEMENTED** | `/health/live`, `/ready` (`503 DRAINING`, `payments.codOnlyMode`, prod redaction), `/api/v1/admin/observability/{metrics,alerts,alerts/history,readiness}`, `operational_alert_events`, HMAC-SHA256 webhook sink (`UNCONFIGURED` when unset), `runbooks/01–14` |
| **Deployment & Rollout** | Standalone Non-Root Container, Stage Isolation & COD-Only Policy | **IMPLEMENTED** | Multi-stage `node:22-alpine` `Dockerfile`, `.dockerignore`, `tsconfig.build.json`, `DEPLOYMENT_STAGE` isolation, `DATABASE_SSL_MODE` / Redis CA TLS, fail-closed `COD_ONLY_MODE`, `scripts/load-and-soak-test.ts` |
| **Geographic Serviceability** | 4-Tier Hierarchy (`City -> Zone -> Area -> Store`), PostGIS & Store Ranking | **IMPLEMENTED** | `migrations/035–036_*.sql`, `src/modules/geo/{geoAdminService.ts,serviceabilityService.ts,polygonValidator.ts,geoCache.ts}`, `src/routes/geoRoutes.ts` (GiST-indexed `ST_Covers`/`ST_Distance`, `Polygon`/`MultiPolygon` validator, versioned Redis cache `geo:catalog_version`) |
| **Checkout Revalidation** | Anti-TOCTOU Lock, Boundary Drift & Saved Address/Cart Binding | **IMPLEMENTED** | `serviceabilityService.assertCheckoutServiceable()` (`delivery_areas FOR UPDATE`, `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`, `v1` order snapshot immutability), `customerService.ts`, `cartService.ts`, `pricingEngine.ts`, `orderService.ts` |
| **Real Launch Geography** | Real Operational City / Pilot Delivery Area Polygons | **NOT ACTIVATED (BY POLICY)** | Zero real launch zones or pilot boundaries seeded/activated; `Runbook 14` gates activation on Founder + Ops approval |
| **External Payment**| Live Production Gateway Call | **NOT IMPLEMENTED**| By design (`PAYMENT_MODE=none`). Mock sandbox active in test/dev; live gateway unconfigured |
| **e-Invoicing (IRP)** | Live NIC IRP IRN Submission | **NOT IMPLEMENTED**| `EINVOICING_ENABLED=false` yields `irn: null` & `NOT_APPLICABLE` (no fake IRN hashes) |
| **MCP** | Model Context Protocol Server | **NOT IMPLEMENTED**| Not detected or implemented in codebase |
