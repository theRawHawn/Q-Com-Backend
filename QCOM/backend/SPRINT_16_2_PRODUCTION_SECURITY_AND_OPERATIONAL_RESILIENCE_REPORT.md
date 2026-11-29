# SPRINT 16.2 — PRODUCTION SECURITY, DATABASE PRIVILEGE ISOLATION, FINANCIAL RECOVERY & OPERATIONAL RESILIENCE REPORT

**Repository:** `https://github.com/theRawHawn/Q-Com-Backend.git`  
**Branch:** `main`  
**Target Directory:** `QCOM/backend`  
**Baseline Code Commit:** `75b81b72481ff8135e814e9baf3e9e26555de399`  
**Previous Documentation Commit:** `2da928cd1674c291c91ec95c2bafd82b45c82f48` (CI Run `46155756761`)  
**Sprint 16.2 Verified Code & Tests Commit:** `ad6920f20545deadec09cbab8cb5ade2a6963fa5` (initial implementation `088678b86b99ec8fc4ccf337b191d3860aca22fa`, verRace fix `a8331b2581daa54b805f338c81495461e7f2e135`, Redis outage probe & outbox isolation fix `ad6920f20545deadec09cbab8cb5ade2a6963fa5`)  
**Sprint 16.2 CI Verification Run ID:** `46244880300` (`https://github.com/theRawHawn/Q-Com-Backend/actions/runs/46244880300`) — both jobs `success`  
**Scope Compliance:** Strictly scoped to `QCOM/backend/**` and `.github/workflows/ci.yml`. Zero modifications to `QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`, or historical migrations `001`–`032`.  
**Payment Gateway Neutrality:** Strictly maintained — zero payment gateway selected or integrated (`PAYMENT_MODE=none` in production, `mock` in test/sandbox).

---

## A. Executive Summary

Sprint 16.2 inspected QCOM's backend operational posture across PostgreSQL connection privileges, backup/restore & PITR readiness, background job durability, financial recovery workers, Redis outage handling, secret & JWT lifecycle management, log/audit redaction, DPDP Act technical controls, observability/alerting, rate limits/timeouts/backpressure, and deployment shutdown safety.

Key gaps uncovered during inspection and remediated in code, forward-only **Migration `033`**, scripts, runbooks, tests, and documentation:
1. **Excessive Runtime Database Privileges:** The backend previously shared a single `DATABASE_URL` across schema migrations, runtime API requests, and reporting queries, allowing runtime sessions to hold schema-owner / DDL capability. Added three-role isolation (`qcom_migrator`, `qcom_app_runtime` `NOSUPERUSER`, `qcom_readonly`), `qcom_internal.security_privilege_canary`, fail-closed `env.ts` URL separation (`DATABASE_URL !== DATABASE_MIGRATION_URL`), and read-only reporting pool routing (`getReportingPool()`).
2. **Missing Backup/Restore Verification Tooling:** Created `scripts/backup-postgres.sh`, `scripts/restore-postgres.sh`, `scripts/backup-restore-verify.ts` (SHA-256 + `pg_restore` corruption rejection + row-count verification), and enabled continuous WAL archiving (`archive_mode=on`, `archive_timeout=60`) in `docker-compose.staging.yml`.
3. **Outbox Consumer Gap, Missing Graceful Relayer Shutdown & Unbounded Error Telemetry:** Added idempotent core domain consumer registration (`registerCoreConsumersIdempotent()`), `.unref()` polling handle + `stopOutboxRelayer()`, queue counters, and bounded jittered worker backoff (`computeWorkerBackoff` `[5s, 30m]`) with failure telemetry.
4. **Telemetry & Privacy Redaction Gaps:** Added URL query-parameter redaction (`token`, `otp`, `phone`, `secret`, `key`), Redis URL credential masking, audit PII/secret scrubbing (`pan_number`, `bank_account_number`, `upi_vpa`, `otp_code`, `database_url`), production `/ready` internal metadata stripping, and fail-closed `deleted_at`/`anonymized_at` auth rejection across `authService`, `auth.ts`, and `rbacService`.
5. **Observability, Drain Coordination & DPDP Workflows:** Implemented `/api/v1/admin/observability/metrics` and `/alerts`, `503 DRAINING` readiness state during ordered `SIGTERM` shutdown, DPDP consent history ledger / data export / liability-gated erasure, `DEPLOYMENT.md`, 10 operational runbooks (`runbooks/01–10`), Suite #62 (`sprint16-2`), and 15 real PostgreSQL 16.6 + Redis 7.0.15 failure-injection integration scenarios.
6. **Pre-Existing Flaky Race Fixed During CI:** Fixed non-deterministic winner assumption (`verifier1UserId`) in `real-services.test.ts` Sprint 15.9 `verRace` retry check so whichever finance verifier commits first is reused for the `idempotentReplay` assertion.

---

## B. Repository Baseline and Final Commit Hashes

