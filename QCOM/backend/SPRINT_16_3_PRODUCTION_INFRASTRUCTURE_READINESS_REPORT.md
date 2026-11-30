# SPRINT 16.3 — PRODUCTION INFRASTRUCTURE READINESS, SECURITY REMEDIATION & DEPLOYMENT GATE

**Repository:** `https://github.com/theRawHawn/Q-Com-Backend.git`  
**Branch:** `main`  
**Target Directory:** `QCOM/backend`  
**Payment Gateway Mode Policy:** Strictly payment-gateway neutral (`PAYMENT_MODE=none` in production, `mock` in test/dev; zero gateway SDKs or provider selection).  
**Final Gate Decision:** **`B. APPROVED WITH CONDITIONS — STAGING ONLY`**

---

## 1. Executive Summary

Sprint 16.3 performed an independent verification of Sprint 16.2's controls, resolved the outstanding `GHSA-mrhx-c7xc-m3w5` (`zod`) high-severity advisory, proved isolated PostgreSQL 16.6 logical backup/restore and physical WAL archiving + Point-In-Time Recovery (PITR), built durable operational alerting with bounded HMAC-SHA256 webhook delivery and anti-storm cooldowns, tightened runtime PostgreSQL 16 role privileges, updated all 16 canonical documents and 12 runbooks to reflect exact implemented schemas and CLIs, and compiled the Legal/DPO & Tax/CA Evidence Pack.

During independent verification against real PostgreSQL 16.6 containers in CI, two concrete defects were uncovered and repaired cleanly:
1. **`pg_restore` extension check defect (`scripts/backup-restore-verify.ts`, `tests/integration/real-services.test.ts`):** Sprint 16.2 hardcoded verifying `['uuid-ossp', 'pgcrypto', 'btree_gist']` extensions copied from stale docs, even though Migration `001_enable_extensions.sql` only creates `"uuid-ossp"` (plus optional `"postgis"`, and PostgreSQL 16 uses built-in `gen_random_uuid()`). Repaired `backup-restore-verify.ts` to verify `'uuid-ossp'` plus exact parity for every extension installed on the source database, and corrected `DATABASE.md` and `runbooks/08-database-restore.md`.
2. **Real-container PITR ledger schema mismatch (`scripts/pitr-verify.ts`):** Initial synthetic GL inserts used hypothetical column names (`account_type`, `idempotency_key`, `total_debit`) rather than QCOM's actual schema (`category`/`normal_balance` on `general_ledger_accounts`, `transaction_reference`/`total_debits`/`total_credits` on `ledger_journal_batches`, and `journal_batch_id`/`narration` on `general_ledger_entries`). Corrected SQL statements to match Migrations `005`, `027`, and `030`.

All 63 automated backend suites, `tsc --noEmit`, root `vite build`, ESLint, `npm audit --omit=dev --audit-level=high` (**0 vulnerabilities**), and the isolated PostgreSQL 16.6 + Redis 7.0.15 integration harness passed cleanly in GitHub Actions CI Run **`46436922527`** on code commit **`cab46707a5a654bab0114277f0444346f568c91d`**.

Despite passing CI, QCOM **must NOT go directly to production** until the founder provisions managed-cloud infrastructure (RDS/Cloud SQL PostgreSQL 16 with KMS-encrypted WAL/PITR, isolated Redis 7 with TLS + AUTH, runtime secret manager, TLS edge termination), configures a real external `ALERT_WEBHOOK_URL` destination, obtains Lawyer/DPO and Chartered Accountant (CA) sign-offs, and keeps `PAYMENT_MODE=none` (or completes future gateway onboarding).

---

## 2. Baseline Commit and Final Commits

| Milestone | Commit SHA | Notes |
|---|---|---|
| Sprint 16.2 Code Baseline | `ad6920f20545deadec09cbab8cb5ade2a6963fa5` | Pre-Sprint 16.3 code baseline (CI Run `46244880300`) |
| Sprint 16.2 Report Baseline (`HEAD`) | `bf8f8f6a759f457489b3b6a45a204a015d73f363` | Pre-Sprint 16.3 `HEAD` verified cleanly before modifications |
| Sprint 16.3 Push #1 (Core Implementation) | `436ae72ee9d91cfb675fe70652f6bd5175e164bf` | Zod v4 upgrade, Migration 034, WAL/PITR harness, alerting, docs & runbooks (CI Run `46435477349` — caught `pgcrypto` assumption) |
| Sprint 16.3 Push #2 (Restore Extension Parity) | `01ff840458d4e41479ca7551905540ab788097e8` | Restored `.sh` executable permissions & fixed `pg_restore` source extension parity (CI Run `46436223040` — passed backup/restore, caught PITR GL column mismatch) |
| **Sprint 16.3 Verified Code & Tests** | **`cab46707a5a654bab0114277f0444346f568c91d`** | Fixed `pitr-verify.ts` GL schema; **both CI jobs passed** (CI Run `46436922527`) |
| Sprint 16.3 Final Report Commit | Recorded in Git `main` history after `cab4670` | Adds this `SPRINT_16_3_PRODUCTION_INFRASTRUCTURE_READINESS_REPORT.md` |

All changes strictly obey protected scope (`QCOM/backend/**` and `.github/workflows/ci.yml` only; zero changes to `QCOM/customer-app/src/**`, `QCOM/delivery-app/**`, `QCOM/admin-portal/src/**`, root `src/**`, or historical migrations `001`–`033`).

---

## 3. Phase A — Sprint 16.2 Independent Inspection Findings

