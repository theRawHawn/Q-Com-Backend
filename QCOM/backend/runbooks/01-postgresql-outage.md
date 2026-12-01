# Runbook 01 — PostgreSQL Outage, Pool Exhaustion & Latency Spike

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `DATABASE_UNAVAILABLE` (`CRITICAL`, `checkDatabaseHealth().alive === false`)
- `DB_POOL_EXHAUSTION` (`CRITICAL`, `waitingCount > 0 && idleCount === 0 && totalCount >= maxPoolSize`)
- `DB_POOL_WAITING_CONTENTION` (`WARNING`, `metrics.database.pool.waitingCount > 5`)
- `HIGH_HTTP_5XX_RATE` (`CRITICAL`, HTTP 5xx ratio > `0.05` across >= 20 requests)
- `DEPENDENCY_TIMEOUTS_ELEVATED` (`CRITICAL`, `metrics.dependencies.timeoutsTotal >= 3`)
- `GET /ready` returning `503 NOT_READY` with `database.alive: false`

---

## 1. Immediate Impact Assessment
- **Readiness Gate:** Orchestrators remove unhealthy instances from ingress rotation automatically when `/ready` returns `503`.
- **Financial Safety:** All monetary mutations use serializable/row-locked SQL transactions (`withTransaction`). Outages fail closed — partial writes roll back atomically without corrupting ledgers or inventories.
- **Role Scope:** Runtime API connects via least-privilege `qcom_app_runtime` (`DATABASE_URL`); read-only analytics/reconciliation queries use `qcom_readonly` (`DATABASE_REPORTING_URL`).

---

## 2. Triage & Diagnosis Steps
1. Check `GET /ready` and `GET /api/v1/admin/observability/metrics` (with admin token) to inspect:
   - `database.pool.totalCount`, `idleCount`, `waitingCount`, `reportingConfigured`
   - `database.txLatencyMs.p95` / `p99`, `database.queryErrorsTotal`
2. Connect using a diagnostic/admin connection (never expose credentials in shell history or logs):
   ```sql
   SELECT state, wait_event_type, wait_event, count(*)
   FROM pg_stat_activity
   WHERE datname = current_database()
   GROUP BY 1, 2, 3
   ORDER BY 4 DESC;
   ```
3. Identify long-running transactions or blocking locks:
   ```sql
   SELECT pid, usename, now() - xact_start AS duration, wait_event, left(query, 120) AS query
   FROM pg_stat_activity
   WHERE state <> 'idle' AND now() - xact_start > interval '5 seconds'
   ORDER BY duration DESC;
   ```
4. Check advisory migration lock `42424242` if an aborted deployment is blocking startup:
   ```sql
   SELECT pid, mode, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = 42424242;
   ```

---

## 3. Mitigation & Safe Recovery
1. **If primary PG is unreachable:** Verify managed PostgreSQL failover status / network ACLs / TLS certificate expiry (`DATABASE_SSL_MODE=verify-full`, `DATABASE_SSL_REJECT_UNAUTHORIZED=true`, optional `DATABASE_CA_CERT`). Pool/query error logs automatically scrub credentials via `redactSensitiveText()`. Do NOT set `DATABASE_SSL_MODE=disable` or `false` on remote hosts or switch `DATABASE_URL` to a superuser/migrator role.
2. **If lock contention / stuck idle-in-transaction session:** Cancel or terminate only the confirmed stuck PID (`SELECT pg_terminate_backend(<pid>);`). Never run `UPDATE`/`DELETE` directly on `general_ledger_entries`, `ledger_journal_batches`, `orders`, or `credit_notes`.
3. **If connection pool saturation:** Verify `DATABASE_MAX_POOL_SIZE` against RDS/managed `max_connections` (or PgBouncer pool limit) and `DATABASE_STATEMENT_TIMEOUT_MS` (default `10000` ms).
4. **If stuck migration advisory lock after dead runner:** Verify no `scripts/migrate.ts` container is live, then release via `SELECT pg_advisory_unlock(42424242);`.

---

## 4. Verification Before Closing
- `GET /ready` returns `200 READY` with `database.alive: true`.
- `DATABASE_UNAVAILABLE`, `DB_POOL_EXHAUSTION`, `DB_POOL_WAITING_CONTENTION`, and `HIGH_HTTP_5XX_RATE` return `triggered: false`.
- Run read-only reconciliation (`GET /api/v1/admin/reconciliation/discrepancies`) to confirm zero lingering split-state rows.
