# QCOM Platform — Production Deployment, Database Isolation & Recovery Guide (DEPLOYMENT)

**Target Runtime:** Node.js v22 LTS Containerized Monolith (`QCOM/backend/Dockerfile`, `dist/src/server.js`)  
**PostgreSQL:** PostgreSQL 16+ + PostGIS (`>= 3.4`, Least-Privilege Role Separation & `DATABASE_SSL_MODE=verify-full` Enforced)  
**Redis:** Managed Redis HA Cluster `>= 7.0.15` (`rediss://`, `REDIS_TLS_REJECT_UNAUTHORIZED=true`)  
**Payment Gateway Posture:** Gateway-Neutral (`PAYMENT_MODE=none` until Founder/Legal/Security gateway onboarding; optional `COD_ONLY_MODE=true` for COD-only rollout)

---

## 1. Separated PostgreSQL Roles & Environment Variables

Production **MUST NOT** run API traffic under a database owner, migrator, or superuser account:

| Variable | Role | Privileges | Usage |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | `qcom_app_runtime` (`NOSUPERUSER`) | DML (`SELECT`, `INSERT`, `UPDATE`, controlled `DELETE` excluding `general_ledger_entries`, `ledger_journal_batches`, `seller_ledgers`, `rider_ledgers`, `geographic_boundary_versions` [`UPDATE`/`DELETE`/`TRUNCATE` blocked], `geographic_audit_events` [`UPDATE`/`DELETE`/`TRUNCATE` blocked], `orders`, `invoices`, `credit_notes`, `audit_logs`, `cities`, `operational_zones`, `delivery_areas`, `store_delivery_area_assignments`); **no DDL**; denied `qcom_internal` & `schema_migrations` | Application HTTP/WS server & background workers |
| `DATABASE_MIGRATION_URL` | `qcom_migrator` (`NOSUPERUSER`, schema/table owner) | Full DDL on `public` & `qcom_internal` (`CREATE`, `ALTER`, `DROP`, `migrate.ts`) | Out-of-band CI/CD release job **only** (`scripts/migrate.ts`) |
| `DATABASE_REPORTING_URL` | `qcom_readonly` (`NOSUPERUSER`) | `SELECT` on operational/financial reporting views/tables; denied `auth_sessions`, `refresh_tokens`, `otp_challenges`, `webhook_events`, sensitive `users` credential columns, and `qcom_internal` | Read-only reconciliation queries (`getReportingPool()`) & BI/analytics |

`validateProductionSecurity()` in `src/config/env.ts` fails closed at startup if `NODE_ENV=production` and `DATABASE_URL === DATABASE_MIGRATION_URL` (or equals `DATABASE_REPORTING_URL`).

---

## 2. Container Packaging & Release Policy (No Auto-Migration on API Boot)

1. Build the standalone multi-stage container image (`QCOM/backend/Dockerfile`, `node:22-alpine`, non-root `USER node`, zero `devDependencies`/tests/dotenv files, `npm run build:dist`):
   ```bash
   docker build -f QCOM/backend/Dockerfile -t qcom-backend:<tag> QCOM/backend
   ```
   Verified in CI Run `47609788512` (Job `145956589069`): runs as `node`, bundles `37` migrations + ESM `dist/`, answers `200 READY` on `GET /health/ready` (`payments.codOnlyMode: true`), and exits `0` on `SIGTERM` drain.
2. API containers (`node dist/src/server.js`) **never** execute schema migrations automatically during boot.
3. On a fresh database (where `postgis` is not yet installed and `PUBLIC` lacks `CREATE` on `public`), run `prepareMigratorSchemaAndExtensions()` / `provision-db-roles.ts` as DB superuser/admin first so `CREATE EXTENSION IF NOT EXISTS "postgis"` (`>= 3.4`) and `schema public` ownership are granted before `NOSUPERUSER` `qcom_migrator` executes migrations `001–037`:
   ```bash
   DATABASE_MIGRATION_URL="postgresql://qcom_migrator:***@<db-host>:5432/qcom_prod" \
   npm --prefix QCOM/backend run db:migrate:prod
   ```
4. Immediately sync least-privilege role grants for newly created tables:
   ```bash
   DATABASE_URL="postgresql://qcom_migrator:***@<db-host>:5432/qcom_prod" \
   npm --prefix QCOM/backend run db:roles:provision
   ```
5. Deploy API containers configured with `NODE_ENV=production`, explicit `DEPLOYMENT_STAGE=staging|production` (enforcing cross-stage DB/Redis/webhook isolation), `DATABASE_SSL_MODE=verify-full`, `REDIS_TLS_REJECT_UNAUTHORIZED=true`, `DATABASE_URL` (`qcom_app_runtime`), and `DATABASE_REPORTING_URL` (`qcom_readonly`). Keep `PAYMENT_MODE=none` unchanged in production; for COD-only staging/pilot validation, set `COD_ONLY_MODE=true` only when explicitly authorized alongside aligned customer/admin UI updates.

---

