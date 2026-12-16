#!/usr/bin/env bash
# 升级 julao-smanga Docker Compose 服务，并规避 Recreate 时偶发 Dead 容器（Issue #20）。
#
# 行为：
#   1. 检查目标 service 的容器，若状态为 dead / removing，先 docker rm -f；
#   2. docker compose pull（可用 --skip-pull 跳过）；
#   3. docker compose up -d --no-recreate? 不使用，保持正常重建；
#   4. 若 up 失败或容器进入 dead，再清理一次 Dead 容器并重试一次；
#   5. 等待容器 running / healthy（若镜像带 HEALTHCHECK），可选验证宿主机 URL。
#
# 用法：
#   ./scripts/upgrade-docker-fork.sh --compose-file=docker-compose.yml --service=smanga-nodejs
#   ./scripts/upgrade-docker-fork.sh -f /opt/smanga/docker-compose.yml -s speedtest --image=wsdbb72/julao-smanga:latest
set -euo pipefail

COMPOSE_FILE="${SMANGA_COMPOSE_FILE:-}"
SERVICE="${SMANGA_SERVICE:-smanga-nodejs}"
IMAGE="${SMANGA_IMAGE:-}"
PULL=1
WAIT_SECONDS="${SMANGA_WAIT_SECONDS:-180}"
HEALTH_URL="${SMANGA_HEALTH_URL:-}"

usage() {
  cat <<'USAGE'
用法: upgrade-docker-fork.sh [options]

  -f, --compose-file PATH   Compose 文件路径（默认自动找 docker-compose.yml / compose.yaml）
  -s, --service NAME        Compose service 名称，默认 smanga-nodejs（例如 speedtest）
  -i, --image IMAGE         可选：临时覆盖 service 的 image（写入临时 override 文件）
      --skip-pull           跳过 docker compose pull
      --wait-seconds N      等待 running/healthy 的最长秒数，默认 180
      --health-url URL      可选：除容器健康外再探测宿主 URL，例如 http://127.0.0.1:9797/api/deploy/status
  -h, --help                显示帮助
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -f|--compose-file) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; COMPOSE_FILE="$2"; shift 2 ;;
    --compose-file=*) COMPOSE_FILE="${1#*=}"; shift ;;
    -s|--service) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; SERVICE="$2"; shift 2 ;;
    --service=*) SERVICE="${1#*=}"; shift ;;
    -i|--image) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; IMAGE="$2"; shift 2 ;;
    --image=*) IMAGE="${1#*=}"; shift ;;
    --skip-pull) PULL=0; shift ;;
    --wait-seconds) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; WAIT_SECONDS="$2"; shift 2 ;;
    --wait-seconds=*) WAIT_SECONDS="${1#*=}"; shift ;;
    --health-url) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; HEALTH_URL="$2"; shift 2 ;;
    --health-url=*) HEALTH_URL="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! [[ "$SERVICE" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "ERROR: invalid service name: $SERVICE" >&2
  exit 2
fi
if ! [[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]]; then
  echo "ERROR: --wait-seconds must be a non-negative integer" >&2
  exit 2
fi
if [ -n "$IMAGE" ] && ! [[ "$IMAGE" =~ ^[A-Za-z0-9._/:@-]+$ ]]; then
  echo "ERROR: invalid image reference: $IMAGE" >&2
  exit 2
fi

if [ -z "$COMPOSE_FILE" ]; then
  for candidate in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
    if [ -f "$candidate" ]; then
      COMPOSE_FILE="$candidate"
      break
    fi
  done
fi
if [ -z "$COMPOSE_FILE" ] || [ ! -f "$COMPOSE_FILE" ]; then
  echo "ERROR: compose file not found; pass --compose-file=..." >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker command not found" >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: docker compose v2 is required" >&2
  exit 2
fi

OVERRIDE_FILE=""
cleanup() {
  if [ -n "$OVERRIDE_FILE" ] && [ -f "$OVERRIDE_FILE" ]; then
    rm -f "$OVERRIDE_FILE"
  fi
}
trap cleanup EXIT

COMPOSE_ARGS=(-f "$COMPOSE_FILE")
if [ -n "$IMAGE" ]; then
  OVERRIDE_FILE="$(mktemp "${TMPDIR:-/tmp}/smanga-compose-image.XXXXXX.yml")"
  cat > "$OVERRIDE_FILE" <<YAML