| Stage | Commit SHA / Reference | Description |
| :--- | :--- | :--- |
| **Baseline Code Commit** | `75b81b72481ff8135e814e9baf3e9e26555de399` | Sprint 16.1 verified backend code & real-services suite. |
| **Baseline Docs Commit** | `2da928cd1674c291c91ec95c2bafd82b45c82f48` | `origin/main` HEAD prior to Sprint 16.2 (`CI Run 46155756761`). |
| **Sprint 16.2 Implementation Commit** | `088678b86b99ec8fc4ccf337b191d3860aca22fa` | Migration `033`, DB roles, backup/restore scripts, security/DPDP/observability/shutdown hardening, 10 runbooks, `DEPLOYMENT.md`, reconciled docs, Suite #62 & 15 integration scenarios. |
| **Sprint 16.2 Race Fix Commit** | `a8331b2581daa54b805f338c81495461e7f2e135` | Fixes Sprint 15.9 `verRace` retry check in `real-services.test.ts` to assert idempotent replay using the actual winning verifier. |
| **Sprint 16.2 Verified Code Commit** | `ad6920f20545deadec09cbab8cb5ade2a6963fa5` | Aligns Scenario 2/3 Redis outage probe with production `envObj` state & isolates Scenario 10 outbox queue; passes both CI jobs in **Run `46244880300`**. |
| **Sprint 16.2 Final Report Commit** | Final docs commit on `main` (parent `ad6920f20545deadec09cbab8cb5ade2a6963fa5`) | Publishes this verified Sprint 16.2 report with exact CI Run & Job IDs. |

---

## C. Exact Files Inspected

- **Config, DB, Redis & Runtime Lifecycle:** `QCOM/backend/src/config/env.ts`, `src/database/connection.ts`, `src/database/redis.ts`, `src/app.ts`, `src/server.ts`, `.env.example`, `package.json`, `docker-compose.staging.yml`, `docker-compose.integration.yml`, `scripts/migrate.ts`, `scripts/seed.ts`.
- **Auth, RBAC, Middleware, Audit & Privacy:** `src/modules/auth/jwt.ts`, `src/modules/auth/authService.ts`, `src/modules/auth/crypto.ts`, `src/modules/rbac/rbacService.ts`, `src/middleware/auth.ts`, `src/middleware/errorHandler.ts`, `src/middleware/rateLimiter.ts`, `src/middleware/requestLogger.ts`, `src/modules/audit/auditService.ts`, `src/modules/customers/customerService.ts`, `src/modules/customers/customerTypes.ts`, `src/routes/customerRoutes.ts`, `src/routes/adminCompatibilityRoutes.ts`.
- **Workers, Recovery & Reconciliation:** `src/modules/outbox/outboxService.ts`, `src/modules/recovery/financialRecoveryWorker.ts`, `src/modules/reconciliation/paymentReconciliationService.ts`, `src/modules/settlements/codCashAccountabilityService.ts`.
- **Migrations & Tests:** `migrations/004_create_orders_and_trips.sql`, `017_create_returns_and_refunds.sql`, `020_add_financial_recovery_metadata.sql`, `023_add_payment_intent_recovery_leases.sql`, `030_sprint15_9_cod_cash_accountability.sql`, `032_sprint16_1_financial_integrity_remediation.sql`, `tests/run-all-tests.ts`, `tests/integration/real-services.test.ts`, `.github/workflows/ci.yml`.
- **Documentation:** `ARCHITECTURE.md`, `DATABASE.md`, `API.md`, `AUTH.md`, `SECURITY.md`, `TESTING.md`, `DEBUGGING.md`, `SETUP.md`, `README.md`, `PLAN.md`, `FEATURES.md`, `SPRINT_16_1_INDEPENDENT_FINANCIAL_INTEGRITY_VERIFICATION_REPORT.md`.

---

## D. Exact Files Modified and Created

### Modified (`M`)
- `.github/workflows/ci.yml`
- `QCOM/backend/.env.example`, `package.json`, `docker-compose.staging.yml`
- `QCOM/backend/scripts/migrate.ts`, `scripts/seed.ts`
- `QCOM/backend/src/app.ts`, `src/server.ts`, `src/config/env.ts`, `src/database/connection.ts`, `src/database/redis.ts`
- `QCOM/backend/src/middleware/auth.ts`, `src/middleware/errorHandler.ts`, `src/middleware/rateLimiter.ts`, `src/middleware/requestLogger.ts`
- `QCOM/backend/src/modules/audit/auditService.ts`, `src/modules/auth/authService.ts`, `src/modules/auth/jwt.ts`, `src/modules/rbac/rbacService.ts`
- `QCOM/backend/src/modules/customers/customerService.ts`, `src/modules/customers/customerTypes.ts`
- `QCOM/backend/src/modules/outbox/outboxService.ts`, `src/modules/recovery/financialRecoveryWorker.ts`, `src/modules/reconciliation/paymentReconciliationService.ts`
- `QCOM/backend/src/routes/adminCompatibilityRoutes.ts`, `src/routes/customerRoutes.ts`
- `QCOM/backend/tests/run-all-tests.ts`, `tests/integration/real-services.test.ts`
- Docs: `ARCHITECTURE.md`, `DATABASE.md`, `API.md`, `AUTH.md`, `SECURITY.md`, `TESTING.md`, `DEBUGGING.md`, `SETUP.md`, `README.md`, `PLAN.md`, `FEATURES.md`

