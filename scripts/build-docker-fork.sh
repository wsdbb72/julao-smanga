#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_TAG="${1:-smanga-nodejs:julao-smanga}"

cd "$ROOT"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[julao-smanga] 缺少依赖：$1。$2" >&2
    exit 1
  fi
}

# dist/docker 在 .gitignore 中；新 clone 若不存在需先构建前端。
if [[ ! -f "$ROOT/dist/docker/index.html" ]]; then
  echo "[julao-smanga] dist/docker 不存在，先构建前端（npm ci && npm run build-docker）..."
  require_cmd node "请安装 Node.js 22 或更高版本。"
  require_cmd npm "请安装 npm；或先在其他机器构建好 dist/docker 再复制过来。"
  echo "[julao-smanga] 提示：npm ci 需要访问 npm registry；网络受限时可设置 SMANGA_NPM_REGISTRY（例如 https://registry.npmmirror.com）和 npm_config_fetch_timeout=600000。"
  NPM_ARGS=(ci --no-audit --no-fund)
  if [[ -n "${SMANGA_NPM_REGISTRY:-}" ]]; then
    NPM_ARGS+=(--registry "$SMANGA_NPM_REGISTRY")
  fi
  npm "${NPM_ARGS[@]}"
  npm run build-docker
else
  echo "[julao-smanga] 使用已有的 dist/docker（无需 npm）。"
fi

require_cmd docker "请在装有 Docker 的服务器上执行；或先运行 node_modules/.bin/vite build --mode docker 生成前端。"

if ! compgen -G "$ROOT/patches/*.patch" >/dev/null; then
  echo "[julao-smanga] 警告：patches/ 中没有 .patch；Dockerfile 默认 APPLY_PATCH=true 会拒绝构建。若明确要构建上游未修复版本，请加 --build-arg SMANGA_ADONIS_APPLY_PATCH=false。" >&2
fi

DOCKER_ARGS=()
if [[ -n "${SMANGA_ADONIS_REPO:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_REPO=$SMANGA_ADONIS_REPO")
fi
if [[ -n "${SMANGA_ADONIS_COMMIT:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_COMMIT=$SMANGA_ADONIS_COMMIT")
fi
if [[ -n "${SMANGA_ADONIS_APPLY_PATCH:-}" ]]; then
  DOCKER_ARGS+=(--build-arg "SMANGA_ADONIS_APPLY_PATCH=$SMANGA_ADONIS_APPLY_PATCH")
fi

docker build "${DOCKER_ARGS[@]}" --tag "$IMAGE_TAG" "$ROOT"
echo "[julao-smanga] 构建完成：$IMAGE_TAG"
