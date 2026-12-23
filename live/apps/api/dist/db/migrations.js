import { createHash } from 'node:crypto';
export const MIGRATION_JOURNAL_TABLE = 'schema_migration_journal';
/**
 * 001：足迹存储底座（users / regions / footprints）。
 * 与 `schema.ts` 的 Drizzle 定义保持同一语义。
 */
const INIT_FOOTPRINT_STORAGE_SQL = `
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  singleton_slot INTEGER NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  password_changed_at INTEGER NOT NULL,
  CONSTRAINT users_singleton_slot_check CHECK (singleton_slot = 1)
);

CREATE TABLE regions (
  id TEXT PRIMARY KEY NOT NULL,
  adcode TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CONSTRAINT regions_source_check CHECK (source = 'user-selection')
);

CREATE TABLE footprints (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  manual_status TEXT,
  effective_status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT footprints_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT footprints_region_id_regions_id_fk
    FOREIGN KEY (region_id) REFERENCES regions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT footprints_manual_status_check
    CHECK (manual_status IS NULL OR manual_status IN ('unvisited', 'passed', 'visited', 'short-stay', 'long-stay')),
  CONSTRAINT footprints_effective_status_check
    CHECK (effective_status IN ('unvisited', 'passed', 'visited', 'short-stay', 'long-stay')),
  CONSTRAINT footprints_revision_check CHECK (revision >= 1)
);

CREATE UNIQUE INDEX footprints_user_region_unique ON footprints (user_id, region_id);
CREATE INDEX footprints_user_id_idx ON footprints (user_id);
`;
/**
 * 002：会话表（sessions）。只存 token/CSRF 的 SHA256，原 token 仅在 Cookie。
 * 与 `schema.ts` 的 Drizzle 定义保持同一语义。
 */
const ADD_SESSIONS_SQL = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_secret_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CONSTRAINT sessions_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);
`;
/**
 * 003：旅行 / 草稿 / 设置，以及足迹与地区的扩展列。
 * - regions 增加可空 province_name。
 * - footprints 增加 manual_date_json / note / cover_photo_id（封面照片表下一批再加，此处仅可空 TEXT）。
 * - visits / visit_drafts / app_settings 新建。
 * 与 `schema.ts` 的 Drizzle 定义保持同一语义。
 */
const ADD_VISITS_AND_SETTINGS_SQL = `
ALTER TABLE regions ADD COLUMN province_name TEXT;

ALTER TABLE footprints ADD COLUMN manual_date_json TEXT;
ALTER TABLE footprints ADD COLUMN note TEXT;
ALTER TABLE footprints ADD COLUMN cover_photo_id TEXT;

CREATE TABLE visits (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_date_json TEXT NOT NULL,
  end_date_json TEXT NOT NULL,
  visit_status TEXT NOT NULL,
  travel_type TEXT NOT NULL,
  body_json TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  revision INTEGER NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT visits_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT visits_region_id_regions_id_fk
    FOREIGN KEY (region_id) REFERENCES regions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT visits_visit_status_check
    CHECK (visit_status IN ('passed', 'visited', 'short-stay', 'long-stay')),
  CONSTRAINT visits_travel_type_check
    CHECK (travel_type IN ('leisure', 'business', 'family', 'other')),
  CONSTRAINT visits_lifecycle_check
    CHECK (lifecycle IN ('draft', 'published')),
  CONSTRAINT visits_revision_check CHECK (revision >= 1)
);

CREATE INDEX visits_user_region_idx ON visits (user_id, region_id);
CREATE INDEX visits_user_lifecycle_idx ON visits (user_id, lifecycle, deleted_at);