## 3. Backup, WAL Archiving, PITR & RPO/RTO Targets
- **Logical Custom Dumps:** Use `scripts/backup-postgres.sh` (`QCOM_BACKUP_DIR`) + `scripts/restore-postgres.sh <dump> <target_db_url>` (`pg_dump --format=custom` + SHA-256 checksum verification + clean DB restore `--no-owner --no-privileges --clean --if-exists --exit-on-error`).
- **Staging Continuous WAL Archiving:** `docker-compose.staging.yml` configures `wal_level=replica`, `archive_mode=on`, `archive_timeout=60`, archiving WAL segments to `staging_pg_wal_archive`.
- **Isolated Container WAL + PITR Harness:** `npx tsx QCOM/backend/scripts/pitr-verify.ts` proves `pg_basebackup`, `pg_stat_archiver` WAL flushing, and sub-second timestamp recovery cutoff exclusion on ephemeral PostgreSQL 16 containers (verified on `PostgreSQL 16.4` in CI Run `47609788512`, Job `145956589240`).
- **RPO / RTO Boundaries:** Architectural targets are RPO <= 60s (`archive_timeout=60`) and RTO <= 15m (PITR) / 30m (logical restore), with `0` financial RPO on Redis loss (PG authoritative). **Cloud PITR is not provisioned in-repo** — live production requires managed cloud automated daily backups + off-region encrypted WAL archiving to object storage (`Object Lock`) + scheduled weekly non-prod restore drills (`Runbook 07`, `Runbook 08`, `Runbook 12`).

---

## 4. Health Probes, Request Timeouts & Graceful Shutdown Drain

| Probe / Control | Endpoint / Env | Behavior |
| :--- | :--- | :--- |
| **Liveness Probe** | `GET /health/live` | Always returns `200 OK` while Node event loop is responsive (stays `200` during `SIGTERM` drain until socket close). |
| **Readiness Probe** | `GET /ready` (`GET /health/ready`) | Returns `200 READY` when PG & Redis ping succeed (including `payments.codOnlyMode`); returns `503 NOT_READY` on dependency loss; **immediately returns `503 DRAINING`** on `SIGTERM`/`SIGINT`. In `NODE_ENV=production`, internal error/provider fields are stripped. |
| **HTTP Timeouts** | `HTTP_REQUEST_TIMEOUT_MS` (30000ms), `headersTimeout` (35000ms), `keepAliveTimeout` (65000ms) | Protects ingress against slowloris and hung downstream handlers. |
| **Shutdown Sequence** | `SHUTDOWN_DRAIN_TIMEOUT_MS` (15000ms) | 1. `metricsService.setShuttingDown(true)` -> `/ready` flips `503` -> 2. Stop new connections & wait active requests (`server.close`) -> 3. Stop inventory reaper timer, `financialRecoveryWorker`, `outboxService.stopOutboxRelayer()` -> 4. Close WebSockets (`realtimeGateway.closeAll`) -> 5. Close Redis & PG pools (`closeRedis()`, `closePool()`). |

---

## 5. Observability, Alerting & Incident Runbooks

- Authenticated Admin endpoints: `GET /api/v1/admin/observability/metrics`, `GET /api/v1/admin/observability/alerts` (`?dispatch=true`), `GET /api/v1/admin/observability/alerts/history`, and `GET /api/v1/admin/observability/readiness`.
- Triggered alerts persist to PostgreSQL `operational_alert_events` (`Migration 034`) with anti-storm cooldown (`ALERT_COOLDOWN_SECONDS`, default `300`s). External delivery remains honestly reported as `UNCONFIGURED` until `ALERT_WEBHOOK_URL` (`https://` required in prod) + `ALERT_WEBHOOK_SECRET` (>= 16 chars) are provisioned (`HMAC-SHA256` signed via `X-QCOM-Alert-Signature`).
- Follow runbooks `QCOM/backend/runbooks/01-postgresql-outage.md` through `14-geographic-serviceability-activation.md` for triage, backup/PITR recovery, alerting SLA escalation, key rotation (`JWT_ACCESS_SECRET_PREVIOUS` zero-downtime overlap), DPDP compliance operations, staging load/soak execution (`npm --prefix QCOM/backend run load:staging`), and controlled geo zone activation/emergency suspension.

---

## 6. Rollback & Pre-Cutover Production Readiness Checklist

- Before rolling back application code, confirm whether any forward migration altered schema destructively (QCOM migrations `001–037` are strictly additive/forward-only). Restore from the pre-migration snapshot/PITR timestamp (`Runbook 08` / `Runbook 12`) if schema rollback is required.
- Live production cutover prerequisites (Sprint 16.7 status: **Gate B — APPROVED WITH CONDITIONS — STAGING ONLY** after CI Run `47609788512`; **Cloud Staging & Production Deployment Not Yet Executed**):
  1. Managed PostgreSQL 16 Multi-AZ with PostGIS (`>= 3.4` pre-authorized/installed by DB admin before `qcom_migrator` runs `035–037`), `NOSUPERUSER` separated roles (`qcom_migrator`, `qcom_app_runtime`, `qcom_readonly`), `DATABASE_SSL_REJECT_UNAUTHORIZED=true`, automated daily snapshots, and off-region encrypted WAL PITR.
  2. Managed Redis HA Cluster (`>= 7.0.15`) over `rediss://` with auth enabled.
  3. External alert sink provisioned (`ALERT_WEBHOOK_URL` + `ALERT_WEBHOOK_SECRET`) + on-call paging verified live.
  4. Customer App (`QCOM/customer-app`) & Admin Portal (`QCOM/admin-portal`) UI compatibility updates (gating checkout options on `payments.codOnlyMode`, removing stale 4-digit OTP placeholder, using `/api/v1/admin/geo/*`, and collecting `utrNumber` for COD manual refund confirmation).
  5. Legal/DPO & CA/Tax Counsel sign-offs on DPDP retention, HSN/SAC catalog verification, Section 34 credit notes, COD return refund/dispute accounting (`2090`/`5030`), and Section 52/194-O compliance.
  6. Founder & Operations sign-offs on Bengaluru pilot polygon, participating stores, delivery hours, COD order & rider cash caps, remittance schedule, and `Runbook 14` dry-run verification (`PAYMENT_MODE=none` stays fail-closed until gateway selection).