| Area | Existing Implementation | Independently Verified | Actual Gap | Required Action | Classification |
|---|---|---|---|---|---|
| Git Baseline & History | `main` at `bf8f8f6` (`ad6920f` code), clean workspace | Yes | None | Proceed against verified baseline | Implemented and tested |
| Zod Security Advisory (`GHSA-mrhx-c7xc-m3w5`) | `zod@^3.24.2` resolved to `3.25.76` | Yes | Direct runtime dep vulnerable to `<4.6.6` advisory; `.strict()` deprecated in Zod v4 (`z.strictObject` / strict booleans) | Upgrade to `zod@^4.6.7`, replace coercions safely, verify `npm audit` = 0 | Implemented and tested |
| PostgreSQL Role Isolation (`Migration 033`, `provision-db-roles.ts`) | Separate `qcom_migrator`, `qcom_app_runtime`, `qcom_readonly`; verified in real PG 16 | Yes | Runtime still lacked explicit `REVOKE` on `operational_alert_events` and tightened default/table grants on Sprint 16.3 objects | Add forward-only Migration `034`, extend `provision-db-roles.ts` with idempotent grants & production host SSL checks | Implemented and tested |
| Logical Backup & Restore (`backup-restore-verify.ts`) | `pg_dump -Fc` + SHA-256 + `pg_restore` drill | Yes | Hardcoded `['uuid-ossp', 'pgcrypto', 'btree_gist']` failed real PG 16 restore (`001` installs `uuid-ossp` only) | Fix parity verification against `sourceCatalog.extensions` + require `'uuid-ossp'` | Implemented and tested |
| Physical WAL Archiving & PITR (`runbooks/07,08`) | Documented conceptually; zero executable WAL/PITR test existed | Yes | No executable WAL archiving or PITR test or recovery duration metric; cloud PITR not provisioned | Build `scripts/pitr-verify.ts` (isolated PG 16.6 containers) + Runbook 12; flag cloud PITR as infra blocker | Requires external infrastructure |
| Observability & Alerting (`metricsService.ts`, `adminCompatibilityRoutes.ts`) | In-memory metrics + `GET /admin/observability/alerts` JSON polling | Yes | Missing durable alert table, several failure-condition rules (backup/WAL/PITR/5xx/timeouts), cooldown anti-storm logic, and webhook sink | Add `operational_alert_events`, `alertService.ts` (21 rules, HMAC-SHA256 webhook, cooldown), `/alerts/history`, `/readiness`; external URL still unset | Requires external infrastructure |
| Production Env & Secret Hygiene (`env.ts`, `securityHeaders.ts`, `connection.ts`) | `validateProductionSecurity()`, key overlap, audit redaction | Yes | `.env.example` & env schema needed boolean string parsing safety (`'false'`/`'0'`), SSL mode & pool bounds, HSTS / `Permissions-Policy`, `ALERT_WEBHOOK_*` | Harden `parseStrictBooleanEnv()`, `env.ts`, `securityHeaders.ts`, `connection.ts` pool utilization telemetry | Implemented and tested |
| Failure Injection & Financial Recovery (`real-services.test.ts` Workstream K) | 15 scenarios in real PG 16 + Redis 7, plus `sprint16-1` regressions | Yes | Needed capacity benchmark & post-Sprint 16.3 recovery/alerting regression verification | Keep all 15 scenarios green, add Sprint 16.3 regression & HTTP/Outbox capacity harness | Implemented and tested |
| Canonical Docs & Runbooks (`README.md`, `TESTING.md`, `DATABASE.md`, `runbooks/01–10`) | Docs existed with Sprint 16.2 updates | Yes | Stale SQL columns (`journal_entries`/`journal_lines`, `resolved_at`, `ledger_entries`), wrong CLI flags on `restore-postgres.sh`, stale `pgcrypto`/`btree_gist` notes, missing Runbooks 11 & 12 | Update all 16 canonical docs, repair SQL/CLI errors in Runbooks 01–10, author Runbooks 11 & 12 | Implemented and tested |
| Payment Gateway Readiness (`PAYMENT_MODE`) | `PAYMENT_MODE=none` in prod, `mock` in test | Yes | Deliberately unselected by founder; cannot process live gateway transactions | Maintain strict neutrality; defer onboarding until founder decision | Requires human/legal/professional approval |
| DPDP Privacy & Tax/CA Rules (`customerService.ts`, `pricingService.ts`, `statutory`) | Technical consent, export, erasure, GST/TCS/TDS mechanics built | Yes | Unverified by Lawyer, DPO, or Chartered Accountant (no formal retention schedule or tax rule sign-off) | Compile full 18-item Legal/DPO & Tax/CA Evidence Pack for sign-off | Requires human/legal/professional approval |

---

## 4. Phase B — Zod Security Advisory (`GHSA-mrhx-c7xc-m3w5`) Investigation & Remediation

### Investigation Results
1. **Affected Installed Version:** Before Sprint 16.3, `QCOM/backend/package.json` specified `"zod": "^3.24.2"` and `QCOM/backend/package-lock.json` resolved `node_modules/zod` to **`3.25.76`**, which is strictly below **`4.6.6`** (`GHSA-mrhx-c7xc-m3w5`).
2. **Direct vs Transitive:** `zod` is a **direct runtime dependency** of `qcom-backend`. Zero transitive packages in `QCOM/backend` depend on another version of `zod`.
3. **Multiple Versions Check:** `npm --prefix QCOM/backend ls zod --all` confirms **exactly one** installed version (`zod@4.6.7`) after remediation; root workspace `/package.json` does not import `zod`.
4. **Usage Scope:** `src/config/env.ts` is the sole importer of `zod` across `QCOM/backend/src/**`.
5. **Compatibility Risks Identified & Remediated:**
   - In Zod v4, `z.coerce.boolean()` treats any non-empty string (`"false"`, `"0"`) as truthy via JS `Boolean(...)`. Replaced boolean env flags with `parseStrictBooleanEnv()` supporting strict case-insensitive boolean parsing (`'true'`/`'1'`/`'yes'` -> `true`, `'false'`/`'0'`/`'no'` -> `false`, rejecting invalid strings).
   - Updated `EnvConfig` schema field parsing cleanly for optional webhook/readiness/SSL settings so legacy suites typing `EnvConfig` continue compiling under strict TypeScript without weakening runtime validation.

### Post-Remediation Verification
- `npm --prefix QCOM/backend audit --omit=dev --audit-level=high`: **`found 0 vulnerabilities`** (verified locally and in CI Job `141911269734`).
- `npm --prefix QCOM/backend run build` (`tsc --noEmit`): passed cleanly.
- `tests/sprint16-3-production-readiness-and-alerting.test.ts` Group 1 explicitly asserts `zod@^4.6.7` bounds, strict `"false"` -> `false` parsing, `"invalid"` rejection, and fail-closed production env guards.

---

## 5. Dependency Tree Before and After

