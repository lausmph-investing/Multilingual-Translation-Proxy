#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# -----------------------------------------------------------
# Colors & Logging
# -----------------------------------------------------------
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

info()  { echo -e "${GREEN}[INFO]${RESET} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${RESET} $*"; }
err()   { echo -e "${RED}[ERROR]${RESET} $*" >&2; }
title() { echo -e "\n${CYAN}${BOLD}=== $* ===${RESET}"; }

# -----------------------------------------------------------
# Defaults & Flags
# -----------------------------------------------------------
DEFAULT_CONTAINER_NAME="Multilingual-Translation-Proxy"
DEFAULT_IMAGE_NAME="ghcr.io/lausmph-investing/multilingual-translation-proxy:latest"
DEFAULT_PROXY_PORT="8080"
DEFAULT_ADMIN_PORT="4000"
DEFAULT_PROXY_BIND="0.0.0.0"
DEFAULT_ADMIN_BIND="127.0.0.1"
DEFAULT_MAX_OLD_SPACE="4096"
DEFAULT_HEALTH_TIMEOUT="120"

NON_INTERACTIVE=0
RECONFIGURE=0
USE_PULL=1
USE_BUILD=0
GENERATED_PASSWORD=""

# -----------------------------------------------------------
# Helpers
# -----------------------------------------------------------
usage() {
  cat <<'EOF'
Multilingual Translation Proxy - Unified Deployment Script

Usage:
  ./deploy.sh [command] [options]

Commands:
  install | up      Initialize config/env if needed, pull/build and start container (default)
  update            Pull latest git code (if git repo), pull/rebuild image and restart
  reconfigure       Re-run interactive .env setup (ports, bind address, memory, network) and redeploy
  restart           Restart container and wait for health check
  stop | down       Stop and remove container
  status            Show container state, resource usage, and /_proxy_health output
  logs [N]          Follow container logs (default last 100 lines)
  clean-cache       Run clean_cache.js against ./cache
  help              Show this help message

Options:
  -y, --yes         Non-interactive mode (accept defaults / env vars)
  --pull            Pull prebuilt image from GHCR (default, falls back to local build on error)
  --build           Force local Docker image build from Dockerfile

Environment overrides (useful with --yes):
  CONTAINER_NAME, PROXY_PORT, ADMIN_PORT, PROXY_BIND, ADMIN_BIND,
  MAX_OLD_SPACE_SIZE, DOCKER_NETWORK, ADMIN_PASSWORD, IMAGE_NAME, HEALTH_TIMEOUT
EOF
}

COMPOSE_MODE=""
detect_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    err "docker command not found. Please install Docker first."
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    err "Cannot connect to Docker daemon. Ensure Docker is running and your user has permission."
    exit 1
  fi
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_MODE="v2"
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_MODE="v1"
  else
    err "Neither 'docker compose' nor 'docker-compose' found. Please install Docker Compose."
    exit 1
  fi
}

run_compose() {
  local files=("-f" "$SCRIPT_DIR/docker-compose.yml")
  if [ -f "$SCRIPT_DIR/docker-compose.network.yml" ]; then
    files+=("-f" "$SCRIPT_DIR/docker-compose.network.yml")
  fi
  if [ "$COMPOSE_MODE" = "v2" ]; then
    docker compose "${files[@]}" "$@"
  else
    docker-compose "${files[@]}" "$@"
  fi
}

