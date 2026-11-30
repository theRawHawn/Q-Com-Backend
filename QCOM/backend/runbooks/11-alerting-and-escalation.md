# Runbook 11 — Operational Alerting, Delivery & Escalation Policy

**Related Code & Tables:**
- `QCOM/backend/src/modules/observability/metricsService.ts` (21 condition rules)
- `QCOM/backend/src/modules/observability/alertService.ts` (Durable state, anti-storm cooldown, HMAC-SHA256 webhook sink)
- `QCOM/backend/migrations/034_sprint16_3_readiness_alerts_and_privileges.sql` (`operational_alert_events`)
- Admin Endpoints:
  - `GET /api/v1/admin/observability/alerts` (`?dispatch=true` to trigger external webhook evaluation/dispatch)
  - `GET /api/v1/admin/observability/alerts/history` (`?status=FIRING|RESOLVED&severity=WARNING|CRITICAL&limit=50`)
  - `GET /api/v1/admin/observability/readiness`

---

## 1. Escalation Tiers & SLA Policy (`ALERT_ESCALATION_POLICY`)

| Severity | Acknowledge SLA | Escalate After | Primary Tier Targets |
| :--- | :--- | :--- | :--- |
| **CRITICAL** | **5 minutes** | **15 minutes** | `ONCALL_DB_SRE`, `ONCALL_BACKEND`, `FINANCE_ONCALL`, `SECURITY_ONCALL` (per alert `escalationTier`) |
| **WARNING** | **30 minutes** | **60 minutes** | Domain on-call engineer during business hours (or secondary finance on-call for financial discrepancies) |

---

## 2. Alert Catalogue (All 21 Evaluated Rules)

