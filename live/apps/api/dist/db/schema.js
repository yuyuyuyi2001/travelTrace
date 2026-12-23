import { FOOTPRINT_STATUSES, MEDIA_JOB_STATUSES, PHOTO_STATUSES, SETTINGS_MAP_MODES, SETTINGS_THEMES, TRAVEL_TYPES, VISIT_LIFECYCLES, VISIT_STATUSES, } from '@mytravel/shared';
import { sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text, uniqueIndex, } from 'drizzle-orm/sqlite-core';
/**
 * Drizzle SQLite schema：users / regions / footprints / sessions / visits / visit_drafts /
 * app_settings / photos / media_jobs / photo import audit tables。
 * 与 `migrations.ts` 中的编号 SQL 迁移保持同一语义。
 * effectiveStatus = max(manualStatus ?? unvisited, 所有非删除 published Visit.visitStatus)。
 */
/** 由共享枚举生成 CHECK 内的字面量列表，避免两处枚举漂移。 */
function sqlList(values) {
    return values.map((value) => `'${value}'`).join(', ');
}
const FOOTPRINT_STATUS_SQL_LIST = sqlList(FOOTPRINT_STATUSES);
const VISIT_STATUS_SQL_LIST = sqlList(VISIT_STATUSES);
const TRAVEL_TYPE_SQL_LIST = sqlList(TRAVEL_TYPES);
const VISIT_LIFECYCLE_SQL_LIST = sqlList(VISIT_LIFECYCLES);
const SETTINGS_THEME_SQL_LIST = sqlList(SETTINGS_THEMES);
const SETTINGS_MAP_MODE_SQL_LIST = sqlList(SETTINGS_MAP_MODES);
const PHOTO_STATUS_SQL_LIST = sqlList(PHOTO_STATUSES);
const MEDIA_JOB_STATUS_SQL_LIST = sqlList(MEDIA_JOB_STATUSES);
export const users = sqliteTable('users', {
    id: text('id').primaryKey(),
    singletonSlot: integer('singleton_slot').notNull().unique(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    passwordChangedAt: integer('password_changed_at').notNull(),
}, (table) => [check('users_singleton_slot_check', sql `${table.singletonSlot} = 1`)]);
export const regions = sqliteTable('regions', {
    id: text('id').primaryKey(),
    adcode: text('adcode').notNull().unique(),
    name: text('name').notNull(),
    provinceName: text('province_name'),
    source: text('source', { enum: ['user-selection'] }).notNull(),
    createdAt: integer('created_at').notNull(),
}, (table) => [check('regions_source_check', sql `${table.source} = 'user-selection'`)]);
export const footprints = sqliteTable('footprints', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    regionId: text('region_id')
        .notNull()
        .references(() => regions.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    manualStatus: text('manual_status', { enum: FOOTPRINT_STATUSES }),
    manualDateJson: text('manual_date_json'),
    note: text('note'),
    coverPhotoId: text('cover_photo_id'),
    effectiveStatus: text('effective_status', { enum: FOOTPRINT_STATUSES }).notNull(),
    revision: integer('revision').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
}, (table) => [
    check('footprints_manual_status_check', sql `${table.manualStatus} is null or ${table.manualStatus} in (${sql.raw(FOOTPRINT_STATUS_SQL_LIST)})`),
    check('footprints_effective_status_check', sql `${table.effectiveStatus} in (${sql.raw(FOOTPRINT_STATUS_SQL_LIST)})`),
    check('footprints_revision_check', sql `${table.revision} >= 1`),
    uniqueIndex('footprints_user_region_unique').on(table.userId, table.regionId),
    index('footprints_user_id_idx').on(table.userId),
]);
/**
 * 会话：仅存 token 与 CSRF 的 SHA256 哈希，绝不存原 token。
 * 过期/注销可直接删除会话行；user_id 引用 users 且 RESTRICT。
 */
export const sessions = sqliteTable('sessions', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    tokenHash: text('token_hash').notNull().unique(),
    csrfSecretHash: text('csrf_secret_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    idleExpiresAt: integer('idle_expires_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    createdAt: integer('created_at').notNull(),
}, (table) => [index('sessions_user_id_idx').on(table.userId)]);
/**
 * 旅行记录。开始/结束日期各自独立保存 JSON 精度；
 * 正文以白名单 JSON 存储；软删除用 deleted_at，revision 用于乐观并发。
 */
export const visits = sqliteTable('visits', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    regionId: text('region_id')
        .notNull()
        .references(() => regions.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    title: text('title').notNull(),
    startDateJson: text('start_date_json').notNull(),
    endDateJson: text('end_date_json').notNull(),
    visitStatus: text('visit_status', { enum: VISIT_STATUSES }).notNull(),
    travelType: text('travel_type', { enum: TRAVEL_TYPES }).notNull(),
    bodyJson: text('body_json').notNull(),
    lifecycle: text('lifecycle', { enum: VISIT_LIFECYCLES }).notNull(),
    /** 封面照片；只允许同用户同旅行的 ready 照片，删除后由服务自动改选。 */
    coverPhotoId: text('cover_photo_id'),
    revision: integer('revision').notNull(),
    deletedAt: integer('deleted_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
}, (table) => [
    check('visits_visit_status_check', sql `${table.visitStatus} in (${sql.raw(VISIT_STATUS_SQL_LIST)})`),
    check('visits_travel_type_check', sql `${table.travelType} in (${sql.raw(TRAVEL_TYPE_SQL_LIST)})`),
    check('visits_lifecycle_check', sql `${table.lifecycle} in (${sql.raw(VISIT_LIFECYCLE_SQL_LIST)})`),
    check('visits_revision_check', sql `${table.revision} >= 1`),
    index('visits_user_region_idx').on(table.userId, table.regionId),
    index('visits_user_lifecycle_idx').on(table.userId, table.lifecycle, table.deletedAt),
]);
/**
 * 草稿：每条旅行至多一份独立草稿，只保存编辑中内容，不参与统计。
 * visit_id 为主键并随旅行删除级联。
 */
export const visitDrafts = sqliteTable('visit_drafts', {
    visitId: text('visit_id')
        .primaryKey()
        .references(() => visits.id, { onDelete: 'cascade', onUpdate: 'restrict' }),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    baseRevision: integer('base_revision').notNull(),
    payloadJson: text('payload_json').notNull(),
    revision: integer('revision').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
}, (table) => [
    check('visit_drafts_revision_check', sql `${table.revision} >= 1`),
    index('visit_drafts_user_idx').on(table.userId),
]);
/** 应用设置：每个用户一行；不保存任何秘密。 */
export const appSettings = sqliteTable('app_settings', {
    userId: text('user_id')
        .primaryKey()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    theme: text('theme', { enum: SETTINGS_THEMES }).notNull(),
    mapMode: text('map_mode', { enum: SETTINGS_MAP_MODES }).notNull(),
    defaultVisitStatus: text('default_visit_status', { enum: VISIT_STATUSES }).notNull(),
    timezone: text('timezone').notNull(),
    revision: integer('revision').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
}, (table) => [
    check('app_settings_theme_check', sql `${table.theme} in (${sql.raw(SETTINGS_THEME_SQL_LIST)})`),
    check('app_settings_map_mode_check', sql `${table.mapMode} in (${sql.raw(SETTINGS_MAP_MODE_SQL_LIST)})`),
    check('app_settings_default_visit_status_check', sql `${table.defaultVisitStatus} in (${sql.raw(VISIT_STATUS_SQL_LIST)})`),
    check('app_settings_revision_check', sql `${table.revision} >= 1`),
]);
/**
 * 照片：原图字节永不改写，只记录元数据与自生成资源相对路径。
 * - region_id 必填；visit_id 可空（散属城市相册）。
 * - GPS 坐标私密存储，DTO 默认不返回；gps_display_enabled 默认 false。
 * - 幂等键在 user 范围内唯一；同键同 sha/归属重试返回原照片。
 * - 软删除 deleted_at；trashed_by_visit_id 记录因删除旅行而连带回收，恢复旅行仅恢复该次。
 */
export const photos = sqliteTable('photos', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    regionId: text('region_id')
        .notNull()
        .references(() => regions.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    visitId: text('visit_id').references(() => visits.id, {
        onDelete: 'set null',
        onUpdate: 'restrict',
    }),
    originalFilename: text('original_filename').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    sha256: text('sha256').notNull(),
    status: text('status', { enum: PHOTO_STATUSES }).notNull(),
    errorCode: text('error_code'),
    caption: text('caption'),
    citySortKey: integer('city_sort_key'),
    visitSortKey: integer('visit_sort_key'),
    takenLocal: text('taken_local'),
    takenOffsetMinutes: integer('taken_offset_minutes'),
    orientation: integer('orientation'),
    gpsLat: real('gps_lat'),
    gpsLon: real('gps_lon'),
    gpsDisplayEnabled: integer('gps_display_enabled').notNull().default(0),
    relativeOriginal: text('relative_original').notNull(),
    originalStorage: text('original_storage', { enum: ['local', 'object'] })
        .notNull()
        .default('local'),
    originalProfileId: text('original_profile_id'),
    originalObjectKey: text('original_object_key'),
    relativeThumb: text('relative_thumb'),
    relativeDisplay: text('relative_display'),
    stagingPath: text('staging_path'),
    idempotencyKey: text('idempotency_key').notNull(),
    revision: integer('revision').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    trashedByVisitId: text('trashed_by_visit_id'),
}, (table) => [
    check('photos_status_check', sql `${table.status} in (${sql.raw(PHOTO_STATUS_SQL_LIST)})`),
    check('photos_bytes_check', sql `${table.bytes} >= 0`),
    check('photos_revision_check', sql `${table.revision} >= 1`),
    check('photos_original_storage_location_check', sql `(${table.originalStorage} = 'local' and ${table.originalProfileId} is null and ${table.originalObjectKey} is null) or (${table.originalStorage} = 'object' and ${table.originalProfileId} is not null and ${table.originalObjectKey} is not null)`),
    uniqueIndex('photos_user_idempotency_unique').on(table.userId, table.idempotencyKey),
    index('photos_user_region_idx').on(table.userId, table.regionId, table.deletedAt),
    index('photos_user_visit_idx').on(table.userId, table.visitId, table.deletedAt),
    index('photos_user_status_idx').on(table.userId, table.status),
]);
/**
 * 媒体处理任务：持久队列，崩溃后重拾 queued/running。
 * staging_path 记录未完成 rename 的临时文件，启动对账可恢复。
 */
export const mediaJobs = sqliteTable('media_jobs', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    photoId: text('photo_id')
        .notNull()
        .references(() => photos.id, { onDelete: 'cascade', onUpdate: 'restrict' }),
    status: text('status', { enum: MEDIA_JOB_STATUSES }).notNull(),
    attempts: integer('attempts').notNull(),
    errorCode: text('error_code'),
    stagingPath: text('staging_path'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
}, (table) => [
    check('media_jobs_status_check', sql `${table.status} in (${sql.raw(MEDIA_JOB_STATUS_SQL_LIST)})`),
    check('media_jobs_attempts_check', sql `${table.attempts} >= 0`),
    index('media_jobs_status_idx').on(table.status, table.createdAt),
    index('media_jobs_photo_idx').on(table.photoId),
]);
/** OSS 导入批次的稳定清单身份与逐项结果；失败回执也可审计，不代表照片 ready。 */
export const photoImportBatches = sqliteTable('photo_import_batches', {
    batchId: text('batch_id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'restrict', onUpdate: 'restrict' }),
    manifestSha256: text('manifest_sha256').notNull().unique(),
    sourceManifestSha256: text('source_manifest_sha256').notNull(),
    status: text('status', { enum: ['completed', 'failed'] }).notNull(),
    photoIdsJson: text('photo_ids_json').notNull(),
    visitIdsJson: text('visit_ids_json').notNull(),
    regionMappingsJson: text('region_mappings_json').notNull(),
    insertedCount: integer('inserted_count').notNull(),
    reusedCount: integer('reused_count').notNull(),
    conflictCount: integer('conflict_count').notNull(),
    failedCount: integer('failed_count').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
}, (table) => [
    check('photo_import_batches_status_check', sql `${table.status} in ('completed', 'failed')`),
    check('photo_import_batches_manifest_hash_check', sql `${table.batchId} = ${table.manifestSha256} and length(${table.batchId}) = 64 and ${table.batchId} not glob '*[^a-f0-9]*' and length(${table.sourceManifestSha256}) = 64 and ${table.sourceManifestSha256} not glob '*[^a-f0-9]*'`),
    check('photo_import_batches_counts_check', sql `${table.insertedCount} >= 0 and ${table.reusedCount} >= 0 and ${table.conflictCount} >= 0 and ${table.failedCount} >= 0`),
    index('photo_import_batches_user_idx').on(table.userId, table.createdAt),
]);
/** 每个批次每张照片一行；photo_id 无外键，以便保留冲突/失败项的回执。 */
export const photoImportItems = sqliteTable('photo_import_items', {
    batchId: text('batch_id')
        .notNull()
        .references(() => photoImportBatches.batchId, { onDelete: 'cascade', onUpdate: 'restrict' }),
    photoId: text('photo_id').notNull(),
    sourceRegionId: text('source_region_id').notNull(),
    resolvedRegionId: text('resolved_region_id'),
    visitId: text('visit_id'),
    status: text('status', { enum: ['inserted', 'reused', 'conflict', 'failed'] }).notNull(),
    errorCode: text('error_code'),
    createdAt: integer('created_at').notNull(),
}, (table) => [
    uniqueIndex('photo_import_items_batch_photo_unique').on(table.batchId, table.photoId),
    index('photo_import_items_photo_idx').on(table.photoId),
    check('photo_import_items_status_check', sql `${table.status} in ('inserted', 'reused', 'conflict', 'failed')`),
    check('photo_import_items_error_code_check', sql `${table.errorCode} is null or (${table.errorCode} not glob '*[^A-Z0-9_]*' and length(${table.errorCode}) > 0)`),
]);
//# sourceMappingURL=schema.js.map