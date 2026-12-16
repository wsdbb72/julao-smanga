# 备份与升级

升级前保存当前的数据、部署文件和镜像标签。有外部数据库时，单独备份数据库。

数据库、配置、封面和日志的位置见 [应用数据与日志](./data-and-logs.md)。

## Docker Compose

1. 如果使用 SQLite，先停止 Smanga 服务，再备份映射到容器 `/data` 的宿主机目录，同时保留 `compose.yaml` 和部署使用的环境配置。若使用 PostgreSQL，另外导出数据库并妥善保存。
2. 查看目标版本的 [发布说明](https://github.com/lkw199711/smanga/releases)，在 Compose 中选定要部署的镜像标签。
3. 在 Compose 文件所在目录拉取并应用更新。

```bash
docker compose pull
docker compose up -d
docker compose logs --tail=100
```

更新后登录验证已有媒体库、漫画读取和 [网盘根路径](../storage/network-drive.md)。回退时使用与旧版本匹配的数据备份和镜像。

### 重建时容器卡在 Dead 状态

Docker Compose 在极少数情况下会在 Recreate 阶段留下 `dead` 状态的旧容器，下一次 `docker compose up -d` 会卡住或报错。先确认状态，再删除这个旧容器并重新启动：

```bash
docker compose ps -a
docker rm -f <状态为 dead 的容器名或 ID>
docker compose up -d
```

本 fork 提供带自动清理的升级脚本：它会在 `docker compose pull/up` 前后清理目标服务的 `dead`/`removing` 容器，`compose up` 失败时重试一次，并等待容器 `running/healthy`：

```bash
./scripts/upgrade-docker-fork.sh -f docker-compose.yml -s smanga-nodejs
# 自定义 compose 文件与服务名（例如 speedtest）
./scripts/upgrade-docker-fork.sh -f /opt/smanga/docker-compose.yml -s speedtest \
  --image=wsdbb72/julao-smanga:latest --health-url=http://127.0.0.1:9797/api/deploy/status
```

镜像内置 `HEALTHCHECK`（探测 `/api/deploy/status`，默认 `WEB_PORT=9797`）。如果升级后容器显示 `unhealthy`，用 `docker logs --tail=100 <容器>` 查看 `[init-config] timing` 与 `[startup] stage=` 日志；OPDS/数据库延迟与告警可配合仓库的 `scripts/smanga-health-check.mjs`（cron + webhook，默认阈值 500ms）。

## Windows

退出 Smanga，备份旧安装目录的 `data` 文件夹。解压新版本，将备份复制到新安装目录的对应位置，再启动并验证已有媒体库。
