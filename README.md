# Smanga

[![在线文档](https://github.com/lkw199711/smanga/actions/workflows/docs.yml/badge.svg?branch=electron)](https://lkw199711.github.io/smanga/)

Smanga 是一个自托管的漫画媒体库与阅读器，受 Emby 和 Plex 启发。部署后，可以把服务器、NAS 或已挂载网盘中的漫画整理成媒体库，在电脑、平板或手机的浏览器中阅读。

[在线文档](https://lkw199711.github.io/smanga/) · [Windows 下载与版本发布](https://github.com/lkw199711/smanga/releases) · [Docker Hub](https://hub.docker.com/r/lkw199711/smanga-nodejs) · [问题反馈](https://github.com/lkw199711/smanga/issues)

## 关于本 fork（julao-smanga）

本仓库是 `wsdbb72/julao-smanga`，基于上游 [lkw199711/smanga](https://github.com/lkw199711/smanga) 的 Docker 部署 fork，主仓遵循 GNU GPL v2 许可证。

- `smanga-adonis` 是独立后端仓库，上游 `package.json` 为 `UNLICENSED` 且没有 LICENSE 文件。
- 本仓库的 `Dockerfile` 将后端固定到上游 `872d9a8205b5d68f589fe776ce2bdafcabde7d88`（2026-12-18 上游 main），并自动应用 `patches/0001`–`0033`，修复 P0-1、P0-4、P0-2、P0-3、P1-8、P1-10、OPDS `image`/PDF 章节 MIME、`.cbr` 映射、ZIP/EPUB/RAR/7z/img/image `picNum` 回填、RAR/7z 解压、章节数值/自然排序（Issue #22）、章节号解析、卷号解析、扫描 `chapterNumber` 补写、OPDS ETag/304、数据库 URL 编码，并加入流式 CBZ 下载、列表计数短缓存、OPDS 标签搜索、启动分段计时、PSE 缩图/静态资源缓存、首请求预热与坏链接容错等改进。任意补丁校验或应用失败都会中止构建。
- 默认 `SMANGA_DB_CLIENT=mysql`，构建时生成 MySQL 版 Prisma Client；可用 `SMANGA_DB_CLIENT=sqlite` 或 `pgsql` 覆盖。`init-config` 启动时还会校验配置的数据库 provider，只有与镜像内不一致时才重新生成。
- `init-config` 只在属主确实不同的时候递归 `chown`；`PUID=0/PGID=0` 或属主已经匹配时不会遍历写入 `/app` 和 `/data`，避免 overlayfs/RAID 上卡启动。
- 没有本机 Node/npm 时，`scripts/build-docker-fork.sh` 会自动使用 `node:22-alpine3.22` 容器执行 `npm ci && npm run build-docker`。
- `patches/*.patch` 包含后端衍生修改，当前仅供自用/私有部署使用；向公众分发仓库或镜像前，请先取得 `smanga-adonis` 作者授权。`.gitignore` 已忽略新增的 `patches/*.patch`，避免意外提交更多补丁。
- 如不使用本仓库补丁，可删除 `patches/*.patch` 并设置 `SMANGA_ADONIS_APPLY_PATCH=false`，或通过 build args 指向自己的私有后端仓库。
- 本 fork 的 Docker 镜像发布在 Docker Hub：[`wsdbb72/julao-smanga`](https://hub.docker.com/r/wsdbb72/julao-smanga)，推送 `latest` 与 `sha-<短提交>` 标签。镜像包含已应用补丁的后端运行时，公开推送前请自行确认 `smanga-adonis` 的授权范围；如需私有，请在 Docker Hub 仓库设置中改为 Private。

### 运维脚本（Issue 2/3/7/10）

- `.mobi`：不作为原生章节扫描；扫描报告会显示 `UNSUPPORTED_MOBI`。请用 `scripts/mobi2cbz.py` 在宿主机转换为 `.cbz`（需要 Python `mobi` 库），转换后重新扫描即可按 zip 章节入库。
  ```bash
  python3 scripts/mobi2cbz.py /mnt/manga --keep
  ```
- 历史章节补数/修复：镜像内置 `backfill-chapter-metadata.mjs`，可修复 `chapter.mediaId != manga.mediaId` 以及 `.zip/.cbz/.epub`、`.rar/.cbr`、`.7z` 和 `img/image` 目录章节的 `picNum=NULL/0`（PDF 暂不统计页数）；mediaId 修复按目标 manga 分组、每批 500 条 `updateMany` 批量写入（Issue #7）。先 dry-run，再执行：
  ```bash
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-chapter-metadata.mjs --dry-run'
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-chapter-metadata.mjs'
  # 仅排查历史删除章节时加 --include-deleted；默认只处理 deleteFlag=0 的活章节
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-chapter-metadata.mjs --dry-run --include-deleted'
  ```
- 以后扫描新章节时：`.cbr` 按 `rar` 入库；`.zip/.cbz/.epub` 新章节直接写入 `picNum`；进入扫描任务的旧章节若 `picNum` 为空会自动补数，并修正 `chapter.mediaId` 与 `manga.mediaId` 不一致的问题。
- RAR/7z 章节（Issue #11）：镜像内安装 Alpine `7zip`，RAR/CBR 使用随依赖打包的 `node-unrar-js`（WASM，无需系统 `unrar`），7z 使用 `node-7z + /usr/bin/7z`；`/api/chapter-images` 与 OPDS PSE 首次访问会自动按 `chapterType` 分派解压并写入 `compress` 缓存。损坏压缩包返回明确 422、未知格式返回 415，不再抛 500 堆栈。RAR 多卷压缩包不受支持（node-unrar-js 限制）。
- 数据质量审计/修复（Issue #10）：镜像内置 `audit-data-quality.mjs`，只读输出元数据覆盖、chapterNumber 缺失/0/重复、`??`/乱码样例与 picNum 缺失分布；加 `--fix-chapter-numbers` 可按章节名提取（忽略日期/年份）或按 chapterId 顺序回填 NULL/0 章节号，重复执行幂等。元数据 tag/describe/author 与损坏的 GBK 名称不自动改写（本地 `.smanga`/`series.json`/`ComicInfo.xml` 可在重新扫描时读取；源文件已损坏的 `????` 路径需人工处理）。
- 卷号回填（Issue #15）：镜像内置 `backfill-manga-number.mjs`，默认只读预览；只识别显式卷号（`Vol.12` / `第3卷` / `【01卷】` / `第十二卷`），不把年份、话数、普通数字当卷号；扫描新漫画与脚本共用 `app/utils/manga_number.js` 同一套解析规则。
- 元数据回填（Issue #14）：镜像内置 `backfill-manga-metadata.mjs`，按标题查询 Bangumi / AniList，默认 dry-run 且只补缺失字段（`--min-score` 默认 0.92，严格匹配，`--overwrite` 才覆盖）。建议先 `--report` 导出候选人工复核，再用 `--from-report=... --apply` 写入；详见下方章节。
  ```bash
  # 只读审计
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node audit-data-quality.mjs'
  # 预览 / 实际修复 chapterNumber NULL/0
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node audit-data-quality.mjs --fix-chapter-numbers --dry-run'
  docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node audit-data-quality.mjs --fix-chapter-numbers'
  ```

```bash
# 在装有 Docker 的机器上构建；默认 MySQL Prisma Client；无 npm 时自动用 Node 容器构建前端
./scripts/build-docker-fork.sh smanga-nodejs:fork-20261215

# 可选：指定后端类型（mysql / pgsql / sqlite）、npm 镜像源与超时
SMANGA_DB_CLIENT=mysql \
SMANGA_NPM_REGISTRY=https://registry.npmmirror.com \
npm_config_fetch_timeout=600000 \
  ./scripts/build-docker-fork.sh smanga-nodejs:fork-20261215
```

### 推送到 Docker Hub

GitHub Actions 工作流 `Build julao-smanga Docker image` 会在手动触发时可选地推送镜像：

1. 在仓库 **Settings → Secrets and variables → Actions** 添加 `DOCKERHUB_TOKEN`（Docker Hub 账号 `wsdbb72` 的 Access Token，与 MusicOps 仓库使用同一个 token 即可）。
2. 打开 **Actions → Build julao-smanga Docker image → Run workflow**，勾选 `push_dockerhub`，按需修改 `dockerhub_tag`（默认 `latest`）。
3. 测试通过后会推送 `wsdbb72/julao-smanga:<dockerhub_tag>` 与 `wsdbb72/julao-smanga:sha-<12位提交>`。

也可以直接拉取：

```bash
docker pull wsdbb72/julao-smanga:latest
```

### 缓存策略与 Nginx 示例（Issue #12）

- **OPDS-PSE 缩图磁盘缓存**：`GET /api/opds/chapter/:chapterId/page/:page?width=N` 的缩图写入 `/data/cache/pse/<chapterId>/<page>-w<width>-<指纹>.jpg`。指纹包含源文件真实路径、mtime/size/ino、目标宽度和编码版本；章节压缩包重新解压或源图变化后会自动生成新键并淘汰旧缩图。容器启动清理 `/data/cache` 临时文件时会保留 `pse/` 目录，因此重启/升级后仍可复用。相同缩图并发请求会合并编码（最多 2 个并发 sharp 任务），磁盘缓存默认按 LRU 限制在 512MB，可用环境变量 `SMANGA_PSE_CACHE_MAX_MB` 调整（设为 `0` 关闭磁盘写入）。缩图响应带 `Cache-Control: private, max-age=86400` 与 `X-PSE-Cache: hit|miss|bypass`；`private` 表示只允许用户自己的浏览器缓存，Cloudflare/CDN 不会跨用户共享鉴权图片。
- **前端静态资源长缓存**：`vite.config.ts` 让所有 `/assets/` 产物（包括 `axios`、`vue`、`element-plus` 等 vendor chunk）都带内容哈希。后端对 `/assets/*` 返回 `Cache-Control: public, max-age=31536000, immutable`，对 `/index.html` 与 SPA 回退页返回 `no-store`，其它根目录静态文件使用 1 小时缓存。
- **Nginx 反向代理示例**：见 [`deploy/nginx/smanga.conf.example`](deploy/nginx/smanga.conf.example)。示例把 `/assets/` 设为一年 `immutable`、`/index.html` 与前端路由回退设为 `no-store`，并让 `/api/`（OPDS/图片）透传后端缓存头。复制到 `/etc/nginx/conf.d/smanga.conf` 后执行 `nginx -t && nginx -s reload` 即可；Cloudflare 等 CDN 会按这些响应头缓存 `/assets/`，而 HTML 始终回源，避免升级后旧 JS/CSS 残留。
- 自行维护 Nginx 时不要把没有内容哈希的固定文件名设为 `immutable`；本 fork 的 Vite 构建产物已全部哈希，CI 会检查 `/assets/` 哈希命名和上述响应头，防止回退。

### OPDS 条件请求（Issue #13）

- `/api/opds` 下所有只读 XML feed（根目录、`/latest`、`/collects`、`/libraries`、`/libraries/:mediaId`、`/manga/:mangaId`、`/chapter/:chapterId`、`/search`、`/opensearch.xml`）都返回基于最终 XML 内容的强 `ETag`（sha256 前 32 位），带 `Vary: Authorization`；feed 保留原有 `Cache-Control: no-cache`（OpenSearch 为 `public, max-age=3600`）。
- 客户端重验证时携带 `If-None-Match`（支持多值列表、`W/` 弱比较与 `*`）：匹配返回 `304 Not Modified` 且无响应体，并保留 `ETag`、`Cache-Control`、`Vary`。即使请求同时带 `Cache-Control: no-cache`（例如 Node fetch 的默认行为）也能正常命中 304。
- ETag 按 Basic Auth 当前用户的可见集渲染结果计算：不同媒体库权限/收藏的用户内容不同则 ETag 不同，403/401 鉴权先于条件判断，不会跨用户误 304。缺失数据时间的 entry 与 feed `updated` 使用确定性兜底时间，保证同一数据重复请求逐字节一致、重启后 ETag 仍可复用。
- 未启用可选的 `Last-Modified` / `If-Modified-Since`：数据库更新时间是毫秒精度而 HTTP 日期只有秒精度，批量扫描同一秒内更新时可能误 304；内容哈希 ETag 更精确。
- CI 会在 PostgreSQL 服务（数据库密码含 `@ : / # %` 等特殊字符）上创建临时用户/媒体库/漫画/章节夹具，验证第一次 `200 + ETag`、重复请求 `304` 且空 body、跨用户 ETag 隔离、403/401 优先以及内容变更后旧 ETag 失效；同一测试也覆盖数据库连接串 percent-encoding，避免特殊字符密码导致运行期连库失败。

### 启动分段计时（Issue #17）

- 后端在进程入口、ESM 导入、Adonis 生命周期（`initiating`/`booting`/`booted`/`starting`/`ready`）、路由/内核 preload 以及 HTTP 就绪处输出 `[startup] stage=<name> delta=<ms>ms total=<ms>ms`，定位到 HTTP ready 前的每一段耗时；`[startup] HTTP ready in ...` 保留。
- 容器的 `init-config` 使用 `/proc/uptime` 记录 `[init-config] timing total=...ms ownership=...ms prisma=...ms migrations=...ms`，可区分属主检查、Prisma Client 生成与数据库迁移。
- 这些日志只包含阶段名与毫秒数，不输出密钥或环境变量；运行 `docker logs smanga --since 5m | grep -E '\\[startup\\]|\\[init-config\\] timing'` 即可回归对比。

### 流式 CBZ 下载（Issue #16）

- 目录型章节的 `GET /api/opds/chapter/:chapterId/download` 不再用 AdmZip 在内存打包整章，而是按图片顺序逐文件流式输出 `application/vnd.comicbook+zip`。
- ZIP 使用 STORE（图片本身已压缩）+ Data Descriptor 边读边写，CRC32/长度由流计算，内存占用与单张图片大小相关；支持 UTF-8 文件名。经典 ZIP 上限为 4 GiB / 65535 个条目，超限会返回明确错误。压缩包/RAR/7z/PDF 章节仍直接返回原始文件流。

### 列表计数短缓存（Issue #18）

- `/api/media` 的媒体总数与每个媒体库的 `mangaCount`、`/api/collect/mangas` 与 `/api/collect/chapters` 的分页总数、OPDS `/collects` 与 `/libraries/:mediaId` 的 `totalResults` 使用默认 10 秒的内存短缓存（按 Prisma 实例隔离、并发 miss 合并）；可用 `SMANGA_COUNT_CACHE_TTL_MS` 调整，设为 `0` 关闭缓存。
- 新增/取消收藏时会立即清理收藏计数缓存；媒体库扫描、删改导致的数量变化最多延迟一个 TTL，列表数据本身始终实时查询。`/api/media` 响应保留原有 `_count.mangas` 兼容字段。

### OPDS 搜索与标签（Issue #19）

- `/api/opds/search?q=...` 的 `contains` 条件已覆盖 `mangaName`、`title`、`subTitle`、`author` 以及漫画关联的 `tagName`（`mangaTags -> tag`），分页 `totalResults` 与 `next`/`previous` 链接基于同一过滤条件计数。
- 搜索按当前用户的媒体库权限过滤；结果与其它 OPDS feed 一样支持 ETag / `If-None-Match` 304。

### 元数据回填（Issue #14）

`backfill-manga-metadata.mjs` 是离线脚本，镜像构建时从公开仓库复制到 `/app/adonis/`，需要容器能访问 Bangumi / AniList 公共 API。**默认只做 dry-run，不写库**；标题必须严格匹配到阈值内，并过滤标题/作者同名 tag、年份与常见 meta tag。

```bash
# 先只检查 20 条缺失漫画，导出候选供人工复核
docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-manga-metadata.mjs --limit=20 --report=/data/cache/metadata-review.json'

# 人工确认/删改 candidates 后，用报告离线写入（不再访问外网）
docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-manga-metadata.mjs --from-report=/data/cache/metadata-review.json --apply'

# 或直接按阈值回填（默认只补空字段；--only 限定字段；--overwrite 才覆盖已有 author/describe）
docker exec smanga sh -c 'cd /app/adonis && set -a && . ./.env && set +a && node backfill-manga-metadata.mjs --source=bangumi --only=author,describe --apply --limit=50'
```

- 源数据为第三方社区贡献，可能存在译名差异/同名作品；建议先 dry-run 或 `--report` 人工确认，不建议不加审核地批量覆盖已有元数据。Bangumi 单次请求默认间隔约 1.1 秒，可用 `--delay-ms` 调整；脚本会跳过已删除漫画（除非 `--include-deleted`）。
- 标签按名称复用已有全局标签（`userId=null`），不会删除已有标签；写入前的合并策略为“仅补空”。

### 升级、Dead 容器与健康探测（Issue #20 / #21）

- **镜像 HEALTHCHECK**：`Dockerfile` 内置 `HEALTHCHECK`（每 30 秒访问 `http://127.0.0.1:${WEB_PORT:-9797}/api/deploy/status`，`start-period=60s`），`docker ps` 可直接看到 `healthy/unhealthy`。它只验证 HTTP 进程存活；OPDS + 数据库延迟由下面的探测脚本检查。CI 会检查镜像的 Healthcheck 命令保留运行时端口展开（不含字面 `$$`），并在运行中的测试容器内实际执行该命令。
- **Compose 升级脚本**：`scripts/upgrade-docker-fork.sh` 在 `docker compose up -d` 前后检测 `dead`/`removing` 容器并先 `docker rm -f`，compose up 失败或重建后进入 Dead 会清理并重试一次，最后等待 running/healthy：
  ```bash
  ./scripts/upgrade-docker-fork.sh -f docker-compose.yml -s smanga-nodejs
  ./scripts/upgrade-docker-fork.sh -f /opt/smanga/docker-compose.yml -s speedtest \
    --image=wsdbb72/julao-smanga:latest --health-url=http://127.0.0.1:9797/api/deploy/status
  ```
  Compose 示例里的 `image` 支持 `${SMANGA_IMAGE:-wsdbb72/julao-smanga:latest}` 覆盖；脚本也支持 `--skip-pull`、`--wait-seconds` 等参数。
- **轻量监控（cron）**：`scripts/smanga-health-check.mjs` 用 Basic Auth 探测 `/api/opds/latest` 的 HTTP 状态与耗时，可同时 `docker inspect` 检查容器状态；异常时发送 webhook（`generic`/`slack`/`discord`/`feishu`/`dingtalk`/`ntfy`）或执行自定义 `--alert-command`，状态文件带冷却（默认 300 秒）和恢复通知：
  ```bash
  # 宿主机 crontab -e（示例：每 5 分钟）
  */5 * * * * cd /opt/julao-smanga && SMANGA_MONITOR_USER='reader' SMANGA_MONITOR_PASSWORD='***' \
    SMANGA_ALERT_WEBHOOK='https://hooks.example/...' node scripts/smanga-health-check.mjs \
    --container=smanga --threshold-ms=500 >> /var/log/smanga-monitor.log 2>&1
  ```
  退出码 `0`=健康、`1`=异常（已尝试告警）、`2`=参数/运行错误；`--self-test` 可在离线 mock 服务上验证探测/告警/冷却/恢复。日志不会打印密码或 webhook URL 里的凭据。

## 主要功能

- **媒体库与存储根**。一个媒体库可以包含多个本地或网盘目录，也可以复用同一个存储根。配置完成后可先试扫描，核对识别到的漫画与章节。
- **扫描与元数据**。支持连载、单行本、分类和混合目录，可扫描图片目录及常见漫画压缩包，并从 `.smanga`、`series.json` 和 `ComicInfo.xml` 读取元数据。
- **浏览与阅读**。支持漫画与章节搜索、单页、双页和条漫阅读，以及阅读进度、历史记录、书签和收藏。
- **多账号与扩展**。可按账号分配媒体库访问权限。支持通过 OPDS 订阅漫画库，也可通过 Homepage 查看漫画库统计。

## 选择安装方式

| 使用场景 | 安装指南 |
| --- | --- |
| Linux 或支持 Docker 的 NAS，使用内置 SQLite | [Docker Compose](https://lkw199711.github.io/smanga/start/docker.html) |
| 飞牛 fnOS，接入本地存储池或远程网盘 | [飞牛 fnOS 专用 Compose](https://lkw199711.github.io/smanga/start/fnos.html#飞牛专用-compose-示例) |
| Docker 部署，需要单独运行 PostgreSQL | [Compose 与 PostgreSQL](https://lkw199711.github.io/smanga/start/postgresql.html) |
| Windows 电脑 | [Windows 安装与更新](https://lkw199711.github.io/smanga/start/windows.html) |

### Docker Compose 快速开始

在准备长期保存应用数据的目录中保存下面的 `compose.yaml`。把 `/mnt/manga` 换成宿主机的漫画目录。映射右侧的 `/manga` 是稍后在 Smanga 里填写的扫描路径。

```yaml
services:
  smanga:
    image: wsdbb72/julao-smanga:latest
    container_name: smanga
    ports:
      - "9797:9797"
    volumes:
      - ./data:/data
      - /mnt/manga:/manga
    environment:
      TZ: Asia/Shanghai
    restart: unless-stopped
```

在 Compose 文件所在目录启动服务。

```bash
docker compose up -d
docker compose logs --tail=100 smanga
```

打开 `http://服务器地址:9797`。如果出现初始化向导，选择 SQLite，按提示创建管理员，再用这个账号登录。已有实例可直接使用原账号。 [首次登录](https://lkw199711.github.io/smanga/start/#首次登录)

`./data` 保存配置、SQLite 数据库、封面等应用数据。升级前先备份这个目录。如果使用外部 PostgreSQL，也要单独备份数据库。 [备份与升级](https://lkw199711.github.io/smanga/maintenance/upgrade.html)

如使用上游官方镜像且 Docker Hub 拉取较慢，可将 `image` 换成 `registry.cn-hangzhou.aliyuncs.com/lkw199711/smanga-nodejs:latest`（该镜像不包含本 fork 的补丁）。

### 飞牛 fnOS 与网盘

在飞牛 **Docker → Compose** 创建项目。安装指南提供完整的 Smanga 与 PostgreSQL 配置，可直接复制到飞牛。按机器实际情况保留 `/vol1:/vol1`、`/vol2:/vol2`、`/vol3:/vol3` 等本地存储池映射。 [飞牛专用 Compose](https://lkw199711.github.io/smanga/start/fnos.html#飞牛专用-compose-示例)

在 **文件管理 → 远程挂载** 中连好网盘。如果网盘原始路径位于 `/vol02` 下，在 Smanga 服务的 `volumes` 中加入以下映射，让这些网盘在容器内外使用相同的路径。

```yaml
volumes:
  - /vol02:/vol02
```

在 Smanga 里给每个网盘添加对应的完整存储根，例如 `/vol02/115-example`。添加媒体库时选择这个存储根，再填写其下的相对目录。 [获取原始路径与绑定存储根的图文指南](https://lkw199711.github.io/smanga/storage/network-drive.html)

### Windows

从 [GitHub Releases](https://github.com/lkw199711/smanga/releases) 下载 Windows ZIP，解压到准备长期使用的目录后启动。在媒体库里填写运行 Smanga 的电脑可访问的本地路径，例如 `D:\漫画`。 [Windows 安装与数据迁移](https://lkw199711.github.io/smanga/start/windows.html)

## 导入并阅读第一本漫画

1. 登录后打开 **新建媒体库**，填写名称并选择默认阅读方式。
2. 设置 **首个扫描路径**。Docker 中填写容器能访问的路径，例如 `/manga`。使用存储根时，选择存储根并填入相对目录。
3. 点击 **试扫描**，核对漫画与章节数量，再点击 **创建并扫描**。
4. 扫描任务完成后，从 **媒体库** 打开一部漫画并开始阅读。 [添加媒体库图文指南](https://lkw199711.github.io/smanga/storage/media-library.html)

| 想完成的操作 | 对应文档 |
| --- | --- |
| 整理连载、单行本与混合目录 | [漫画文件与目录结构](https://lkw199711.github.io/smanga/storage/file-layouts.html) · [自定义扫描模板与元数据](https://lkw199711.github.io/smanga/storage/scan-templates.html) |
| 查找漫画、切换阅读模式、找回进度 | [浏览与搜索](https://lkw199711.github.io/smanga/usage/browsing.html) · [阅读、书签与收藏](https://lkw199711.github.io/smanga/usage/reading.html) |
| 为不同账号分配媒体库 | [账号与媒体库权限](https://lkw199711.github.io/smanga/usage/accounts.html) |
| 在第三方阅读器添加 `/opds` 订阅 | [OPDS 订阅](https://lkw199711.github.io/smanga/usage/opds.html) |
| 将漫画库统计接入 Homepage | [Homepage 仪表盘](https://lkw199711.github.io/smanga/usage/homepage.html) |
| 检查扫描任务、容器日志和常见故障 | [任务管理](https://lkw199711.github.io/smanga/maintenance/tasks.html) · [应用数据与日志](https://lkw199711.github.io/smanga/maintenance/data-and-logs.html) · [常见问题](https://lkw199711.github.io/smanga/maintenance/troubleshooting.html) |

## 开发与文档

本仓库包含 Vue 前端、Docker 构建配置和文档源码。 [AdonisJS 后端](https://github.com/lkw199711/smanga-adonis) · [Windows 桌面壳](https://github.com/lkw199711/smanga-electron)

使用 Node.js 22.12 或更高版本。在仓库根目录创建 `.env.development.local`，把代理目标设为可访问的 Smanga 后端。下面以本机 Docker 实例为例。

```dotenv
VITE_APP_PROXY_HTTP_URL=http://127.0.0.1:9797/api
```

```bash
npm ci
npm run dev
```

按终端显示的地址打开前端，默认端口为 `8001`。

Smanga 菜单中的 **在线文档** 会打开文档站。文档站源码位于 [docs/](./docs/)。使用 Node.js 24 和 pnpm，在仓库根目录运行以下命令预览文档。

```bash
pnpm --dir docs install --frozen-lockfile
pnpm --dir docs dev
```

运行 `pnpm --dir docs build` 会生成可自托管的静态文件，输出目录为 `docs/.vitepress/dist/self-hosted/`。也可从 **Smanga Docs** 工作流成功运行的 **Artifacts** 下载 `smanga-docs`，解压到静态站点根目录。 [文档构建与发布记录](https://github.com/lkw199711/smanga/actions/workflows/docs.yml)

## 版本与反馈

- 最新发布和 Windows 下载见 [GitHub Releases](https://github.com/lkw199711/smanga/releases)。
- 遇到问题或有功能建议，欢迎提交 [GitHub Issues](https://github.com/lkw199711/smanga/issues)。QQ 交流群为 `534086782`。 [Telegram 交流群](https://t.me/+FFgQ7AMIdrg2M2Y1) · [Telegram 发布频道](https://t.me/smangachannel)

本仓库使用 [GNU GPL v2](./LICENSE) 许可证。
