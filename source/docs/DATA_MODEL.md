# 数据模型、事务与资产可靠性

日期：2026-10-11。V1数据库代码已写入，待统一验收。字段采用SQLite TEXT/INTEGER，JSON保存为TEXT并在应用层验证；UUID由服务器生成，实体时间戳为UTC毫秒INTEGER。以下保留设计解释，实际表/列以apps/api/src/db/schema.ts与migrations.ts为准。

实际表为users、regions、footprints、sessions、visits、visit_drafts、app_settings、photos、media_jobs及迁移日志。迁移001/002保留，003加入旅行/独立草稿/手动日期备注/设置，004加入照片/任务和封面。regions保存用户选择的adcode/name/province_name与稳定UUID；独立369单元目录为共享代码中的版本化数据，不另创建RegionCatalog/Revision/Alias表。备份任务及预检清单保存于私密备份目录，不存在单独BackupJob表。

footprints手动状态null仅清除手动源，有效状态由已发布非删除旅行与手动源取最高等级。published独立草稿含baseRevision及自身revision，不改发布正文；所有写版本冲突409。旅行移动、照片归属、封面修复和足迹重算使用事务。删除采用deleted_at与trashed_by_visit_id等因果标记，恢复旅行不会恢复之前单独删除的照片。没有自动永久删除原图。

原图按安全相对路径保存并记录SHA256；数据库只保存路径和私密元数据。Sharp衍生图可以重建。备份带一致SQLite快照、原图、记录JSON与完整目录快照，恢复维护和进程退出后由启动入口应用pending恢复。最终真实恢复与数据库重开证据见V1_EXECUTION.md。

## 1. 实体关系

```mermaid
erDiagram
  User ||--o{ Session : has
  User ||--o{ CityFootprint : marks
  User ||--o{ Visit : writes
  User ||--o{ Photo : owns
  User ||--|| AppSettings : configures
  AdministrativeRegion ||--o{ RegionRevision : versions
  RegionCatalog ||--o{ RegionRevision : contains
  AdministrativeRegion ||--o{ CityFootprint : related
  AdministrativeRegion ||--o{ Visit : related
  AdministrativeRegion ||--o{ Photo : related
  Visit o|--o{ Photo : groups
  Photo ||--o{ MediaJob : processes
  Visit ||--o{ VisitDraft : drafts
```

额外的 Session、RegionCatalog/Revision/CodeAlias、VisitDraft、MediaJob/MediaAsset、BackupJob 是会话/目录/草稿/资产一致性需要，不是提前构建路线系统。

## 2. 核心字段

### User / Session

| 字段 | 类型与约束 |
| --- | --- |
| User.id / singletonSlot | TEXT PK；INTEGER NOT NULL UNIQUE CHECK=1，保证单管理员 |
| username / passwordHash | TEXT NOT NULL，规范化 username UNIQUE；Argon2id 编码哈希，不存明文 |
| createdAt / updatedAt / passwordChangedAt | INTEGER NOT NULL |
| Session.id / userId | TEXT PK；FK User RESTRICT |
| tokenHash | TEXT NOT NULL UNIQUE，存随机 token 的 hash |
| csrfSecretHash / expiresAt / idleExpiresAt / lastSeenAt / createdAt | TEXT/INTEGER NOT NULL，CSRF 校验机制选择后校准字段 |
| revokedAt | INTEGER nullable |

Session 索引 userId、expiresAt；注销删除/撤销会话。User 不提供删除 API，不自动级联清空资产。

### AdministrativeRegion / RegionCatalog / RegionRevision / RegionCodeAlias

| 实体 | 字段与规则 |
| --- | --- |
| AdministrativeRegion | id TEXT PK；identitySource TEXT、identityRef TEXT 可空（如 Wikidata QID）；createdAt；不存高德边界；业务外键都指向该稳定 id |
| RegionCatalog | version TEXT PK；sourceUrl/license/sourceVersion/retrievedAt/publishedAt/checksum/scopePolicy TEXT；reviewStatus draft/approved；统计/各省数量和修订说明 JSON |
| RegionRevision | catalogVersion + regionId 复合 PK/FK；name/shortName/pinyin/aliasesJson/kind/scope TEXT；parentRegionId/provinceRegionId；recordable/coverageEligible INTEGER BOOL；validFrom/validTo；来源信息；centerLon/Lat 可空、centerCRS/source 可空 |
| RegionCodeAlias | id TEXT PK；regionId FK；provider/system/code/catalogVersion TEXT；validFrom/To；isPrimary BOOL；UNIQUE(provider,code,catalogVersion) |
| RegionRelation（后续实际变化才加入） | oldRegionId/newRegionId、relation rename/merge/split、生效日、出处；不自动改用户数据 |

RegionRevision 所属省/父级用 `(catalogVersion, regionId)` 复合 FK 指向同目录；顶层 parent 可空。中心点必须来自授权主数据或自行定义，不能把高德查询结果随意持久化。可不存中心，定位时查询当前选中城市。