| Metric | Before Sprint 16.3 (`bf8f8f6`) | After Sprint 16.3 (`cab4670`) | Evidence |
|---|---|---|---|
| `package.json` specification | `"zod": "^3.24.2"` | `"zod": "^4.6.7"` | `QCOM/backend/package.json` |
| `package-lock.json` resolved `node_modules/zod` | `3.25.76` | `4.6.7` | `QCOM/backend/package-lock.json` |
| Duplicate / nested `zod` copies | None (single `3.25.76`) | None (single `4.6.7`) | `npm --prefix QCOM/backend ls zod --all` |
| Production audit (`npm audit --omit=dev --audit-level=high`) | High-severity `zod` advisory (`<4.6.6`) present | **`found 0 vulnerabilities`** | Local & CI Run `46436922527` Job `141911269734` |
| Payment gateway SDKs installed | None | None | Neutrality preserved |

---

## 6. Phase C (Part A) — Logical PostgreSQL 16.6 Backup & Restore Verification

Executed in CI Job `141911270376` (`tests/integration/real-services.test.ts` Workstream B + `scripts/backup-restore-verify.ts`) against dedicated PostgreSQL `16.6-alpine` containers:

- **Summary Telemetry (`[PG16-16.3 BACKUP SUMMARY]`):**
  - Mode: `docker-exec` (`pg_dump --format=custom --no-owner --no-privileges`)
  - Backup Archive Size: **`430,052 bytes`**
  - Backup Duration: **`279 ms`**
  - Restore Duration: **`1,099 ms`**
  - SHA-256 Checksum & Tamper Rejection: Verified (`corruptedBackupRejected: true`)
  - Structural Parity (Source -> Restored):
    - `schema_migrations`: `34` -> `34` (`latestVersion: "034"`)
    - Constraints: `510` -> `510`
    - Indexes: `296` -> `296`
    - Triggers: `10` -> `10`
    - Functions: `5` -> `5`
    - Extensions: `'uuid-ossp'` verified + full source extension parity (`extensionsVerified` matches `sourceCatalog.extensions`)
  - Runtime & Financial Consistency on Restored DB:
    - Post-backup order excluded from pre-backup restored snapshot (`rowCount === 0`)
    - `LEDGER_IMMUTABLE` append-only trigger verified on restored DB (`ledgerImmutabilityTriggerVerified: true`)
    - Application Express pool & readiness probe succeeded against restored DB (`appReadinessVerified: true`)
    - Automated financial reconciliation executed cleanly (`reconciliationDiscrepanciesFound: 9`, matching pre-backup deterministic seed fixture expectations)

---

## 7. Phase C (Part B) — Physical WAL Archiving Evidence

Logical `pg_dump`/`pg_restore` **does not** prove WAL archiving or PITR. Therefore Sprint 16.3 implemented and executed a separate physical WAL drill in `scripts/pitr-verify.ts` against isolated `postgres:16.6-alpine` containers (`wal_level=replica`, `archive_mode=on`, `archive_timeout=2`, `archive_command='test ! -f /wal_archive/%f && cp %p /wal_archive/%f'`):

- **Real PG 16.6 Container WAL Archiving Evidence (CI Job `141911270376`):**
  - `walSegmentsArchivedCount`: **`5`** physical 24-hex-char WAL segment files written to `/wal_archive`
  - `walArchiverArchivedCount` (`pg_stat_archiver`): **`5`**
  - `walArchiverFailedCount` (`pg_stat_archiver`): **`0`**
- **Honest Scope Disclosure:** These WAL segments were archived to an ephemeral runner directory inside an isolated CI test job (`environmentScope: "NON_PRODUCTION_EPHEMERAL_CONTAINER"`). **Managed cloud WAL archiving** (RDS/Cloud SQL/S3/GCS KMS-encrypted off-region WAL storage) is **NOT provisioned** (`managedCloudPitrProvisioned: false`) and remains an external cloud infrastructure blocker.

---

## 8. Phase C (Part B Continued) — Point-In-Time Recovery (PITR) Verification

Executed in CI Job `141911270376` (`scripts/pitr-verify.ts`):
1. Applied QCOM Migrations `001–034` to primary PG `16.6` (`wal_level=replica`, `archive_mode=on`).
2. Committed synthetic balanced GL Batch 1 (`1,500.00` INR) **before** `pg_basebackup -Ft -z -X none -c fast` (`baseBackupDurationMs: 1,745 ms`).
3. Committed synthetic balanced GL Batch 2 (`2,750.00` INR) **after** base backup, then created restore point `'qcom_pitr_target'` and captured UTC timestamp `recoveryTargetTime: "2026-11-30 14:16:08.790325+00"`.
4. Waited `>1.2s`, committed synthetic GL Batch 3 (`9,999.00` INR) **strictly after** target, and forced `pg_switch_wal()`.
5. Extracted `base.tar.gz`, wrote `recovery.signal` + `postgresql.auto.conf` (`restore_command`, `recovery_target_time`, `recovery_target_inclusive='true'`, `recovery_target_action='promote'`), and booted a second isolated PG `16.6` container until `pg_is_in_recovery() = false`:
   - `pitrRecoveryDurationMs`: **`693 ms`**
   - `preBaseBackupBatchPresent` (Batch 1): **`true`**
   - `postBaseBackupPreTargetBatchPresent` (Batch 2 replayed solely from archived WAL): **`true`**
   - `postTargetBatchExcluded` (Batch 3 excluded at target timestamp): **`true`**
   - `glDoubleEntryBalanced`: **`true`**
   - `ledgerImmutabilityEnforced`: **`true`** (`LEDGER_IMMUTABLE` trigger verified post-recovery)

**Provider-Neutral Cloud PITR Requirements (External to Repo):**
Managed PostgreSQL 16 (AWS RDS / GCP Cloud SQL / Azure Flexible Server) with `wal_level=replica`, automated continuous WAL archiving to encrypted object storage (`>= 7–35` days retention), cross-region encrypted replica or WAL copy, IAM least privilege preventing runtime roles from deleting backups/WAL, and monthly non-production staging PITR game-days documented in `runbooks/12-wal-pitr-and-disaster-recovery.md`.

---

## 9. Actual vs Target RPO / RTO Measurements

