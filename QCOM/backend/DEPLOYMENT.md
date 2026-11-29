# QCOM Platform — Production Deployment, Database Isolation & Recovery Guide (DEPLOYMENT)

**Target Runtime:** Node.js v20+ / v22+ Containerized Monolith (`QCOM/backend`)  
**PostgreSQL:** PostgreSQL 16+ (Least-Privilege Role Separation Enforced)  
**Redis:** Managed Redis HA Cluster `>= 7.0.15` (Local Integration/CI pinned to `redis:7.0.15-alpine`)  
**Payment Gateway Posture:** Gateway-Neutral (`PAYMENT_MODE=none` until Founder/Legal/Security gateway onboarding)

---

## 1. Separated PostgreSQL Roles & Environment Variables

Production **MUST NOT** run API traffic under a database owner, migrator, or superuser account:

| Variable | Role | Privileges | Usage |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | `qcom_app_runtime` (`NOSUPERUSER`) | DML (`SELECT`, `INSERT`, `UPDATE`, controlled `DELETE` excluding `general_ledger_entries`, `ledger_journal_batches`, `seller_ledgers`, `rider_ledgers`, `orders`, `invoices`, `credit_notes`, `audit_logs`); **no DDL**; denied `qcom_internal` & `schema_migrations` | Application HTTP/WS server & background workers |
| `DATABASE_MIGRATION_URL` | `qcom_migrator` (`NOSUPERUSER`, schema/table owner) | Full DDL on `public` & `qcom_internal` (`CREATE`, `ALTER`, `DROP`, `migrate.ts`) | Out-of-band CI/CD release job **only** (`scripts/migrate.ts`) |
| `DATABASE_REPORTING_URL` | `qcom_readonly` (`NOSUPERUSER`) | `SELECT` on operational/financial reporting views/tables; denied `auth_sessions`, `refresh_tokens`, `otp_challenges`, `webhook_events`, sensitive `users` credential columns, and `qcom_internal` | Read-only reconciliation queries (`getReportingPool()`) & BI/analytics |

`validateProductionSecurity()` in `src/config/env.ts` fails closed at startup if `NODE_ENV=production` and `DATABASE_URL === DATABASE_MIGRATION_URL` (or equals `DATABASE_REPORTING_URL`).

---

## 2. Release & Migration Policy (No Auto-Migration on API Boot)

1. API containers (`dist/server.js`) **never** execute schema migrations automatically during boot.
2. Run migrations strictly in a dedicated pre-rollout deployment step using `DATABASE_MIGRATION_URL`:
   ```bash
   DATABASE_MIGRATION_URL="postgresql://qcom_migrator:***@<db-host>:5432/qcom_prod" \
   npm --prefix QCOM/backend run db:migrate
   ```
3. Immediately sync least-privilege role grants for newly created tables:
   ```bash
   DATABASE_URL="postgresql://qcom_migrator:***@<db-host>:5432/qcom_prod" \
   npm --prefix QCOM/backend run db:roles:provision
   ```
4. Deploy API containers configured with `DATABASE_URL` (`qcom_app_runtime`) and `DATABASE_REPORTING_URL` (`qcom_readonly`).

---

## 3. Backup, PITR Archiving & Verification

- **Logical Custom Dumps:** Use `scripts/backup-postgres.sh` + `scripts/restore-postgres.sh` (`pg_dump -Fc` + SHA-256 checksum verification + clean DB restore `--no-owner --no-privileges --exit-on-error`).
- **Staging Continuous WAL Archiving:** `docker-compose.staging.yml` configures `wal_level=replica`, `archive_mode=on`, `archive_timeout=60`, archiving WAL segments to `staging_pg_wal_archive`.
- **Production Requirement:** Provision managed cloud automated daily backups + continuous encrypted WAL archiving to off-region object storage, and verify weekly via `npm --prefix QCOM/backend run db:backup:verify` against non-production restore targets.

---

## 4. Health Probes, Request Timeouts & Graceful Shutdown Drain

| Probe / Control | Endpoint / Env | Behavior |
| :--- | :--- | :--- |
| **Liveness Probe** | `GET /health/live` | Always returns `200 OK` while Node event loop is responsive (stays `200` during `SIGTERM` drain until socket close). |
| **Readiness Probe** | `GET /ready` (`GET /health/ready`) | Returns `200 READY` when PG & Redis ping succeed; returns `503 NOT_READY` on dependency loss; **immediately returns `503 DRAINING`** on `SIGTERM`/`SIGINT`. In `NODE_ENV=production`, internal error/provider fields are stripped. |
| **HTTP Timeouts** | `HTTP_REQUEST_TIMEOUT_MS` (30000ms), `headersTimeout` (35000ms), `keepAliveTimeout` (65000ms) | Protects ingress against slowloris and hung downstream handlers. |
| **Shutdown Sequence** | `SHUTDOWN_DRAIN_TIMEOUT_MS` (15000ms) | 1. `metricsService.setShuttingDown(true)` -> `/ready` flips `503` -> 2. Stop new connections & wait active requests (`server.close`) -> 3. Stop inventory reaper timer, `financialRecoveryWorker`, `outboxService.stopOutboxRelayer()` -> 4. Close WebSockets (`realtimeGateway.closeAll`) -> 5. Close Redis & PG pools (`closeRedis()`, `closePool()`). |

---

## 5. Observability & Incident Runbooks

- Authenticated Admin endpoints: `GET /api/v1/admin/observability/metrics` and `GET /api/v1/admin/observability/alerts`.
- Follow runbooks `QCOM/backend/runbooks/01-postgresql-outage.md` through `10-security-incident-response.md` for triage, rollback, key rotation (`JWT_ACCESS_SECRET_PREVIOUS` zero-downtime overlap), and DPDP compliance operations.

---

## 6. Rollback & Pre-Cutover Checklist

- Before rolling back application code, confirm whether any forward migration altered schema destructively (QCOM migrations are strictly additive/backward-compatible). Restore from the pre-migration snapshot/PITR timestamp (`Runbook 08`) if schema rollback is required.
- Ensure live cloud prerequisites are complete before setting live customer traffic: managed PostgreSQL (`NOSUPERUSER` roles provisioned), managed HA Redis (`>= 7.0.15`), external alert webhook routing, Legal/DPO approval of DPDP notice & SLA, Tax/CA approval of GST/HSN/credit-note settings, and `PAYMENT_MODE` gateway onboarding.
