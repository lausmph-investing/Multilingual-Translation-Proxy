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
  install | up      Initialize config/env if needed, build/pull and start container (default)
  update            Pull latest git code (if git repo), rebuild/pull and restart container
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
    err "未检测到 docker，请先安装 Docker。"
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    err "无法连接 Docker 守护进程，请确认 Docker 已启动且当前用户有执行权限。"
    exit 1
  fi
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_MODE="v2"
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_MODE="v1"
  else
    err "未检测到 docker compose 或 docker-compose，请先安装 Docker Compose。"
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
  # Preserve caller-supplied env overrides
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
    err "检测到 $SCRIPT_DIR/config.json 是一个目录（通常是未创建文件直接启动 Docker 导致）。"
    err "请先执行: rm -rf '$SCRIPT_DIR/config.json' 后重新运行 ./deploy.sh"
    exit 1
  fi
  if [ -d "$SCRIPT_DIR/translation_corrections.json" ]; then
    err "检测到 $SCRIPT_DIR/translation_corrections.json 是一个目录。"
    err "请先执行: rm -rf '$SCRIPT_DIR/translation_corrections.json' 后重新运行 ./deploy.sh"
    exit 1
  fi

  if [ ! -f "$SCRIPT_DIR/config.json" ]; then
    if [ ! -f "$SCRIPT_DIR/config.example.json" ]; then
      err "缺少 config.example.json，无法初始化 config.json。"
      exit 1
    fi
    cp "$SCRIPT_DIR/config.example.json" "$SCRIPT_DIR/config.json"
    info "已从 config.example.json 初始化 config.json"
  fi

  if [ ! -f "$SCRIPT_DIR/translation_corrections.json" ]; then
    if [ -f "$SCRIPT_DIR/translation_corrections.example.json" ]; then
      cp "$SCRIPT_DIR/translation_corrections.example.json" "$SCRIPT_DIR/translation_corrections.json"
    else
      echo "{}" > "$SCRIPT_DIR/translation_corrections.json"
    fi
    info "已初始化 translation_corrections.json"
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
    title "配置部署参数 (直接回车使用默认值)"
    read -r -p "容器名称 [${CONTAINER_NAME}]: " inp; [ -n "$inp" ] && CONTAINER_NAME="$inp"
    read -r -p "翻译代理端口 [${PROXY_PORT}]: " inp; [ -n "$inp" ] && PROXY_PORT="$inp"
    read -r -p "管理后台端口 [${ADMIN_PORT}]: " inp; [ -n "$inp" ] && ADMIN_PORT="$inp"
    read -r -p "管理后台监听地址 (建议 127.0.0.1，需外网直连填 0.0.0.0) [${ADMIN_BIND}]: " inp; [ -n "$inp" ] && ADMIN_BIND="$inp"
    read -r -p "Node 内存上限 MB (缓存>1GB建议 8192) [${MAX_OLD_SPACE_SIZE}]: " inp; [ -n "$inp" ] && MAX_OLD_SPACE_SIZE="$inp"
    read -r -p "加入已有 Docker 外部网络 (例如 web-common，留空使用默认网络) [${DOCKER_NETWORK}]: " inp; [ -n "$inp" ] && DOCKER_NETWORK="$inp"
  fi

  save_env

  # Initialize admin password if empty in config.json
  local cur_pw
  cur_pw="$(get_config_admin_password)"
  if [ -z "$cur_pw" ]; then
    if [ -n "${ADMIN_PASSWORD:-}" ]; then
      set_config_admin_password "$ADMIN_PASSWORD"
      info "已使用环境变量 ADMIN_PASSWORD 初始化管理后台密码。"
    elif [ "$is_tty" -eq 1 ]; then
      local entered_pw=""
      read -r -p "设置管理后台登录密码 (直接回车自动生成随机强密码): " entered_pw
      if [ -z "$entered_pw" ]; then
        entered_pw="$(generate_password)"
        GENERATED_PASSWORD="$entered_pw"
      fi
      set_config_admin_password "$entered_pw"
      info "已将管理后台密码写入 config.json。"
    else
      GENERATED_PASSWORD="$(generate_password)"
      set_config_admin_password "$GENERATED_PASSWORD"
      info "非交互模式已自动生成管理后台初始密码并写入 config.json。"
    fi
  fi
}

