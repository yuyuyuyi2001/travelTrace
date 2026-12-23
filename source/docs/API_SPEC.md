# 山海足迹 V1 API

2026-10-11。以下为源码已写入的实际接口，本轮仍待整体验收。前缀统一为 `/api/v1`。机器可读 OpenAPI 在最终构建后由共享 Zod schema 生成。

## 通用约定

- 同源 Cookie 会话。登录检查 Origin；其他写请求同时检查精确 Origin 与 X-CSRF-Token。CSRF 仅在页面内存中保存。
- 成功通常为 `{data: ...}`，错误为 `{error:{code,message,requestId}}`。私密响应 no-store。
- 内容实体时间戳为 Unix 毫秒，会话 expiresAt 为 ISO8601 字符串；业务日期为 day/month/year/unknown 精度结构，不带时区，不用创建时间补旅行日期。
- JSON 写请求用 expectedRevision；版本冲突 409。独立草稿同时检查 baseRevision 与 expectedDraftRevision，不存在草稿时后者为 0。
- 照片上传用 X-Idempotency-Key UUID；同键不同内容冲突。旅行创建没有幂等键，客户端串行提交。
- 未登录 401；来源或 CSRF 错误 403；不属于账号或不存在的资源 404。没有采用原草案的 If-Match 或公开静态媒体目录。

## 实际路由

| 方法与路径 | 输入与行为 |
| --- | --- |
| GET `/health/live`、`/health/ready` | 健康状态；ready 检查范围以实际响应为准 |
| GET `/runtime-config` | 公开 Web JS Key、同源地图代理地址；不含安全密钥 |
| POST `/auth/login` | username/password，返回用户和 CSRF，设置 Cookie |
| GET `/auth/session` | 当前会话 |
| POST `/auth/logout` | 撤销当前会话，204 |
| POST `/account/password` | currentPassword/newPassword，撤销全部会话 |
| GET `/regions`、`/regions/catalog` | q/provinceCode/offset/limit 查询独立目录；版本来源摘要 |
| GET `/cities`、`/footprints` | 已保存城市、有效状态和照片数 |
| POST `/cities` | `{city:{adcode,name,provinceName?}}`，确保城市存在 |
| GET `/cities/{id}` | footprint、已发布 visits、summary、photoCount；草稿另查 |
| POST `/footprints` | city/manualStatus/manualDate?/note?/expectedRevision；null 清手动源 |
| POST `/cities/{id}/cover` | photoId 或 null、expectedRevision，必须是本城市 ready 照片 |
| GET `/visits` | regionId/lifecycle，all/draft/published/deleted |
| POST `/visits` | 完整内容、regionId/lifecycle，创建旅行 |
| GET `/visits/{id}` | 旅行、正文、日期、封面、revision |
| PATCH `/visits/{id}` | 完整内容、regionId/lifecycle/expectedRevision；发布与城市转移在此完成 |
| GET `/visits/{id}/draft` | 独立草稿或 null |
| PUT `/visits/{id}/draft` | baseRevision/expectedDraftRevision/payload；payload 不含 regionId/lifecycle |
| DELETE `/visits/{id}` | expectedRevision、photos 为 trash 或 keep；软删除 |
| POST `/visits/{id}/restore` | expectedRevision，恢复并重算足迹 |
| POST `/visits/{id}/cover` | photoId 或 null、expectedRevision，本旅行 ready 照片 |
| GET `/timeline` | year/month/regionId/unknown/cursor/limit，limit 1–50，未知日期另列 |
| GET `/stats` | year/month/unknown；累计城市/覆盖/照片，筛选旅行/月度/访问排行，以 scopeNote 为准 |
| GET/PATCH `/settings` | 主题、地图模式、默认到访状态、固定时区；写需 expectedRevision |
| GET `/photos` | regionId/visitId/deleted/sort；manual 或 taken |
| POST `/photos` | 查询 regionId、visitId?；multipart 单个 file；202 后查询真实处理状态 |
| GET/PATCH/DELETE `/photos/{id}` | 元数据、caption/拍摄时间编辑、软删除；写需 expectedRevision |
| POST `/photos/{id}/retry`、`/restore` | expectedRevision，重用资源重试或恢复 |
| GET `/photos/{id}/file/{variant}` | original/thumb/display，Cookie 鉴权，不接受物理路径 |
| POST `/photos/reorder` | 完整 ready 集合 orderedIds、作用域与归属字段 |
| GET/POST `/backups` | 列表；POST 空对象创建任务 |
| GET `/backups/{id}`、`/download` | 状态/计数；ready ZIP 私密下载 |
| POST `/restore/preflight` | 上传 ZIP，只预检，不替换 |
| POST `/restore/preflight-local` | backupId，预检已有备份 |
| POST `/restore/apply` | preflightId/token/confirmation；确认文字“恢复并替换当前数据”，202 后重启 |

高德固定白名单代理 `/_AMapService` 不属于原创内容 REST API，正式启动需登录。SQLite、媒体、备份和配置不公开挂载。

## 字段和业务限制

到访等级 unvisited/passed/visited/short-stay/long-stay；旅行类型 leisure/business/family/other。有效足迹取手动源和未删除已发布旅行的最高等级，draft 不点亮。同城多次旅行只计一座城市，路过单独计数，日期不详进入待定桶。目录为 2023 版 369 个大陆城市记录单元（含自治州等）；港澳台附项和待映射记录不混入分母。

正文为 doc、heading（level 1–3）、paragraph、bulletList、orderedList、listItem、text、hardBreak 白名单 JSON，文字只允许 bold 标记。上限 100000 字符、5000 节点、32 层。共享验证器还检查日历、日期顺序等跨字段规则，JSON Schema 不能替代运行时校验。

照片默认 30 MiB/6000 万像素，JPEG/PNG/WebP。前端批次上限 100 张、并行 2 张。保留原图字节；衍生图纠正方向并去除私密元数据。上传 100% 不等于处理完成。没有提供自动永久清理回收站的界面。

备份含一致数据库快照、records.json、manifest.json、完整目录快照和原图。预检核对版本、迁移哈希、文件校验和、路径和数据库完整性，token 10 分钟有效。恢复包括备份时的账户密码哈希并撤销会话，之后使用备份时的账号密码重新登录。

核心错误包括 INVALID_INPUT、UNAUTHORIZED、FORBIDDEN、NOT_FOUND、REVISION_CONFLICT、PAYLOAD_TOO_LARGE、MAINTENANCE，及各模块固定媒体/备份错误码。实际路由、共享 schema 与最终测试证据共同构成接口依据。