### Created (`A`)
- `QCOM/backend/migrations/033_sprint16_2_operational_resilience.sql`
- `QCOM/backend/scripts/provision-db-roles.sql`, `scripts/provision-db-roles.ts`
- `QCOM/backend/scripts/backup-postgres.sh`, `scripts/restore-postgres.sh`, `scripts/backup-restore-verify.ts`
- `QCOM/backend/src/modules/observability/metricsService.ts`
- `QCOM/backend/tests/sprint16-2-production-security-and-resilience.test.ts`
- `QCOM/backend/DEPLOYMENT.md`
- `QCOM/backend/runbooks/01-postgresql-outage.md` through `10-security-incident-response.md` (10 files)
- `QCOM/backend/SPRINT_16_2_PRODUCTION_SECURITY_AND_OPERATIONAL_RESILIENCE_REPORT.md`

---

## E. Database Privilege Architecture and Permission-Test Results

### Role Justification (3 Roles Adopted)
QCOM runs as a single modular monolith process (`src/server.ts`) hosting HTTP/WS handlers plus co-located outbox and recovery workers that touch overlapping order/payment/settlement/outbox tables. Introducing a 4th dedicated `qcom_worker` role was evaluated and deliberately **not** adopted to avoid split-pool churn inside the monolith while still enforcing strict privilege boundaries via three roles:

| Role | Connection Env | Privileges Granted | Explicitly Denied / Isolated |
| :--- | :--- | :--- | :--- |
| `qcom_migrator` | `DATABASE_MIGRATION_URL` | `NOSUPERUSER`, schema/table owner on `public` & `qcom_internal`; DDL & migration runner only | Never used for API/runtime traffic (`validateProductionSecurity` rejects `DATABASE_URL === DATABASE_MIGRATION_URL`) |
| `qcom_app_runtime` | `DATABASE_URL` | `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`; `SELECT, INSERT, UPDATE` on operational tables + `DELETE` on transient tables (`carts`, `cart_items`, `saved_addresses`, `saved_gstins`, etc.) | Zero DDL (`REVOKE CREATE ON SCHEMA public FROM PUBLIC`); `DELETE` revoked on ledgers (`general_ledger_entries`, `ledger_journal_batches`, `seller_ledgers`, `rider_ledgers`), `orders`, `invoices`, `credit_notes`, `audit_logs`; denied `qcom_internal` & `schema_migrations`; cannot bypass `LEDGER_IMMUTABLE` triggers |
| `qcom_readonly` | `DATABASE_REPORTING_URL` | `NOSUPERUSER`, `SELECT` for read-only reporting and `paymentReconciliationService.listDiscrepancies()` (`getReportingPool()`) | Zero `INSERT`/`UPDATE`/`DELETE`/DDL; denied `auth_sessions`, `refresh_tokens`, `otp_challenges`, `webhook_events`, `qcom_internal`, and sensitive `users` secret columns |

### Actual Real PostgreSQL 16.6 Permission Test Results (`real-services.test.ts` — Workstream A)
Executed directly against `postgres:16.6-alpine` using real `qcom_app_runtime` and `qcom_readonly` role connections:
- **Legitimate Runtime Operations Passed:** `qcom_app_runtime` successfully queried `orders`, inserted `users` rows, and inserted `user_privacy_consents`.
- **Prohibited Runtime Operations Denied (`42501` / ownership / `LEDGER_IMMUTABLE`):**
  1. `CREATE DATABASE qcom_evil_db_16_2` -> **DENIED (`42501`)**
  2. `CREATE ROLE qcom_evil_role_16_2` -> **DENIED (`42501`)**
  3. `DROP TABLE public.orders` -> **DENIED (`must be owner` / `42501`)**
  4. `ALTER TABLE public.orders ADD COLUMN evil_col TEXT` -> **DENIED (`must be owner` / `42501`)**
  5. `ALTER TABLE public.general_ledger_entries DISABLE TRIGGER ALL` -> **DENIED (`must be owner` / `42501`)**
  6. `UPDATE public.general_ledger_entries SET amount = 1.00` -> **DENIED (`LEDGER_IMMUTABLE` / `42501`)**
  7. `DELETE FROM public.general_ledger_entries` -> **DENIED (`42501` / `LEDGER_IMMUTABLE`)**
  8. `TRUNCATE public.general_ledger_entries` -> **DENIED (`42501` / `LEDGER_IMMUTABLE`)**
  9. `SELECT * FROM qcom_internal.security_privilege_canary` -> **DENIED (`42501`)**
