import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database, { type Database as SqliteConnection } from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { applyMigrations } from './migrations.js';
import * as schema from './schema.js';

/** 内存库标记；除此之外都按文件路径处理。 */
export const MEMORY_DATABASE = ':memory:';

export interface DatabaseHandle {
  readonly sqlite: SqliteConnection;
  readonly db: BetterSQLite3Database<typeof schema>;
  close(): void;
}

/**
 * 打开 SQLite 数据库工厂：
 * - 接收明确 filename（可为 `:memory:`），文件路径需要时创建父目录。
 * - 设置 foreign_keys=ON、busy_timeout=5000；WAL 在内存库自动降级为 memory。
 * - 初始化时自动应用迁移；迁移失败关闭句柄并抛出，避免留下半开连接。
 * 不自动创建账户/示例足迹，也不主动打开用户真实数据库。
 */
export function openDatabase(filename: string): DatabaseHandle {
  if (filename !== MEMORY_DATABASE) {
    mkdirSync(dirname(filename), { recursive: true });
  }

  const sqlite = new Database(filename);
  try {
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('journal_mode = WAL');
    applyMigrations(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }

  const db = drizzle(sqlite, { schema });

  return {
    sqlite,
    db,
    close() {
      sqlite.close();
    },
  };
}
