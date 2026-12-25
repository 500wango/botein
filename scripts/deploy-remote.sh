#!/usr/bin/env bash
set -euo pipefail

DEPLOY_DIR="${1:-/opt/botein}"
REPO_URL="${2:-https://github.com/500wango/botein.git}"
DEPLOY_SHA="${3:-}"
DEPLOY_BRANCH="${4:-main}"
LOCK_FILE="/tmp/botein-deploy.lock"

log() {
  echo "[deploy $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"
}

git_net() {
  if [ -n "${GIT_AUTH_B64:-}" ]; then
    git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${GIT_AUTH_B64}" "$@"
  else
    git "$@"
  fi
}

# Serialize concurrent deploys on the same host
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -w 300 9; then
    log "ERROR: Another deployment is already running (lock: ${LOCK_FILE})."
    exit 1
  fi
fi

log "Starting deployment to ${DEPLOY_DIR} (branch=${DEPLOY_BRANCH}, sha=${DEPLOY_SHA:-HEAD})"

# 1. Ensure base dependencies (git, curl, openssl, ca-certificates)
export DEBIAN_FRONTEND=noninteractive
missing_pkgs=()
for cmd in git curl openssl; do
  command -v "$cmd" >/dev/null 2>&1 || missing_pkgs+=("$cmd")
done
if [ "${#missing_pkgs[@]}" -gt 0 ]; then
  log "Installing base packages: ${missing_pkgs[*]}"
  apt-get update -qq
  apt-get install -y -qq ca-certificates "${missing_pkgs[@]}"
fi

# 2. Ensure Docker Engine & Docker Compose plugin
if ! command -v docker >/dev/null 2>&1; then
  log "Docker not found; installing Docker Engine and Compose plugin..."
  curl -fsSL https://get.docker.com | sh
fi

if ! docker compose version >/dev/null 2>&1; then
  log "Docker Compose plugin not found; installing..."
  apt-get update -qq
  apt-get install -y -qq docker-compose-plugin
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl enable --now docker >/dev/null 2>&1 || true
fi

# 3. Record previous state & sync repository to exact target commit (preserving untracked .env & backups/)
mkdir -p "$(dirname "$DEPLOY_DIR")"
PREV_SHA=""
HAS_ROLLBACK_IMAGE=0

if [ ! -d "${DEPLOY_DIR}/.git" ]; then
  if [ -d "$DEPLOY_DIR" ] && [ -n "$(ls -A "$DEPLOY_DIR" 2>/dev/null || true)" ]; then
    log "ERROR: ${DEPLOY_DIR} exists and is not empty, but is not a git repository."
    exit 1
  fi
  log "Cloning ${REPO_URL} into ${DEPLOY_DIR}..."
  git_net clone --branch "$DEPLOY_BRANCH" "$REPO_URL" "$DEPLOY_DIR"
fi

git config --global --add safe.directory "$DEPLOY_DIR" >/dev/null 2>&1 || true
cd "$DEPLOY_DIR"

PREV_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
if docker image inspect botein:2.0 >/dev/null 2>&1; then
  docker tag botein:2.0 botein:rollback >/dev/null 2>&1 || true
  HAS_ROLLBACK_IMAGE=1
  log "Tagged current image botein:2.0 -> botein:rollback (prev commit: ${PREV_SHA:0:8})"
fi

git remote set-url origin "$REPO_URL"
git_net fetch --prune origin "$DEPLOY_BRANCH"
if [ -n "$DEPLOY_SHA" ]; then
  # Fetch target SHA explicitly in case of rollback to older commit
  git_net fetch --depth=1 origin "$DEPLOY_SHA" >/dev/null 2>&1 || true
  git checkout -B "$DEPLOY_BRANCH" "$DEPLOY_SHA"
  git reset --hard "$DEPLOY_SHA"
else
  git checkout -B "$DEPLOY_BRANCH" "origin/${DEPLOY_BRANCH}"
  git reset --hard "origin/${DEPLOY_BRANCH}"
fi
unset GIT_AUTH_B64 || true

TARGET_SHORT="$(git rev-parse --short HEAD)"
log "Checked out commit: ${TARGET_SHORT} ($(git log -1 --pretty=%s))"