- **Read-Only Reporting Role Verified (`qcom_readonly`):** Allowed `SELECT COUNT(*) FROM public.general_ledger_entries`; **DENIED (`42501`)** on `INSERT`, `UPDATE`, `SELECT` on `auth_sessions`, `otp_challenges`, `refresh_tokens`, and `qcom_internal.security_privilege_canary`.

---

## F. Backup and Restore Architecture

- **Logical Custom-Format Backup (`scripts/backup-postgres.sh`):** Executes `pg_dump -Fc --no-owner --no-privileges`, generates a `.sha256` manifest, verifies dump header readability via `pg_restore --list`, and supports both local PG binaries and container execution (`PG_DOCKER_CONTAINER`) so `pg_dump` version always matches PostgreSQL 16.6.
- **Logical Restore (`scripts/restore-postgres.sh`):** Enforces `sha256sum -c` + `pg_restore --list` pre-flight validation before restoring into a clean database via `--no-owner --no-privileges --exit-on-error`.
- **Staging Continuous WAL Archiving (`docker-compose.staging.yml`):** Configures `wal_level=replica`, `archive_mode=on`, `archive_timeout=60`, archiving WAL segments into `staging_pg_wal_archive`.
- **Target Recovery Objectives (Configurable SLOs):**
  - **Staging / Logical-Only Baseline:** RPO <= 24h (scheduled base dump interval) or <= 60s (`archive_timeout=60` WAL interval when staging WAL volume is backed up); RTO <= 30m for dataset restore + post-restore grant sync.
  - **Production Target (Requires Cloud Infra):** RPO <= 5m via continuous encrypted WAL shipping to off-region object storage (S3/GCS with KMS + Object Lock); RTO <= 15m via automated managed PITR snapshot promotion + `provision-db-roles.ts`.

---

## G. Backup Restore-Test Evidence

Executed on real `postgres:16.6-alpine` during `real-services.test.ts` (`executeBackupAndRestoreVerification()` in `scripts/backup-restore-verify.ts`):
1. Populated `freshPool` with migrations `001`–`033`, baseline seeds, orders, invoices, ledger entries, COD collections, and runtime test records.
2. Captured clean logical custom dump (`425,072` bytes via `mode=docker-exec`) + `.sha256` checksum.
3. **Scenario 11 (Corrupted Backup Rejection):** Mutated a copy of the `.dump` archive -> confirmed verification rejected it on SHA-256 mismatch AND `pg_restore --list` failure (`corruptedBackupRejected: true`).
4. **Post-Backup Mutation:** Inserted a subsequent committed PAID order + GL payment journal (`postBackupOrderId`) on `freshPool` (`postMutationOriginalCounts.orders === preBackupCounts.orders + 1`).
5. **Scenario 12 (Clean Target Restore):** Restored valid backup into newly created database `qcom_restore_<hex>` via `pg_restore --no-owner --no-privileges --exit-on-error` in **`1,024 ms`**.
6. **Verified Parity & Point-In-Time Isolation:** `restoredCounts.orders === preBackupCounts.orders`, row counts matched pre-backup counts across all checked tables (`users`, `orders`, `invoices`, `journal_entries` / `general_ledger_entries`, `payment_intents`, `cod_collections`, `outbox_events`), and `postBackupOrderId` was absent (`rowCount === 0`) in the pre-backup snapshot.

---

## H. Background Job Durability and Recovery Architecture

- **Transactional Outbox (`src/modules/outbox/outboxService.ts`):** Domain events insert inside the same SQL transaction (`stageEvent(client, ...)`), indexed by `idx_outbox_status_next_attempt` (`Migration 033`). Workers claim batches atomically using lease fencing, register core consumers idempotently (`registerCoreConsumersIdempotent()` covering all production event types while failing closed with `NO_REGISTERED_CONSUMER` for unknown synthetic events), `.unref()` polling intervals, and stop cleanly via `await outboxService.stopOutboxRelayer()`.
- **Financial Recovery Worker (`src/modules/recovery/financialRecoveryWorker.ts`):** Claims expired recovery leases (`payment_intents`, `refunds`, `seller_payouts`, `rider_payouts`) via `FOR UPDATE SKIP LOCKED`, enforces bounded jittered exponential backoff (`computeWorkerBackoff`: minimum `5,000 ms`, maximum `1,800,000 ms` = 30m), escalates exhausted retries cleanly to `REQUIRES_REVIEW` (`RECOVERY_RETRY_EXHAUSTED`), and reports failures via `metricsService.recordWorkerFailure()`.
- **Inventory Reservation Reaper (`src/server.ts`):** Runs on an unref'd interval handle (`inventoryReaperTimer`) explicitly cleared during graceful `SIGTERM` shutdown.

---

## I. Financial Recovery Test Results

