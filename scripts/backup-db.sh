#!/usr/bin/env bash
set -euo pipefail

# Botein PostgreSQL 16 backup script (Docker Compose)
# Usage: ./scripts/backup-db.sh [backup_dir]
# Cron example (daily 03:30): 30 3 * * * cd /opt/botein && ./scripts/backup-db.sh >> /var/log/botein-backup.log 2>&1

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
BACKUP_DIR="${1:-$ROOT_DIR/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$BACKUP_DIR/botein-${STAMP}.sql.gz"
TMP_FILE="${OUT_FILE}.tmp"

echo "[backup] Dumping database '${POSTGRES_DB}' -> ${OUT_FILE}"
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges \
  | gzip -9 > "$TMP_FILE"

if [[ ! -s "$TMP_FILE" ]]; then
  rm -f "$TMP_FILE"
  echo "[backup] ERROR: Backup file is empty" >&2
  exit 1
fi

mv "$TMP_FILE" "$OUT_FILE"
SIZE="$(du -h "$OUT_FILE" | cut -f1)"
echo "[backup] Done (${SIZE}): ${OUT_FILE}"

# Prune old backups
find "$BACKUP_DIR" -type f -name 'botein-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