load_env() {
  local caller_container="${CONTAINER_NAME:-}"
  local caller_image="${IMAGE_NAME:-}"
  local caller_proxy_port="${PROXY_PORT:-}"
  local caller_admin_port="${ADMIN_PORT:-}"
  local caller_proxy_bind="${PROXY_BIND:-}"
  local caller_admin_bind="${ADMIN_BIND:-}"
  local caller_mem="${MAX_OLD_SPACE_SIZE:-}"
  local caller_net="${DOCKER_NETWORK:-}"
  local caller_timeout="${HEALTH_TIMEOUT:-}"

  if [ -f "$SCRIPT_DIR/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    source "$SCRIPT_DIR/.env"
    set +a
  fi

  CONTAINER_NAME="${caller_container:-${CONTAINER_NAME:-$DEFAULT_CONTAINER_NAME}}"
  IMAGE_NAME="${caller_image:-${IMAGE_NAME:-$DEFAULT_IMAGE_NAME}}"
  PROXY_PORT="${caller_proxy_port:-${PROXY_PORT:-$DEFAULT_PROXY_PORT}}"
  ADMIN_PORT="${caller_admin_port:-${ADMIN_PORT:-$DEFAULT_ADMIN_PORT}}"
  PROXY_BIND="${caller_proxy_bind:-${PROXY_BIND:-$DEFAULT_PROXY_BIND}}"
  ADMIN_BIND="${caller_admin_bind:-${ADMIN_BIND:-$DEFAULT_ADMIN_BIND}}"
  MAX_OLD_SPACE_SIZE="${caller_mem:-${MAX_OLD_SPACE_SIZE:-$DEFAULT_MAX_OLD_SPACE}}"
  DOCKER_NETWORK="${caller_net:-${DOCKER_NETWORK:-}}"
  HEALTH_TIMEOUT="${caller_timeout:-${HEALTH_TIMEOUT:-$DEFAULT_HEALTH_TIMEOUT}}"

  export CONTAINER_NAME IMAGE_NAME PROXY_PORT ADMIN_PORT PROXY_BIND ADMIN_BIND MAX_OLD_SPACE_SIZE DOCKER_NETWORK HEALTH_TIMEOUT
}

save_env() {
  cat > "$SCRIPT_DIR/.env" <<EOF
CONTAINER_NAME=${CONTAINER_NAME}
IMAGE_NAME=${IMAGE_NAME}
PROXY_PORT=${PROXY_PORT}
ADMIN_PORT=${ADMIN_PORT}
PROXY_BIND=${PROXY_BIND}
ADMIN_BIND=${ADMIN_BIND}
MAX_OLD_SPACE_SIZE=${MAX_OLD_SPACE_SIZE}
DOCKER_NETWORK=${DOCKER_NETWORK}
HEALTH_TIMEOUT=${HEALTH_TIMEOUT}
EOF
  chmod 600 "$SCRIPT_DIR/.env"
}

generate_password() {
  local pw=""
  if command -v openssl >/dev/null 2>&1; then
    pw="$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 16 || true)"
  fi
  if [ "${#pw}" -lt 12 ]; then
    pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 16 || true)"
  fi
  echo "$pw"
}

get_config_admin_password() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import json; d=json.load(open('$SCRIPT_DIR/config.json', encoding='utf-8')); print((d.get('admin') or {}).get('password') or '')" 2>/dev/null || echo ""
  else
    docker run --rm -v "$SCRIPT_DIR/config.json:/tmp/config.json:ro" node:20-alpine \
      node -e "const d=require('/tmp/config.json'); console.log((d.admin && d.admin.password) || '');" 2>/dev/null || echo ""
  fi
}

set_config_admin_password() {
  local new_pass="$1"
  if command -v python3 >/dev/null 2>&1; then
    MTP_NEW_PASS="$new_pass" python3 - "$SCRIPT_DIR/config.json" <<'PY'
import json, os, sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    d = json.load(f)
d.setdefault('admin', {})
d['admin']['enabled'] = True
d['admin']['password'] = os.environ['MTP_NEW_PASS']
with open(p, 'w', encoding='utf-8') as f:
    json.dump(d, f, ensure_ascii=False, indent=2)
    f.write('\n')
PY
  else
    docker run --rm -e "MTP_NEW_PASS=$new_pass" -v "$SCRIPT_DIR/config.json:/tmp/config.json" node:20-alpine \
      node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync('/tmp/config.json','utf8')); d.admin=d.admin||{}; d.admin.enabled=true; d.admin.password=process.env.MTP_NEW_PASS; fs.writeFileSync('/tmp/config.json', JSON.stringify(d,null,2)+'\n');"
  fi
}

ensure_files() {
  mkdir -p "$SCRIPT_DIR/cache" "$SCRIPT_DIR/logs"

  if [ -d "$SCRIPT_DIR/config.json" ]; then
    err "$SCRIPT_DIR/config.json is a directory (often created when Docker runs before config.json exists)."
    err "Fix: rm -rf '$SCRIPT_DIR/config.json' and re-run ./deploy.sh"
    exit 1
  fi
  if [ -d "$SCRIPT_DIR/translation_corrections.json" ]; then
    err "$SCRIPT_DIR/translation_corrections.json is a directory."
    err "Fix: rm -rf '$SCRIPT_DIR/translation_corrections.json' and re-run ./deploy.sh"
    exit 1
  fi

  if [ ! -f "$SCRIPT_DIR/config.json" ]; then
    if [ ! -f "$SCRIPT_DIR/config.example.json" ]; then
      err "Missing config.example.json; cannot initialize config.json."
      exit 1
    fi
    cp "$SCRIPT_DIR/config.example.json" "$SCRIPT_DIR/config.json"
    info "Initialized config.json from config.example.json"
  fi

  if [ ! -f "$SCRIPT_DIR/translation_corrections.json" ]; then
    if [ -f "$SCRIPT_DIR/translation_corrections.example.json" ]; then
      cp "$SCRIPT_DIR/translation_corrections.example.json" "$SCRIPT_DIR/translation_corrections.json"
    else
      echo "{}" > "$SCRIPT_DIR/translation_corrections.json"
    fi
    info "Initialized translation_corrections.json"
  fi
}