sync_network_override() {
  local net_file="$SCRIPT_DIR/docker-compose.network.yml"
  if [ -n "$DOCKER_NETWORK" ]; then
    if ! docker network inspect "$DOCKER_NETWORK" >/dev/null 2>&1; then
      warn "Docker 外部网络 '${DOCKER_NETWORK}' 不存在，正在自动创建..."
      docker network create "$DOCKER_NETWORK" >/dev/null
      info "已创建 Docker 网络: ${DOCKER_NETWORK}"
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
  info "正在等待容器 ${CONTAINER_NAME} 加载缓存并就绪（最长等待 ${timeout}s）..."

  while [ "$elapsed" -lt "$timeout" ]; do
    local state
    state="$(docker inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || echo "missing")"
    if [ "$state" = "exited" ] || [ "$state" = "dead" ] || [ "$state" = "missing" ]; then
      err "容器 ${CONTAINER_NAME} 启动失败（当前状态: ${state}），最近日志如下："
      docker logs --tail 40 "$CONTAINER_NAME" 2>&1 || true
      exit 1
    fi

    if docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_proxy_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      info "容器 ${CONTAINER_NAME} 健康检查通过（耗时 ${elapsed}s）！"
      return 0
    fi

    sleep 2
    elapsed=$((elapsed + 2))
    if [ $((elapsed % 10)) -eq 0 ]; then
      info "仍在加载缓存/启动中... (${elapsed}s/${timeout}s)"
    fi
  done

  warn "等待超过 ${timeout}s 仍未收到健康响应（大缓存可能仍在加载），最近日志："
  docker logs --tail 25 "$CONTAINER_NAME" 2>&1 || true
  return 1
}

print_summary() {
  title "部署完成"
  echo -e "  容器名称 : ${BOLD}${CONTAINER_NAME}${RESET}"
  echo -e "  翻译代理 : ${CYAN}http://${PROXY_BIND}:${PROXY_PORT}${RESET}  (健康检查: /_proxy_health)"
  echo -e "  管理后台 : ${CYAN}http://${ADMIN_BIND}:${ADMIN_PORT}${RESET}"
  if [ -n "$DOCKER_NETWORK" ]; then
    echo -e "  附加网络 : ${DOCKER_NETWORK}"
  fi
  if [ -n "$GENERATED_PASSWORD" ]; then
    echo -e "  ${YELLOW}${BOLD}初始后台密码 : ${GENERATED_PASSWORD}${RESET}  (已保存至 config.json，请妥善记录)"
  fi
  echo ""
  echo -e "  常用命令 : ./deploy.sh status | logs | update | restart | stop"
}

cmd_up() {
  ensure_files
  prompt_setup_if_needed
  sync_network_override

  title "启动容器 ${CONTAINER_NAME}"
  if [ "$USE_BUILD" -eq 1 ]; then
    info "正在从本地 Dockerfile 构建并启动容器 ${CONTAINER_NAME} ..."
    run_compose up -d --build --remove-orphans
  else
    info "正在从 GHCR 拉取预构建镜像 ${IMAGE_NAME} ..."
    if run_compose pull; then
      run_compose up -d --no-build --remove-orphans
    else
      warn "拉取远程镜像失败，自动回退为本地 Dockerfile 构建..."
      run_compose up -d --build --remove-orphans
    fi
  fi

  wait_for_health
  print_summary
}

cmd_update() {
  title "更新 Multilingual Translation Proxy"
  if [ -d "$SCRIPT_DIR/.git" ]; then
    if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
      warn "检测到本地已跟踪文件有未提交修改，跳过 git pull（将使用当前本地代码部署）。"
    else
      info "正在拉取最新代码 (git pull --ff-only)..."
      git pull --ff-only
    fi
  fi
  cmd_up
}

cmd_restart() {
  sync_network_override
  info "正在重启容器 ${CONTAINER_NAME} ..."
  run_compose restart
  wait_for_health
}

cmd_stop() {
  info "正在停止并移除容器 ${CONTAINER_NAME} ..."
  run_compose down
  info "已停止。"
}

cmd_status() {
  title "容器运行状态"
  docker ps -a --filter "name=^/${CONTAINER_NAME}$" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo ""
  if docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -q true; then
    docker stats --no-stream "$CONTAINER_NAME"
    echo ""
    info "健康检查响应 (/_proxy_health):"
    docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_proxy_health').then(r=>r.text()).then(t=>console.log(t))" 2>/dev/null || warn "健康检查请求失败"
  fi
}

cmd_logs() {
  local tail_lines="${1:-100}"
  docker logs -f --tail "$tail_lines" "$CONTAINER_NAME"
}

cmd_clean_cache() {
  ensure_files
  info "正在运行缓存清理脚本..."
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
      err "未知参数: $1"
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