Verified across `sprint16-2` (`pg-mem`), existing regression suites (`15.5`, `15.7`, `15.8`, `15.9`, `16.0`, `16.1`), and `real-services.test.ts` (`postgres:16.6-alpine`):
- **Mid-Transaction Failures:** Injected settlement error during COD completion (`real-services.test.ts`) and mid-transaction SQL failure (Scenario 8) rolled back completely (`0` partial `orders`, `cod_collections`, or `users` rows), allowing clean idempotent retry afterward.
- **Crashed Refund Lease Recovery & Worker Contention (Scenario 13):** Two concurrent `FinancialRecoveryWorker` instances raced to claim an expired-lease `PROCESSING` refund; lease fencing ensured zero duplicate refund rows (`COUNT(*) === 1`).
- **Outbox Restart & Failure Retry (Scenarios 5, 6, 9, 10):** First handler failure moved event back to retry backoff (`attempt_count++`); subsequent poll delivered cleanly; re-polling after `PUBLISHED` claimed `0` duplicate events.
- **Check `1–14J` Reconciliation Idempotency (Scenario 14):** Repeated runs against the same order produced identical `discrepanciesFound` counts (`occurrence_count` incremented safely without mutating GL entries) via read-only `getReportingPool()`.

---

## J. Redis Failure and Recovery Behavior (`REDIS_FAILURE_MATRIX`)

| Dependency | Classification | Behavior When Redis Unavailable / Timed Out / Partitioned | Recovery on Redis Restart |
| :--- | :--- | :--- | :--- |
| `otpRequest` & `otpVerify` Rate Limits | **Critical** | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** — prevents unbounded OTP brute force | Resumes Lua sliding-window evaluation automatically (`waitForRealRedis` verified) |
| `paymentMutation` Rate Limits | **Critical** | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** — protects payment intent/order abuse paths | Resumes automatically |
| `codRemittanceVerification` Rate Limits | **Critical** | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** — protects cash verification endpoints | Resumes automatically |
| `pricingCouponReturn` Rate Limits | **Critical** | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** — protects coupon & return QC mutation limits | Resumes automatically |
| `generalApi` Rate Limits | **Important** | **Fail Open (`X-RateLimit-Status: unavailable`)** — preserves read availability | Resumes automatically |
| `websocketPubSub` | **Important** | Degrades cleanly to local in-memory single-instance WebSocket fan-out | Reconnects subscriber/publisher cleanly |
| `inventoryLocks` & `financialState` | **Optional (Non-Authoritative)** | Ignored; PostgreSQL row locks (`SELECT ... FOR UPDATE`) & `idempotency_keys` enforce 100% of financial & stock correctness | N/A (PG authoritative) |

Verified directly in `real-services.test.ts` Scenarios 2 & 3: disabling Redis caused `checkRedisHealth()` -> `alive=false`, `/closed` rate-limiter route -> `503`, `/open` -> `204`, PG order commit -> **succeeded cleanly**, and restoring Redis resumed `PING -> PONG`. `redis.ts` bounds command execution (`commandTimeout: 1500ms`) and masks passwords via `sanitizeConnectionString()`.

---

## K. Authentication and Secrets Security Findings

- **Zero-Downtime Secret Rotation (`src/modules/auth/jwt.ts`, `src/config/env.ts`):** Added `JWT_ACCESS_SECRET_PREVIOUS` and `JWT_REFRESH_SECRET_PREVIOUS`. Tokens signed under V1 continue verifying cleanly via `crypto.timingSafeEqual` during V1->V2 overlap; dropping `JWT_ACCESS_SECRET_PREVIOUS` immediately rejects V1 (`Invalid JWT signature`). `validateProductionSecurity()` fails closed if previous secret equals current secret.
- **Auth Consistency Across 4 Apps & Erasure States:** Enforced `deleted_at IS NULL AND anonymized_at IS NULL` across customer/rider/seller `verifyOtp`, `executeRefreshTokens`, `adminLogin`, `authenticate` middleware, and `rbacService.getUserAuthContext`.
- **Log, Error & Audit Scrubbing:** `sanitizeUrlForLog()` scrubs `?token=`, `?otp=`, `?phone=`, `?secret=`, `?key=` while preserving correlation params (`orderId`); `errorHandler.ts` suppresses raw stacks in production; `auditService.ts` scrubs `pan_number`, `bank_account_number`, `upi_vpa`, `otp_code`, `database_url`, `password_hash`, `salt`, `refresh_token`, `session_token` before DB insert.
- **Dependency Audit (`npm audit --omit=dev`):** Executed against `QCOM/backend`; identified **1 high-severity advisory** baseline: `zod < 4.6.6` (`GHSA-mrhx-c7xc-m3w5`, memory exhaustion on oversized constrained collections, fix requires breaking `zod@4.x` major upgrade). Zero gateway SDKs present.

---

## L. DPDP-Related Technical Findings and Legal Dependencies

