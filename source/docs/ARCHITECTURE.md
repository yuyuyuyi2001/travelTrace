# 技术架构与决策

日期：2026-10-11。原设计基线已进入V1施工，整体验收尚未完成；公网仍为已验收B03。实际文件以源码为准：App.tsx路由、features/travel（城市/旅行/富文本）、photos、timeline、stats、settings；后端Fastify/SQLite、Sharp任务和ZIP备份已写入。最终状态与证据见V1_EXECUTION.md，不把下文的规划扩展实体视为已实现。

## 1. 整体结构

```mermaid
flowchart LR
  PC[PC 浏览器] --> TLS[同源 HTTPS 入口]
  Phone[Android 浏览器] --> TLS
  TLS --> Web[React 静态文件]
  TLS --> API[Fastify 单体 API]
  TLS --> Proxy[固定路径高德安全代理]
  Web --> SDK[高德 JS API 2.0]
  Proxy --> AMap[高德官方服务]
  API --> DB[(SQLite 持久卷)]
  API --> Media[原图与衍生图持久卷]
  API --> Jobs[SQLite 媒体任务与进程内有界工作池]
  Jobs --> Sharp[Sharp 图像处理]
  DB --> Backup[版本化备份包]
  Media --> Backup
```

同源 Web/API 简化 Cookie 与移动会话；API/私密媒体都先认证。地图 SDK 从官方加载，不能因后端错误或 SDK 超时卡住全部路由。图层适配模块是本应用内部代码边界，不对外提供独立地图服务。

## 2. 目录按实际功能生长

```text
apps/web/src/
  app/                 路由、QueryClient、布局和错误边界
  features/map/        SDK loader、地图适配、城市交互
  features/footprints/  足迹与城市面板
  features/visits/      编辑器、草稿、旅行详情
  features/photos/     上传、图库、灯箱
  features/timeline/    时间轴和筛选
  features/stats/       图表与口径说明
  features/auth/       登录/会话
  features/settings/   设置、导出和恢复入口
  components/ui/       shadcn/ui 与通用组件
apps/api/src/
  app/                 配置、插件、错误、鉴权
  modules/             auth/regions/footprints/visits/photos/stats/settings/backups
  db/                  schema、连接、迁移
  workers/             媒体任务、删除回收、对账
packages/shared/       业务 schema、DTO、日期/状态规则
docs/                  规划、任务和脱敏验收证据
infra/                 Compose、HTTPS 和代理模板
scripts/               Codex 调度/检查辅助脚本
```

当前只生成文档，不创建空包。V0.1 有 web 和最小代理服务实际需求时才建立对应目录；shared 在有共享契约时建立。地图模块在 API 独立验证后可提取到 `packages/map-adapter`，平台能力在 V1.1 提取 `packages/platform`。

## 3. 前端责任

TanStack Query 管理服务器读取、缓存和 mutation；Zustand 只管少量 UI 偏好/地图面板状态，不再缓存一套权威旅行数据。选择城市可写 URL，支持直接链接和后退。地图实例、图层、事件句柄保存在适配对象/ref 中，不放序列化状态。

React mount 创建一次地图，unmount 清理监听和 destroy；开发 StrictMode 的探测 mount/unmount 单独记录，验收关注同一挂载实例不随状态重建。路由切出地图允许正确销毁，返回可再建一个实例，不用“永不销毁”伪造单次初始化。

地图适配输入 `regionId → providerAdcode → effectiveStatus`，输出选中/hover 的内部地区 id。业务模块不持有 AMap.Map、Polygon、Pixel。列表页不依赖 loader。加载错误有超时、重试和独立城市入口。

路线级懒加载编辑器、灯箱、统计图表，地图页面不用下载全部原图。缩略图分页和懒加载；相册大列表必要时虚拟化。日记采用成熟编辑器（如 Tiptap 基础扩展），实现时核对许可证、版本和包，不引入收费扩展。图表库在 V0.4 按体积/许可选择，单一库即可。

## 4. API 和数据访问

Fastify 单体，REST `/api/v1`，每个模块 routes/schema/service/repository，避免跨模块直接改表。输入和输出都用运行时 schema，生成 OpenAPI；TypeScript strict、共享 DTO 不代替运行时验证。