prompt_setup_if_needed() {
  local is_tty=0
  if [ -t 0 ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
    is_tty=1
  fi

  local need_env_prompt=0
  if [ ! -f "$SCRIPT_DIR/.env" ] || [ "$RECONFIGURE" -eq 1 ]; then
    need_env_prompt=1
  fi

  if [ "$need_env_prompt" -eq 1 ] && [ "$is_tty" -eq 1 ]; then
    title "Deployment Configuration (press Enter to accept default)"
    read -r -p "Container name [${CONTAINER_NAME}]: " inp; [ -n "$inp" ] && CONTAINER_NAME="$inp"
    read -r -p "Proxy port [${PROXY_PORT}]: " inp; [ -n "$inp" ] && PROXY_PORT="$inp"
    read -r -p "Admin panel port [${ADMIN_PORT}]: " inp; [ -n "$inp" ] && ADMIN_PORT="$inp"
    read -r -p "Admin bind address (127.0.0.1 recommended, 0.0.0.0 for LAN/public) [${ADMIN_BIND}]: " inp; [ -n "$inp" ] && ADMIN_BIND="$inp"
    read -r -p "Node max-old-space-size MB (use 8192 for >1GB cache) [${MAX_OLD_SPACE_SIZE}]: " inp; [ -n "$inp" ] && MAX_OLD_SPACE_SIZE="$inp"
    read -r -p "External Docker network to attach (e.g. web-common, blank for default) [${DOCKER_NETWORK}]: " inp; [ -n "$inp" ] && DOCKER_NETWORK="$inp"
  fi

  save_env

  local cur_pw
  cur_pw="$(get_config_admin_password)"
  if [ -z "$cur_pw" ]; then
    if [ -n "${ADMIN_PASSWORD:-}" ]; then
      set_config_admin_password "$ADMIN_PASSWORD"
      info "Initialized admin password from ADMIN_PASSWORD environment variable."
    elif [ "$is_tty" -eq 1 ]; then
      local entered_pw=""
      read -r -p "Admin panel password (press Enter to auto-generate a strong password): " entered_pw
      if [ -z "$entered_pw" ]; then
        entered_pw="$(generate_password)"
        GENERATED_PASSWORD="$entered_pw"
      fi
      set_config_admin_password "$entered_pw"
      info "Saved admin password to config.json."
    else
      GENERATED_PASSWORD="$(generate_password)"
      set_config_admin_password "$GENERATED_PASSWORD"
      info "Generated random admin password and saved to config.json."
    fi
  fi
}

sync_network_override() {
  local net_file="$SCRIPT_DIR/docker-compose.network.yml"
  if [ -n "$DOCKER_NETWORK" ]; then
    if ! docker network inspect "$DOCKER_NETWORK" >/dev/null 2>&1; then
      warn "Docker network '${DOCKER_NETWORK}' does not exist; creating it..."
      docker network create "$DOCKER_NETWORK" >/dev/null
      info "Created Docker network: ${DOCKER_NETWORK}"
    fi
    cat > "$net_file" <<EOF
services:
  translation-proxy:
    networks:
      - default
      - ${DOCKER_NETWORK}

networks:
  ${DOCKER_NETWORK}:
    external: true
EOF
  else
    rm -f "$net_file"
  fi
}

wait_for_health() {
  local timeout="${HEALTH_TIMEOUT:-120}"
  local elapsed=0
  info "Waiting for container ${CONTAINER_NAME} to load cache and become ready (timeout: ${timeout}s)..."

  while [ "$elapsed" -lt "$timeout" ]; do
    local state
    state="$(docker inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || echo "missing")"
    if [ "$state" = "exited" ] || [ "$state" = "dead" ] || [ "$state" = "missing" ]; then
      err "Container ${CONTAINER_NAME} failed to start (state: ${state}). Recent logs:"
      docker logs --tail 40 "$CONTAINER_NAME" 2>&1 || true
      exit 1
    fi

    if docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_proxy_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      info "Container ${CONTAINER_NAME} is healthy (${elapsed}s)!"
      return 0
    fi

    sleep 2
    elapsed=$((elapsed + 2))
    if [ $((elapsed % 10)) -eq 0 ]; then
      info "Still loading cache / starting... (${elapsed}s/${timeout}s)"
    fi
  done

  warn "Timed out after ${timeout}s waiting for health check (large cache may still be loading). Recent logs:"
  docker logs --tail 25 "$CONTAINER_NAME" 2>&1 || true
  return 1
}

print_summary() {
  title "Deployment Ready"
  echo -e "  Container   : ${BOLD}${CONTAINER_NAME}${RESET}"
  echo -e "  Proxy URL   : ${CYAN}http://${PROXY_BIND}:${PROXY_PORT}${RESET}  (health: /_proxy_health)"
  echo -e "  Admin Panel : ${CYAN}http://${ADMIN_BIND}:${ADMIN_PORT}${RESET}"
  if [ -n "$DOCKER_NETWORK" ]; then
    echo -e "  Network     : ${DOCKER_NETWORK}"
  fi
  if [ -n "$GENERATED_PASSWORD" ]; then
    echo -e "  ${YELLOW}${BOLD}Initial Admin Password : ${GENERATED_PASSWORD}${RESET}  (saved in config.json)"
  fi
  echo ""
  echo -e "  Commands    : ./deploy.sh status | logs | update | restart | stop"
}

cmd_up() {
  ensure_files
  prompt_setup_if_needed
  sync_network_override

  title "Starting ${CONTAINER_NAME}"
  if [ "$USE_BUILD" -eq 1 ]; then
    info "Building locally from Dockerfile and starting ${CONTAINER_NAME}..."
    run_compose up -d --build --remove-orphans
  else
    info "Pulling prebuilt image ${IMAGE_NAME}..."
    if run_compose pull; then
      run_compose up -d --no-build --remove-orphans
    else
      warn "Failed to pull remote image; falling back to local Dockerfile build..."
      run_compose up -d --build --remove-orphans
    fi
  fi

  wait_for_health
  print_summary
}

cmd_update() {
  title "Updating Multilingual Translation Proxy"
  if [ -d "$SCRIPT_DIR/.git" ]; then
    if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
      warn "Local tracked files have uncommitted changes; skipping git pull."
    else
      info "Pulling latest repository changes (git pull --ff-only)..."
      git pull --ff-only
    fi
  fi
  cmd_up
}

cmd_restart() {
  sync_network_override
  info "Restarting ${CONTAINER_NAME}..."
  run_compose restart
  wait_for_health
}

cmd_stop() {
  info "Stopping and removing ${CONTAINER_NAME}..."
  run_compose down
  info "Stopped."
}

cmd_status() {
  title "Container Status"
  docker ps -a --filter "name=^/${CONTAINER_NAME}$" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo ""
  if docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -q true; then
    docker stats --no-stream "$CONTAINER_NAME"
    echo ""
    info "Health endpoint (/_proxy_health):"
    docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_proxy_health').then(r=>r.text()).then(t=>console.log(t))" 2>/dev/null || warn "Health check failed"
  fi
}

cmd_logs() {
  local tail_lines="${1:-100}"
  docker logs -f --tail "$tail_lines" "$CONTAINER_NAME"
}

cmd_clean_cache() {
  ensure_files
  info "Running clean_cache.js..."
  if docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -q true; then
    docker exec "$CONTAINER_NAME" node clean_cache.js
  else
    run_compose run --rm --no-deps translation-proxy node clean_cache.js
  fi
}

# -----------------------------------------------------------
# CLI Argument Parsing
# -----------------------------------------------------------
COMMAND="install"
EXTRA_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    install|up|update|reconfigure|restart|stop|down|status|logs|clean-cache|help)
      COMMAND="$1"
      shift
      if [ "$COMMAND" = "logs" ] && [ $# -gt 0 ] && [[ "$1" =~ ^[0-9]+$ ]]; then
        EXTRA_ARG="$1"
        shift
      fi
      ;;
    -y|--yes)
      NON_INTERACTIVE=1
      shift
      ;;
    --pull)
      USE_PULL=1
      USE_BUILD=0
      shift
      ;;
    --build)
      USE_BUILD=1
      USE_PULL=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "Unknown argument: $1"
      usage
      exit 1
      ;;
  esac
done

if [ "$COMMAND" = "help" ]; then
  usage
  exit 0
fi

detect_docker
load_env

case "$COMMAND" in
  install|up)
    cmd_up
    ;;
  reconfigure)
    RECONFIGURE=1
    cmd_up
    ;;
  update)
    cmd_update
    ;;
  restart)
    cmd_restart
    ;;
  stop|down)
    cmd_stop
    ;;
  status)
    cmd_status
    ;;
  logs)
    cmd_logs "${EXTRA_ARG:-100}"
    ;;
  clean-cache)
    cmd_clean_cache
    ;;
esac