### Implemented Technical Controls (`Migration 033`, `customerService.ts`, `customerRoutes.ts`)
- **PII Inventory Reviewed:** Personal identifiers across `users` (`name`, `phone`, `email`, `pan_number`), `saved_addresses` (site contact, phone, coordinates, instructions), `saved_gstins` (GSTIN, legal/trade name, billing address), `user_device_tokens`, `audit_logs`, and operational `orders` / `invoices` / `riders`.
- **Consent Management (`GET/PUT /api/v1/profile/consents`):** Stores per-purpose opt-in/opt-out (`ORDER_FULFILLMENT`, `DELIVERY_COMMUNICATION`, `PROMOTIONAL_MARKETING`, `ANALYTICS_OPTIMIZATION`) in `user_privacy_consents` and records an immutable audit ledger in `user_privacy_consent_history` (syncing `notification_preferences.promotional_enabled`).
- **Portable Data Export (`GET /api/v1/profile/data-export`):** Returns user profile, saved addresses, saved GSTINs, consent states, order summaries, and explicit statutory GST/Accounting retention notice.
- **Financial-Safe Erasure (`POST /api/v1/profile/erasure` & `DELETE /api/v1/profile`):**
  - Blocks (`409 ERASURE_BLOCKED_ACTIVE_LIABILITIES`) whenever user has active/in-flight orders OR (for riders) unresolved COD floating cash / open `cod_remittances`.
  - When eligible, atomically anonymizes `users` (`Deleted User`, `DEL-<id_prefix>`, `email=NULL`, `pan_number=NULL`, `deleted_at`/`anonymized_at` stamped), deletes `saved_addresses`, `saved_gstins`, `carts`/`cart_items`, deactivates device tokens, revokes all `auth_sessions` & `refresh_tokens`, disconnects WebSockets, and **preserves immutable `orders`, `invoices`, `credit_notes`, and `general_ledger_entries`**.

### Mandatory Legal / Non-Technical Dependencies (Not Claims of Legal Compliance)
1. **Notice & Consent Text Review:** Product privacy notice wording, regional language translations, and granular consent copy must be approved by Legal & Data Protection Officer (DPO).
2. **Retention Schedule Sign-Off:** Statutory retention windows (8-year Indian GST / Income Tax archival vs backup purge TTL) require formal Tax/Legal retention policy sign-off.
3. **Grievance Officer & Breach SLA Workflow:** Organization DPO contact details, 72-hour CERT-In / DPDP Board breach reporting playbooks, and manual customer-support identity verification procedures must be operationalized prior to public launch.

---

## M. Observability and Monitoring Implementation

- **Metrics Service (`src/modules/observability/metricsService.ts`):** Tracks rolling HTTP latency percentiles (`p50`, `p95`, `p99`), total/4xx/5xx request counts & error rate, PostgreSQL transaction counts/failures/latency & pool utilization (`totalCount`, `idleCount`, `waitingCount`, `reportingConfigured`), security counters (`rateLimitRejectionsTotal`, `rateLimitUnavailableTotal`, `authFailuresTotal`), `workerFailuresTotal`, Redis health, and live DB queue depths (`outboxPending`, `outboxDeadLetter`, `staleProcessingRefunds`, `staleProcessingPayments`, `openReconciliationDiscrepancies`, `staleUnverifiedCodRemittances`).
- **Protected Admin Endpoints (`src/routes/adminCompatibilityRoutes.ts`):** `GET /api/v1/admin/observability/metrics` and `GET /api/v1/admin/observability/alerts` (RBAC-enforced: customer returns `403`, admin returns `200`).
- **7 Built-In Alert Evaluators:** `HIGH_HTTP_5XX_RATE`, `OUTBOX_DEAD_LETTER_BACKLOG`, `STALE_PROCESSING_REFUNDS`, `OPEN_RECONCILIATION_DISCREPANCIES`, `STALE_COD_REMITTANCE_BACKLOG`, `REDIS_UNHEALTHY`, `DB_POOL_WAITING_CONTENTION` — each mapped to `QCOM/backend/runbooks/01-*.md`..`10-*.md`.
- **Infrastructure Dependency:** External log aggregation + metrics scraping + PagerDuty/Slack alert delivery must be wired in the target container runtime (intentionally avoided paid SDK lock-in in Sprint 16.2).

---

## N. Rate Limiting, Latency, Throughput, Timeouts, Concurrency and Backpressure Findings

- **Rate Limiting:** Redis Lua sliding-window rate limiters verified in `rateLimiter.ts` with deliberate fail-closed vs fail-open policies (Section J).
- **Timeouts:** Explicit server timeouts enforced in `src/server.ts` (`HTTP_REQUEST_TIMEOUT_MS` default `30000ms`, `headersTimeout: 35000ms`, `keepAliveTimeout: 65000ms`); PostgreSQL `statement_timeout` (`10000ms`), `query_timeout` (`10000ms`), `connectionTimeoutMillis` (`5000ms`); Redis `commandTimeout` (`1500ms`).
- **Pool Exhaustion & Concurrency:** Verified via Scenario 7 (`max: 1, connectionTimeoutMillis: 150` fails boundedly without hanging and recovers on `client.release()`), plus multi-connection PG 16 concurrency races across 200-way coupons, dual COD OTP completions, remittance verification, and parallel recovery workers.
- **Backpressure:** Outbox batch polling, `SKIP LOCKED` / lease claiming, and bounded worker jitter (`[5s, 30m]`) prevent retry storms without ever silently dropping financial jobs.

