#!/usr/bin/env bash
set -euo pipefail

# Botein PostgreSQL 16 restore script (Docker Compose)
# Usage: ./scripts/restore-db.sh backups/botein-YYYYMMDDTHHMMSSZ.sql.gz

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <backup.sql.gz>" >&2
  exit 1
fi

BACKUP_FILE="$1"
if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "[restore] File not found: $BACKUP_FILE" >&2
  exit 1
fi

BACKUP_FILE="$(realpath "$BACKUP_FILE")"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

POSTGRES_DB="${POSTGRES_DB:-botein}"
POSTGRES_USER="${POSTGRES_USER:-botein}"

echo "[restore] WARNING: This will overwrite database '${POSTGRES_DB}' using '${BACKUP_FILE}'."
read -r -p "Type RESTORE to continue: " CONFIRM
if [[ "$CONFIRM" != "RESTORE" ]]; then
  echo "[restore] Cancelled."
  exit 0
fi

# Fully decompress before stopping the app. A failed pipe must never commit a partial dump.
SQL_FILE="$(mktemp)"
restart=0
cleanup() {
  local rc=$?
  rm -f "$SQL_FILE"
  if ((restart)); then
    docker compose start botein || { echo "[restore] App restart failed" >&2; exit 1; }
  fi
  if ((rc == 0)); then echo "[restore] Completed successfully."; else echo "[restore] Failed." >&2; fi
  exit "$rc"
}
trap cleanup EXIT
gzip -dc -- "$BACKUP_FILE" > "$SQL_FILE"
if ! grep -Fxq -- '-- PostgreSQL database dump complete' "$SQL_FILE" ||
   ! grep -Fxq 'CREATE TABLE public.workspaces (' "$SQL_FILE"; then
  echo "[restore] Expected a complete Botein pg_dump backup" >&2
  exit 1
fi

services="$(docker compose ps --status running --services)"
if grep -qx botein <<< "$services"; then
  docker compose stop botein
  restart=1
fi

echo "[restore] Restoring in a single transaction..."
docker compose exec -T postgres psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 \
  --single-transaction -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' -f - \
  -c 'SELECT 1 FROM public.workspaces, public.brands, public.outreach_messages LIMIT 0;' < "$SQL_FILE"
