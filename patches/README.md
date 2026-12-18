# smanga-adonis 后端安全补丁

`smanga-adonis` 是独立后端仓库，上游 `package.json` 标注为 `UNLICENSED` 且没有 LICENSE 文件。
本目录补丁包含针对固定基线 `872d9a8205b5d68f589fe776ce2bdafcabde7d88`（上游 2026-12-18 main，含多选已读/队列初始化修复/Windows·飞牛部署守卫）的后端衍生修改，
仅用于自用或已取得作者授权的构建；向公众分发镜像、源码或补丁前请先取得作者授权。

## 补丁清单（按文件名顺序应用）

| 补丁 | 问题 | 内容 |
|---|---|---|
| `0001-fix-P0-1-redact-database-credentials-from-deploy-sta.patch` | P0-1 | `/api/deploy/status` 不再返回数据库 `username/password` |
| `0002-fix-P0-2-require-auth-and-enforce-share-file-access-.patch` | P0-3 | `/api/image` 增加 `realpath`/媒体权限校验，支持按 `chapterId + page` 查库定位 |
| `0003-fix-P0-3-restrict-image-endpoint-to-authorized-media.patch` | P0-2 | `/analysis`、`/file` 要求 token；分享 secret/作用域校验；响应路径脱敏 |
| `0004-fix-P0-4-disable-P2P-and-tracker-routes-in-Docker-fo.patch` | P0-4 | 路由层永久禁用 P2P 与 Tracker 接口 |
| `0005-fix-P1-8-default-omitted-pageSize-to-20-and-validate.patch` | P1-8 | `pageSize` 缺省默认 20，校验非法分页参数 |
| `0006-fix-P1-10-use-natural-sorting-for-chapter-and-OPDS-i.patch` | P1-10 | 章节图片与 OPDS 图片按自然顺序排序（1, 2, 10） |
| `0007-perf-opds-cache-chapter-images-and-harden-OPDS-acces.patch` | 性能/稳定性/OPDS | 章节图片枚举缓存、并发请求合并、ZIP 同步解压去重、坏/逃逸 symlink 过滤、OPDS 分页校验、收藏权限分页、封面 realpath/private cache |
| `0008-fix-issue-1-support-chapterType-image-in-OPDS-MIME-a.patch` | Issue #1 | `chapterType=image` 的 OPDS acquisition MIME 改为 CBZ；章节图片/下载/封面生成等旧 `image` 目录类型兼容 |
| `0009-fix-issue-2-map-cbr-to-rar-diagnose-mobi-backfill-pi.patch` | Issue #2 | `.cbr → rar` 映射；`.mobi` 扫描明确报不支持；ZIP/EPUB 章节扫描/补数写入 `picNum`；修复章节 `mediaId` 与漫画不一致 |
| `0010-fix-chapters-use-safe-cached-image-enumeration-in-ch.patch` | 章节稳定性 | `/chapter-images` 改用安全缓存枚举，坏文件/逃逸 symlink/目录循环不会拖垮整章 |
| `0011-fix-issue-8-return-application-pdf-for-OPDS-pdf-chap.patch` | Issue #8 | OPDS PDF 章节 `page/1` 返回 `application/pdf`，不做图片缩图，带 sandbox CSP |
| `0012-perf-issue-9-add-manga-latest-composite-index.patch` | Issue #9 | 为 `manga(deleteFlag, chapterUpdate, updateTime)` 增加 `idxMangaLatest` 迁移（MySQL/PostgreSQL/SQLite） |
| `0013-fix-issue-10-deterministic-chapter-ordering-and-robu.patch` | Issue #10 | 章节列表统一加 `chapterId` 排序兜底；章节号解析忽略日期/年份并兼容损坏目录名 |
| `0014-fix-issue-9-force-OPDS-latest-covering-index-scan-on.patch` | Issue #9（reopen） | MySQL `/opds/latest` 用标量 mediaId/pathId 过滤 + `FORCE INDEX(idxMangaLatest)` 驱动表顺序扫；索引扩展为 `(deleteFlag, chapterUpdate, updateTime, mediaId, pathId)` 覆盖索引 |
| `0015-perf-issue-9-lazy-load-OPDS-heavy-modules-and-instru.patch` | Issue #9 冷启动 | 首请求分段计时（启动/模块加载/auth/query/render）；OPDS 路径懒加载 sharp/adm-zip/unzip；HTTP 就绪前预热常用中间件、OPDS 控制器与鉴权查询 |
| `0016-fix-issue-11-add-rar-and-7z-archive-extraction-with-.patch` | Issue #11 | 新增统一压缩章节解压分派：zip→adm-zip、rar/cbr→node-unrar-js（WASM）、7z→node-7z；chapter-images 与 OPDS PSE 支持 RAR/7z 解压；不支持/损坏格式返回 415/422 而非 500 |
| `0017-fix-scan-set-chapterNumber-for-single-volume-scanned.patch` | 扫描 chapterNumber=NULL | 单本漫画（mediaType=1）新章节补写 `chapterNumber: this.chapter_number(mangaName)`；手动新增章节未传 chapterNumber 时按章节名提取兜底 |
| `0018-perf-issue-12-cache-PSE-thumbnails-and-set-static-ca.patch` | Issue #12 | OPDS-PSE `?width=N` 缩图按源文件指纹写入 `/data/cache/pse`（mtime/size/ino 自动失效、并发合并、LRU 预算）；启动清理保留 `pse/`；`/assets/` 响应 `public, max-age=31536000, immutable`，`index.html`/SPA 回退 `no-store` |
| `0019-feat-issue-13-add-ETag-conditional-requests-to-OPDS-.patch` | Issue #13 | OPDS 只读 XML feed 返回基于最终内容的强 ETag + `Vary: Authorization`；`If-None-Match`（多值/弱比较/`*`）命中返回 304 无 body；feed/entry 缺失时间使用确定性兜底，保证 ETag 稳定；不同用户可见集 ETag 隔离 |
| `0020-fix-db-percent-encode-credentials-in-database-URLs.patch` | 部署/运行稳定性（Issue #13 CI） | 新增统一数据库 URL 构造器，对 MySQL/PostgreSQL 连接串中的用户名、密码和库名做 percent-encoding；运行时 PrismaClient、部署初始化和 `.env` 生成共用，修复密码含 `@ : / # %` 时运行期连库 500 |
| `0021-feat-issue-15-parse-explicit-manga-volume-numbers.patch` | Issue #15 | 新增 `manga_number` 解析器与单测；扫描任务只识别显式卷号（`Vol.xx`、`第X卷`、`XX卷`、`第X巻`、中文数字卷号、全角数字），解析失败保持空，不再把年份/话数/普通数字当卷号 |
| `0022-feat-issue-17-add-startup-timing-stages.patch` | Issue #17 | 新增启动分段计时：`bin/server.ts` 记录 ESM/Adonis 生命周期、start/env、HTTP 监听与 ready；`start/routes.ts`、`start/kernel.ts` 记录路由与 preload；每段输出 `[startup] stage=... delta=...ms total=...ms` |
| `0023-perf-issues-16-18-19-stream-CBZ-cache-list-counts-se.patch` | Issue #16 / #18 / #19 | 新增流式 ZIP 写入器（STORE + Data Descriptor，目录章节 CBZ 边读边写）；新增短 TTL 计数缓存（媒体库/漫画数/收藏/OPDS 计数，收藏变更主动失效）；OPDS 搜索增加漫画标签条件并保留精确分页总数 |
| `0024-fix-issue-22-sort-chapter-lists-by-numeric-chapter-n.patch` | Issue #22 | 新增章节数值/自然排序工具与单测：`chapterNumber` 按数值优先（兼容 `00042.5`、`051-100 段01` 等），非数字/空值排最后；覆盖 OPDS 章节列表、latest/继续阅读、分享分析、`/api/chapter` 分页/首章、章节搜索、章节收藏及 P2P 章节清单，修复 varchar 字典序 `1,10,100,101,11` 乱序 |
| `0025-fix-issue-24-harden-scan-queue-and-compress-reliabil.patch` | Issue #24 | 队列 Serializable 事务统一 60s timeout + P2034 重试；`createRun → addTask` 异常/重复时收敛为 failed 并新增 scanRun 僵死回收；`taskScanPath`/`taskScanManga` 60min、`finalizeScanRun` 子任务空闲 10min + 总 2h deadline 并改为失败收敛而非抛错；批量入队/批量插章节；僵尸 `queue_worker`、`compress compressing` 与目录回收；`chapter-images` 无活跃压缩任务时自动重建任务；`picNum` 支持目录图片与 PDF 页数（`pdfinfo` + 轻量解析）及 rescan 漂移校正；按 `(mangaId, normalized chapterPath)` 去重并记录历史重复 |
| `0026-fix-issue-25-guard-non-array-smanga-meta-chapters.patch` | Issue #25 | `.smanga/meta.json` 的 `chapters` 为数字/字符串/对象时不再调用 `findIndex`，`ScanMangaJob.chapter_index` 回退到章节名解析；扫描与刷新元数据循环跳过损坏章节项并保留原始数组索引；新增 `chapters: 1285` 与异常数组项回归单测 |
| `0027-fix-issue-26-guard-chapter-varchar-limits-and-dedup-.patch` | Issue #26 | `chapter_subtitle` 及章节入库的 varchar(191) 字段统一按 Unicode 码点截断；`buildChapterSyncPlan` 在路径去重外增加大小写/空白/全半角/重音不敏感的同名去重，跳过与既有章节同名的新路径并保护旧行不被误删，同批同名优先目录/归档/大体积非陪伴图；扫描警告写入报告项，唯一键失败日志附带 Prisma 错误码与约束名 |
| `0028-fix-issue-27-OPDS-PSE-0-based-pages-progress-sync-HT.patch` | Issue #27 | OPDS-PSE 页码改为 0-based（内部映射 1-based，Web `/image` 不变，PDF `page/0` 返回原 PDF）；feed/entry 输出 `pse:lastRead`/`pse:lastReadDate`，`chapter_page` 异步去抖回写 `latest.upsert` + 首次 `history`（默认开启，`opds.progressSync` 可关，失败不影响图片）；新增 HTTP Range/If-Range（实文件、目录流式 CBZ、图片与 PSE 原图均带 `Content-Length`/`Accept-Ranges`，支持 206/416/HEAD）；`libraries/:mediaId` 改为标量 `pathId` 过滤 + 窄列排序分页，并新增 `idxMangaLibraryName` 覆盖索引（MySQL/PostgreSQL/SQLite）；`manga_chapters` 去掉重复 count，`chapter_entry` 补漫画封面回退 |
| `0029-fix-issue-28-disambiguate-chapterName-on-oname-colla.patch` | Issue #28 | 章节入库遇到 `oname(mangaId, chapterName)` 的 P2002 唯一键冲突（如 MySQL `utf8mb4_unicode_ci` 将不同 emoji 判等）时，`createMany` 整批失败回退逐行插入，并在 191 字符上限内依次追加 ` (2)`、` (3)`… 保留章节；同批多个 emoji-only 别名逐条消歧，仅 `oname` 冲突重试，其它数据库错误仍抛出并附带章节名与错误码；最大尝试次数按已有 + 新增章节数自适应，耗尽只跳过单行并告警 |
| `0030-fix-issue-29-30-stream-large-archives-and-recover-ne.patch` | Issue #29 / #30 | 移除 AdmZip 整文件读取，`unzip.ts` 全部改为 `unzipper.Open.file` 分段读取中央目录并按条目流式解压（支持 >2GiB ZIP/CBZ/EPUB，`count_zip_images` 改异步、封面/ComicInfo 失败安全降级、zip-slip/symlink 防护）；定向扫描遇同名双层嵌套目录（`A/A/*.jpg`）时按同名子目录识别章节、auto 保留低分 exact-target 候选、模板不匹配时回退并按 DB 已有内/外层路径 reconcile 复用（幂等重扫不删旧章节）；新增 >2GiB 稀疏 ZIP 与 #30 fixture 单测 |
| `0031-fix-issue-31-widen-path-columns-and-stop-silently-tr.patch` | Issue #31 | 路径列扩容：MySQL `chapter.chapterPath`/`chapterCover`、`compress.compressPath`/`chapterPath`、`history.chapterPath`、`manga.parentPath`/`mangaCover` → VARCHAR(768)，`manga.mangaPath` → VARCHAR(512)（兼容 `uniqueMangaPath` 索引长度）+ 三套迁移；扫描不再对 `chapterPath`/`mangaPath`/封面路径静默 `truncate_varchar`，超限时抛出明确错误；`chapterName` 因 `oname` 唯一索引仍保持 191 截断；新增长路径单测与镜像/MySQL 自检 |
| `0032-fix-issue-32-include-chapterPath-in-OPDS-chapter-fee.patch` | Issue #32 | `opds_controller.manga_chapters` 章节列表 `select` 补回 `chapterPath`；`download_mime_for_chapter` 将 `zip/cbz` 统一映射为 `application/vnd.comicbook+zip`、`rar/cbr` 为 `application/vnd.comicbook-rar`（目录型章节继续 CBZ、PDF 继续 PDF），修复可达漫画等客户端因 zip 章节 acquisition MIME 退化为 `application/octet-stream` 而显示空章节列表 |
| `0033-fix-issue-33-search-across-title-fields-and-widen-su.patch` | Issue #33 | 搜索多字段 OR：`/search-mangas`、`/manga` keyWord 匹配 `mangaName/title/subTitle`；`/search-chapters`、`/chapter` keyWord 匹配 `chapterName/subTitle`；`manga.subTitle`/`chapter.subTitle` 由 VARCHAR(191)→VARCHAR(768)（三套迁移 `20261219030000_widen_search_subtitle`）；`scan_manga_job` 新建按 768 生成简繁搜索键、已有漫画 `subTitle` 缺失当前名时追加合并（保留旧别名）；新增搜索条件/合并单测与镜像/MySQL 自检 |