---

## O. Deployment and Graceful Shutdown Verification

- **Deployment Guide (`QCOM/backend/DEPLOYMENT.md`):** Documents separated `DATABASE_URL` / `DATABASE_MIGRATION_URL` / `DATABASE_REPORTING_URL` provisioning, strict non-auto-migration policy on API boot, staging WAL archiving, probe contracts, and rollback checklist.
- **Separated Liveness vs Readiness:**
  - `GET /health/live` stays `200 OK` during `SIGTERM` shutdown drain so orchestrators do not `SIGKILL` active requests prematurely.
  - `GET /ready` (and `GET /health/ready`) returns `503 DRAINING` immediately upon `metricsService.setShuttingDown(true)`, and in `NODE_ENV=production` strips `error`, `warning`, `payments.mode`, and `payments.provider`.
- **Verified Drain Behavior:** Both Suite #62 Group 4 (`pg-mem`) and Scenario 15 (`real-services.test.ts`) verified `/ready` flips to `503 DRAINING` while an in-flight `/slow` request waits inside `server.close()` and finishes with HTTP `200 OK` before shutdown completes.

---

## P. Failure-Injection Test Results (Real PostgreSQL 16.6 + Redis 7.0.15)

| # | Scenario | Verification Environment | Observed Result | Financial / State Integrity |
| :-: | :--- | :--- | :--- | :--- |
| 1 | PostgreSQL temporarily unavailable | Real PG 16.6 (`deadPool` -> `freshPool`) | `/ready` -> `503 NOT_READY` -> recovers to `200 READY` | Zero partial writes |
| 2 | Redis temporarily unavailable | Real Redis (`REDIS_URL` dead port) | `alive=false`, `/closed` -> `503`, `/open` -> `204`, PG order commits | PG orders/GL 100% intact |
| 3 | Redis restart / reconnect | Real Redis 7.0.15 restored | `waitForRealRedis` reconnects cleanly (`PING -> PONG`) | Rate limiters resume cleanly |
| 4 | Application process restart | Real PG 16.6 (`signAccessToken` / `verifyAccessToken`) | Issued JWT stays valid across HTTP server restart | Auth continuity preserved |
| 5 | Worker termination mid-job | Real PG 16.6 (`OutboxService`) | Event fails back to retry backoff on handler error | Zero lost outbox jobs |
| 6 | Duplicate job delivery | Real PG 16.6 (`OutboxService`) | Second batch after `PUBLISHED` claims `0` events | Zero duplicate side effects |
| 7 | DB connection pool exhaustion | Real PG 16.6 (`max: 1`, `150ms` timeout) | Timed out cleanly; recovered immediately upon `release()` | Zero process hang |
| 8 | Transaction rollback | Real PG 16.6 (`transaction()`) | Injected error rolled back inserted `users` row (`rowCount=0`) | Atomicity enforced |
| 9 | Worker retry after failure | Real PG 16.6 (`OutboxService`) | Retry after `next_attempt_at` elapsed succeeded cleanly | Bounded retry recovery |
| 10 | App restart with pending jobs | Real PG 16.6 (new `OutboxService` instance) | Pre-restart `PENDING` outbox event claimed & delivered | Zero lost committed events |
| 11 | Failed backup verification | Real PG 16.6 + corrupted `.dump` | SHA-256 + `pg_restore --list` rejected corrupted dump | Prevents corrupt restore |
| 12 | Database restore verification | Real PG 16.6 -> `qcom_restore_<hex>` | Restored exact pre-backup counts; excluded post-backup order | Verified clean restore |
| 13 | Concurrent financial recovery requests | Real PG 16.6 (`rw1`, `rw2` parallel) | Two recovery workers raced; refund `COUNT(*) === 1` | Zero duplicate refunds |
| 14 | Repeated reconciliation execution | Real PG 16.6 (`r1`, `r2`) | Identical `discrepanciesFound` without mutating GL | Idempotent read-only audit |
| 15 | Graceful shutdown during active reqs | Real HTTP + `metricsService` | `/ready` -> `503 DRAINING`; `/slow` completes `200 OK` before close | Zero dropped in-flight HTTP |

---

## Q. Migration Verification