| Metric | Proposed Production Target | Actual Measurement (CI Isolated Fixture Only) | Verification Status |
|---|---|---|---|
| **RPO (Recovery Point Objective)** | `<= 5 minutes` (or `<= 1 minute` with continuous streaming/WAL archiving) | Bounded WAL target verified in isolated PG 16.6 container (`archive_timeout=2s`, Batch 2 replayed up to `recoveryTargetTime`) | **Verified in CI isolated container only**; **NOT verified on cloud managed DB** |
| **RTO (Recovery Time Objective)** | `<= 30 minutes` for single-region restore + cutover | Logical `pg_restore`: **`1,099 ms`** (`430 KB` DB); Physical container PITR boot+promote: **`693 ms`** (`1,745 ms` base backup) | **Verified on small CI fixture only**; large production dataset restore time **NOT verified** |
| **Logical Backup Frequency** | Daily automated `pg_dump -Fc` + KMS encryption + checksum | Scripted (`backup-postgres.sh` / `backup-restore-verify.ts`) & CI-verified (`279 ms`) | **Scripted & CI-verified**; automated cloud cron **NOT provisioned** |
| **WAL Archive Frequency** | Continuous (`archive_mode=on`, `archive_timeout <= 60s`) | Verified at `archive_timeout=2s`, `5` segments archived, `0` failures in CI container | **Verified in CI container only**; cloud WAL destination **NOT provisioned** |
| **Restore Verification Cadence** | Automated weekly non-prod restore + financial parity + immutability check | Executed on every CI run against fresh PG 16.6 | **Verified in CI**; scheduled cloud staging cadence **NOT provisioned** |

---

## 10. Phase D — External Alerting Readiness & Delivery Status

- **External Delivery Status:** **`UNCONFIGURED`** by default (`ALERT_WEBHOOK_URL` unset). **Live external delivery to Slack, PagerDuty, Opsgenie, or email has NOT been configured or verified** without founder provider selection.
- **Implemented Controls (`src/modules/observability/alertService.ts`, `metricsService.ts`, `migrations/034_...sql`, `routes/adminCompatibilityRoutes.ts`):**
  - **21 thresholded operational & financial alert rules** evaluated continuously, covering all 18 required conditions:
    1. `DATABASE_UNAVAILABLE`, `DB_POOL_EXHAUSTION`, `DB_POOL_WAITING_CONTENTION`
    2. `REDIS_UNHEALTHY`
    3. `BACKGROUND_WORKER_STOPPED`, `OUTBOX_PENDING_BACKLOG`, `REPEATED_WORKER_FAILURES`, `OUTBOX_DEAD_LETTER_BACKLOG`
    4. `OPEN_RECONCILIATION_DISCREPANCIES`, `CRITICAL_RECONCILIATION_DISCREPANCIES`, `FINANCIAL_LEDGER_DISCREPANCIES`, `COD_REMITTANCE_DISCREPANCIES`, `STALE_COD_REMITTANCE_BACKLOG`
    5. `STALE_PROCESSING_REFUNDS`
    6. `BACKUP_VERIFICATION_FAILED`, `WAL_ARCHIVING_FAILED`, `PITR_VERIFICATION_FAILED`
    7. `AUTH_ABUSE_DETECTED`, `RATE_LIMITER_UNAVAILABLE`, `HIGH_HTTP_5XX_RATE`, `DEPENDENCY_TIMEOUTS_ELEVATED`
  - **Durable Persistence (`operational_alert_events`):** Records active `FIRING` incidents, `RESOLVED` transitions, timestamps, `suppressed_count`, and redacted `delivery_status` (`UNCONFIGURED` | `DELIVERED` | `SUPPRESSED_COOLDOWN` | `FAILED`).
  - **Anti-Storm Suppression & Non-Blocking Outage Safety:** Configurable `ALERT_COOLDOWN_SECONDS` cooldown per `dedupe_key`; bounded `ALERT_WEBHOOK_TIMEOUT_MS` + bounded retries (`ALERT_WEBHOOK_MAX_RETRIES`); optional `HMAC-SHA256` `X-QCOM-Alert-Signature` using `ALERT_WEBHOOK_SECRET` (never logged); unreachable webhook sinks record `delivery_status='FAILED'` and never crash financial or worker flows.
  - **Authenticated Admin Endpoints:** `GET /api/v1/admin/observability/alerts`, `GET /api/v1/admin/observability/alerts/history`, `GET /api/v1/admin/observability/readiness`.

---

## 11. Phase E — Production Configuration & Secret-Management Findings

