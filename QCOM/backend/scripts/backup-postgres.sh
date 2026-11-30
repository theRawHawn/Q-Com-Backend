#!/usr/bin/env bash
set -euo pipefail

# QCOM PostgreSQL Logical Backup Script (Custom Format + SHA-256 Integrity Manifest)
# Safe for non-production validation and scheduled logical backups alongside WAL/PITR.

DATABASE_URL_INPUT="${DATABASE_MIGRATION_URL:-${DATABASE_URL:-}}"
if [[ -z "${DATABASE_URL_INPUT}" ]]; then
  echo "[BACKUP ERROR] DATABASE_URL or DATABASE_MIGRATION_URL must be set." >&2
  exit 1
fi

BACKUP_DIR="${QCOM_BACKUP_DIR:-./backups}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="${BACKUP_DIR}/qcom_backup_${TIMESTAMP}.dump"
CHECKSUM_FILE="${BACKUP_FILE}.sha256"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

echo "[Backup] Creating PostgreSQL custom-format dump at ${BACKUP_FILE}..."
START_TS=$(date +%s)

if command -v pg_dump >/dev/null 2>&1; then
  pg_dump --format=custom --compress=6 --no-owner --no-privileges --dbname="${DATABASE_URL_INPUT}" --file="${BACKUP_FILE}"
elif [[ -n "${PG_DOCKER_CONTAINER:-}" ]] && command -v docker >/dev/null 2>&1; then
  docker exec -i "${PG_DOCKER_CONTAINER}" pg_dump --format=custom --compress=6 --no-owner --no-privileges --dbname="${DATABASE_URL_INPUT}" > "${BACKUP_FILE}"
else
  echo "[BACKUP ERROR] Neither local pg_dump nor PG_DOCKER_CONTAINER is available." >&2
  exit 1
fi

if [[ ! -s "${BACKUP_FILE}" ]]; then
  echo "[BACKUP ERROR] Backup file is empty: ${BACKUP_FILE}" >&2
  exit 1
fi

sha256sum "${BACKUP_FILE}" > "${CHECKSUM_FILE}"
END_TS=$(date +%s)
DURATION=$((END_TS - START_TS))
BYTES=$(wc -c < "${BACKUP_FILE}" | tr -d ' ')

echo "[Backup] Completed successfully in ${DURATION}s (${BYTES} bytes)."
echo "[Backup] Checksum written to ${CHECKSUM_FILE}"
