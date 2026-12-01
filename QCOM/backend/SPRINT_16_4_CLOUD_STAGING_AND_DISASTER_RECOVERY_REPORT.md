# QCOM Platform — Sprint 16.4 Cloud Staging Deployment, Disaster Recovery & Operational Verification Report

**Release Candidate Target:** `v1.0.0-rc5`  
**Verified Code & Tests Commit SHA:** `782943972855d3e690c08e912604da5cd1952b80` (CI Run `46633608997` — **Both Jobs Green**)  
**Final Report Commit:** Added cleanly after `782943972855d3e690c08e912604da5cd1952b80` on `main` (verified in subsequent GitHub Actions CI run)  
**Pre-Sprint Baseline:** Code `cab46707a5a654bab0114277f0444346f568c91d` / Report `HEAD` `8a6a761ceef93c05f51f9261be90ce2589e0d795` (CI Runs `46436922527` & `46437899021`)  
**Authoritative Scope:** `QCOM/backend` + `.github/workflows/ci.yml` (Zero changes outside scope)  
**Final Gate Decision:** **B. APPROVED WITH CONDITIONS — STAGING ONLY**

---

## 1. Executive Summary

Sprint 16.4 advanced QCOM from CI-verified local/container readiness toward cloud-neutral staging deployment, runtime container verification, cross-environment isolation, TLS hardening, operational failure recovery, and reproducible load/soak testing.

Crucially, building and booting the standalone compiled container (`QCOM/backend/Dockerfile`, `NODE_ENV=production`) inside CI caught **two real deployment blockers** that prior `NODE_ENV=test` CI runs had missed:
1. **`ioredis` was absent from `QCOM/backend/package.json`** (present only in the repository root `package.json`), which would have caused immediate `ERR_MODULE_NOT_FOUND` crashes inside any standalone backend container, alongside compiled `dist/scripts/migrate.js` relative migration-path lookup mismatch.
2. **Eager module-import throws in `pushProvider.ts`, `otpProvider.ts`, and `payoutProvider.ts`** crashed the entire Express HTTP server on module load when `NODE_ENV=production` was set without live third-party provider credentials — even before `/health/live`, `/ready`, catalog browsing, or COD-only APIs could start. Moving those fail-closed checks from module import time to actual dispatch/disbursement methods preserved 100% fail-closed security while enabling clean non-root container startup (`CONTAINER_ESM_AND_IOREDIS_OK`, `34` migrations resolved).

In addition, real PostgreSQL `16.6` + Redis `7.0.15` testing caught and fixed a password-redaction regex gap in `redactSensitiveText()` (`redis://:password@host` with an empty username previously bypassed masking).

No managed cloud provider (AWS/GCP/Azure/Supabase), managed database, live alert endpoint, or payment gateway was provisioned or selected — matching the founder constraints. Therefore, **managed cloud WAL/PITR, live external alert paging, and cloud-staging capacity remain explicitly unverified**, and QCOM remains **APPROVED WITH CONDITIONS — STAGING ONLY**.

---

## 2. Baseline and Final Commit SHAs

| Stage / Artifact | Commit SHA (`main`) | GitHub Actions Run | Outcome / Notes |
| :--- | :--- | :--- | :--- |
| Pre-Sprint 16.4 Code Baseline | `cab46707a5a654bab0114277f0444346f568c91d` | `46436922527` | Sprint 16.3 verified code |
| Pre-Sprint 16.4 Report `HEAD` | `8a6a761ceef93c05f51f9261be90ce2589e0d795` | `46437899021` | Sprint 16.3 final report `HEAD` |
| Intermediate Push #1 (CI Workflow & Script Perms) | `fa51341f3bf2cb018e36b8b68cb7d6910ea22ae7` | `46632134794` | Updated `.github/workflows/ci.yml` + `chmod +x` on `.sh` scripts |
| Intermediate Push #2 (Container & Harness Core) | `bfbb397956647acce2f86fcbc7b609b48bf25f95` | `46632170485` | Caught `pushProvider.ts` `NODE_ENV=production` boot crash in Docker & empty-username Redis URL redaction gap in CI |
| Intermediate Push #3 (Lazy Fail-Closed Boot & Redaction) | `f89e7e95afc6ebea0a863fcf3186b94965360f76` | `46633085628` | Docker container job `142592428311` passed (`USER node`, 64 suites, `CONTAINER_ESM_AND_IOREDIS_OK`); caught ioredis v6 `Connection is closed.` wrapper on `WRONGPASS` test |
| **Verified Sprint 16.4 Code & CI Commit** | **`782943972855d3e690c08e912604da5cd1952b80`** | **`46633608997`** | **Both CI jobs passed 100% (`142594257719` & `142594257438`)** |
| Final Sprint 16.4 Report Commit | Recorded in `main` immediately after `78294397` | Verified post-push | Adds `SPRINT_16_4_CLOUD_STAGING_AND_DISASTER_RECOVERY_REPORT.md` |

