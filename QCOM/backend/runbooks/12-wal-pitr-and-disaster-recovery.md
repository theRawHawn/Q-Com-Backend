# Runbook 12 — WAL Archiving, Point-In-Time Recovery (PITR) & Disaster Recovery

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `BACKUP_VERIFICATION_FAILED` (`CRITICAL`)
- `WAL_ARCHIVING_FAILED` (`CRITICAL`)
- `PITR_VERIFICATION_FAILED` (`CRITICAL`)

**Scripts & Topologies:**
- `QCOM/backend/scripts/pitr-verify.ts` (Isolated PG 16.6 container WAL + `pg_basebackup` + PITR verification harness)
- `QCOM/backend/docker-compose.staging.yml` (`wal_level=replica`, `archive_mode=on`, `archive_timeout=60`, `staging_pg_wal_archive`)
- `QCOM/backend/scripts/backup-postgres.sh` & `restore-postgres.sh` (Logical backup & checksum-gated restore)

---

## 1. RPO / RTO Targets vs. Measured Evidence Boundary

| Failure Scenario | Production Target (Architecture) | Verified in Repo / CI (PG 16.6 Container) | Cloud Production Infrastructure Gap |
| :--- | :--- | :--- | :--- |
| **PostgreSQL Single-AZ / Point-In-Time Corruption** | Target RPO <= 60s (`archive_timeout=60`); Target RTO <= 15m | Measured locally/in CI against isolated ephemeral PG 16.6 containers via `scripts/pitr-verify.ts` | **NOT PROVISIONED IN CLOUD:** Requires managed RDS/Cloud SQL multi-AZ HA + off-region encrypted WAL archive bucket |
| **Full Logical Restore (`pg_dump`/`pg_restore`)** | Target RPO <= 24h (daily dump fallback); Target RTO <= 30m | Measured in CI (`scripts/backup-restore-verify.ts`) across full 001–034 schema + financial row parity | Requires automated managed cloud daily snapshots + Object Lock + scheduled weekly non-prod restore drills |
| **Redis Outage** | N/A financial RPO (`0` — PG is sole financial truth); RTO <= 5m | Fail-closed `503` on sensitive limits & PG fallback verified in PG16+Redis7 CI | Requires Managed HA Redis (`>= 7.0.15`) Sentinel/Cluster failover |

---

## 2. Running Automated Real-Container WAL + PITR Verification
Requires Docker access on the runner/operator host:
```bash
npx tsx QCOM/backend/scripts/pitr-verify.ts
```
What the harness verifies end-to-end:
1. Boots isolated `postgres:16.6-alpine` with `wal_level=replica`, `archive_mode=on`, `archive_timeout=2`, archiving WAL segments to host temp volume.
2. Applies migrations `001–034` and writes Batch 1 (pre-`pg_basebackup`).
3. Takes physical `pg_basebackup -Ft -z`.
4. Writes Batch 2 (post-basebackup, pre-target), calls `pg_create_restore_point('qcom_pitr_target')` + records UTC `recovery_target_time`, waits safely, then writes Batch 3 (accidental post-target transaction).
5. Forces `pg_switch_wal()` and polls `pg_stat_archiver` (`archived_count >= 2`, `failed_count = 0`).
6. Extracts `base.tar.gz`, stages `recovery.signal` + `postgresql.auto.conf` (`restore_command`, `recovery_target_time`, `recovery_target_action='promote'`), starts an isolated recovery PG 16.6 container, and verifies:
   - Batch 1 and Batch 2 are present (proving WAL replay).
   - Batch 3 is excluded (proving accurate point-in-time cutoff).
   - Double-entry GL balances (`SUM(DEBIT) == SUM(CREDIT)`) and `LEDGER_IMMUTABLE` triggers remain enforced.

---

## 3. Manual Disaster Recovery Procedure (Staging / Self-Managed PostgreSQL)
1. **Drain & Freeze Application Tier:** Scale backend replicas to `0` (verify `/ready` drains cleanly) so workers do not issue writes during failover.
2. **Identify Exact Safe Timestamp `T`:** Inspect `audit_logs`, `ledger_journal_batches.created_at`, or `pg_stat_archiver` timeline prior to the erroneous DDL/DML incident.
3. **Prepare Clean Recovery Instance:**
   - Restore the latest verified `pg_basebackup` taken **strictly before `T`**.
   - Stage `recovery.signal` and `postgresql.auto.conf`:
     ```ini
     restore_command = 'cp /var/lib/postgresql/wal_archive/%f %p'
     recovery_target_time = '<YYYY-MM-DD HH24:MI:SS.US+00>'
     recovery_target_inclusive = 'true'
     recovery_target_action = 'promote'
     ```
4. **Verify Financial & Privilege State Before Promotion Cutover:**
   - Re-run `DATABASE_URL="$DATABASE_ADMIN_URL" npm --prefix QCOM/backend run db:roles:provision`.
   - Confirm `qcom_app_runtime` cannot write `qcom_internal` or `DELETE` protected ledger/invoice tables.
   - Run `POST /api/v1/admin/reconciliation/payments/run` (Checks `1–14J`) and confirm zero unbalanced GL batches or missing COD/invoice links.
5. **Cut Over Connection Strings & Resume Replicas:** Update `DATABASE_URL` (`qcom_app_runtime`), `DATABASE_MIGRATION_URL` (`qcom_migrator`), and `DATABASE_REPORTING_URL` (`qcom_readonly`) in secret manager, roll API containers, and confirm `GET /ready` returns `200 READY`.
