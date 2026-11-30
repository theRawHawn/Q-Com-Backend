# Runbook 07 — PostgreSQL Backup & Archive Verification

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `BACKUP_VERIFICATION_FAILED` (`CRITICAL`, `metrics.backupAndDr.backup.status === 'FAILED'`)
- `WAL_ARCHIVING_FAILED` (`CRITICAL`, `wal.status === 'FAILED'` or `pg_stat_archiver.failed_count > 0`)

**Scripts & Config:**
- `QCOM/backend/scripts/backup-postgres.sh`
- `QCOM/backend/scripts/backup-restore-verify.ts`
- `QCOM/backend/scripts/pitr-verify.ts`
- Staging WAL Config: `QCOM/backend/docker-compose.staging.yml` (`archive_mode=on`, `archive_timeout=60`, `staging_pg_wal_archive`)

---

## 1. Backup Architecture
- Logical consistent custom-format dumps (`pg_dump --format=custom --compress=6 --no-owner --no-privileges`) with companion `.sha256` integrity manifests.
- Role separation: backups must run using `DATABASE_MIGRATION_URL` (`qcom_migrator`) or a dedicated backup role, NOT `qcom_app_runtime` (which lacks DDL/internal schema access).
- Staging (`docker-compose.staging.yml`) enables continuous WAL archiving (`archive_mode=on`, `archive_timeout=60`, `wal_level=replica`) into the `staging_pg_wal_archive` volume for Point-In-Time Recovery (PITR) testing (see **Runbook 12**).

---

## 2. Executing a Verified Backup
```bash
# Host PostgreSQL client OR Docker container (PG_DOCKER_CONTAINER auto-detected in verification harness)
DATABASE_MIGRATION_URL="$DATABASE_MIGRATION_URL" \
QCOM_BACKUP_DIR=/var/backups/qcom \
bash QCOM/backend/scripts/backup-postgres.sh
```
Confirm output files:
- `<backup_file>.dump` (non-zero PostgreSQL custom archive)
- `<backup_file>.dump.sha256` (verified via `sha256sum -c`)

### Running Automated Backup + Corruption-Rejection + Restore Drill
```bash
npm --prefix QCOM/backend run db:backup:verify
```
The drill verifies:
1. Live dump creation (`pg_dump`) + SHA-256 verification.
2. Mutated/corrupted backup rejection (both SHA-256 mismatch and `pg_restore --list` failure).
3. Clean restoration into a fresh database (`--no-owner --no-privileges --clean --if-exists --exit-on-error`).
4. Post-restore row count parity across critical financial/operational tables (`users`, `orders`, `invoices`, `ledger_journal_batches`, `general_ledger_entries`, `payment_intents`, `cod_collections`, `outbox_events`), balanced GL check, and `LEDGER_IMMUTABLE` trigger enforcement.

---

## 3. Production Cloud Prerequisites
- Before live cutover, enable managed cloud automated daily snapshots + continuous encrypted WAL archiving to off-region object storage (S3/GCS with Object Lock/retention), and schedule weekly automated restore + PITR drills per **Runbook 12**.