# 4. Bootstrap production .env once if absent (never overwrite existing production secrets)
if [ ! -f .env ]; then
  log "No .env found; initializing production .env from .env.example..."
  cp .env.example .env
  PG_PASS="$(openssl rand -hex 24)"
  SECRET_KEY="$(openssl rand -hex 32)"

  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${PG_PASS}|" .env
  sed -i "s|^DATABASE_URL=.*|DATABASE_URL=postgres://botein:${PG_PASS}@127.0.0.1:5439/botein|" .env
  sed -i "s|^BOTEIN_SECRET_KEY=.*|BOTEIN_SECRET_KEY=${SECRET_KEY}|" .env
  # Bind 0.0.0.0 on fresh server for direct IP access; change to 127.0.0.1 once behind Nginx/Caddy
  sed -i "s|^BOTEIN_BIND_ADDR=.*|BOTEIN_BIND_ADDR=0.0.0.0|" .env

  chmod 600 .env
  log "Initialized ${DEPLOY_DIR}/.env with generated strong POSTGRES_PASSWORD and BOTEIN_SECRET_KEY."
fi

# 5. Pre-deploy automatic PostgreSQL backup (when DB container is already running)
if docker compose ps --status running --services 2>/dev/null | grep -qx "postgres"; then
  if [ -x ./scripts/backup-db.sh ]; then
    log "Running pre-deploy PostgreSQL snapshot backup..."
    ./scripts/backup-db.sh || log "WARNING: Pre-deploy DB backup failed; continuing deployment."
  fi
fi

BOTEIN_PORT="$(grep -E '^BOTEIN_PORT=' .env | tail -n1 | cut -d= -f2- | tr -d '[:space:]\"'\''' || true)"
BOTEIN_PORT="${BOTEIN_PORT:-3187}"
HEALTH_URL="http://127.0.0.1:${BOTEIN_PORT}/api/v2/health"
WEB_URL="http://127.0.0.1:${BOTEIN_PORT}/"

rollback_release() {
  local reason="$1"
  log "ERROR: ${reason}"
  docker compose logs --tail=80 botein || true
  if [ "$HAS_ROLLBACK_IMAGE" -eq 1 ] && [ -n "$PREV_SHA" ] && [ "$PREV_SHA" != "$(git rev-parse HEAD 2>/dev/null || true)" ]; then
    log "Rolling back to previous healthy release (${PREV_SHA:0:8})..."
    git reset --hard "$PREV_SHA" >/dev/null 2>&1 || true
    docker tag botein:rollback botein:2.0 >/dev/null 2>&1 || true
    docker compose up -d --no-build --no-deps botein || true
    sleep 4
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      log "Rollback succeeded; previous release ${PREV_SHA:0:8} is healthy."
    else
      log "CRITICAL: Rollback health check also failed! Manual inspection required."
    fi
  fi
  exit 1
}

# 6. Ensure infra containers are running, then build & swap application container
log "Ensuring postgres and searxng services are running..."
docker compose up -d postgres searxng

log "Building botein application image (BuildKit)..."
if ! DOCKER_BUILDKIT=1 docker compose build botein; then
  rollback_release "Docker image build failed for commit ${TARGET_SHORT}."
fi

log "Starting updated botein container..."
if ! docker compose up -d --no-deps --remove-orphans botein; then
  rollback_release "Failed to start updated botein container."
fi

# 7. Wait for application health endpoint & static frontend verification
log "Waiting for health check at ${HEALTH_URL}..."
healthy=0
for _ in $(seq 1 45); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 2
done

if [ "$healthy" -ne 1 ]; then
  rollback_release "Health check failed after 90s for commit ${TARGET_SHORT}."
fi

if ! curl -fsS --max-time 5 "$WEB_URL" | grep -qi "<!doctype html"; then
  rollback_release "Frontend static check failed at ${WEB_URL}."
fi

log "Health check passed: $(curl -fsS --max-time 3 "$HEALTH_URL")"
docker compose ps

# Warn if UFW is active and may block direct access
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if ! ufw status 2>/dev/null | grep -q "${BOTEIN_PORT}"; then
    log "NOTE: UFW firewall is active and port ${BOTEIN_PORT} is not listed. Run 'ufw allow ${BOTEIN_PORT}/tcp' if direct access is needed."
  fi
fi

# Clean dangling images & trim BuildKit cache to keep disk usage tidy
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --keep-storage=2GB >/dev/null 2>&1 || true
deployed_sha="$(git rev-parse HEAD)"
log "Deployment of ${TARGET_SHORT} completed successfully."
printf 'BOTEIN_DEPLOY_OK %s\n' "$deployed_sha"
