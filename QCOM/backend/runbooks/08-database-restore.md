# Runbook 08 — PostgreSQL Restore & PITR Recovery Drill

**Scripts:**
- `QCOM/backend/scripts/restore-postgres.sh`
- `QCOM/backend/scripts/provision-db-roles.ts`

---

## 1. Pre-Restore Safety Checklist
1. **Verify Checksum & Dump Integrity First:** Never restore an unverified dump. `restore-postgres.sh` automatically enforces `sha256sum -c` (if `.sha256` exists) and `pg_restore --list`.
2. **Isolate Application Traffic:** Drain API replicas (`SIGTERM` -> `/ready` `503 DRAINING`) and pause background workers (`outboxRelayer`, `financialRecoveryWorker`) before restoring or switching database endpoints.
3. **Target Fresh Database:** Restore into a clean target database created with required extensions (`uuid-ossp`, `pgcrypto`) rather than overwriting a partially corrupted active schema.

---

## 2. Executing Logical Restore
```bash
# Clean target database restore using migrator/admin URL
DATABASE_URL="postgresql://qcom_migrator:<password>@<db-host>:5432/<target_db>" \
BACKUP_FILE="/var/backups/qcom/qcom_backup_<timestamp>.dump" \
bash QCOM/backend/scripts/restore-postgres.sh
```
After restoration:
1. Re-apply post-migration least-privilege grants for `qcom_app_runtime` and `qcom_readonly`:
   ```bash
   DATABASE_URL="$DATABASE_ADMIN_URL" npm --prefix QCOM/backend run db:roles:provision
   ```
2. Run read-only schema & financial integrity verification:
   - Verify `schema_migrations` latest version (`033`).
   - Confirm `journal_entries`/`journal_lines` balance (`SUM(debit) = SUM(credit)`).
   - Confirm `qcom_internal.security_privilege_canary` cannot be read by `qcom_app_runtime` or `qcom_readonly`.

---

## 3. Staging WAL / PITR Replay Overview
For `docker-compose.staging.yml` continuous archive recovery:
1. Restore the latest base backup taken prior to target timestamp `T`.
2. Mount `staging_pg_wal_archive` as read-only archive source with `restore_command = 'cp /var/lib/postgresql/wal_archive/%f %p'` and `recovery_target_time = '<ISO-8601-UTC>'`.
3. Promote PostgreSQL after verifying recovered rows, then run Reconciliation Checks `1–14J` before reconnecting API runtime.