目录内主 adcode 的唯一性由部分唯一索引保证；特殊地区多代码用 alias，禁止直接整数截码。索引 (catalogVersion,name)、(catalogVersion,provinceRegionId,recordable)、(catalogVersion,scope,coverageEligible)，搜索规模小，用规范化名字/别名索引即可，不引入搜索服务。

### CityFootprint

| 字段 | 类型与约束 |
| --- | --- |
| id / userId / regionId | TEXT PK；FK User/AdministrativeRegion RESTRICT；UNIQUE(userId,regionId) |
| manualStatus | TEXT nullable CHECK 属于五种状态；null 表示无手动声明 |
| manualDatePrecision / manualYear / manualMonth / manualDay | TEXT + INTEGER nullable，按 PRD 精度 CHECK；manualStatus null 时日期也为空 |
| manualNote | TEXT nullable，长度验证 |
| effectiveStatus | TEXT NOT NULL，可再计算缓存，由服务端事务更新 |
| coverPhotoId | TEXT nullable，FK Photo，SET NULL；服务端验证同用户同城市 ready |
| revision / createdAt / updatedAt | INTEGER NOT NULL，revision 从 1 开始 |

索引 (userId,effectiveStatus)、(userId,updatedAt)。Visit 数量/首次/最近可由查询获得，先不存多套可能失配的聚合字段；若性能需要缓存，必须有重算测试。

### Visit / VisitDraft

| 字段 | 类型与约束 |
| --- | --- |
| id / userId / regionId | TEXT PK，FK RESTRICT；增加 UNIQUE(id,userId,regionId) 供媒体复合外键 |
| title | TEXT NOT NULL，1–120 字，空白不算有效标题 |
| startPrecision/year/month/day、endPrecision/year/month/day | 精度 TEXT，数字 INTEGER 可空；unknown 清空全部数字；开始/结束各自校验 |
| visitStatus / travelType | TEXT CHECK；visitStatus 必须 passed/visited/short_stay/long_stay，旅行不带 unvisited |
| bodyJson / bodySchemaVersion / bodyPlainText | TEXT JSON / INTEGER / TEXT；只准白名单节点，plainText 用于搜索摘要 |
| lifecycle | draft/published；删除用 deletedAt，不混入发布状态 |
| coverPhotoId | FK Photo 可空 SET NULL；只能 ready 且同 visit |
| revision / createdAt / updatedAt / publishedAt / deletedAt | INTEGER，后两者可空 |
| VisitDraft | id、visitId FK CASCADE、userId；baseRevision、draftJson、revision、updatedAt；UNIQUE(visitId,userId)；编辑现有 published 的未提交内容独立保存 |

索引 (userId,regionId,deletedAt,lifecycle)、(userId,lifecycle,startYear,startMonth,startDay,id)、(userId,updatedAt)。日期范围合法性由服务验证，DB CHECK 保证精度字段形状。跨城市移动同步媒体 regionId 和封面，处理复合 FK 时同事务/延迟校验；Drizzle 实现时实测，不假设 ORM 自动支持所有约束选项。

### Photo / MediaAsset / MediaJob

| 实体 | 字段与约束 |
| --- | --- |
| Photo | id/userId/regionId TEXT；visitId TEXT nullable；originalName TEXT；contentType TEXT；byteSize/width/height INTEGER；sha256 TEXT；lifecycle staged/processing/ready/failed；errorCode；caption；citySortKey/visitSortKey INTEGER；createdAt/updatedAt/deletedAt INTEGER；revision INTEGER |
| 拍摄元数据 | takenLocal TEXT nullable、takenOffsetMinutes INTEGER nullable、takenPrecision/source TEXT、takenUtc INTEGER nullable；exifOrientation INTEGER；gpsLat/gpsLon REAL nullable、gpsCRS（EXIF 原始为 WGS84）、gpsDisplayEnabled BOOL 默认 false |
| MediaAsset | id/photoId FK RESTRICT；variant original/thumb/display；relativePath TEXT UNIQUE；mime/width/height/byteSize/sha256；state pending/ready/quarantined；UNIQUE(photoId,variant) |
| MediaJob | id/photoId FK RESTRICT；kind/process/delete/restore/rebuild；status queued/running/succeeded/failed；attemptCount/nextAttemptAt/leaseExpiresAt；lastErrorCode；createdAt/updatedAt；禁止正文/密钥日志 |

Photo.userId/regionId 用稳定外键 RESTRICT；非空 visitId 用 `(visitId,userId,regionId)` 复合 FK 确保同用户/城市。空 visitId 不受该复合约束。city/visit 封面跨表环依赖先建表后迁移约束，写操作验证成员关系，加入专门集成测试。

索引 (userId,regionId,deletedAt,lifecycle,citySortKey,id)、(visitId,deletedAt,visitSortKey,id)、(userId,takenLocal,id)、(userId,sha256)、MediaJob(status,nextAttemptAt)。hash 用于完整性/重复提示，不自动跨记录去重原图或悄悄删除用户重复上传。

### AppSettings / BackupJob / 幂等与迁移

