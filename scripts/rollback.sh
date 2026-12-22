#!/usr/bin/env bash
set -euo pipefail

# Botein one-command production rollback script
# Usage:
#   ./scripts/rollback.sh              # Instant rollback to previous Docker image (botein:rollback)
#   ./scripts/rollback.sh <commit_sha> # Rebuild & deploy a specific historical commit SHA

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TARGET_SHA="${1:-}"
BOTEIN_PORT="$(grep -E '^BOTEIN_PORT=' .env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '[:space:]\"'\''' || true)"
BOTEIN_PORT="${BOTEIN_PORT:-3187}"
HEALTH_URL="http://127.0.0.1:${BOTEIN_PORT}/api/v2/health"

log() {
  echo "[rollback $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"
}

if [ -n "$TARGET_SHA" ]; then
  log "Rolling back via commit SHA: ${TARGET_SHA}"
  exec ./scripts/deploy-remote.sh "$ROOT_DIR" "$(git remote get-url origin)" "$TARGET_SHA" "$(git rev-parse --abbrev-ref HEAD)"
fi

if ! docker image inspect botein:rollback >/dev/null 2>&1; then
  log "ERROR: No local 'botein:rollback' image found. Pass a specific commit SHA instead: ./scripts/rollback.sh <sha>"
  exit 1
fi

log "Restoring botein:rollback -> botein:2.0 and restarting container..."
docker tag botein:rollback botein:2.0
docker compose up -d --no-build --no-deps botein

for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    log "Rollback healthy: $(curl -fsS --max-time 3 "$HEALTH_URL")"
    docker compose ps
    exit 0
  fi
  sleep 2
done

log "ERROR: Health check failed after rollback."
docker compose logs --tail=60 botein || true
exit 1
