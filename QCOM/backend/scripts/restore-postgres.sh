#!/usr/bin/env bash
set -euo pipefail

# QCOM PostgreSQL Restore & Integrity Verification Script
# Verifies SHA-256 checksum, validates pg_restore TOC, restores into target DB,
# and refuses corrupted or missing dump files cleanly.

BACKUP_FILE="${1:-}"
TARGET_DB_URL="${2:-${RESTORE_TARGET_DATABASE_URL:-}}"

if [[ -z "${BACKUP_FILE}" || -z "${TARGET_DB_URL}" ]]; then
  echo "Usage: $0 <backup_file.dump> <target_database_url>" >&2
  exit 1
fi

if [[ ! -f "${BACKUP_FILE}" ]]; then
  echo "[RESTORE ERROR] Backup file not found: ${BACKUP_FILE}" >&2
  exit 1
fi

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [[ -f "${CHECKSUM_FILE}" ]]; then
  echo "[Restore] Verifying SHA-256 checksum..."
  if ! sha256sum -c "${CHECKSUM_FILE}"; then
    echo "[RESTORE ERROR] Backup checksum verification FAILED! Refusing corrupted restore." >&2
    exit 2
  fi
fi

START_TS=$(date +%s)
echo "[Restore] Verifying archive readability via pg_restore --list..."

if command -v pg_restore >/dev/null 2>&1; then
  pg_restore --list "${BACKUP_FILE}" >/dev/null
  echo "[Restore] Restoring archive into target database..."
  pg_restore --no-owner --no-privileges --clean --if-exists --exit-on-error --dbname="${TARGET_DB_URL}" "${BACKUP_FILE}"
elif [[ -n "${PG_DOCKER_CONTAINER:-}" ]] && command -v docker >/dev/null 2>&1; then
  docker exec -i "${PG_DOCKER_CONTAINER}" pg_restore --list < "${BACKUP_FILE}" >/dev/null
  docker exec -i "${PG_DOCKER_CONTAINER}" pg_restore --no-owner --no-privileges --clean --if-exists --exit-on-error --dbname="${TARGET_DB_URL}" < "${BACKUP_FILE}"
else
  echo "[RESTORE ERROR] Neither local pg_restore nor PG_DOCKER_CONTAINER is available." >&2
  exit 1
fi

END_TS=$(date +%s)
DURATION=$((END_TS - START_TS))
echo "[Restore] Completed and verified in ${DURATION}s."