- **Strict Env Validation (`src/config/env.ts`):**
  - `validateProductionSecurity()` fails closed in `NODE_ENV=production` on:
    - Missing/weak secrets (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`), identical current vs `*_PREVIOUS` rotation keys
    - `PAYMENT_MODE !== 'none'` (strictly blocks non-neutral production gateway modes without founder enablement)
    - `CORS_ALLOWED_ORIGINS` containing `*`, `http://`, or localhost/loopback in prod
    - `DATABASE_URL` identical to `DATABASE_MIGRATION_URL` or `DATABASE_REPORTING_URL`
    - `DATABASE_URL` containing `localhost` / `127.0.0.1` unless `ALLOW_LOCAL_PRODUCTION_DB=true` (explicit break-glass only)
    - `PG_SSL_MODE` set to `'disable'` for non-local production DB hosts
    - `REDIS_URL` missing password or TLS (`rediss://`) for non-local production Redis hosts unless `ALLOW_INSECURE_PRODUCTION_REDIS=true`
    - `ALERT_WEBHOOK_URL` using plain `http://` in production (`https://` required)
  - No fake production secrets or silent dev fallbacks exist; `.env.example` documents safe placeholders only.
- **Database Privileges (`Migration 034`, `scripts/provision-db-roles.ts`):**
  - Tightened `qcom_app_runtime` permissions: granted `SELECT, INSERT, UPDATE` on `operational_alert_events` while revoking `DELETE`/`TRUNCATE`; revoked `DELETE` across financial/ledger/invoice/audit tables; kept `qcom_internal` and `schema_migrations` hidden from runtime/readonly; kept auth/secret tables (`auth_sessions`, `refresh_tokens`, `otp_challenges`, `webhook_events`, `users`) blocked from `qcom_readonly`.
  - `provision-db-roles.ts` refuses production non-loopback provisioning without explicit role separation passwords (`QCOM_RUNTIME_DB_PASSWORD`, `QCOM_READONLY_DB_PASSWORD`).
- **Transport & Security Headers (`src/middleware/securityHeaders.ts`, `src/server.ts`, `src/app.ts`):**
  - Enforces `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `NODE_ENV === 'production'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP `default-src 'none'`, and restrictive `Permissions-Policy`.
  - Graceful `SIGTERM`/`SIGINT` drain sets `/ready` -> `503 DRAINING` while `/health/live` stays `200 OK` and waits for active HTTP sockets + workers up to bounded shutdown timeout.

---

## 12. Phase F — Financial & Operational Recovery Regression Results

All existing Sprint 15 & Sprint 16 financial invariants remained 100% green after Zod v4 remediation, `env.ts` hardening, Migration `034`, and observability changes:
- **Order & Payment Idempotency:** Multi-way concurrent order placement returns `200` once, `409` on race contenders, `422` on payload drift, `403` on cross-actor IDOR, and replays cached response across restart.
- **Inventory Reservation & Release:** Zero-oversell under 10-way concurrent race; mid-transaction failures rollback cleanly; failed QC returns produce zero restock and zero refund.
- **Refund & GST Credit Note Processing:** Timeout/ambiguous refund holds in `PROCESSING` while order remains `PAID`; single-refund & single credit-note issuance under concurrent `qcInspectAndResolve`; full COA `5040` promotional subsidy unwind on full returns verified.
- **General Ledger Double-Entry & Immutability:** Global `general_ledger_entries` debits equal credits (`dr === cr`) at `0.00` discrepancy across all 63 suites AND after all real-service integration scenarios; `LEDGER_IMMUTABLE` triggers verified both in primary DB and post-PITR restored DB.
- **Coupons & Promotions:** 200-way real PG 16 race against coupon `PG16RACE100` (cap `100`) yields exact `100` redemptions and `100` rejections; multi-connection `first_order_only` serialization executes with zero deadlocks.
- **COD Accountability & Reconciliation:** Shortage, excess (`2080`), partial remittance, duplicate verification concurrency, and 14-check automated reconciliation verified cleanly across all 8 Sprint 15.9 groups + Suite #61 regressions.

---

## 13. Failure-Injection Scenarios & Assertions (Real PG 16.6 & Redis 7.0.15)

All 15 Workstream K scenarios passed in CI Job `141911270376` against real PostgreSQL `16.6-alpine` and Redis `7.0.15-alpine`:

| # | Scenario Tested | Key Assertion Verified | Status |
|---|---|---|---|
| 1 | PostgreSQL unavailable -> recovery | `/ready` immediately returns `503 NOT_READY`, recovers to `200 READY` on healthy pool | Passed in CI (Real PG 16.6) |
| 2 | Redis unavailable outage | Sensitive rate-limited endpoints fail closed (`503`), general fail open (`204`), PG orders continue committing | Passed in CI (Real PG 16.6 + Redis) |
| 3 | Redis restart / reconnect | Application Redis client reconnects cleanly (`PING` -> `PONG`) after outage | Passed in CI (Real Redis 7.0.15) |
| 4 | Application process restart | Issued JWT survives server restart; session validity preserved via PostgreSQL | Passed in CI |
| 5 | Worker crash mid-job (expired lease) | Expired lease safely re-claimed by another worker (`outbox_events` lease token fencing) | Passed in CI (Real PG 16.6) |
| 6 | Duplicate job delivery guard | Already `PUBLISHED` outbox event is never re-claimed (`processed === 0`); settlement remains singular | Passed in CI (Real PG 16.6) |
| 7 | DB pool exhaustion (`max: 1`, `connectionTimeoutMillis: 150`) | Exhausted pool times out deterministically without hanging and recovers on release | Passed in CI (Real PG 16.6) |
| 8 | Mid-transaction rollback atomicity | Failed PG transaction leaves zero partial rows across financial/order tables | Passed in CI (Real PG 16.6) |
| 9 | Worker retry after failure | First failing attempt returns to `PENDING` with incremented `attempt_count`; retry succeeds | Passed in CI (Real PG 16.6) |
| 10 | Post-restart pending job drain | Durable pending outbox job drains cleanly (`succeeded >= 1`, `delivered === 1`) after process restart | Passed in CI (Real PG 16.6) |
| 11 | Backup archive corruption rejection | SHA-256 checksum & `pg_restore --list` guard rejects corrupted dump (`corruptedBackupRejected: true`) | Passed in CI (Real PG 16.6) |
| 12 | Full `pg_dump` / `pg_restore` parity | Fresh database restores 34 migrations, 510 constraints, 296 indexes, 10 triggers, 5 functions, app starts healthy | Passed in CI (Real PG 16.6) |
| 13 | Concurrent financial recovery workers | Competing recovery loops produce strictly `1` refund recovery row (`zero duplicates`) | Passed in CI (Real PG 16.6) |
| 14 | Repeated reconciliation execution | Concurrent/repeated reconciliation produces identical deterministic discrepancy counts | Passed in CI (Real PG 16.6) |
| 15 | Graceful shutdown drain | `/ready` flips to `503 DRAINING` immediately; `server.close()` waits until in-flight `200` finishes | Passed in CI |
| +1 | Physical WAL & PITR drill (`pitr-verify.ts`) | 5 WAL segments archived (`failed_count=0`), Batch 1+2 recovered, Batch 3 excluded, GL balanced & immutable | Passed in CI (Ephemeral PG 16.6 containers) |
| +2 | Durable Alerting & Webhook Sink | Unreachable sink records `delivery_status='FAILED'` non-fatally; cooldown suppresses duplicates cleanly | Passed in CI (Real PG 16.6) |

---

## 14. Phase G — Performance & Capacity Measurements

Executed in CI Job `141911270376` (`scripts/capacity-benchmark.ts`) against an isolated **single-node CI container stack** (`PG 16.6` + `Redis 7.0.15`):

- **HTTP Mixed `/ready` + `/api/catalog/products` Workload (`[PG16-16.3 BENCHMARK RESULT]`):**
  - Environment Scope: **`CI_OR_LOCAL_ISOLATED_PG16_REDIS7`** *(NOT a production capacity proof)*
  - Concurrency / Total Requests: **`15` concurrent workers / `120` requests** (`198 ms` total)
  - Throughput: **`606.06 req/s`**
  - Latency: **`p50: 17.28 ms`**, **`p95: 66.18 ms`**, **`p99: 109.18 ms`**, **`max: 109.71 ms`**
  - Success / Error Rate: **`120` HTTP `2xx`**, **`0` HTTP `5xx`** (`errorRate: 0`)
  - Timeouts Counter: `1` (expected artifact from earlier Failure-Injection Scenario 7 DB pool timeout in same test run; `0` HTTP timeouts during benchmark)
  - DB Pool Utilization: `totalCount: 12`, `idleCount: 12`, `waitingCount: 0`, `maxPoolSize: 10`
- **Outbox Worker Batch Benchmark:**
  - `eventsStagedAndProcessed`: **`50`** in **`95 ms`** (**`526.32 events/sec`**)

**Infrastructure-Dependent Capacity Limits (Not Tested by CI):**
Production capacity depends on managed DB IOPS, network RTT between app pods and RDS/ElastiCache, multi-instance Redis cluster memory, horizontal Node.js worker count (`DB_POOL_MAX` * instances <= PostgreSQL `max_connections`), and external gateway/FCM latency. **True production load/soak testing against staging cloud hardware has NOT been executed.**

---

## 15. Phase H — Legal, DPO & Tax / CA Evidence Pack

*Legal, privacy (DPDP Act, 2023), and GST/Tax/Accounting sign-offs **cannot** be completed by a coding agent. Zero legal, DPO, or CA approval is claimed below.*

### DPDP & Privacy Readiness

| Topic | Current Technical Behavior | Unresolved Question | Required Approver | Evidence |
|---|---|---|---|---|
| **Personal data categories** | Stores customer name, phone, delivery addresses, saved profiles, IP/UA metadata, plus rider KYC/PAN/bank/GPS telemetry | Whether any Aadhaar/vehicle/KYC docs need stricter sensitive personal data classification or separate encrypted vaulting | Lawyer / DPO | `migrations/002, 008, 013`, `customerService.ts`, `SECURITY.md` |
| **Data collection & processing flows** | Purpose-limited OTP auth (`authService.ts`), checkout/order fulfillment, granular consent tracking (`GET/PUT /api/v1/profile/consents`) | Approval of privacy notice wording, lawful basis mapping, and opt-in defaults prior to public launch | Lawyer / DPO | `migrations/033`, `customerRoutes.ts`, `customerService.ts` |
| **Access controls** | RBAC (`requireRole`), owner-scoped IDOR guards (`403`), separate `qcom_app_runtime` vs `qcom_readonly` roles blocking credential/auth tables | Periodic access-review cadence and production admin IAM onboarding policy | DPO / Security Lead | `migrations/033, 034`, `rbacService.ts`, `provision-db-roles.ts` |
| **Retention and deletion capabilities** | `POST /api/v1/profile/erasure` & `DELETE /api/v1/profile` anonymize PII, revoke sessions/tokens, block (`409`) active liabilities, preserve statutory orders/invoices/GL | Exact statutory vs operational retention windows (e.g., 8-year GST books vs session/OTP/GPS log purge automation) | Lawyer / DPO / CA | `migrations/033`, `customerService.ts`, `real-services.test.ts` |
| **Audit logging** | Append-only `audit_logs` (`migrations/008` + `auditService.ts`) scrubbing PAN, bank, UPI VPA, OTP, URLs, tokens before persistence | Exact retention period and immutable off-cluster archival target for security audit logs | DPO / Security Lead | `src/modules/audit/auditService.ts`, `SECURITY.md` |
| **Security incident handling** | Alert rules for auth abuse & 5xx spikes (`alertService.ts`), immediate session revocation (`auth_sessions`), Runbook 10 incident response | On-call escalation SLAs, forensic evidence preservation rules, and executive sign-off on Runbook 10 | DPO / Security Lead / Founder | `runbooks/10-security-incident-response.md`, `alertService.ts` |
| **Data breach response readiness** | Technical containment (secret rotation runbook 09, session invalidation, DPDP erasure/lock) implemented | CERT-In (6-hour) and DPDP Board breach notification templates, counsel retainer, and customer notice process | Lawyer / DPO | `runbooks/09-secret-rotation.md`, `runbooks/10-security-incident-response.md` |
| **Vendor and processor dependencies** | Payment (`none`), SMS/OTP (`mock`), external alert webhook (`UNCONFIGURED`) all currently disabled/unselected | Data Processing Agreements (DPAs) with chosen Cloud Host (AWS/GCP/Azure), SMS provider, Map provider, and future Payment Gateway | Lawyer / DPO / Founder | `INTEGRATIONS.md`, `env.ts`, `DEPLOYMENT.md` |
| **User rights & grievance workflow** | Self-service consent update, portable JSON export (`/data-export`), and erasure APIs implemented | Dedicated Grievance Officer appointment, published contact details, SLA tracking portal/ticketing workflow | Lawyer / DPO / Founder | `customerRoutes.ts`, `customerService.ts`, `FEATURES.md` |

### Tax & Accounting Readiness (India GST / Income Tax / Marketplace)

| Topic | Current Technical Behavior | Unresolved Question | Required Approver | Evidence |
|---|---|---|---|---|
| **GST treatment assumptions** | HSN/SAC + CGST/SGST/IGST decimal calculation via `taxCalculationService.ts` & versioned `seller_product_tax` rules (`007`, `010`, `031`) | Confirmation of HSN classification defaults, interstate vs intrastate Place of Supply edge cases, and handling/delivery fee SAC GST rate (`18%`) | Chartered Accountant (CA) | `taxCalculationService.ts`, `migrations/007, 010, 031`, `real-services.test.ts` |
| **Marketplace & seller tax responsibilities** | Supports marketplace commission + GST on commission + Section 52 TCS rules (`007`) and split seller settlement allocations | Whether QCOM operates under Section 9(5) ECO deemed-supplier obligations for any categories (e.g., restaurant/cloud-kitchen vs retail) | Chartered Accountant (CA) | `migrations/007, 015`, `settlementService.ts`, `FEATURES.md` |
| **Credit note handling** | Issues numbered `tax_credit_notes` linked to original tax invoice upon QC-passed return or full refund (`017`, `031`, `032`) | Credit note numbering series format, GST GSTR-1 reporting cutoff rules across financial year boundaries | Chartered Accountant (CA) | `migrations/017, 031, 032`, `returnService.ts`, `refundService.ts` |
| **Invoice & tax-document controls** | Immutable monetary snapshots on order placement (`order_pricing_snapshots`, `tax_invoices`) protected from mutation | Sequential invoice numbering continuity across financial year resets and state-wise GSTIN prefixing | Chartered Accountant (CA) | `migrations/009, 031`, `pricingService.ts` |
| **COD accounting** | Dedicated COA liability/clearing (`1020`, `2080`, `5030`), rider collections, hub remittance verification, shortages/excess suspense tracking (`030`) | Finance SOP for aging unremitted rider COD balances and formal approval threshold for COA `5030` bad-debt write-offs | Chartered Accountant (CA) / Finance | `migrations/030`, `codSettlementService.ts`, `runbooks/06-cod-reconciliation.md` |
| **Refund accounting** | Reverses seller payable allocation (`refunded_amount`), records refund clearing GL entries, prevents over-refunds past captured net | Accounting treatment of payment gateway convenience fees on refunded orders once a gateway is onboarded | Chartered Accountant (CA) | `migrations/017, 027, 032`, `refundService.ts`, `runbooks/04-refund-recovery.md` |
| **Promotional subsidy accounting** | Platform-funded coupon subsidies posted to COA `5040` and unwound proportionally upon full/partial return (`031`, `032`) | Confirmation of GST valuation rules on post-sale vs upfront platform-funded discounts (Section 15(3) CGST Act) | Chartered Accountant (CA) | `migrations/031, 032`, `couponService.ts`, `returnService.ts` |
| **TDS / TCS questions requiring CA confirmation** | Versioned withholding (`2025` & `1961` regimes) & Section 52 GST-TCS tables seeded (`007`), debited on seller payouts (`015`) | Applicable threshold exemptions (Section 194-O `₹5L` individual threshold), PAN-inoperative higher rate (`206AA`), and quarterly filing reconciliation | Chartered Accountant (CA) | `migrations/007, 015`, `src/db/seeds.ts`, `settlementService.ts` |
| **E-invoicing and IRP dependencies** | No NIC/IRP B2B e-invoice QR/IRN API integration implemented (`INTEGRATIONS.md`) | Turnover threshold trigger check for mandatory e-invoicing (B2B seller commission invoices & Section 9(5) invoices) prior to scale | Chartered Accountant (CA) / Founder | `INTEGRATIONS.md`, `FEATURES.md` |

---

## 16. Migrations Introduced

- **`QCOM/backend/migrations/034_sprint16_3_readiness_alerts_and_privileges.sql`** (Forward-only migration; historical `001`–`033` untouched):
  - Creates durable **`operational_alert_events`** table (`dedupe_key` unique, `alert_id`, `severity`, `category`, `status` IN `('FIRING','RESOLVED')`, `delivery_status` IN `('UNCONFIGURED','DELIVERED','SUPPRESSED_COOLDOWN','FAILED')`, `suppressed_count`, `metadata`, `last_error` bounded, timestamps).
  - Creates `idx_operational_alerts_status` and `idx_operational_alerts_last_seen`.
  - Tightens runtime privileges for **`qcom_app_runtime`** (`SELECT, INSERT, UPDATE` only on `operational_alert_events`; revokes `DELETE, TRUNCATE`) and **`qcom_readonly`** (`SELECT` only, excluding auth/secret tables).

---

## 17. Files Changed

All modifications remain strictly inside `QCOM/backend/**` and `.github/workflows/ci.yml` (`bf8f8f6..cab4670`, plus this final report):
- **Dependencies & CI:** `.github/workflows/ci.yml`, `QCOM/backend/package.json`, `QCOM/backend/package-lock.json`, `QCOM/backend/.env.example`
- **Core Code:** `QCOM/backend/src/config/env.ts`, `QCOM/backend/src/database/connection.ts`, `QCOM/backend/src/middleware/securityHeaders.ts`, `QCOM/backend/src/modules/observability/alertService.ts` (new), `QCOM/backend/src/modules/observability/metricsService.ts`, `QCOM/backend/src/modules/outbox/outboxService.ts`, `QCOM/backend/src/modules/recovery/financialRecoveryWorker.ts`, `QCOM/backend/src/routes/adminCompatibilityRoutes.ts`, `QCOM/backend/src/server.ts`
- **Database & Verification Scripts:** `QCOM/backend/migrations/034_sprint16_3_readiness_alerts_and_privileges.sql` (new), `QCOM/backend/scripts/provision-db-roles.ts`, `QCOM/backend/scripts/backup-restore-verify.ts`, `QCOM/backend/scripts/pitr-verify.ts` (new), `QCOM/backend/scripts/capacity-benchmark.ts` (new)
- **Tests:** `QCOM/backend/tests/run-all-tests.ts`, `QCOM/backend/tests/sprint16-3-production-readiness-and-alerting.test.ts` (new), `QCOM/backend/tests/integration/real-services.test.ts`
- **Canonical Docs (16) & Runbooks (12):** `AGENTS.md`, `API.md`, `ARCHITECTURE.md`, `AUTH.md`, `DATABASE.md`, `DEBUGGING.md`, `DEPLOYMENT.md`, `DESIGN.md`, `FEATURES.md`, `INTEGRATIONS.md`, `PLAN.md`, `PRD.md`, `README.md`, `SECURITY.md`, `SETUP.md`, `TESTING.md`; `runbooks/01`–`10` + new `11-alerting-and-escalation.md` & `12-wal-pitr-and-disaster-recovery.md`
- **Report:** `QCOM/backend/SPRINT_16_3_PRODUCTION_INFRASTRUCTURE_READINESS_REPORT.md`

---

## 18. Tests Added & Executed

- **Added:** `QCOM/backend/tests/sprint16-3-production-readiness-and-alerting.test.ts` (Suite #63, 5 groups: Zod v4 & strict booleans, Phase E prod security hygiene, 21 alert rules, `UNCONFIGURED` honesty + signed HMAC webhook + cooldown/resolution/outage safety, idempotent order & outbox recovery regression).
- **Executed:**
  - All **63** backend automated test suites via `tests/run-all-tests.ts` (Suite #1 through Suite #63 — `71.97s` in CI).
  - Full real PostgreSQL `16.6` & Redis `7.0.15` multi-connection/multi-process integration harness (`tests/integration/real-services.test.ts`), including Sprint 16.3 Migration 034 privilege checks, real `pg_dump`/`pg_restore`, real isolated container WAL/PITR drill, durable PG alerting, 15 failure injections, HTTP/Outbox capacity benchmark, and global GL balance assertion.
  - `tsc --noEmit` (backend & root), ESLint (`npm run lint`), `vite build`, and `npm --prefix QCOM/backend audit --omit=dev --audit-level=high`.

---

## 19. CI Run and Job Identifiers

- **Passing Verified Code CI Run:** **`46436922527`** on commit **`cab46707a5a654bab0114277f0444346f568c91d`** (`completed` / `success`, `2026-11-30T14:15:24Z` -> `2026-11-30T14:17:20Z`)
  - **Job `141911269734`** — `All 63 Test Suites & Infrastructure Verification`: **`completed` / `success`** (Migrations `001`–`034`, seeds, all 63 suites, `tsc --noEmit`, `vite build`, `npm audit` = `0 vulnerabilities`)
  - **Job `141911270376`** — `Real-Services Integration Harness (PG 16 & Redis 7.0.15)`: **`completed` / `success`** (PG 16.6 + Redis 7.0.15, role isolation, backup/restore, WAL/PITR container drill, durable alerting, 15 failure-injection scenarios, capacity benchmark, global GL double-entry check)
- *(Prior diagnostic CI runs on intermediate Sprint 16.3 pushes: Run `46435477349` on `436ae72` caught hardcoded `pgcrypto` expectation; Run `46436223040` on `01ff840` caught synthetic GL column names in `pitr-verify.ts`; both defects fixed and verified green in Run `46436922527`.)*

---

## 20. Verification Matrix (Scope Honesty)

| Capability | Implemented | Tested Locally | Tested Real PG 16 / Redis 7 | Verified in CI | Verified in Cloud | Verified in Prod | Not Verified |
|---|---|---|---|---|---|---|---|
| Zod v4 (`4.6.7`) & `0` prod high vulns | Yes | Yes | N/A | Yes (`141911269734`) | No | No | Cloud runtime deployment |
| Env fail-closed & `PAYMENT_MODE=none` | Yes | Yes | Yes | Yes (`46436922527`) | No | No | Cloud KMS/Secret Manager injection |
| Least-privilege DB roles (`033`+`034`) | Yes | Partially | Yes (PG 16.6) | Yes (`141911270376`) | No | No | Managed RDS/Cloud SQL IAM roles |
| Logical `pg_dump` / `pg_restore` parity | Yes | No | Yes (PG 16.6) | Yes (`141911270376`) | No | No | Large-TB production backup duration & KMS |
| WAL archiving & PITR drill | Yes (harness) | No | Yes (isolated PG 16.6) | Yes (`141911270376`) | **No** | **No** | Managed cloud WAL retention & cross-region PITR |
| 21 Alert rules & durable PG store | Yes | Yes | Yes (PG 16.6) | Yes (`141911270376`) | **No** | **No** | Live Slack/PagerDuty/Opsgenie delivery |
| 15 Failure-injection + recovery drills | Yes | Partial | Yes (PG 16.6 + Redis 7) | Yes (`141911270376`) | No | No | Multi-AZ network partition / chaos |
| Financial integrity & global GL balance | Yes | Yes | Yes | Yes (`46436922527`) | No | No | Live money movement |
| Capacity benchmark (`606 req/s`) | Yes | No | Yes (CI single-node) | Yes (`141911270376`) | **No** | **No** | Production load & soak testing |
| DPDP / Legal / Tax / CA sign-off | Evidence Pack | N/A | N/A | N/A | N/A | **No** | Lawyer, DPO, and CA legal/tax sign-off |

---

## 21. Known Limitations

1. **Isolated CI Capacity Benchmark:** `606.06 req/s` (`p95: 66.18 ms`) measures an isolated CI container pair on loopback networking with `120` requests; it does **not** prove production cluster capacity.
2. **External Alert Webhook Unconfigured:** `ALERT_WEBHOOK_URL` is unset by default, so alert delivery evaluates and persists durably as `delivery_status = 'UNCONFIGURED'` until cloud webhook endpoints and HMAC secrets are provisioned.
3. **Ephemeral Container WAL/PITR Only:** `pitr-verify.ts` proves PostgreSQL 16 WAL replay and point-in-time recovery mechanics accurately, but against ephemeral local Docker volumes rather than cloud KMS-encrypted WAL storage.
4. **No B2B E-Invoicing / IRP Client:** Not built yet; depends on CA determination of applicability and NIC/IRP GSP selection.

---

## 22. Remaining External Dependencies & Exact Production Blockers

### External Dependencies Requiring Cloud / Founder / Professional Action
1. **Managed Cloud Infrastructure Provisioning:** Provision managed PostgreSQL 16 (with `wal_level=replica`, continuous encrypted WAL archiving, >= 7–35 day PITR retention, cross-region copy), managed Redis 7 (`rediss://` + strong password), TLS 1.2+ load balancer, secret manager (`JWT_*`, separate DB role passwords), and off-region backup buckets (`QCOM_BACKUP_DIR` / KMS).
2. **External Alerting Provider & On-Call Routing:** Founder must select an alerting destination (Slack/PagerDuty/Opsgenie/webhook relay), provision `ALERT_WEBHOOK_URL` + `ALERT_WEBHOOK_SECRET`, and conduct a live staged test alert fire-and-resolve drill.
3. **Legal, DPO & Chartered Accountant Sign-Offs:** Lawyer/DPO must approve DPDP privacy notices, grievance officer SLA, retention periods, and vendor DPAs; CA must confirm GST Section 9(5)/HSN/SAC, TDS 194-O, Section 52 TCS, Section 15(3) coupon subsidy, and e-invoicing applicability.
4. **Payment Gateway Selection (Or Explicit COD-Only Launch Decision):** Keep `PAYMENT_MODE=none` for launch-blocked/COD-only staging, or have founder select a gateway for dedicated onboarding, KYC, and live sandbox/prod verification.
5. **Production-Like Staging Load & Soak Test:** Execute full load tests against realistic cloud RDS/Redis tiers before opening customer traffic.

### Exact Production Blockers Today
1. **No managed-cloud PostgreSQL 16 + continuous off-region WAL/PITR environment provisioned or tested.**
2. **No external alerting webhook provider (`ALERT_WEBHOOK_URL`) configured or live-tested.**
3. **Zero signed approvals from Legal Counsel, Data Protection Officer (DPO), or Chartered Accountant (CA).**
4. **No production staging soak/load verification on real cloud infrastructure.**
5. **Payment gateway intentionally unselected (`PAYMENT_MODE=none` prevents online payment processing in production).**

---

## 23. Final Gate Decision

### **`B. APPROVED WITH CONDITIONS — STAGING ONLY`**

QCOM's backend codebase, financial ledger integrity, database privilege isolation, Zod v4 dependency security (`0` high vulnerabilities), logical/WAL/PITR verification harnesses, failure-injection recovery, and runbook documentation are technically sound for **staging deployment**. QCOM is **NOT approved for production cutover** until the five exact production blockers listed in Section 22 are resolved and verified against live cloud infrastructure.