CREATE TABLE visit_drafts (
  visit_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT visit_drafts_visit_id_visits_id_fk
    FOREIGN KEY (visit_id) REFERENCES visits(id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT visit_drafts_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT visit_drafts_revision_check CHECK (revision >= 1)
);

CREATE INDEX visit_drafts_user_idx ON visit_drafts (user_id);

CREATE TABLE app_settings (
  user_id TEXT PRIMARY KEY NOT NULL,
  theme TEXT NOT NULL,
  map_mode TEXT NOT NULL,
  default_visit_status TEXT NOT NULL,
  timezone TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT app_settings_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT app_settings_theme_check
    CHECK (theme IN ('system', 'light', 'dark')),
  CONSTRAINT app_settings_map_mode_check
    CHECK (map_mode IN ('district', 'standard')),
  CONSTRAINT app_settings_default_visit_status_check
    CHECK (default_visit_status IN ('passed', 'visited', 'short-stay', 'long-stay')),
  CONSTRAINT app_settings_revision_check CHECK (revision >= 1)
);
`;
/**
 * 004：照片与媒体任务表，以及 visits 的封面列。
 * - visits 增加可空 cover_photo_id（同用户同旅行 ready 照片，由服务校验）。
 * - photos：原图不改写，仅元数据与自生成相对路径；幂等键 user 内唯一；软删除 + 旅行连带回收标记。
 * - media_jobs：持久处理队列，staging_path 支持崩溃对账。
 * 与 `schema.ts` 的 Drizzle 定义保持同一语义。
 */
const ADD_PHOTOS_AND_MEDIA_JOBS_SQL = `
ALTER TABLE visits ADD COLUMN cover_photo_id TEXT;

CREATE TABLE photos (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  visit_id TEXT,
  original_filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  caption TEXT,
  city_sort_key INTEGER,
  visit_sort_key INTEGER,
  taken_local TEXT,
  taken_offset_minutes INTEGER,
  orientation INTEGER,
  gps_lat REAL,
  gps_lon REAL,
  gps_display_enabled INTEGER NOT NULL DEFAULT 0,
  relative_original TEXT NOT NULL,
  relative_thumb TEXT,
  relative_display TEXT,
  staging_path TEXT,
  idempotency_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  trashed_by_visit_id TEXT,
  CONSTRAINT photos_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT photos_region_id_regions_id_fk
    FOREIGN KEY (region_id) REFERENCES regions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT photos_visit_id_visits_id_fk
    FOREIGN KEY (visit_id) REFERENCES visits(id) ON UPDATE RESTRICT ON DELETE SET NULL,
  CONSTRAINT photos_status_check
    CHECK (status IN ('processing', 'ready', 'failed')),
  CONSTRAINT photos_bytes_check CHECK (bytes >= 0),
  CONSTRAINT photos_revision_check CHECK (revision >= 1)
);

CREATE UNIQUE INDEX photos_user_idempotency_unique ON photos (user_id, idempotency_key);
CREATE INDEX photos_user_region_idx ON photos (user_id, region_id, deleted_at);
CREATE INDEX photos_user_visit_idx ON photos (user_id, visit_id, deleted_at);
CREATE INDEX photos_user_status_idx ON photos (user_id, status);

CREATE TABLE media_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  error_code TEXT,
  staging_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  CONSTRAINT media_jobs_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT media_jobs_photo_id_photos_id_fk
    FOREIGN KEY (photo_id) REFERENCES photos(id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT media_jobs_status_check
    CHECK (status IN ('queued', 'running', 'finished', 'failed')),
  CONSTRAINT media_jobs_attempts_check CHECK (attempts >= 0)
);

CREATE INDEX media_jobs_status_idx ON media_jobs (status, created_at);
CREATE INDEX media_jobs_photo_idx ON media_jobs (photo_id);
`;
/**
 * 005：为照片增加原图存储定位。旧记录保持 local，旧迁移 SQL/hash 不变。
 * 最后一列的 CHECK 同时约束 profile/key 与 storage 类型，兼容 SQLite 增量迁移。
 */
const ADD_ORIGINAL_STORAGE_LOCATION_SQL = `
ALTER TABLE photos
  ADD COLUMN original_storage TEXT NOT NULL DEFAULT 'local'
  CHECK (original_storage IN ('local', 'object'));

ALTER TABLE photos ADD COLUMN original_profile_id TEXT;

ALTER TABLE photos
  ADD COLUMN original_object_key TEXT
  CHECK (
    (original_storage = 'local' AND original_profile_id IS NULL AND original_object_key IS NULL)
    OR
    (original_storage = 'object' AND original_profile_id IS NOT NULL AND original_object_key IS NOT NULL)
  );
`;
/** 006：历史 OSS 照片导入批次及逐项结果，所有元数据与照片行同库快照。 */
const ADD_PHOTO_IMPORT_AUDIT_SQL = `
CREATE TABLE photo_import_batches (
  batch_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL UNIQUE,
  source_manifest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  photo_ids_json TEXT NOT NULL,
  visit_ids_json TEXT NOT NULL,
  region_mappings_json TEXT NOT NULL,
  inserted_count INTEGER NOT NULL,
  reused_count INTEGER NOT NULL,
  conflict_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT photo_import_batches_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT photo_import_batches_status_check
    CHECK (status IN ('completed', 'failed')),
  CONSTRAINT photo_import_batches_manifest_hash_check
    CHECK (
      batch_id = manifest_sha256
      AND length(batch_id) = 64 AND batch_id NOT GLOB '*[^a-f0-9]*'
      AND length(source_manifest_sha256) = 64 AND source_manifest_sha256 NOT GLOB '*[^a-f0-9]*'
    ),
  CONSTRAINT photo_import_batches_counts_check
    CHECK (inserted_count >= 0 AND reused_count >= 0 AND conflict_count >= 0 AND failed_count >= 0)
);

CREATE INDEX photo_import_batches_user_idx ON photo_import_batches (user_id, created_at);

CREATE TABLE photo_import_items (
  batch_id TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  source_region_id TEXT NOT NULL,
  resolved_region_id TEXT,
  visit_id TEXT,
  status TEXT NOT NULL,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  CONSTRAINT photo_import_items_batch_id_photo_import_batches_batch_id_fk
    FOREIGN KEY (batch_id) REFERENCES photo_import_batches(batch_id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT photo_import_items_status_check
    CHECK (status IN ('inserted', 'reused', 'conflict', 'failed')),
  CONSTRAINT photo_import_items_error_code_check
    CHECK (error_code IS NULL OR (error_code NOT GLOB '*[^A-Z0-9_]*' AND length(error_code) > 0))
);

CREATE UNIQUE INDEX photo_import_items_batch_photo_unique ON photo_import_items (batch_id, photo_id);
CREATE INDEX photo_import_items_photo_idx ON photo_import_items (photo_id);
`;
export const MIGRATIONS = [
    { number: 1, name: 'init_footprint_storage', sql: INIT_FOOTPRINT_STORAGE_SQL },
    { number: 2, name: 'add_sessions', sql: ADD_SESSIONS_SQL },
    { number: 3, name: 'add_visits_and_settings', sql: ADD_VISITS_AND_SETTINGS_SQL },
    { number: 4, name: 'add_photos_and_media_jobs', sql: ADD_PHOTOS_AND_MEDIA_JOBS_SQL },
    { number: 5, name: 'add_original_storage_location', sql: ADD_ORIGINAL_STORAGE_LOCATION_SQL },
    { number: 6, name: 'add_photo_import_audit', sql: ADD_PHOTO_IMPORT_AUDIT_SQL },
];
export class MigrationError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'MigrationError';
        this.code = code;
    }
}
export function hashMigrationSql(sql) {
    return createHash('sha256').update(sql, 'utf8').digest('hex');
}
/**
 * 应用迁移：
 * - 先建立 journal 表（若不存在）。
 * - 已执行迁移必须存在于当前迁移集合，且名称与 SHA256 完全一致，否则拒绝打开。
 * - 未知编号（含更高版本）拒绝打开，绝不静默改写已执行记录。
 * - 未执行迁移在单个事务内执行 DDL 并写入 journal，失败整体回滚。
 */
export function applyMigrations(sqlite) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS ${MIGRATION_JOURNAL_TABLE} (
      number INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );`);
    const appliedRows = sqlite
        .prepare(`SELECT number, name, sha256 FROM ${MIGRATION_JOURNAL_TABLE} ORDER BY number`)
        .all();
    const knownByNumber = new Map(MIGRATIONS.map((migration) => [migration.number, migration]));
    for (const row of appliedRows) {
        const known = knownByNumber.get(row.number);
        if (!known) {
            throw new MigrationError('MIGRATION_UNKNOWN_VERSION', `数据库包含未知的迁移版本 ${row.number}，拒绝打开`);
        }
        if (known.name !== row.name || hashMigrationSql(known.sql) !== row.sha256) {
            throw new MigrationError('MIGRATION_HASH_MISMATCH', `迁移 ${row.number} 的校验值不一致，拒绝打开`);
        }
    }
    const appliedNumbers = new Set(appliedRows.map((row) => row.number));
    const pending = MIGRATIONS.filter((migration) => !appliedNumbers.has(migration.number));
    if (pending.length === 0) {
        return;
    }
    const runPending = sqlite.transaction(() => {
        const insertJournal = sqlite.prepare(`INSERT INTO ${MIGRATION_JOURNAL_TABLE} (number, name, sha256, applied_at) VALUES (?, ?, ?, ?)`);
        for (const migration of pending) {
            sqlite.exec(migration.sql);
            insertJournal.run(migration.number, migration.name, hashMigrationSql(migration.sql), Date.now());
        }
    });
    runPending();
}
//# sourceMappingURL=migrations.js.map