#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_TAG="${1:-smanga-nodejs:julao-smanga}"
SMANGA_DB_CLIENT="${SMANGA_DB_CLIENT:-mysql}"
NODE_IMAGE="${SMANGA_NODE_IMAGE:-node:22-alpine3.22}"

cd "$ROOT"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[julao-smanga] 缺少依赖：$1。$2" >&2
    exit 1
  fi
}

case "$SMANGA_DB_CLIENT" in
  mysql|pgsql|postgres|postgresql|sqlite) ;;
  *)
    echo "[julao-smanga] 不支持的 SMANGA_DB_CLIENT：$SMANGA_DB_CLIENT（可选 mysql / pgsql / sqlite）" >&2
    exit 1
    ;;
esac

require_cmd docker "请先安装 Docker 并确认当前用户可执行 docker build。"

# dist/docker 在 .gitignore 中；新 clone 若不存在需先构建前端。
if [[ ! -f "$ROOT/dist/docker/index.html" ]]; then
  echo "[julao-smanga] dist/docker 不存在，先构建前端（npm ci && npm run build-docker）..."
  echo "[julao-smanga] npm ci 需要访问 npm registry；网络受限时可设置 SMANGA_NPM_REGISTRY（例如 https://registry.npmmirror.com）和 npm_config_fetch_timeout=600000。"

  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    NPM_ARGS=(ci --no-audit --no-fund)
    if [[ -n "${SMANGA_NPM_REGISTRY:-}" ]]; then
      NPM_ARGS+=(--registry "$SMANGA_NPM_REGISTRY")
    fi
    npm "${NPM_ARGS[@]}"
    npm run build-docker
  else
    echo "[julao-smanga] 本机没有 node/npm，改用容器 $NODE_IMAGE 构建前端..."
    DOCKER_ENV=()
    if [[ -n "${SMANGA_NPM_REGISTRY:-}" ]]; then
      DOCKER_ENV+=(-e "npm_config_registry=$SMANGA_NPM_REGISTRY")
    fi
    if [[ -n "${npm_config_fetch_timeout:-}" ]]; then
      DOCKER_ENV+=(-e "npm_config_fetch_timeout=$npm_config_fetch_timeout")
    fi
    docker run --rm ${DOCKER_ENV[@]+"${DOCKER_ENV[@]}"} -v "$ROOT:/app" -w /app "$NODE_IMAGE" \
      sh -c 'npm ci --no-audit --no-fund && npm run build-docker'
  fi
else
  echo "[julao-smanga] 使用已有的 dist/docker（无需 npm）。"
fi

if ! compgen -G "$ROOT/patches/*.patch" >/dev/null; then
  echo "[julao-smanga] 警告：patches/ 中没有 .patch；Dockerfile 默认 APPLY_PATCH=true 会拒绝构建。若明确要构建上游未修复版本，请加 --build-arg SMANGA_ADONIS_APPLY_PATCH=false。" >&2
fi

DOCKER_ARGS=(--build-arg "SMANGA_DB_CLIENT=$SMANGA_DB_CLIENT")
if [[ -n "${SMANGA_ADONIS_REPO:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_REPO=$SMANGA_ADONIS_REPO")
fi
if [[ -n "${SMANGA_ADONIS_COMMIT:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_COMMIT=$SMANGA_ADONIS_COMMIT")
fi
if [[ -n "${SMANGA_ADONIS_APPLY_PATCH:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_APPLY_PATCH=$SMANGA_ADONIS_APPLY_PATCH")
fi

echo "[julao-smanga] Prisma DB client: $SMANGA_DB_CLIENT"
docker build "${DOCKER_ARGS[@]}" --tag "$IMAGE_TAG" "$ROOT"
echo "[julao-smanga] 构建完成：$IMAGE_TAG"
