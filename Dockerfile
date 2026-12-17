FROM node:22-alpine3.22 AS base

RUN apk add --no-cache openssl

FROM base AS prepare

RUN apk add --no-cache git python3 patch

# smanga-adonis 是独立的后端仓库（上游 package.json 为 UNLICENSED）。
# 本仓库仅公开 GPLv2 主仓代码，不重新分发后端源码；镜像构建时从上游拉取固定 commit。
# 如果拥有合法授权并准备了自己的后端补丁，可放入 patches/*.patch 自动应用。
ARG SMANGA_ADONIS_REPO=https://github.com/lkw199711/smanga-adonis.git
ARG SMANGA_ADONIS_COMMIT=a51be3ee83751caaaf964c9a5f07e1fcb3ad994b
ARG SMANGA_ADONIS_APPLY_PATCH=true
COPY ./patches /tmp/smanga-patches
RUN git clone "$SMANGA_ADONIS_REPO" /smanga-adonis \
    && git -C /smanga-adonis checkout --detach "$SMANGA_ADONIS_COMMIT" \
    && if [ "$SMANGA_ADONIS_APPLY_PATCH" = "true" ]; then \
         patch_count=0; \
         for patch_file in /tmp/smanga-patches/*.patch; do \
           [ -f "$patch_file" ] || continue; \
           patch_count=$((patch_count + 1)); \
           echo "Applying backend patch: ${patch_file##*/}"; \
           git -C /smanga-adonis apply --check "$patch_file" \
             || { echo "ERROR: backend patch check failed: $patch_file" >&2; exit 1; }; \
           git -C /smanga-adonis apply "$patch_file" \
             || { echo "ERROR: backend patch apply failed: $patch_file" >&2; exit 1; }; \
         done; \
         if [ "$patch_count" -eq 0 ]; then \
           echo "ERROR: SMANGA_ADONIS_APPLY_PATCH=true but no patches found" >&2; \
           exit 1; \
         fi; \
       fi \
    && rm -rf /smanga-adonis/.git /tmp/smanga-patches

FROM prepare AS builder

WORKDIR /smanga-adonis
RUN npm install
RUN npm run build

FROM base

LABEL org.opencontainers.image.title="julao-smanga" \
      org.opencontainers.image.description="sManga Docker deployment fork with pinned backend security patches" \
      org.opencontainers.image.source="https://github.com/wsdbb72/julao-smanga" \
      org.opencontainers.image.version="fork-20261215" \
      org.opencontainers.image.licenses="GPL-2.0-only AND LicenseRef-smanga-adonis-UNLICENSED" \
      com.wsdbb72.smanga.backend.commit="a51be3ee83751caaaf964c9a5f07e1fcb3ad994b"

ENV S6_SERVICES_GRACETIME=30000 \
    S6_KILL_GRACETIME=60000 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_SYNC_DISKS=1 \
    LANG=C.UTF-8 \
    PS1="\[\e[32m\][\[\e[m\]\[\e[36m\]\u \[\e[m\]\[\e[37m\]@ \[\e[m\]\[\e[34m\]\h\[\e[m\]\[\e[32m\]]\[\e[m\] \[\e[37;35m\]in\[\e[m\] \[\e[33m\]\w\[\e[m\] \[\e[32m\][\[\e[m\]\[\e[37m\]\d\[\e[m\] \[\e[m\]\[\e[37m\]\t\[\e[m\]\[\e[32m\]]\[\e[m\] \n\[\e[1;31m\]$ \[\e[0m\]" \
    TZ='Asia/Shanghai' \
    PUID=1000 \
    PGID=1000

COPY --from=builder /smanga-adonis/build /app/adonis
COPY --from=builder /smanga-adonis/prisma /app/adonis/prisma
COPY --from=builder /smanga-adonis/data-example/config/smanga.json /app/adonis/smanga.json
COPY --from=builder /smanga-adonis/data-example/file /app/adonis/file
COPY ./dist/docker /app/smanga-website
COPY --chmod=755 ./scripts/backfill-chapter-metadata.mjs /app/adonis/backfill-chapter-metadata.mjs
COPY --chmod=755 ./scripts/backfill-manga-number.mjs /app/adonis/backfill-manga-number.mjs
COPY --chmod=755 ./scripts/backfill-manga-metadata.mjs /app/adonis/backfill-manga-metadata.mjs
COPY --chmod=755 ./scripts/audit-data-quality.mjs /app/adonis/audit-data-quality.mjs

RUN apk add --no-cache \
        bash \
        shadow \
        tzdata \
        jq \
        s6-overlay \
        poppler-utils \
        7zip

ARG SMANGA_DB_CLIENT=mysql
RUN cd /app/adonis && \
    npm ci --omit=dev && \
    case "$SMANGA_DB_CLIENT" in \
      mysql) PRISMA_SCHEMA=./prisma/mysql/schema.prisma ;; \
      pgsql|postgres|postgresql) PRISMA_SCHEMA=./prisma/pgsql/schema.prisma ;; \
      sqlite) PRISMA_SCHEMA=./prisma/sqlite/schema.prisma ;; \
      *) echo "ERROR: unsupported SMANGA_DB_CLIENT=$SMANGA_DB_CLIENT" >&2; exit 1 ;; \
    esac && \
    echo "Generating Prisma Client for $SMANGA_DB_CLIENT ($PRISMA_SCHEMA)" && \
    ./node_modules/.bin/prisma generate --schema="$PRISMA_SCHEMA" && \
    mkdir cache

RUN addgroup -S smanga -g 918 && \
    adduser -S smanga -G smanga -h /app -u 918 -s /bin/bash

COPY --chmod=755 ./docker /

ENTRYPOINT [ "/init" ]

# Issue #20/#21: 容器健康探测（仅验证 HTTP 进程存活；OPDS/DB 延迟由 scripts/smanga-health-check.mjs 探测）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${WEB_PORT:-9797}/api/deploy/status" || exit 1

VOLUME [ "/data" ]

EXPOSE ${WEB_PORT:-9797}