---

## 3. Sprint 16.3 Independent Findings (Phase A Matrix)

| Component | Existing Implementation | Verified Evidence | Missing Capability | Required Action | Classification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Container Packaging & Runtime Artifact | `package.json` had `"start": "tsx src/server.ts"`; no `Dockerfile`, `.dockerignore`, or `dist/` build config; `ioredis` omitted from `QCOM/backend/package.json` | Inspected `package.json`, `tsconfig.json`, `redis.ts`, `migrator.ts` | Standalone container build, non-root `USER node`, zero `devDeps`/dotenv files, standalone `ioredis`, compiled `dist/` migrator path, lazy fail-closed prod providers | Added `Dockerfile`, `.dockerignore`, `tsconfig.build.json`, `ioredis@^6.0.0`, `migrator.ts` fallback paths, lazy fail-closed dispatch guards, and CI Docker verification | **Implemented and tested** (local + CI isolated Docker) |
| Environment & Stage Isolation | `NODE_ENV` (`development`/`test`/`production`) in `src/config/env.ts` | Inspected `env.ts` & Sprint 16.3 validation tests | No explicit `DEPLOYMENT_STAGE` distinction or guard against staging pointing to prod DB/Redis/webhooks | Added `DEPLOYMENT_STAGE`, consistency validation against `NODE_ENV`, and `assertStageResourceIsolation()` | **Implemented and tested** (unit + CI Docker staging boot) |
| Managed PostgreSQL 16 Readiness & TLS | `connection.ts`, `DATABASE_SSL_REJECT_UNAUTHORIZED`, `Migrations 033–034`, `provision-db-roles.ts` | Inspected PG roles, pool config, CI role escalation checks (`42501`) | No `DATABASE_SSL_MODE` (`disable`/`require`/`verify-ca`/`verify-full`), IPv6 `::1` check, or pool/query secret redaction; no managed cloud PG provisioned | Added `resolveDatabaseSslConfig()`, `DATABASE_SSL_MODE`, IPv6 `::1` detection, `redactSensitiveText()`, and PG failure-injection tests (`28P01`/`57014`); **cloud instance pending** | **Implemented but not cloud-tested** / **Requires external infrastructure** |
| Managed Redis >= 7.0.15 Readiness & TLS | `redis.ts`, `REDIS_FAILURE_MATRIX`, `verify-redis-version.ts` | Verified Redis `7.0.15` fail-closed `503` policy in CI | No `REDIS_TLS_REJECT_UNAUTHORIZED` / `REDIS_CA_CERT` support, and empty-username `redis://:pw@host` skipped URL regex scrubbing; no managed HA Redis provisioned | Added `resolveRedisTlsConfig()`, fixed `redactSensitiveText()` regex (`[^:\s/@]*`), added `WRONGPASS` integration test; **cloud HA Redis pending** | **Implemented but not cloud-tested** / **Requires external infrastructure** |
| WAL Archiving & PITR Disaster Recovery | `scripts/pitr-verify.ts`, `backup-postgres.sh`, `restore-postgres.sh`, `docker-compose.staging.yml` | Re-executed in CI Job `142594257438` on ephemeral `postgres:16.6-alpine` (`walArchiverFailedCount: 0`, Batch 3 excluded) | **Cloud managed WAL/PITR not executed** against any AWS/GCP/Azure managed DB (no cloud account provisioned) | Runbook 12 & 13 procedure ready; cloud PITR marked **NOT VERIFIED** pending founder provider selection & staging provisioning | **Implemented but not cloud-tested** / **Requires founder decision** |
| External Operational Alerting & Webhook Sink | `alertService.ts`, `operational_alert_events` (Migration 034), 21 rules, HMAC-SHA256 webhook client | Audited `alertService.ts` + Sprint 16.3 tests | `ALERT_WEBHOOK_URL` unset in prod/staging (`UNCONFIGURED`); full 12-case failure matrix (`429`, `500`, timeout, lost ACK, invalid URL, DNS fail, cooldown, recovery) untested | Implemented & passed all 12 scenarios in Suite #64 against local loopback sink + added scrubbing on `last_error`; **live external receiver UNCONFIGURED** | **Implemented but not cloud-tested** / **Requires founder decision** |
| Load, Burst, Soak & Financial Endurance Testing | `scripts/capacity-benchmark.ts` (120 reqs HTTP / 50 outbox events) | CI benchmark (`857.14 RPS`) | No sustained burst, multi-window soak memory-leak detection, or post-load financial parity suite | Created `scripts/load-and-soak-test.ts` (`baseline`, `burst`, `soak`, `financial`) verified against real PG 16.6 + Redis 7.0.15 in CI; **cloud staging capacity PENDING** | **Implemented but not cloud-tested** |
| Checkout Launch Policy (`PAYMENT_MODE=none`) | `orderService.ts`, `orderRoutes.ts`, `paymentRoutes.ts` | Audited checkout & payment boundary (`Sprint 15.8`) | `orderService` defaulted omitted `paymentMethod` to `'Instant UPI'` and allocated stock/coupons even in `PAYMENT_MODE=none` before failing at `/payments/create-order` | Added opt-in `COD_ONLY_MODE` flag defaulting omitted method to `'Pay on Delivery'` and rejecting non-COD pre-allocation (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY`) | **Implemented and tested** (requires founder launch decision + frontend UI alignment when enabled) |
| Legal / DPO & CA / Tax Sign-Offs | DPDP APIs (`customerService.ts`), Indian GST engine, Credit Notes, COA `5040`, Check 1–14J | Automated tests & SQL invariants verified | No signed DPO privacy notice/grievance sign-off or CA HSN/Section 34 sign-off on file | Remains **PENDING** external professional sign-offs | **Requires professional approval** |

---

## 4. Cloud Deployment Preparation (Provider-Neutral)

- **Multi-Stage Production Container (`QCOM/backend/Dockerfile`):** Uses `node:22-alpine` (`builder` compiles TypeScript via `tsconfig.build.json` into `dist/`; `runtime` installs strictly production dependencies via `npm ci --omit=dev --legacy-peer-deps`).
- **Build Exclusions (`QCOM/backend/.dockerignore`):** Excludes `.env*` (except `.env.example`), `node_modules`, `dist`, `tests`, `runbooks`, `docker-compose.*.yml`, `backups`, `*.md`, and `*.log`.
- **Migrator Path Resolution (`src/database/migrator.ts`):** `getMigrationFiles()` probes `../../migrations`, `../../../migrations`, and `path.resolve(process.cwd(), 'migrations')`, allowing both `tsx scripts/migrate.ts` and compiled `node dist/scripts/migrate.js` to run out-of-band without container startup migration execution.
- **Stage Isolation (`src/config/env.ts`):** Added `DEPLOYMENT_STAGE` (`development` | `test` | `ci` | `staging` | `production`), verifying parity with `NODE_ENV` and throwing `[Security Exception]` if `staging` references `prod`/`production`-labeled DB/Redis/alert hosts or if `production` references `staging`/`stg` resources.
- **Documentation Separation:** Created `runbooks/13-cloud-staging-and-load-soak-testing.md` documenting provider-neutral staging topology, out-of-band migrations, `load:staging`, and rollback steps.

---

## 5. Container Security Results

Verified in **Isolated Container Testing** inside GitHub Actions Job `142594257719` (`All 64 Test Suites & Infrastructure Verification`):
- **`docker build -f QCOM/backend/Dockerfile -t qcom-backend:ci-check QCOM/backend`:** Exited `0`.
- **Non-Root User Verification:** `docker run --rm --entrypoint id qcom-backend:ci-check -un` returned `node` (`UID 1000`).
- **Minimal Clean Runtime Layer Verification:** Confirmed absence of `/app/tests`, `/app/runbooks`, `/app/.env`, `/app/node_modules/tsx`, `/app/node_modules/pg-mem`, `/app/node_modules/typescript`; confirmed presence of `/app/dist/src/server.js`, `/app/dist/scripts/migrate.js`, and `/app/migrations`.
- **Production Dependency Audit (`npm --prefix QCOM/backend audit --omit=dev --audit-level=high`):** **`0 vulnerabilities`** across `197` audited packages (`149` runtime packages installed in Docker runtime layer, `0 vulnerabilities`).
- **Compiled ESM Staging/Production Boot Check:** Running `node` inside `qcom-backend:ci-check` with `NODE_ENV=production` + `DEPLOYMENT_STAGE=staging` + `PAYMENT_MODE=none` + `COD_ONLY_MODE=true` cleanly loaded `./dist/src/app.js`, `ioredis`, and `./dist/src/database/migrator.js` (`CONTAINER_MIGRATIONS_COUNT=34`, `CONTAINER_ESM_AND_IOREDIS_OK`).
- **Dockerfile Hardening Checks (Suite #64):** Verified `HEALTHCHECK` on `/health/live`, direct Node PID 1 `CMD ["node", "dist/src/server.js"]`, zero `COPY`/`ADD` `.env` rules.

---

## 6. PostgreSQL Managed Deployment Readiness

- **Implemented Controls (`src/config/env.ts`, `src/database/connection.ts`, `Migrations 033–034`):**
  - Least-privilege separated credentials (`qcom_migrator` DDL owner, `qcom_app_runtime` `NOSUPERUSER` DML-only, `qcom_readonly` reporting-only).
  - TLS enforcement (`DATABASE_SSL_MODE=verify-full` default, `DATABASE_SSL_REJECT_UNAUTHORIZED=true`, optional `DATABASE_CA_CERT`), rejecting `disable` or `false` on remote `NODE_ENV=production` hosts while handling IPv4 `127.0.0.1`/`localhost` and IPv6 `::1`/`[::1]`.
  - Automatic secret scrubbing (`redactSensitiveText`) on PG connection/pool/query error messages.
  - Statement/query timeouts (`DATABASE_STATEMENT_TIMEOUT_MS=10000`, `DATABASE_QUERY_TIMEOUT_MS=10000`) and bounded `pg.Pool` sizing.
- **Verified in Real PG 16.6 Integration CI (`Job 142594257438`):**
  - Invalid PG credentials (`28P01`) rejected cleanly with password scrubbed.
  - Query hitting `60ms` `statement_timeout` aborted with SQLSTATE `57014`, followed by immediate clean pool recovery (`SELECT 1 -> 1`).
  - Role isolation tests confirmed `qcom_app_runtime` blocked (`42501`) from `qcom_internal`, `schema_migrations`, DDL, and financial `DELETE`/`TRUNCATE`.
- **Managed Cloud Gap:** No cloud RDS / Cloud SQL / Azure Flexible Server PostgreSQL instance exists yet; automated daily encrypted snapshots, cloud TLS CA rotation, Multi-AZ failover, and managed off-region WAL storage remain **PENDING** cloud provisioning.

---

## 7. Redis Managed Deployment Readiness

- **Implemented Controls (`src/database/redis.ts`, `src/config/env.ts`):**
  - Explicit `ioredis@^6.0.0` declaration in `QCOM/backend/package.json`.
  - Non-local production/staging hosts require `rediss://` TLS + password/ACL auth (`REDIS_TLS_REJECT_UNAUTHORIZED=true`, optional `REDIS_CA_CERT`), failing closed on startup otherwise.
  - Connection string & error log scrubbing via `redactSensitiveText()`, including empty-username URLs (`redis://:secret@host` and `rediss://:secret@host`).
  - Authoritative `REDIS_FAILURE_MATRIX`: sensitive OTP/payment/COD/coupon/return rate limiters fail closed (`503`); general browsing fails open with `X-RateLimit-Status: unavailable`; all money & stock invariants remain backed by PostgreSQL `FOR UPDATE` row locks.
- **Verified in Real Redis `7.0.15` Integration CI (`Job 142594257438`):**
  - `WRONGPASS` auth failure captured and scrubbed without exposing the injected password.
  - Outage recovery, `PING -> PONG`, Lua rate limiting, and zero PostgreSQL order duplication verified under Redis disruption.
- **Managed Cloud Gap:** No managed cloud HA Redis cluster (Sentinel/Cluster with TLS) is provisioned yet (**PENDING**).

---

## 8. WAL/PITR Cloud Verification

| Environment Tier | Status | Evidence |
| :--- | :--- | :--- |
| **Isolated Container WAL/PITR (`scripts/pitr-verify.ts`, `postgres:16.6-alpine`)** | **VERIFIED IN CI** (`Job 142594257438`) | `baseBackupDurationMs: 1534`, `pitrRecoveryDurationMs: 588`, `walSegmentsArchivedCount: 4`, `walArchiverArchivedCount: 4`, `walArchiverFailedCount: 0`, `recoveryTargetTime: 2026-12-01 11:09:55.343706+00`, `preBaseBackupBatchPresent: true`, `postBaseBackupPreTargetBatchPresent: true`, `postTargetBatchExcluded: true`, `glDoubleEntryBalanced: true`, `ledgerImmutabilityEnforced: true` |
| **Logical Dump & Corruption Rejection (`scripts/backup-restore-verify.ts`)** | **VERIFIED IN CI** (`Job 142594257438`) | SHA-256 verification, corrupted artifact rejection (`exit != 0`), clean restore across `001–034`, and full financial row-count parity verified |
| **Managed Cloud WAL Archiving & PITR Drill** | **NOT VERIFIED** | **No managed cloud database exists (`managedCloudPitrProvisioned: false`).** Cloud snapshot retention, encrypted WAL object storage, and real cloud point-in-time clone drills cannot execute until a cloud provider is selected and staging DB is provisioned |

---

## 9. Actual RPO/RTO Results

| Failure Scope | Architecture Target | Measured CI / Isolated Evidence (Non-Cloud) | Actual Cloud Production Status |
| :--- | :--- | :--- | :--- |
| PostgreSQL Point-in-Time Restore | RPO `<= 60s` / RTO `<= 15m` | Ephemeral 16.6 container `pg_basebackup`: `1.53s`; WAL PITR restore & promotion: `0.59s` | **NOT VERIFIED IN CLOUD** |
| PostgreSQL Logical Backup Restore | RPO `<= 24h` / RTO `<= 30m` | `pg_dump --format=custom` + `pg_restore` on small integration dataset in CI (< 15s) | **NOT VERIFIED IN CLOUD (depends on real DB GB volume)** |
| Redis Cache / Broker Loss | `0` Financial RPO / RTO `<= 5m` | PG row locks preserved `0` oversell & `0` duplicate orders during Redis outage in CI | Managed HA Redis failover RTO **PENDING** |
| Single API Instance Failure | Stateless `/ready` `503 DRAINING` (`15s` drain) | Verified unit/integration `SIGTERM` -> `/ready` `503` drain | Ingress LB target drain behavior **PENDING** |

---

## 10. External Alert Delivery Results

- **Production Live External Paging / Webhook Status:** **`UNCONFIGURED`** (Founder has not yet selected an external alerting/incident management provider; `ALERT_WEBHOOK_URL` is intentionally unset).
- **Automated 12-Case Webhook Matrix (Local/CI Test Tier — Suite #64 against ephemeral loopback HTTP receiver):**
  1. Valid alert firing -> HMAC-SHA256 signature (`X-QCOM-Alert-Signature: sha256=...`) verified with `crypto.timingSafeEqual`.
  2. Invalid webhook URL (`not-a-valid-url`) -> fails gracefully, marks `FAILED` with redacted `last_error`, API unaffected.
  3. Unreachable DNS host (`alerts.invalid.qcom.test`) -> bounded network error logged safely.
  4. Receiver timeout (`> 150ms`) -> aborted cleanly via `AbortController`.
  5. HTTP `500` upstream -> executes bounded `ALERT_WEBHOOK_MAX_RETRIES`, records retry count.
  6. HTTP `429` rate-limit response -> handled safely without crashing request/timer paths.
  7. Tampered HMAC verification -> signature mismatch cleanly rejected.
  8. Lost ACK (`socket.destroy()` mid-response) -> handled safely as failed delivery attempt.
  9. Duplicate trigger consolidation -> `dedupe_key` preserves single active `FIRING` episode.
  10. Bounded retry count verification (`ALERT_WEBHOOK_MAX_RETRIES=2` -> 3 total HTTP attempts).
  11. Anti-storm cooldown suppression -> repeated dispatch increments `suppressed_count` without re-paging.
  12. Condition recovery -> clears to `RESOLVED` with `resolved_at`, permitting future fresh incident delivery.

---

## 11. Cloud Staging Load Test Results

- **Managed Cloud Staging Load Test:** **PENDING (Not executed — no cloud staging environment provisioned).**
- **Reproducible CI Load & Burst Verification (`scripts/load-and-soak-test.ts` on isolated PG 16.6 + Redis 7.0.15 in CI Job `142594257438`):**
  - **Target Endpoints:** Authenticated Express HTTP server (`GET /api/catalog/products`, `GET /ready`) backed by PostgreSQL `16.6` & Redis `7.0.15`.
  - **Baseline (`150` requests @ concurrency `15`):** Duration `123ms`, Throughput **`1,219.51 RPS`**, Latency `p50: 10.18ms`, `p95: 24.51ms`, `p99: 36.26ms`, `max: 36.88ms`, HTTP `2xx: 150`, `4xx/429/5xx/timeouts: 0`.
  - **Burst (`180` requests @ concurrency `45`):** Duration `134ms`, Throughput **`1,343.28 RPS`**, Latency `p50: 17.95ms`, `p95: 110.02ms`, `p99: 124.43ms`, `max: 124.52ms`, HTTP `2xx: 180`, `4xx/429/5xx/timeouts: 0`.
  - *(Note: These are loopback CI runner numbers on single-node containers, NOT cloud network/TLS/multi-instance capacity guarantees.)*

---

## 12. Soak Test Results

- **Managed Cloud Staging Long-Duration Soak:** **PENDING** (real staging soak over 30–60+ minutes should execute once cloud staging containers and DB are provisioned via `npm --prefix QCOM/backend run load:staging -- --mode=soak`).
- **CI Multi-Window Soak Execution (`Job 142594257438`, `PG 16.6 + Redis 7.0.15`):**
  - Executed `4` continuous windows over `3,215ms` (`6,079` total HTTP requests, concurrency `15`, `0` HTTP `5xx` errors).
  - Latency stayed flat-to-improving (`Window 1 p95: 11.62ms` -> `Window 4 p95: 8.58ms`).
  - V8 Heap usage peaked during warm-up allocation in Window 3 (`138.96MB`) and GC-settled downward to `93.89MB` in Window 4 (`heapStart: 41.31MB`, `heapEnd: 93.89MB`, `rssStart: 163.73MB`, `rssEnd: 272.48MB`); `leakDetected: false`.
  - DB Pool stayed healthy (`total: 12`, `idle: 12`, `waiting: 0`, `poolExhaustionDetected: false`) and outbox pending depth held constant (`10`, `0` errors).
- **Synthetic Financial Parity Workload Post-Soak:** `3` COD orders created/delivered (`3` `cod_collections` + `3` verified `cod_remittances`) + `3` cancellations rolled back -> `glBalancedAfterWorkload: true`, `glTrialBalanceDiff: 0`, `reconciliationDiscrepanciesCreated: 0`.

---

## 13. Financial Failure-Injection Results

Executed against **real PostgreSQL `16.6` & Redis `7.0.15`** in CI Job `142594257438` (plus existing Sprint 16.2 15-scenario regression suite):
1. **PG Bad Credentials (`28P01`):** Rejected cleanly; `redactSensitiveText` masked password in error string.
2. **PG Statement Timeout (`57014` at `60ms`) + Recovery:** Timed out long query cleanly and recovered subsequent query (`SELECT 1 -> 1`) on the same pool.
3. **Redis `WRONGPASS` Auth Failure + Concurrent HTTP Order Deduplication:** `badRedis` rejected connection with password redacted; 4 simultaneous identical `POST /api/v1/orders/create` calls with the same `Idempotency-Key` converged to strictly **1 created order** (`200` / `409`).
4. **Scarce-Inventory Concurrency Race (`stock_count = 3`, `8` concurrent buyers):** Strictly **`3` orders succeeded**, **`5` failed cleanly** with `INSUFFICIENT_STOCK`; `stock_count - reserved_count = 0` (never negative).
5. **Refund Retry After Timeout:** Duplicate `refundService.createRefund` with identical `idempotencyKey` returned the exact same `refund.id` (`COUNT(*) = 1` row).
6. **COD Remittance Retry Idempotency & GL Trial Balance:** Verified idempotent COD submission convergence and post-test `SUM(DEBIT) == SUM(CREDIT)` (`0.00` discrepancy).

---

## 14. Security Findings

1. **Discovered & Fixed — Empty-Username Redis Password Scrubbing Gap:** `redactSensitiveText()` regex previously matched `[^:\s/@]+:` before the password, allowing `redis://:secret@host` (standard username-less Redis AUTH URIs) to bypass masking. Fixed (`[^:\s/@]*:`) and covered by automated unit and real-Redis tests.
2. **Discovered & Fixed — Production Container Import-Time Crash (`ioredis`, `pushProvider`, `otpProvider`, `payoutProvider`):** Missing `ioredis` in `QCOM/backend/package.json` plus synchronous constructor/init throws in `NODE_ENV=production` prevented standalone containers from booting `/health/live`, `/ready`, or COD routes cleanly without third-party SMS/FCM/payout secrets. Fixed without relaxing any runtime fail-closed throw on actual SMS, push, or banking disbursement execution.
3. **Discovered & Mitigated — `PAYMENT_MODE=none` Default Checkout Behavior:** `orderService` defaulted omitted `paymentMethod` to `'Instant UPI'` and reserved stock/coupons before failing at `/payments/create-order`. Added `COD_ONLY_MODE=true` fail-closed checkout flag.
4. **Dependency Vulnerabilities:** `npm --prefix QCOM/backend audit --omit=dev --audit-level=high` = **`0 vulnerabilities`**.
5. **Container Least Privilege:** `Dockerfile` runs strictly as unprivileged `USER node`, with no `.env` files, tests, docs, or `devDependencies`.

---

## 15. Production Launch Policy Decision Pack (Phase J)

| Option | Posture & Behavior | Backend Code Readiness | Remaining Requirements |
| :--- | :--- | :--- | :--- |
| **Option A: Staging-Only Verification (Current Active Posture)** | `NODE_ENV=production`, `DEPLOYMENT_STAGE=staging`, `PAYMENT_MODE=none` | **Ready** (container builds, boots, health probes & COD workflows pass) | Provision cloud staging DB/Redis/alerts & execute live staging PITR + load/soak |
| **Option B: Initial COD-Only Public Launch** | `NODE_ENV=production`, `DEPLOYMENT_STAGE=production`, `PAYMENT_MODE=none`, `COD_ONLY_MODE=true` | **Backend Flag Ready** (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY` rejects non-COD prior to stock/coupon allocation; omitted `paymentMethod` defaults to `'Pay on Delivery'`) | **Requires Founder approval**, **Customer PWA UI hiding online payment methods** (protected UI directory `QCOM/customer-app/src/**`), plus cloud HA DB/PITR, HA Redis, live SMS OTP adapter, live alert webhook, & Legal/DPO/CA sign-offs |
| **Option C: Full Online Payments Launch (Future Phase)** | `NODE_ENV=production`, `DEPLOYMENT_STAGE=production`, `PAYMENT_MODE=production`, `COD_ONLY_MODE=false` | **Gateway Interface Ready** (`PaymentProvider` neutral abstraction) | **Requires Founder PSP selection**, KYC/legal onboarding, live PSP adapter + HMAC webhook integration, live banking payout rail (`payoutProvider.ts`), & full Option B prerequisites |

---

## 16. Documentation Updates (Phase K)

Updated across `QCOM/backend/` strictly matching verified code:
- Created **`runbooks/13-cloud-staging-and-load-soak-testing.md`** (provider-neutral staging topology, container build & out-of-band migrations, `load:staging` procedure, rollback steps).
- Updated **`runbooks/01-postgresql-outage.md`** and **`runbooks/02-redis-outage.md`** (`DATABASE_SSL_MODE`/`DATABASE_CA_CERT`, `REDIS_TLS_REJECT_UNAUTHORIZED`/`REDIS_CA_CERT`, automatic `redactSensitiveText`).
- Updated **`DEPLOYMENT.md`**, **`SECURITY.md`**, **`ARCHITECTURE.md`**, **`API.md`**, **`INTEGRATIONS.md`**, **`SETUP.md`**, **`DEBUGGING.md`**, **`TESTING.md`**, **`FEATURES.md`**, **`PLAN.md`**, **`README.md`**, **`AGENTS.md`**, and **`.env.example`**.

---

## 17. Migrations Introduced

**None (`0` new migrations).** Historical migrations `001`–`034` were preserved untouched (`34` total).

---

## 18. Files Changed

- **CI Workflow:** `.github/workflows/ci.yml`
- **Container & Build Manifests:** `QCOM/backend/Dockerfile`, `QCOM/backend/.dockerignore`, `QCOM/backend/tsconfig.build.json`, `QCOM/backend/package.json`, `QCOM/backend/package-lock.json`, `QCOM/backend/.env.example`
- **Runtime Code (`QCOM/backend/src/`):** `config/env.ts`, `database/connection.ts`, `database/migrator.ts`, `database/redis.ts`, `middleware/errorHandler.ts`, `modules/auth/otpProvider.ts`, `modules/notifications/pushProvider.ts`, `modules/observability/alertService.ts`, `modules/orders/orderService.ts`, `modules/orders/orderTypes.ts`, `modules/settlements/payoutProvider.ts`, `routes/orderRoutes.ts`, `server.ts`
- **Scripts & Tests:** `QCOM/backend/scripts/load-and-soak-test.ts`, `QCOM/backend/tests/sprint16-4-cloud-staging-dr-verification.test.ts`, `QCOM/backend/tests/run-all-tests.ts`, `QCOM/backend/tests/integration/real-services.test.ts`, `QCOM/backend/tests/sprint14-staging-validation.test.ts`, `QCOM/backend/tests/sprint16-2-production-security-and-resilience.test.ts`
- **Docs & Runbooks:** `QCOM/backend/runbooks/13-cloud-staging-and-load-soak-testing.md`, `QCOM/backend/runbooks/01-postgresql-outage.md`, `QCOM/backend/runbooks/02-redis-outage.md`, `DEPLOYMENT.md`, `SECURITY.md`, `ARCHITECTURE.md`, `API.md`, `INTEGRATIONS.md`, `SETUP.md`, `DEBUGGING.md`, `TESTING.md`, `FEATURES.md`, `PLAN.md`, `README.md`, `AGENTS.md`, `SPRINT_16_4_CLOUD_STAGING_AND_DISASTER_RECOVERY_REPORT.md`
- **Protected Directories Modified:** **Zero** (`QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`, migrations `001–034` untouched).

---

## 19. Tests Added and Executed

| Verification Tier | What Executed | Result | Honest Scope Note |
| :--- | :--- | :--- | :--- |
| **1. Local Testing** | `tsc --noEmit` (backend & root), `npm run build:dist`, `npm audit`, ESLint/`tsc`, compiled `dist/src/app.js` staging/prod boot test, Suite #64 (`sprint16-4-cloud-staging-dr-verification.test.ts`) | **PASSED** (`0` audit vulns, `LOCAL_DIST_PROD_BOOT_OK 34`) | Suite #64 runs against `pg-mem` + local loopback webhook sink |
| **2. CI Testing (`Run 46633608997`, Job `142594257719`)** | PG 16 + Redis `7.0.15` services, migrations `001–034`, seeds, all **64 suites** (`48.01s`), `tsc`, Vite build, `npm audit` | **PASSED** | Isolated GitHub Actions runner service containers |
| **3. Isolated Container Testing (Job `142594257719`)** | `docker build -f QCOM/backend/Dockerfile`, `USER node` check, no `.env`/tests/devDeps check, `dist/src/app.js` + `ioredis` + `migrator.js` (`34` files) in `NODE_ENV=production` | **PASSED** | Built & inspected inside CI runner (`CONTAINER_ESM_AND_IOREDIS_OK`) |
| **4. Real PG 16.6 / Redis 7.0.15 Integration (Job `142594257438`)** | Full integration suite + PG/Redis failure injections + concurrent duplicate HTTP order race + scarce stock race + refund/COD retries + `backup-restore-verify.ts` + `pitr-verify.ts` + `capacity-benchmark.ts` + `load-and-soak-test.ts` (`baseline`, `burst`, `soak`, `financial`) | **PASSED** (`glTrialBalanceDiff: 0`, `discrepancies: 0`) | Ephemeral CI Docker Compose PG 16.6 & Redis 7.0.15 containers |
| **5. Actual Managed-Cloud Staging Testing** | **NOT EXECUTED** | **PENDING** | **No cloud staging environment or managed DB/Redis exists yet** |
| **6. Actual Production Verification** | **NOT EXECUTED** | **BLOCKED** | **Gated on cloud infrastructure, live integrations & legal/tax sign-offs** |

---

## 20. CI Evidence

- **Commit Verified:** `782943972855d3e690c08e912604da5cd1952b80`
- **GitHub Actions Workflow Run:** **`46633608997`** (`status: completed`, `conclusion: success`)
  - **Job `142594257719`** — `All 64 Test Suites & Infrastructure Verification`: **`completed` / `success`** (Migrations `001–034`, all 64 suites in `48.01s`, `npm audit` `0` vulns, `build:dist`, real `Dockerfile` build & non-root `node` production boot check).
  - **Job `142594257438`** — `Real-Services Integration Harness (PG 16 & Redis 7.0.15)`: **`completed` / `success`** (`pitr-verify.ts`, `backup-restore-verify.ts`, `capacity-benchmark.ts`, Sprint 16.4 PG/Redis failure injections, concurrency races, and `load-and-soak-test.ts` full run).

---

## 21. Cloud Infrastructure Evidence

- **Managed Cloud Staging Cluster:** **None provisioned (`UNCONFIGURED` / `PENDING`).**
- **Managed Cloud PostgreSQL & WAL/PITR:** **NOT VERIFIED in cloud.**
- **Managed Cloud HA Redis:** **NOT VERIFIED in cloud.**
- **Live External Alert Delivery (`ALERT_WEBHOOK_URL`):** **UNCONFIGURED.**
- **Cloud Staging Load & Long Soak:** **PENDING.**

---

## 22. Remaining Founder Decisions

1. Cloud hosting provider & deployment region.
2. Managed PostgreSQL 16 provider/tier, Multi-AZ vs single-AZ staging, backup retention window, and formal RPO/RTO SLA targets.
3. Managed Redis HA (`>= 7.0.15`) provider & tier.
4. External alerting / on-call incident provider (`ALERT_WEBHOOK_URL` target).
5. Launch payment policy selection (**Option B COD-Only** vs waiting for **Option C PSP integration**) and, later, PSP vendor selection.
6. Telephony SMS provider (`TELEPHONY_MODE` live adapter) & FCM credentials (`FCM_SERVICE_ACCOUNT`) before live customer traffic.

---

## 23. Remaining Legal / DPO / CA Approvals

- **Legal / DPO Sign-Off (PENDING):** Final review of DPDP privacy notice text, customer grievance officer SLA workflow, and statutory retention periods.
- **Tax Counsel / Chartered Accountant Sign-Off (PENDING):** Sign-off on HSN/SAC product catalog classifications, Section 34 credit note commercial/cutoff rules, COA `5040` promotional subsidy reversal treatment, and NIC IRP (`EINVOICING_ENABLED`) statutory threshold cutover.

---

## 24. Exact Production Blockers

1. Managed cloud hosting, managed PostgreSQL 16 (`qcom_migrator` / `qcom_app_runtime` / `qcom_readonly`, TLS `verify-full`), and verified **cloud WAL/PITR restore drill** (`NOT VERIFIED`).
2. Managed HA Redis `>= 7.0.15` over TLS (`rediss://`) (`NOT PROVISIONED`).
3. Live external alert webhook receiver (`ALERT_WEBHOOK_URL` + `ALERT_WEBHOOK_SECRET`) verified end-to-end with on-call paging (`UNCONFIGURED`).
4. Real managed-cloud staging load & sustained soak test execution via `load:staging` (`PENDING`).
5. Live telephony OTP SMS integration (`otpProvider.ts`), push credentials (`FCM_SERVICE_ACCOUNT`), and banking payout rail (`payoutProvider.ts`) (`BLOCKED` in `NODE_ENV=production` by `[Provider Security Exception]`).
6. Payment policy approval (either **Option B** `COD_ONLY_MODE=true` + customer UI alignment OR **Option C** PSP integration — currently `PAYMENT_MODE=none`).
7. Written Legal/DPO and CA/Tax Counsel approvals (`PENDING`).

---

## 25. Final Gate Decision

### **B. APPROVED WITH CONDITIONS — STAGING ONLY**

**Rationale:** Every application, container security, TLS, stage-isolation, failure-injection, concurrency, double-entry financial parity, and local/CI PostgreSQL 16 + Redis 7.0.15 requirement is implemented and verified green in GitHub Actions Run `46633608997` (`782943972855d3e690c08e912604da5cd1952b80`). Live public production **cannot** be approved yet because no managed cloud database, HA Redis cluster, cloud PITR restore, live alert webhook paging, SMS/payout adapters, or Legal/DPO/CA sign-offs exist outside CI.