AppSettings：userId TEXT PK/FK、theme/mapPreferencesJson/timezone、activeCatalogVersion FK、revision/updatedAt。JSON 有 schemaVersion；不能存安全密钥。

BackupJob：id/userId/kind/status/archivePath/checksum/schemaVersion/catalogVersion/createdAt/completedAt/errorCode，结果仅授权下载；容量/保留策略服务器配置。IdempotencyRecord：(userId,route,key) UNIQUE，requestHash/resourceId/response摘要/expiresAt，不存敏感完整请求。

SchemaMigration：编号、名称、checksum、appliedAt；地区目录版本与 DB schema 版本、编辑器 schema 版本、导出 formatVersion 独立管理。

## 3. 删除、事务和并发

| 操作 | 原子范围与删除规则 |
| --- | --- |
| 修改手动足迹 | 检查 revision → 修改 manual 字段 → 根据已发布旅行重算 effectiveStatus → 增 revision |
| 发布/编辑/软删除/恢复旅行 | Visit/Draft、受影响城市状态、相关照片软删除标记/封面、revision；单事务，不包含文件 IO |
| 删除旅行 | 默认提示“相关照片移入回收站”，支持仅删除旅行并保留照片到城市相册的明确选项；两种动作独立参数/测试 |
| 删除/恢复照片 | 修改 deletedAt、更新城市/旅行封面、创建持久回收/恢复任务；不立即 unlink 原图 |
| 调整排序或封面 | 验证作用域和所有 id、检查 revision，整批事务；重复 id 拒绝 |
| 移动旅行城市 | Visit、全部所属 Photo.regionId、旧/新足迹、封面修复同事务；失败全部回滚 |
| 目录切换 | 已审定新目录、差异报告、用户数据映射副本验证后切 activeCatalogVersion；不篡改稳定记录 id |

软删除会排除统计/列表，回收站默认保留 30 天；到期只标记“可清理”，不擅自对真实原图执行永久删除。FK CASCADE 仅用于草稿/可重建辅助内容。原图、用户、地区无无条件级联删除。

并发采用整数 revision/If-Match，更新 SQL 条件包含旧 revision，0 行则 409。幂等只在用户/路由范围生效，重用相同 key 不同请求 409。

## 4. 文件与 DB 一致性状态机

1. 流式上传到 `staging/<uuid>.part`，限制大小和像素；确认内容格式、checksum 和元数据。
2. 写 staged Photo/MediaAsset + queued job；将原图原子 rename 到同卷 `originals/<uuid>`。rename 前后崩溃由 job 和 staged 对账恢复，不把半文件设为 ready。
3. worker 获取可超时 lease；衍生图写临时路径，方向纠正/去 EXIF/编码完成后原子 rename。
4. 一个短事务把 assets/Photo 设 ready、job 成功。ready 只能在必需文件齐全且 checksum 可核验时出现。
5. 崩溃/重启扫描过期 running job，校验已有文件，再幂等重试；不能重复计数或覆盖不可变原图。
6. 对账只隔离孤立文件并生成报告；真实文件缺失显示修复状态，备份恢复/衍生图重建。临时残留清理有限定目录/时间范围，绝不泛化为清空 media。

同卷 rename 与 fsync 的平台行为需 Windows/Linux 故障测试；不能以“用了事务”声称 DB 和文件天然原子。

## 5. 导出和恢复

建议备份容器格式 tar.gz（需要时外部加密），内含：

```text
manifest.json           formatVersion/appVersion/dbSchemaVersion/catalogVersion
database.sqlite         SQLite 一致快照
records.json            版本化原创数据与媒体元数据交换格式
regions/catalog.json    当前授权地区快照及必要历史身份/映射
media/originals/         完整原图
media/derived/           可选衍生图
checksums.sha256         所有内容校验
config/restore-notes.json 非秘密配置说明
```

安全密钥、会话、密码明文不导出；DB 快照本身可能含账户哈希等敏感数据，备份作为私密资产处理。恢复后撤销全部 Session、重新初始化安全配置。会话表在导出副本中清空，不修改源 DB。

备份先阻止新的资产变更并让正在提交的任务达到一致点；获取 SQLite backup API 快照，建立不可变原图引用清单（含回收站中仍被引用的原图）并锁定对应文件，随后复制/压缩。单独复制活跃 DB 主文件会漏 WAL，禁止作为正式方案。

恢复先在新目录解包，拒绝路径穿越、符号链接、压缩炸弹、不支持版本；校验 checksum、foreign_key_check、integrity_check、原图数/hash/大小与记录计数。必要迁移只作用于副本。提供差异/容量报告，真实覆盖须用户确认，原实例保留回滚副本。原图 checksum 一致是 V1.0 发布门槛。

## 6. Journey 扩展

当前 Visit = 单个城市的一次访问。未来 Journey(id,userId,title,start/end) 和 JourneyStop(id,journeyId,regionId,visitId,ordinal,arrival/departure) 引用现有 Visit 与稳定 regionId；Photo 保持 visit 归属。路线/轨迹是独立可选实体，不能现在给所有 Visit 添加空 Journey 表或假路线。
