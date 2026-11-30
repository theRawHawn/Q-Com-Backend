# Runbook 08 — PostgreSQL Restore & PITR Recovery Drill

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `PITR_VERIFICATION_FAILED` (`CRITICAL`, `metrics.backupAndDr.pitr.status === 'FAILED'`)

**Scripts:**
- `QCOM/backend/scripts/restore-postgres.sh`
- `QCOM/backend/scripts/provision-db-roles.ts`
- `QCOM/backend/scripts/pitr-verify.ts`

---

## 1. Pre-Restore Safety Checklist
1. **Verify Checksum & Dump Integrity First:** Never restore an unverified dump. `restore-postgres.sh` automatically enforces `sha256sum -c` (if `.sha256` exists) and `pg_restore --list`.
2. **Isolate Application Traffic:** Drain API replicas (`SIGTERM` -> `/ready` `503 DRAINING`) and pause background workers (`outboxRelayer`, `financialRecoveryWorker`) before restoring or switching database endpoints.
3. **Target Fresh Database:** Restore into a clean target database created with required extensions (`uuid-ossp`, `pgcrypto`) rather than overwriting a partially corrupted active schema.

---

## 2. Executing Logical Restore
`restore-postgres.sh` accepts positional arguments `<backup_file.dump> <target_database_url>` (or `RESTORE_TARGET_DATABASE_URL` env var):
```bash
# Clean target database restore using migrator/admin URL
bash QCOM/backend/scripts/restore-postgres.sh \
  "/var/backups/qcom/qcom_backup_<timestamp>.dump" \
  "postgresql://qcom_migrator:<password>@<db-host>:5432/<target_db>"
```
After restoration:
1. Re-apply post-migration least-privilege grants for `qcom_app_runtime` and `qcom_readonly`:
   ```bash
   DATABASE_URL="$DATABASE_ADMIN_URL" npm --prefix QCOM/backend run db:roles:provision
   ```
2. Run read-only schema & financial integrity verification:
   - Verify `schema_migrations` latest version (`034`).
   - Confirm `ledger_journal_batches` / `general_ledger_entries` balance (`SUM(DEBIT) = SUM(CREDIT)`).
   - Confirm `qcom_internal.security_privilege_canary`, `schema_migrations`, and `DELETE` on protected financial tables remain blocked for `qcom_app_runtime`.

---

## 3. Isolated Container & Staging WAL / PITR Replay Overview
For isolated container verification (non-production) or `docker-compose.staging.yml` continuous archive recovery:
1. Run the automated real-container WAL + PITR verification harness (requires local Docker daemon):
   ```bash
   npx tsx QCOM/backend/scripts/pitr-verify.ts
   ```
2. For manual recovery from `pg_basebackup` + `staging_pg_wal_archive`, see **Runbook 12 — WAL Archiving, PITR & Disaster Recovery** (`runbooks/12-wal-pitr-and-disaster-recovery.md`).
3. Promote PostgreSQL after verifying recovered rows, then run Reconciliation Checks `1–14J` before reconnecting API runtime.