services:
  ${SERVICE}:
    image: "${IMAGE}"
YAML
  COMPOSE_ARGS+=(-f "$OVERRIDE_FILE")
fi

compose() {
  docker compose "${COMPOSE_ARGS[@]}" "$@"
}

service_cids() {
  compose ps -a -q "$SERVICE" 2>/dev/null || true
}

remove_dead_containers() {
  local removed=0
  local cid state name
  while IFS= read -r cid; do
    [ -n "$cid" ] || continue
    state="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || echo missing)"
    case "$state" in
      dead|removing)
        name="$(docker inspect -f '{{.Name}}' "$cid" 2>/dev/null | sed 's#^/##' || true)"
        echo "[upgrade] Detected $state container ${name:-$cid} ($cid); removing before recreate"
        if docker rm -f "$cid" >/dev/null; then
          removed=$((removed + 1))
        else
          echo "[upgrade] WARN: failed to remove $cid; continuing" >&2
        fi
        ;;
    esac
  done < <(service_cids)
  return 0
}

container_health() {
  local cid="$1"
  docker inspect -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid"
}

check_health_url() {
  local url="$1"
  local code
  if command -v curl >/dev/null 2>&1; then
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$url" || true)"
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -O /dev/null --timeout=5 "$url"; then code="200"; else code="000"; fi
  else
    echo "[upgrade] WARN: neither curl nor wget found; skipping --health-url check" >&2
    return 0
  fi
  [ "$code" = "200" ]
}

echo "[upgrade] compose=$COMPOSE_FILE service=$SERVICE"
remove_dead_containers

if [ "$PULL" -eq 1 ]; then
  echo "[upgrade] Pulling image for service $SERVICE..."
  if ! compose pull "$SERVICE"; then
    echo "[upgrade] WARN: docker compose pull failed; trying existing local image" >&2
  fi
fi

echo "[upgrade] Recreating service $SERVICE..."
if ! compose up -d "$SERVICE"; then
  echo "[upgrade] compose up failed; cleaning Dead containers and retrying once..." >&2
  remove_dead_containers
  compose up -d "$SERVICE"
fi

# 目标容器可能在 recreate 后进入 dead；检测到则清理并重试一次。
CID="$(compose ps -a -q "$SERVICE" 2>/dev/null | tail -n 1 || true)"
if [ -n "$CID" ]; then
  POST_STATE="$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null || echo missing)"
  if [ "$POST_STATE" = "dead" ]; then
    echo "[upgrade] Service entered dead state after recreate; removing and retrying once..." >&2
    remove_dead_containers
    compose up -d "$SERVICE"
  fi
fi

deadline=$(( $(date +%s) + WAIT_SECONDS ))
last_status=""
while :; do
  CID="$(compose ps -a -q "$SERVICE" 2>/dev/null | tail -n 1 || true)"
  if [ -n "$CID" ]; then
    state_health="$(container_health "$CID" 2>/dev/null || echo 'missing|none')"
    status="${state_health%%|*}"
    health="${state_health##*|}"
    summary="$status/$health"
    if [ "$summary" != "$last_status" ]; then
      echo "[upgrade] container $CID status=$status health=$health"
      last_status="$summary"
    fi
    if [ "$status" = "running" ] && { [ "$health" = "healthy" ] || [ "$health" = "none" ]; }; then
      if [ -z "$HEALTH_URL" ] || check_health_url "$HEALTH_URL"; then
        echo "[upgrade] OK: service=$SERVICE container=$CID status=running health=$health"
        exit 0
      fi
    fi
    if [ "$status" = "dead" ] || [ "$status" = "exited" ]; then
      echo "[upgrade] ERROR: container stopped (status=$status)" >&2
      docker logs --tail=80 "$CID" >&2 || true
      exit 1
    fi
    if [ "$health" = "unhealthy" ]; then
      echo "[upgrade] ERROR: container became unhealthy" >&2
      docker logs --tail=80 "$CID" >&2 || true
      exit 1
    fi
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "[upgrade] ERROR: timed out after ${WAIT_SECONDS}s waiting for $SERVICE" >&2
    compose ps -a "$SERVICE" >&2 || true
    if [ -n "${CID:-}" ]; then
      docker logs --tail=80 "$CID" >&2 || true
    fi
    exit 1
  fi
  sleep 2
done
