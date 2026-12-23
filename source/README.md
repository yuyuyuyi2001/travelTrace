# 山海足迹 · Travel Memory

私密、自托管的旅行记忆系统。高德地图是入口，城市足迹、日记和原图保存在自己的服务器。

当前为 **V1.0 Web 候选版**：主体功能及 223 项自动化测试、lint、类型检查、生产构建通过；桌面/390px 手机模拟、同城两次旅行、照片、统计、设置和隔离备份恢复已验收。全新 `hy3-preview` 只读审核未发现 P0/P1 阻断。Linux 容器验收及 8080 升级尚待服务器恢复响应，尚未标记正式发布。最新证据见 [验收记录](docs/V1_ACCEPTANCE.md) 与 [项目状态](docs/PROJECT_STATUS.md)。

## 功能

- 地图城市点亮、搜索和缩放；手动状态与多次旅行共同决定有效足迹，地图不可用时仍可使用城市、日记和统计。
- 多次旅行、日/月/年/未知日期，富文本日记，独立自动保存草稿、发布、并发冲突与城市转移。
- JPEG/PNG/WebP 原图保留，缩略/展示图、方向修正、批量上传进度、灯箱、排序、封面与回收站。
- 时间轴年/月/城市筛选和稳定分页；累计/年度/月度/各省覆盖与排名，未知日期单列。
- 设置主题、地图模式与默认访问状态；修改密码撤销会话；私密 ZIP 备份、预检和确认恢复。
- 单管理员 Cookie 会话、Origin/CSRF、私密媒体，SQLite 版本迁移，非 root Docker 与 HTTPS Compose。

覆盖率使用版本固定的 **2023 年大陆 369 个城市记录单元**（含自治州等），并非 2026 最新行政区。港澳台整体记忆附项独立于大陆分母。Android APK、路线、视频、AI 和复杂离线同步见 [路线图](docs/ROADMAP.md)，属于后续版本。

## 本地运行

Node ≥22.12，使用 npm workspaces：

```sh
npm ci
```

复制 `.env.example` 为 `.env.local` 并填写自己的配置。高德安全密钥只在 API，真实配置、数据库、原图、备份和调度日志均被 Git 忽略。

```sh
npm run build
node apps/api/dist/cli/initAdmin.js
npm run dev
```

初始化 CLI 从标准输入读取 `{username,password}` JSON，仅初始化一次；不存在内置默认用户名或密码。使用交互输入或私密文件，不把真实密码放在命令参数里。本地入口 http://localhost:5173。

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

## 自托管和恢复

有域名并配置 DOMAIN/PUBLIC_ORIGIN 后，`docker compose -f infra/compose.yaml up -d --build` 启动 HTTPS 自托管。数据放持久卷 `/data`。独立 HTTP 验证配置为 `infra/compose.preview.yaml`，只绑定 127.0.0.1:33100。

用户已授权的服务器入口为 http://101.96.231.231:8080/，使用专属 systemd/Apache 服务。当前公网仍为旧 B03，V1 升级完成后更新状态；8080 是显式 HTTP 预览，未声称公网 HTTPS。操作、目录、账户初始化、升级回退与离线恢复见 [部署文档](docs/DEPLOYMENT.md)。

设置页恢复需要预检、确认语句和重新登录。备份含账户哈希和原图，应私密保存；恢复后使用备份时的账号密码。真实数据实例禁止删除持久卷。

## 文档和分工

[计划](plan.md)、[项目 Agent](agent.md)、[产品规则](docs/PRD.md)、[架构](docs/ARCHITECTURE.md)、[数据模型](docs/DATA_MODEL.md)、[API](docs/API_SPEC.md)、[OpenAPI](docs/openapi.json)、[UI](docs/UI_UX_SPEC.md)、[测试计划](docs/TEST_PLAN.md)、[原始需求](docs/USER_REQUIREMENTS.md)。

Codex 规划、调度和验证；WorkBuddy `deepseek-v4-flash` 编写产品代码及测试；新 `hy3-preview` 会话最终只读审核。代码使用本地 Git 管理，未配置远程推送。
