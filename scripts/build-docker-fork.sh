#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_TAG="${1:-smanga-nodejs:julao-smanga}"

cd "$ROOT"

# dist/docker 在 .gitignore 中；新 clone 若不存在需先构建前端。
if [[ ! -f "$ROOT/dist/docker/index.html" ]]; then
  echo "[julao-smanga] dist/docker 不存在，先构建前端（npm run build-docker）..."
  npm ci
  npm run build-docker
fi

if ! compgen -G "$ROOT/patches/*.patch" >/dev/null; then
  echo "[julao-smanga] 提示：patches/ 下没有 .patch，将按上游未打补丁后端构建。"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[julao-smanga] 未找到 docker 命令，请在装有 Docker 的服务器上执行。" >&2
  exit 1
fi

docker build --tag "$IMAGE_TAG" "$ROOT"
echo "[julao-smanga] 构建完成：$IMAGE_TAG"