SQLite 持久本地磁盘，开启 foreign_keys，采用 WAL 和 busy_timeout；写事务短，图片处理、网络请求、备份压缩不放 DB 事务里。Drizzle 迁移有版本和 checksum，不在生产启动时自动 apply 破坏性迁移。单 API 实例足够，暂不做 SQLite 跨实例共享写入。

由服务器计算权威足迹和统计；小规模可查询聚合，不建 Redis。更新 footprint 缓存与相关记录放同一事务；统计可以即时 SQL，或有版本失效的缓存，不能返回跨版本分母。API 返回 `catalogVersion` 和 `rulesVersion`。

## 5. 认证和私密内容

单管理员初始化走本地 CLI/部署环境，一次创建后禁用公开注册。Argon2id 密码哈希；随机高熵会话 token，数据库仅保存 token hash。Cookie HttpOnly/Secure/SameSite=Lax，生产采用同源 `__Host-` Cookie（Path=/、无 Domain），开发 loopback 单独命名。

登录轮换会话；登录限流同时按账号与 IP，拒绝暴露账号是否存在。修改密码撤销全部旧会话。会话有空闲和绝对期限，建议 7 天/30 天，服务端执行而非前端自觉退出。

所有写请求校验 Origin 和 CSRF token；媒体/备份等下载也认证。正文结构白名单、防危险 URL、输出转义；CSP 按高德真实依赖域核验，不能为加载地图全局关闭 CSP。设置、认证、原图路径和请求 query 脱敏，日志不记录正文、EXIF GPS、password、Cookie、key/jscode。

## 6. 媒体处理和一致性

文件在 filesystem，SQLite 只存 metadata。上传流写 staging，限制字节/像素/类型，校验 checksum 和真实解码；文件名由 UUID 生成，不使用用户 filename 作路径。稳定原图先原子转存，持久 job 驱动 Sharp，进程内有界工作池建议并发 1–2，可调节。

Sharp 使用工作线程/独立 worker 隔离 JS 编排和资源占用，原生库线程数量/内存限制在 Docker 中实测。任务状态入 SQLite，重启可恢复；这不引入外部消息队列。严格限制 CPU/内存，普通 API 请求不能被图片处理长期挤占。

原图不可变、衍生图可重建；对账区分孤立文件、缺文件和未完成任务，优先隔离/恢复，不能自动清理真实原图。细节见 DATA_MODEL。

## 7. 自托管与备份

规划为 HTTPS 入口/静态 Web + API 两个主要服务，反向代理选 Nginx（高德代理）并用成熟 ACME 证书流程；也可保留服务器现有 HTTPS 入口而不抢占端口。挂载 DB、media、backups、服务器配置至宿主持久目录。

应用备份必须捕获一致数据库快照和相应原图集合；安全密钥/密码不嵌入可下载普通备份。导出包含恢复所需非秘密配置说明，秘密在部署者私密配置备份中单独保管。关闭私密缓存的公共 CDN，远端备份去处待用户确定。

## 8. 关键 ADR

| ADR | 决定及原因 | 何时重审 |
| --- | --- | --- |
| 001 | 高德 2.0 官方图层；真实能力先 PoC | M03 拾取不满足要求时 |
| 002 | Web + 统一单体 API/SQLite；小规模维护成本低 | 持续并发/数据规模明显超目标时 |
| 003 | 服务端权威；浏览器仅缓存和 UI 状态 | V1.2 离线同步 |
| 004 | 独立手动足迹与 Visit；避免误删除 | 产品规则更改时 |
| 005 | regionId 稳定 + 不可变目录快照 | 行政区变化或港澳台扩展 |
| 006 | 原图 filesystem + 持久任务/对账 | 多实例或对象存储需求出现 |
| 007 | 内部地图接口和 platform seam，不建原生双引擎 | V1.1 WebView 实证失败 |
| 008 | npm workspaces、Node 22 本机运行基础、锁文件入 Git | 依赖兼容/支持周期检查后 |

本机已确认 Node v22.22.0 和 Git 可用；库的具体版本将在 M01 读取官方文档和兼容信息后锁定，不在规划伪造安装或构建结果。