| Alert Code | Category | Default Severity | Condition / Threshold | Linked Runbook |
| :--- | :--- | :--- | :--- | :--- |
| `DATABASE_UNAVAILABLE` | `INFRASTRUCTURE` | `CRITICAL` | `!dbHealth.alive` | `runbooks/01-postgresql-outage.md` |
| `DB_POOL_EXHAUSTION` | `INFRASTRUCTURE` | `CRITICAL` | `totalCount >= maxPoolSize && idleCount === 0 && waitingCount > 0` | `runbooks/01-postgresql-outage.md` |
| `DB_POOL_WAITING_CONTENTION` | `INFRASTRUCTURE` | `WARNING` | `pool.waitingCount > 5` | `runbooks/01-postgresql-outage.md` |
| `HIGH_HTTP_5XX_RATE` | `INFRASTRUCTURE` | `CRITICAL` | `httpTotal >= 20 && error5xxRate > 0.05` | `runbooks/01-postgresql-outage.md` |
| `DEPENDENCY_TIMEOUTS_ELEVATED` | `INFRASTRUCTURE` | `CRITICAL` | `dependencies.timeoutsTotal >= 3` | `runbooks/01-postgresql-outage.md` |
| `REDIS_UNHEALTHY` | `INFRASTRUCTURE` | `CRITICAL` | `!cacheHealth.alive` | `runbooks/02-redis-outage.md` |
| `BACKGROUND_WORKER_STOPPED` | `WORKER` | `CRITICAL` | Active worker heartbeat exceeds stale threshold | `runbooks/03-background-worker-failure.md` |
| `OUTBOX_PENDING_BACKLOG` | `WORKER` | `WARNING` (>=500) / `CRITICAL` (>=5000) | Pending rows in `outbox_events` >= 500 | `runbooks/03-background-worker-failure.md` |
| `REPEATED_WORKER_FAILURES` | `WORKER` | `CRITICAL` | `workerFailuresTotal >= 5` | `runbooks/03-background-worker-failure.md` |
| `OUTBOX_DEAD_LETTER_BACKLOG` | `WORKER` | `CRITICAL` | Dead-letter rows in `outbox_events` > 0 | `runbooks/03-background-worker-failure.md` |
| `OPEN_RECONCILIATION_DISCREPANCIES` | `FINANCIAL` | `WARNING` | Open/review rows in `reconciliation_discrepancies` > 0 | `runbooks/06-cod-reconciliation.md` |
| `CRITICAL_RECONCILIATION_DISCREPANCIES` | `FINANCIAL` | `CRITICAL` | High/critical discrepancies or stale `payment_intents` > 5m | `runbooks/04-refund-recovery.md` |
| `FINANCIAL_LEDGER_DISCREPANCIES` | `FINANCIAL` | `CRITICAL` | Open GL/invoice/credit-note/COA 5040/settlement drift > 0 | `runbooks/05-seller-settlement-recovery.md` |
| `COD_REMITTANCE_DISCREPANCIES` | `FINANCIAL` | `CRITICAL` | Open `COD_*` discrepancies or open `cod_cash_disputes` > 0 | `runbooks/06-cod-reconciliation.md` |
| `STALE_COD_REMITTANCE_BACKLOG` | `FINANCIAL` | `WARNING` | Unverified `cod_remittances` pending > 4h | `runbooks/06-cod-reconciliation.md` |
| `STALE_PROCESSING_REFUNDS` | `FINANCIAL` | `CRITICAL` | `refunds` in `PROCESSING` > 5m or manual review required | `runbooks/04-refund-recovery.md` |
| `BACKUP_VERIFICATION_FAILED` | `BACKUP_DR` | `CRITICAL` | `metrics.backupAndDr.backup.status === 'FAILED'` | `runbooks/07-database-backup.md` |
| `WAL_ARCHIVING_FAILED` | `BACKUP_DR` | `CRITICAL` | `wal.status === 'FAILED'` or `pg_stat_archiver.failed_count > 0` | `runbooks/07-database-backup.md` |
| `PITR_VERIFICATION_FAILED` | `BACKUP_DR` | `CRITICAL` | `metrics.backupAndDr.pitr.status === 'FAILED'` | `runbooks/08-database-restore.md` |
| `AUTH_ABUSE_DETECTED` | `SECURITY` | `WARNING` (>=20) / `CRITICAL` (>=100) | `security.authFailuresTotal >= 20` | `runbooks/10-security-incident-response.md` |
| `RATE_LIMITER_UNAVAILABLE` | `SECURITY` | `CRITICAL` | `security.rateLimitUnavailableTotal > 0` | `runbooks/02-redis-outage.md` |

---

## 3. External Webhook Transport & Anti-Storm Cooldown
- **External Delivery Status Honest Reporting:** If `ALERT_WEBHOOK_URL` is unset, `externalDelivery.status` reports `'UNCONFIGURED'` (`transport: 'NONE'`). Triggered alerts continue persisting to `operational_alert_events` (or the 200-entry in-memory ring if PostgreSQL itself is down). Live production deployment requires provisioning an external paging/webhook receiver (`ALERT_WEBHOOK_URL` over `https://` + `ALERT_WEBHOOK_SECRET` >= 16 chars).
- **Webhook Signature Verification:** Outgoing POST payloads include:
  - `X-QCOM-Alert-Timestamp`: ISO-8601 UTC timestamp
  - `X-QCOM-Alert-Code`: Alert ID
  - `X-QCOM-Alert-Attempt`: `1..N` (`ALERT_WEBHOOK_MAX_RETRIES + 1`, default max 2 retries, timeout `ALERT_WEBHOOK_TIMEOUT_MS` default `3000`ms)
  - `X-QCOM-Alert-Signature`: `sha256=<hex(HMAC_SHA256(secret, "${timestamp}.${jsonBody}"))>`
- **Anti-Storm Deduplication:** `ALERT_COOLDOWN_SECONDS` (default `300`s) prevents re-paging on an already-`FIRING` `dedupe_key` (`ALERT:<alertCode>`) while incrementing `suppressed_count`. When a condition clears, `operational_alert_events` transitions to `'RESOLVED'` with `resolved_at = NOW()`, clearing the cooldown window for future incidents.
