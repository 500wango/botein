#!/usr/bin/env bash
set -euo pipefail

DEPLOY_DIR="${1:-/opt/botein}"
REPO_URL="${2:-https://github.com/500wango/botein.git}"
DEPLOY_SHA="${3:-}"
DEPLOY_BRANCH="${4:-main}"

log() {
  echo "[deploy $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"
}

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

# 3. Sync repository to exact target commit (preserving untracked .env and backups/)
mkdir -p "$(dirname "$DEPLOY_DIR")"
if [ ! -d "${DEPLOY_DIR}/.git" ]; then
  if [ -d "$DEPLOY_DIR" ] && [ -n "$(ls -A "$DEPLOY_DIR" 2>/dev/null || true)" ]; then
    log "ERROR: ${DEPLOY_DIR} exists and is not empty, but is not a git repository."
    exit 1
  fi
  log "Cloning ${REPO_URL} into ${DEPLOY_DIR}..."
  git clone --branch "$DEPLOY_BRANCH" "$REPO_URL" "$DEPLOY_DIR"
fi

git config --global --add safe.directory "$DEPLOY_DIR" >/dev/null 2>&1 || true
cd "$DEPLOY_DIR"

git remote set-url origin "$REPO_URL"
git fetch --prune origin "$DEPLOY_BRANCH"
git checkout -B "$DEPLOY_BRANCH" "origin/${DEPLOY_BRANCH}"
if [ -n "$DEPLOY_SHA" ]; then
  git reset --hard "$DEPLOY_SHA"
else
  git reset --hard "origin/${DEPLOY_BRANCH}"
fi
log "Checked out commit: $(git rev-parse --short HEAD) ($(git log -1 --pretty=%s))"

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

# 5. Build and start services via Docker Compose
log "Building and starting containers..."
DOCKER_BUILDKIT=1 docker compose up -d --build --remove-orphans

# 6. Wait for application health endpoint
BOTEIN_PORT="$(grep -E '^BOTEIN_PORT=' .env | tail -n1 | cut -d= -f2- | tr -d '[:space:]\"'\''' || true)"
BOTEIN_PORT="${BOTEIN_PORT:-3187}"
HEALTH_URL="http://127.0.0.1:${BOTEIN_PORT}/api/v2/health"

log "Waiting for health check at ${HEALTH_URL}..."
healthy=0
for i in $(seq 1 45); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 2
done

if [ "$healthy" -ne 1 ]; then
  log "ERROR: Health check failed after 90s."
  docker compose ps || true
  docker compose logs --tail=80 botein || true
  exit 1
fi

log "Health check passed: $(curl -fsS --max-time 3 "$HEALTH_URL")"
docker compose ps

# Warn if UFW is active and may block direct access
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if ! ufw status 2>/dev/null | grep -q "${BOTEIN_PORT}"; then
    log "NOTE: UFW firewall is active and port ${BOTEIN_PORT} is not listed. Run 'ufw allow ${BOTEIN_PORT}/tcp' if direct access is needed."
  fi
fi

# Clean dangling images to keep disk usage tidy
docker image prune -f >/dev/null 2>&1 || true
log "Deployment completed successfully."