`Dockerfile` 会在镜像构建阶段逐条执行 `git apply --check` 和 `git apply`。任意补丁校验或
应用失败都会让 `docker build` 立即失败，不会继续生成“看起来打了补丁”的镜像。如果设置了
`SMANGA_ADONIS_APPLY_PATCH=true` 但目录中没有 `*.patch`，构建同样会失败。

## 构建前依赖

- Docker（能够执行 `docker build`）
- 如果仓库中没有已构建的 `dist/docker`：
  - 有 Node.js + npm 时由脚本直接执行 `npm ci && npm run build-docker`
  - 没有 Node/npm 时脚本会自动使用 `node:22-alpine3.22` 容器构建前端
  - 需要访问 npm registry；可设置 `SMANGA_NPM_REGISTRY=https://registry.npmmirror.com` 和 `npm_config_fetch_timeout=600000`
- Docker 构建阶段需要访问 GitHub（克隆后端）、npm registry（安装依赖）
- `SMANGA_DB_CLIENT` 默认 `mysql`，可选 `pgsql` / `sqlite`；它决定最终镜像生成的 Prisma Client 类型

## 隐私/许可证说明

`.gitignore` 已加入 `patches/*.patch`，避免以后无意提交更多后端补丁。当前已跟踪的
`0001`–`0033` 是为本次自用构建显式加入的；如果要把本仓库作为不含后端衍生代码的公开镜像，
请先移除这些补丁并改用 `SMANGA_ADONIS_APPLY_PATCH=false` 或私有后端仓。