- **Forward-Only Migration `033_sprint16_2_operational_resilience.sql`:** Historical migrations `001`–`032` are byte-for-byte untouched.
- **Verified Both Paths in Real PostgreSQL 16.6 CI:**
  1. **Fresh Install (`001` -> `033`):** Applied cleanly in CI Job 1 and isolated `freshName` DB in `real-services.test.ts` (`m033Tables.rowCount === 4`).
  2. **Upgrade Path (`001..032` -> `033`):** Tested in `real-services.test.ts` (`upgradeName` DB migrated to `032` then upgraded to `033` idempotently).
  3. **Post-Migration Role Sync:** Executed `applyPostMigrationRoleGrants()` and proved `qcom_app_runtime` and `qcom_readonly` inherit exact expected privileges on `033` tables while remaining blocked from `qcom_internal`.

---

## R. Open Defects and Unresolved Infrastructure Dependencies

1. **`zod < 4.6.6` (`GHSA-mrhx-c7xc-m3w5` — High Severity):** Existing Zod v3 dependency remains (`npm audit fix --force` installs breaking `zod@4.6.7`). Scheduled for dedicated schema migration sprint; no new vulnerable packages introduced.
2. **Live Managed Cloud Infrastructure Not Provisioned Here:** Managed RDS/Cloud SQL primary+standby with KMS encryption at rest, off-region WAL object storage + automated backup-failure alerts, and Managed HA Redis Cluster (`>= 7.0.15`) must be provisioned before production launch.
3. **External Alert Routing Not Wired to PagerDuty/Slack/Cloud Monitoring:** Metrics/alerts endpoints exist on backend; container/cluster scraping & webhook paging rules are deployment-time infra tasks.
4. **Governance & Policy Gates:** Payment Gateway selection (`PAYMENT_MODE=none`), NIC IRP e-invoicing (`EINVOICING_ENABLED=false`), CA/Tax approval of GST/HSN/CN rules, and Legal/DPO approval of DPDP notice & retention schedule remain open pre-cutover business prerequisites.

---

## S. Explicit List of Things Not Tested

- Live cloud production database failover, cross-region replica promotion, or off-region WAL restore from S3/GCS.
- High-throughput load/soak benchmarking (e.g., 1,000+ RPS sustained ingress or multi-hour memory leak soak testing).
- Live Kubernetes / Cloud Run rolling deployment & multi-replica WebSocket Pub/Sub failover across physical containers.
- External PSP or live SMS aggregator network latency/outages (payment gateway intentionally unselected per Section 2.1).
- Multi-day `pgBackRest` / `WAL-G` point-in-time replay from cloud object storage.

---

## T. Production-Readiness Assessment

| Environment Layer | Evidence Basis | Status |
| :--- | :--- | :--- |
| **Local Development / Unit (`pg-mem`)** | `npm --prefix QCOM/backend run build`, root `tsc`/`lint`/`vite build`, and Suite #62 + regression `pg-mem` suites passed locally | **VERIFIED** |
| **CI Real Services (PG 16.6 + Redis 7.0.15)** | GitHub Actions CI **Run `46244880300`** passed all 62 test suites (`141289655505`) + `real-services.test.ts` (`141289655281`: role escalation tests, `pg_dump`/`pg_restore` drill, 15 failure-injection scenarios) | **VERIFIED** |
| **Staging Environment** | Staging compose (`archive_mode=on`), least-privilege DB scripts, runbooks `01–10`, and `DEPLOYMENT.md` ready | **READY FOR STAGING** |
| **Live Public Production** | Blocked on cloud PG/WAL/Redis provisioning, external alert routing, `zod` v4 plan, PSP selection, Tax/CA & Legal/DPO approvals | **NOT YET APPROVED FOR LIVE CUTOVER** |

---

## U. Final Git Commit and GitHub Actions CI Run IDs

- **Verified Code & Tests Commit SHA:** `ad6920f20545deadec09cbab8cb5ade2a6963fa5`
- **GitHub Actions Workflow Run ID:** `46244880300` (`https://github.com/theRawHawn/Q-Com-Backend/actions/runs/46244880300`) — Overall Conclusion: `success`
- **Job 1 (`All 62 Test Suites & Infrastructure Verification`):** Job ID `141289655505` — `completed` / `success`
- **Job 2 (`Real-Services Integration Harness (PG 16 & Redis 7.0.15)`):** Job ID `141289655281` — `completed` / `success` (`pg_dump` `425,072` bytes + `pg_restore` `1,024 ms`, Workstream A privilege isolation, Workstream K 15/15 scenarios)

---

## FINAL GATE DECISION

**`APPROVED WITH CONDITIONS — STAGING ONLY.`**

All code, database privilege isolation, backup/restore verification tooling, failure-injection testing (all 15 scenarios), DPDP technical controls, observability/alerting endpoints, graceful drain handling, runbooks (`01–10`), `DEPLOYMENT.md`, and documentation reconciliation have been verified against real PostgreSQL 16.6 and Redis 7.0.15 in CI without touching protected frontend directories or selecting a payment gateway. Live production cutover remains explicitly gated on provisioning managed cloud DB/WAL PITR infrastructure, external alert sinks, Legal/DPO & Tax/CA sign-offs, and future gateway onboarding (`PAYMENT_MODE=none`).
