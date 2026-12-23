import { createHash } from 'node:crypto';
import type { Database as SqliteConnection } from 'better-sqlite3';

/**
 * 不可变编号 SQL 迁移。SQL 直接内嵌，编译产物无需另复制 .sql 文件。
 * 迁移一旦发布不得修改；journal 会记录名称与 SHA256，后续打开时校验。
 */
export interface Migration {
  readonly number: number;
  readonly name: string;
  readonly sql: string;
}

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

export const MIGRATIONS: readonly Migration[] = [
  { number: 1, name: 'init_footprint_storage', sql: INIT_FOOTPRINT_STORAGE_SQL },
  { number: 2, name: 'add_sessions', sql: ADD_SESSIONS_SQL },
  { number: 3, name: 'add_visits_and_settings', sql: ADD_VISITS_AND_SETTINGS_SQL },
  { number: 4, name: 'add_photos_and_media_jobs', sql: ADD_PHOTOS_AND_MEDIA_JOBS_SQL },
];

export type MigrationErrorCode =
  | 'MIGRATION_HASH_MISMATCH'
  | 'MIGRATION_UNKNOWN_VERSION';

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;

  constructor(code: MigrationErrorCode, message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

export function hashMigrationSql(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

interface JournalRow {
  readonly number: number;
  readonly name: string;
  readonly sha256: string;
}

/**
 * 应用迁移：
 * - 先建立 journal 表（若不存在）。
 * - 已执行迁移必须存在于当前迁移集合，且名称与 SHA256 完全一致，否则拒绝打开。
 * - 未知编号（含更高版本）拒绝打开，绝不静默改写已执行记录。
 * - 未执行迁移在单个事务内执行 DDL 并写入 journal，失败整体回滚。
 */
export function applyMigrations(sqlite: SqliteConnection): void {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS ${MIGRATION_JOURNAL_TABLE} (
      number INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );`,
  );

  const appliedRows = sqlite
    .prepare(`SELECT number, name, sha256 FROM ${MIGRATION_JOURNAL_TABLE} ORDER BY number`)
    .all() as JournalRow[];

  const knownByNumber = new Map(MIGRATIONS.map((migration) => [migration.number, migration]));
  for (const row of appliedRows) {
    const known = knownByNumber.get(row.number);
    if (!known) {
      throw new MigrationError(
        'MIGRATION_UNKNOWN_VERSION',
        `数据库包含未知的迁移版本 ${row.number}，拒绝打开`,
      );
    }
    if (known.name !== row.name || hashMigrationSql(known.sql) !== row.sha256) {
      throw new MigrationError(
        'MIGRATION_HASH_MISMATCH',
        `迁移 ${row.number} 的校验值不一致，拒绝打开`,
      );
    }
  }

  const appliedNumbers = new Set(appliedRows.map((row) => row.number));
  const pending = MIGRATIONS.filter((migration) => !appliedNumbers.has(migration.number));
  if (pending.length === 0) {
    return;
  }

  const runPending = sqlite.transaction(() => {
    const insertJournal = sqlite.prepare(
      `INSERT INTO ${MIGRATION_JOURNAL_TABLE} (number, name, sha256, applied_at) VALUES (?, ?, ?, ?)`,
    );
    for (const migration of pending) {
      sqlite.exec(migration.sql);
      insertJournal.run(
        migration.number,
        migration.name,
        hashMigrationSql(migration.sql),
        Date.now(),
      );
    }
  });

  runPending();
}
