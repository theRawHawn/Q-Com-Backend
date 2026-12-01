# Runbook 13 — Cloud Staging Deployment, Container Runtime & Load/Soak Verification

**Scope:** Provider-Neutral Cloud Staging & Pre-Production Cutover Procedures (`QCOM/backend`)  
**Related Files:**
- `QCOM/backend/Dockerfile`, `QCOM/backend/.dockerignore`, `QCOM/backend/tsconfig.build.json`
- `QCOM/backend/src/config/env.ts` (`DEPLOYMENT_STAGE`, `DATABASE_SSL_MODE`, `REDIS_TLS_REJECT_UNAUTHORIZED`, `REDIS_CA_CERT`, `COD_ONLY_MODE`, `redactSensitiveText`)
- `QCOM/backend/scripts/load-and-soak-test.ts` (`npm --prefix QCOM/backend run load:staging`)

---

## 1. Provider-Neutral Cloud Staging Infrastructure Requirements (Pending Provisioning)

No specific cloud provider (AWS/GCP/Azure) or managed database vendor is pre-selected in-repo; these minimums define any target staging or production cluster:

1. **Container Compute Service (Stateless API + Workers):**
   - Run compiled artifact (`dist/src/server.js`) inside non-root `node:22-alpine` (`Dockerfile`, `USER node`, zero devDependencies, zero `.env` files baked into the image).
   - Configure ingress liveness probe on `GET /health/live` (`200 OK`) and readiness/drain probe on `GET /ready` (`200 READY` -> `503 DRAINING` on `SIGTERM`, `SHUTDOWN_DRAIN_TIMEOUT_MS=15000`).
2. **Managed PostgreSQL 16 (Dedicated Staging Instance — Never Shared With Prod):**
   - Example starter sizing: 2 vCPU / 4 GB RAM for staging (scale cleanly for production), TLS enforced (`DATABASE_SSL_MODE=verify-full` with `DATABASE_CA_CERT` if private CA is used).
   - Automated daily snapshots + continuous encrypted WAL archiving with PITR (`RPO <= 60s`).
   - Separated roles provisioned via `scripts/provision-db-roles.ts` (`qcom_migrator` out-of-band DDL, `qcom_app_runtime` `NOSUPERUSER` DML, `qcom_readonly` reporting).
3. **Managed Redis >= 7.0.15 (Dedicated Staging Instance):**
   - `rediss://` TLS + password/ACL auth (`REDIS_TLS_REJECT_UNAUTHORIZED=true`, optional `REDIS_CA_CERT`), never unauthenticated plaintext `redis://` over untrusted networks.
4. **Cross-Environment Guardrails:**
   - Set `NODE_ENV=production` and `DEPLOYMENT_STAGE=staging` on staging containers.
   - `validateProductionSecurity()` fails closed at startup if `DEPLOYMENT_STAGE=staging` receives production-labeled DB/Redis/webhook endpoints (`-prod`, `.prod.`, `_prod`), or if `DEPLOYMENT_STAGE=production` receives `staging`/`stg` endpoints.
5. **Initial Rollout Payment Policy (`COD_ONLY_MODE`):**
   - While `PAYMENT_MODE=none` (no live PSP integrated), set `COD_ONLY_MODE=true` so omitted `paymentMethod` defaults to `'Pay on Delivery'` and online checkout methods fail closed (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY`) before allocating stock or coupons.
   - Customer UI (`QCOM/customer-app/src/**`) must hide/disable online payment selection before public COD-only rollout.

---

## 2. Container Build & Out-of-Band Release Steps

1. **Build Verified Container Image:**
   ```bash
   docker build -f QCOM/backend/Dockerfile -t qcom-backend:v1.0.0-rc5 QCOM/backend
   ```
2. **Run Out-of-Band Migrations (Using `DATABASE_MIGRATION_URL` / `qcom_migrator`):**
   ```bash
   docker run --rm --env-file staging-migrator.env qcom-backend:v1.0.0-rc5 node dist/scripts/migrate.js
   docker run --rm --env-file staging-migrator.env qcom-backend:v1.0.0-rc5 node dist/scripts/provision-db-roles.js
   ```
3. **Roll API Containers (Using `qcom_app_runtime` & `qcom_readonly`):**
   - Deploy `CMD ["node", "dist/src/server.js"]` with secrets injected from cloud secret manager (never disk `.env`).
   - Verify `GET /health/live` -> `200`, `GET /ready` -> `200`, and authenticated `GET /api/v1/admin/observability/readiness`.

---

## 3. Reproducible Staging Load, Burst, Soak & Financial Suite

Run against staging (or real PG 16 / Redis 7 containers in CI — **never against live customer production data**):
```bash
npm --prefix QCOM/backend run load:staging -- --mode=all
```
Optional flags:
- `--mode=baseline|burst|soak|financial|all`
- `--baseline-requests=120 --baseline-concurrency=10`
- `--burst-requests=160 --burst-concurrency=40`
- `--soak-requests=300 --soak-concurrency=15`

Verified outputs include:
- Throughput (`rps`), latency percentiles (`p50Ms`, `p95Ms`, `p99Ms`, `maxMs`), status breakdown (`2xx`, `4xx`, `rateLimited429`, `5xx`, `timeouts`).
- Process RSS & V8 heap growth (`rssGrowthMb`, `heapDeltaMb`) to catch memory leaks during soak runs.
- DB pool health (`total`, `idle`, `waiting`), outbox pending/dead-letter lag, and end-to-end synthetic COD/remittance/cancellation/Check 1–14 reconciliation/GL balance parity (`globalDebitCreditDiff === 0`).

---

## 4. Rollback Triggers & Procedure
Initiate immediate rollback if post-deploy checks exhibit `5xx > 2%`, `HIGH_HTTP_5XX_RATE` / `DB_POOL_EXHAUSTION` / `FINANCIAL_LEDGER_DISCREPANCIES` alert firing, or `/ready` failing `503`:
1. Roll back container tag to previous digest (`qcom-backend:<previous-sha>`).
2. Confirm `/ready` recovers `200 READY` and `operational_alert_events` transitions to `RESOLVED`.
3. If an unbackward-compatible schema issue occurred, restore PostgreSQL from pre-release snapshot/PITR timestamp per **Runbook 08** and **Runbook 12**.
