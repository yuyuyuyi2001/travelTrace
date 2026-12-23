# 开发、自托管与恢复

更新：2026-10-11。本文对应当前 V1 源码；最终运行证据见整体验收报告（完成后生成）。

## 本地开发

使用 Node 22、npm workspaces。复制 `.env.example` 为 Git 忽略的 `.env.local`，填入高德配置；安全密钥只由 API 读取。运行 `npm ci`、`npm run dev`，打开 http://localhost:5173。统一检查为 `npm run lint`、`npm run typecheck`、`npm test`、`npm run build`。

构建后，初始化管理员 CLI 从标准输入读取 `{username,password}` JSON：`node apps/api/dist/cli/initAdmin.js`。通过交互输入或权限保护的临时文件提供 JSON，不把真实密码写进命令参数、Git、镜像或公开文档。已有管理员不可重复初始化。

## Docker HTTPS 自托管

`infra/compose.yaml` 是正式配置：API 使用 UID 1000 的 node 用户，只监听容器内的 3000，Caddy 暴露 80/443。数据库、原图、衍生图和备份在命名卷 `/data`，Caddy 证书另有持久卷。

有域名且 80/443 可用时，在私密环境配置 DOMAIN、PUBLIC_ORIGIN（https）、可选高德 Key/jscode，然后运行：

```sh
docker compose -f infra/compose.yaml up -d --build
docker compose -f infra/compose.yaml exec -T api node apps/api/dist/cli/initAdmin.js < /受保护目录/admin.json
docker compose -f infra/compose.yaml ps
```

初始化后妥善删除临时账号文件。正式配置默认 Secure Cookie，不自动降为 HTTP。健康接口 `/api/v1/health/live` 应返回 JSON `data.status=ok`；SPA 的 HTML 200 不算健康。

`infra/compose.preview.yaml` 是独立 HTTP 验证配置，只绑定宿主 `127.0.0.1:33100`，通过显式 HTTP_PREVIEW_ALLOW/PUBLIC_ORIGIN/SESSION_COOKIE_SECURE 组合开启。它不占用 80/443/8080。用 `docker compose -p 独立测试名 -f infra/compose.preview.yaml up -d --build` 启动隔离实例。

真实数据实例不要执行 `down -v`。替换容器保持卷；仅对明确临时 QA 项目删除其测试卷。Windows node_modules 不能复制到 Linux，原生 SQLite/Sharp 必须在目标平台安装。

## 用户服务器上的 8080 服务

服务器 `101.96.231.231`，SSH root，使用已有免密认证。当前部署方式是专属 systemd 服务加已有 Apache 的 8080 入口，不改变其他站点的 80/443。

| 项目 | 位置 |
| --- | --- |
| 固定版本程序 | `/opt/mytravel/releases/<版本>` |
| 当前版本链接 | `/opt/mytravel/current` |
| 私密环境（root 600） | `/etc/mytravel/env` |
| SQLite | `/var/lib/mytravel/travel.sqlite` |
| 媒体 | `/var/lib/mytravel/media` |
| 应用备份 | `/var/lib/mytravel/backups` |
| 升级回退快照 | `/opt/mytravel/rollback/<版本>` |
| 服务 | `mytravel.service`，非 root 用户 mytravel |

入口 http://101.96.231.231:8080/，API 监听 127.0.0.1:3100。8080 使用显式 HTTP 预览；公网 HTTPS 需要正式域名和证书入口，本次不虚报为公网 HTTPS。HTTPS Compose 可独立自托管。

发布流程：锁定源码与构建 → 上传独立 release → Linux npm ci → 对生产 SQLite 一致副本迁移并检查 integrity/FK → 停服务 → 一致备份 DB/私密 env → 原子切换链接 → 启动 → 检查健康、登录和内容。迁移 003/004 与旧 B03 结构不同，回退必须同时恢复旧 DB、env 和程序链接，不能仅切旧程序。失败的 V1 DB 单独保留，原图和备份不删除。

候选部署包包含deployment/stage.sh、cutover.sh和rollback.sh。cutover在停服务后失败时自动调用回退；备份尚未生成时只重启原服务。rollback保留失败版本的数据库/WAL/SHM及环境，然后恢复旧DB/env/程序，不删除V1媒体。脚本已做Bash语法检查，尚未在服务器执行，不能把准备好的回退流程表述为已实测成功。

Docker构建需要原生SQLite/Sharp依赖。可选DEBIAN_MIRROR参数用于替换APT下载镜像，默认官方源；当前QA选择Debian列出的TUNA源并保留APT签名验证。npm依赖按lockfile及integrity安装，lockfile包含npmjs与npmmirror下载地址，不宣称全来自单一源。

查看服务用 `systemctl status mytravel.service`，启动/重启用 `systemctl start/restart mytravel.service`。不要公开日志中的账号、Cookie、密钥或正文。

## 备份和恢复

设置页创建后台备份，完成后下载私密 ZIP。归档含 SQLite 一致快照、版本化地区目录、迁移信息、账户哈希和所有原图（含回收站），附校验和；不包含高德凭据或服务器环境。备份是个人隐私资产，应保存在受保护位置。

在线恢复：上传归档或选择已有备份 → 预检/查看差异 → 输入指定确认语句 → 提交 → 等待维护与重启 → 使用备份时的账号密码重新登录。202 仅表示受理；启动阶段替换候选数据库才是完成。预检 token 短期有效，不持久保存到浏览器。

离线 CLI 默认仅预检；在新目录演练：

```sh
node apps/api/dist/cli/restore.js --archive /私密/backup.zip --data-dir /隔离/data --media-dir /隔离/media
node apps/api/dist/cli/restore.js --archive /私密/backup.zip --data-dir /隔离/data --media-dir /隔离/media --apply --confirm "恢复并替换当前数据"
```

真实覆盖前停止目标服务并保留旧库、环境和原图。归档校验包括路径、符号链接、容量/压缩比、schema/目录版本、校验和、SQLite integrity/FK；失败保留当前资产。恢复后撤销会话，衍生图可重新生成。

建议定期备份并保留异机副本。项目尚未创建定时备份任务，也未证明大规模资产的 RPO/RTO；容量应按原图、衍生图、回收站和恢复副本实际用量管理。
