import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  BACKUP_APP_VERSION,
  BACKUP_FORMAT_VERSION,
  CATALOG_META,
  CITY_CATALOG,
  RESTORE_PREFLIGHT_TTL_MS,
  backupManifestSchema,
  type BackupDto,
  type BackupCreateResult,
  type BackupManifest,
  type RecordCounts,
  type RestoreApplyInput,
  type RestoreApplyResult,
  type RestorePreflightDto,
} from '@mytravel/shared';
import archiver from 'archiver';
import Database, { type Database as SqliteConnection } from 'better-sqlite3';
import { open as openZip, type Entry, type ZipFile } from 'yauzl';
import { findRepoRoot, type AppConfig } from '../config.js';
import type { DatabaseHandle } from '../db/database.js';
import { MIGRATIONS, hashMigrationSql } from '../db/migrations.js';
import type { MaintenanceLock } from './maintenance.js';

/**
 * 备份 / 恢复核心服务。
 *
 * 一致性：
 * - 备份在维护锁内、等待 active 操作到一致点后，用 SQLite Online Backup 生成一致快照；
 *   绝不单复制活跃主 DB（会漏 WAL）。
 * - 恢复采用“候选 DB + 启动前切换 + 原图不可变合并”，崩溃点可回滚。
 * - 单任务守卫：并发备份 / 恢复直接 BUSY(409)，不互相释放对方的维护锁。
 */

export const DATABASE_FILENAME = 'travel.sqlite';
export const PENDING_MARKER_FILENAME = 'restore-pending.json';

const BACKUP_ZIP_NAME = 'backup.zip';
const TASK_FILE = 'task.json';
const TMP_DIR = 'tmp';
const PREFLIGHT_DIR = 'preflight';
const FALLBACK_DIR = 'restore-fallback';

/** 恢复预检硬限制。 */
export const RESTORE_LIMITS = {
  compressedMaxBytes: 2 * 1024 * 1024 * 1024,
  unpackedMaxBytes: 5 * 1024 * 1024 * 1024,
  genericEntryMaxBytes: 16 * 1024 * 1024,
  maxEntries: 100000,
  maxRatio: 200,
} as const;

const ORIGINAL_OVERHEAD_BYTES = 1024 * 1024;

export type BackupErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'BUSY'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_ARCHIVE'
  | 'MAINTENANCE'
  | 'INTERNAL_ERROR';

const ERROR_MESSAGES: Record<BackupErrorCode, string> = {
  INVALID_INPUT: '请求内容无效',
  NOT_FOUND: '资源不存在',
  BUSY: '已有备份或恢复任务正在进行',
  CONFLICT: '恢复内容与现有数据冲突',
  PAYLOAD_TOO_LARGE: '备份包超出大小限制',
  INVALID_ARCHIVE: '备份包内容无效或不受信任',
  MAINTENANCE: '系统正在维护，请稍后再试',
  INTERNAL_ERROR: '服务器内部错误',
};

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message?: string) {
    super(message ?? ERROR_MESSAGES[code]);
    this.name = 'BackupError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ *
 * 路径
 * ------------------------------------------------------------------ */

export interface StoragePaths {
  readonly repoRoot: string;
  readonly dataDir: string;
  readonly mediaRoot: string;
  readonly backupRoot: string;
  readonly databasePath: string;
}

export function resolveStoragePaths(config: AppConfig, repoRoot = findRepoRoot()): StoragePaths {
  const dataDir = resolve(repoRoot, config.DATA_DIR);
  return {
    repoRoot,
    dataDir,
    mediaRoot: resolve(repoRoot, config.MEDIA_DIR),
    backupRoot: resolve(repoRoot, config.BACKUP_DIR),
    databasePath: join(dataDir, DATABASE_FILENAME),
  };
}

/* ------------------------------------------------------------------ *
 * 通用工具
 * ------------------------------------------------------------------ */

const CONTROLLED_REL =
  /^(originals|thumbs|displays)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$/i;

function assertControlledRelative(relative: string, field: string): void {
  if (typeof relative !== 'string' || !CONTROLLED_REL.test(relative)) {
    throw new BackupError('INVALID_ARCHIVE', `${field} 不是受控资源路径`);
  }
}

function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  if (bufferA.length !== bufferB.length) {
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

async function hashFile(path: string): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash('sha256');
  let byteSize = 0;
  const stream = createReadStream(path);
  stream.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    byteSize += bytes.length;
    hash.update(bytes);
  });
  await finished(stream);
  return { sha256: hash.digest('hex'), byteSize };
}

async function copyAndHash(
  src: string,
  dest: string,
): Promise<{ sha256: string; byteSize: number }> {
  await mkdir(dirname(dest), { recursive: true });
  const hash = createHash('sha256');
  let byteSize = 0;
  const stream = createReadStream(src);
  stream.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    byteSize += bytes.length;
    hash.update(bytes);
  });
  await pipeline(stream, createWriteStream(dest, { flags: 'wx' }));
  return { sha256: hash.digest('hex'), byteSize };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp-${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  // Windows 上 rename 覆盖已存在目标会失败，先删除再改名。
  await rm(path, { force: true });
  await rename(tmp, path);
}

async function moveIfExists(src: string, dest: string): Promise<void> {
  if (!existsSync(src)) {
    return;
  }
  await mkdir(dirname(dest), { recursive: true });
  await rename(src, dest);
}

function assertInside(root: string, target: string, field: string): void {
  const resolvedRoot = resolve(root);
  const resolved = resolve(target);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + sep)) {
    throw new BackupError('INVALID_ARCHIVE', `${field} 越出受控目录`);
  }
}

/** ZIP 条目选项：store=true 表示不压缩（STORE 方法），自有备份因此绝不触发压缩比预检。 */
interface ZipEntryData {
  readonly name?: string;
  readonly store?: boolean;
}

/** archiver 7 默认导出为工厂函数；@types 未覆盖 store，这里补全所需方法。 */
interface ArchiverWriter {
  pipe(destination: NodeJS.WritableStream): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  file(filename: string, data: ZipEntryData): unknown;
  directory(dirpath: string, destpath: string, data: ZipEntryData): unknown;
  finalize(): Promise<void>;
}

interface ArchiverFactory {
  (format: string, options?: { zlib?: { level?: number } }): ArchiverWriter;
}

/** archiver 7 的默认导出即工厂函数（CJS `module.exports`）；@types 未覆盖 store，这里补全所需方法。 */
function createArchiver(): ArchiverFactory {
  return archiver as unknown as ArchiverFactory;
}

/* ------------------------------------------------------------------ *
 * 记录计数 / 交换格式
 * ------------------------------------------------------------------ */

const EXCHANGE_TABLES = [
  'users',
  'regions',
  'footprints',
  'visits',
  'visit_drafts',
  'app_settings',
  'photos',
  'media_jobs',
] as const;

const COUNT_KEYS: Record<(typeof EXCHANGE_TABLES)[number], keyof RecordCounts> = {
  users: 'users',
  regions: 'regions',
  footprints: 'footprints',
  visits: 'visits',
  visit_drafts: 'visitDrafts',
  app_settings: 'appSettings',
  photos: 'photos',
  media_jobs: 'mediaJobs',
};

function countFrom(conn: SqliteConnection): RecordCounts {
  const counts = {
    users: 0,
    regions: 0,
    footprints: 0,
    visits: 0,
    visitDrafts: 0,
    appSettings: 0,
    photos: 0,
    mediaJobs: 0,
  } satisfies RecordCounts;
  for (const table of EXCHANGE_TABLES) {
    const row = conn.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    counts[COUNT_KEYS[table]] = row.n;
  }
  return counts;
}

/* ------------------------------------------------------------------ *
 * 备份创建
 * ------------------------------------------------------------------ */

interface BackupTaskRecord {
  id: string;
  status: 'queued' | 'running' | 'ready' | 'failed';
  createdAt: number;
  updatedAt: number;
  byteSize: number | null;
  fileCount: number | null;
  recordCounts: RecordCounts | null;
  errorCode: string | null;
}

function toDto(record: BackupTaskRecord): BackupDto {
  return {
    id: record.id,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    byteSize: record.byteSize,
    fileCount: record.fileCount,
    recordCounts: record.recordCounts,
    errorCode: record.errorCode,
  };
}

/* ------------------------------------------------------------------ *
 * 预检记录
 * ------------------------------------------------------------------ */

interface PreflightRecord {
  id: string;
  createdAt: number;
  expiresAt: number;
  tokenHash: string;
  extractedDir: string;
  counts: RecordCounts;
  bytes: { compressed: number; unpacked: number; files: number };
  warnings: string[];
  used: boolean;
}

/* ------------------------------------------------------------------ *
 * 服务
 * ------------------------------------------------------------------ */

export interface BackupServiceOptions {
  readonly database: DatabaseHandle;
  readonly config: AppConfig;
  readonly maintenance: MaintenanceLock;
  readonly onRestoreApplied?: () => void;
  readonly now?: () => number;
}

export interface DownloadTarget {
  readonly absolutePath: string;
  readonly filename: string;
}

export interface BackupService {
  ensureReady(): Promise<void>;
  listBackups(): BackupDto[];
  getBackup(id: string): BackupDto | null;
  createBackup(): Promise<BackupCreateResult>;
  resolveDownload(id: string): DownloadTarget | null;
  newUploadPath(): string;
  preflightFromArchiveFile(archivePath: string, compressedBytes: number): Promise<RestorePreflightDto>;
  preflightFromBackup(backupId: string): Promise<RestorePreflightDto>;
  applyRestore(input: RestoreApplyInput): Promise<RestoreApplyResult>;
  notifyRestoreApplied(): void;
}

export function createBackupService(options: BackupServiceOptions): BackupService {
  const { database, config, maintenance } = options;
  const now = options.now ?? (() => Date.now());
  const paths = resolveStoragePaths(config);
  const { dataDir, mediaRoot, backupRoot } = paths;

  const limits = {
    compressedMaxBytes: RESTORE_LIMITS.compressedMaxBytes,
    unpackedMaxBytes: RESTORE_LIMITS.unpackedMaxBytes,
    genericEntryMaxBytes: RESTORE_LIMITS.genericEntryMaxBytes,
    originalMaxBytes: config.PHOTO_MAX_BYTES + ORIGINAL_OVERHEAD_BYTES,
    maxEntries: RESTORE_LIMITS.maxEntries,
    maxRatio: RESTORE_LIMITS.maxRatio,
  };

  let busy = false;
  let restoreNotified = false;

  /* ---- 任务状态持久化 ---- */

  function taskDir(id: string): string {
    return join(backupRoot, id);
  }

  async function readTask(id: string): Promise<BackupTaskRecord | null> {
    try {
      const raw = await readFile(join(taskDir(id), TASK_FILE), 'utf8');
      return JSON.parse(raw) as BackupTaskRecord;
    } catch {
      return null;
    }
  }

  async function writeTask(record: BackupTaskRecord): Promise<void> {
    await mkdir(taskDir(record.id), { recursive: true });
    await writeJsonAtomic(join(taskDir(record.id), TASK_FILE), record);
  }

  async function patchTask(id: string, patch: Partial<BackupTaskRecord>): Promise<void> {
    const current = await readTask(id);
    if (!current) {
      return;
    }
    await writeTask({ ...current, ...patch, updatedAt: now() });
  }

  function countCurrent(): RecordCounts {
    return countFrom(database.sqlite);
  }

  /* ---- 备份文件收集 ---- */

  interface RegionRow {
    readonly id: string;
    readonly adcode: string;
    readonly name: string;
    readonly province_name: string | null;
  }

  /** 生成当前授权目录快照：meta + 全部目录条目（369 大陆 + 3 附项）+ 当前 registered regions。 */
  function buildDistrictCatalog(regions: readonly RegionRow[]): string {
    return JSON.stringify(
      {
        meta: CATALOG_META,
        cities: CITY_CATALOG,
        regions: regions.map((row) => ({
          id: row.id,
          adcode: row.adcode,
          name: row.name,
          provinceName: row.province_name,
        })),
      },
      null,
      2,
    );
  }

  interface CollectedFile {
    readonly archivePath: string;
    readonly sourcePath: string;
  }

  async function buildZip(id: string): Promise<void> {
    const dir = taskDir(id);
    const snapshotPath = join(dir, 'database.sqlite');
    const recordsPath = join(dir, 'records.json');
    const manifestPath = join(dir, 'manifest.json');
    const filesDir = join(dir, 'files');

    // 1) 一致快照：Online Backup API，包含 WAL 中已提交数据。
    await database.sqlite.backup(snapshotPath);

    // 2) 副本清 sessions，再导出交换格式记录与当前 registered regions。
    const snapshot = new Database(snapshotPath);
    const exported = await (async (): Promise<{
      counts: RecordCounts;
      regions: RegionRow[];
    }> => {
      try {
        snapshot.pragma('foreign_keys = ON');
        snapshot.exec('DELETE FROM sessions;');
        const tables: Record<string, unknown[]> = {};
        for (const table of EXCHANGE_TABLES) {
          tables[table] = snapshot.prepare(`SELECT * FROM ${table}`).all() as unknown[];
        }
        await writeFile(
          recordsPath,
          JSON.stringify(
            { formatVersion: BACKUP_FORMAT_VERSION, exportedAt: now(), tables },
            null,
            2,
          ),
          'utf8',
        );
        const regions = snapshot
          .prepare('SELECT id, adcode, name, province_name FROM regions ORDER BY adcode')
          .all() as RegionRow[];
        return { counts: countFrom(snapshot), regions };
      } finally {
        snapshot.close();
      }
    })();
    const counts = exported.counts;

    // 3) 原图 / 衍生图：只复制实际存在的受控文件。
    const warnings: string[] = [];
    await mkdir(filesDir, { recursive: true });
    const photoRows = database.sqlite
      .prepare('SELECT relative_original, relative_thumb, relative_display FROM photos')
      .all() as Array<{
      relative_original: string;
      relative_thumb: string | null;
      relative_display: string | null;
    }>;

    const collected: CollectedFile[] = [];
    const seen = new Set<string>();
    const addRelative = (relative: string | null, required: boolean): void => {
      if (!relative || seen.has(relative)) {
        return;
      }
      seen.add(relative);
      try {
        assertControlledRelative(relative, '照片资源');
      } catch {
        warnings.push('跳过不受控资源路径');
        return;
      }
      const source = join(mediaRoot, relative);
      if (!existsSync(source)) {
        if (required) {
          warnings.push('缺少被引用的原图文件');
        }
        return;
      }
      collected.push({ archivePath: `files/${relative}`, sourcePath: source });
    };

    for (const row of photoRows) {
      addRelative(row.relative_original, true);
      addRelative(row.relative_thumb, false);
      addRelative(row.relative_display, false);
    }

    // 4) 复制文件并计算 hash/size。
    const manifestFiles: Array<{ path: string; sha256: string; byteSize: number }> = [];
    for (const file of collected) {
      const dest = join(dir, file.archivePath);
      const meta = await copyAndHash(file.sourcePath, dest);
      manifestFiles.push({ path: file.archivePath, sha256: meta.sha256, byteSize: meta.byteSize });
    }

    // 5) 顶层记录文件纳入 manifest。
    const recordsMeta = await hashFile(recordsPath);
    manifestFiles.push({
      path: 'records.json',
      sha256: recordsMeta.sha256,
      byteSize: recordsMeta.byteSize,
    });

    // 6) 当前授权目录：meta + 全部目录条目（369 大陆 + 3 附项）+ 当前 registered regions。
    const catalogPath = join(dir, 'district-catalog.json');
    await writeFile(catalogPath, buildDistrictCatalog(exported.regions), 'utf8');
    const catalogMeta = await hashFile(catalogPath);
    manifestFiles.push({
      path: 'district-catalog.json',
      sha256: catalogMeta.sha256,
      byteSize: catalogMeta.byteSize,
    });

    const dbMeta = await hashFile(snapshotPath);
    manifestFiles.push({
      path: 'database.sqlite',
      sha256: dbMeta.sha256,
      byteSize: dbMeta.byteSize,
    });

    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: BACKUP_APP_VERSION,
      catalogVersion: CATALOG_META.version,
      createdAt: now(),
      schemaVersions: MIGRATIONS.map((migration) => ({
        number: migration.number,
        name: migration.name,
        sha256: hashMigrationSql(migration.sql),
      })),
      recordCounts: counts,
      files: manifestFiles,
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // 7) 打包：临时文件 + 原子 rename。全部条目 STORE（不压缩），自有 ZIP 必然不触发压缩比预检。
    const tmpZip = join(dir, `${BACKUP_ZIP_NAME}.tmp-${randomUUID()}`);
    const output = createWriteStream(tmpZip);
    const archive = createArchiver()('zip', { zlib: { level: 9 } });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      output.on('close', () => resolvePromise());
      output.on('error', rejectPromise);
      archive.on('error', rejectPromise);
      archive.pipe(output);
      archive.file(manifestPath, { name: 'manifest.json', store: true });
      archive.file(recordsPath, { name: 'records.json', store: true });
      archive.file(snapshotPath, { name: 'database.sqlite', store: true });
      archive.file(catalogPath, { name: 'district-catalog.json', store: true });
      archive.directory(filesDir, 'files', { store: true });
      void archive.finalize();
    });

    const zipPath = join(dir, BACKUP_ZIP_NAME);
    await rename(tmpZip, zipPath);
    const zipStat = await stat(zipPath);

    // 8) 清理中间产物，仅保留 zip + task.json。
    for (const leftover of ['database.sqlite', 'records.json', 'manifest.json', 'district-catalog.json']) {
      await rm(join(dir, leftover), { force: true });
    }
    await rm(filesDir, { recursive: true, force: true });

    await patchTask(id, {
      status: 'ready',
      byteSize: zipStat.size,
      fileCount: manifestFiles.length,
      recordCounts: counts,
      errorCode: warnings.length > 0 ? 'WARNINGS' : null,
    });
  }

  async function runBackup(id: string): Promise<void> {
    try {
      await patchTask(id, { status: 'running' });
      maintenance.begin();
      try {
        await maintenance.whenIdle();
        await buildZip(id);
      } finally {
        maintenance.end();
      }
    } catch (error) {
      const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
      await patchTask(id, { status: 'failed', errorCode: code });
    } finally {
      busy = false;
    }
  }

  /* ---- 预检 ---- */

  async function runPreflight(
    archivePath: string,
    compressedBytes: number,
    keepArchive: boolean,
  ): Promise<RestorePreflightDto> {
    const id = randomUUID();
    const workDir = join(backupRoot, PREFLIGHT_DIR, id);
    await mkdir(workDir, { recursive: true });
    try {
      const result = await inspectArchive({ archivePath, workDir, compressedBytes, limits });
      const token = randomBytes(32).toString('hex');
      const createdAt = now();
      const record: PreflightRecord = {
        id,
        createdAt,
        expiresAt: createdAt + RESTORE_PREFLIGHT_TTL_MS,
        tokenHash: sha256Hex(token),
        extractedDir: join(PREFLIGHT_DIR, id, 'extracted'),
        counts: result.counts,
        bytes: result.bytes,
        warnings: result.warnings,
        used: false,
      };
      await writeJsonAtomic(join(backupRoot, PREFLIGHT_DIR, `${id}.json`), record);
      return {
        id,
        status: 'ready',
        token,
        expiresAt: record.expiresAt,
        counts: result.counts,
        currentCounts: countCurrent(),
        bytes: result.bytes,
        warnings: result.warnings,
      };
    } finally {
      if (!keepArchive) {
        await rm(archivePath, { force: true });
      }
    }
  }

  /* ---- 恢复应用 ---- */

  async function applyRestore(input: RestoreApplyInput): Promise<RestoreApplyResult> {
    if (busy) {
      throw new BackupError('BUSY');
    }
    const recordPath = join(backupRoot, PREFLIGHT_DIR, `${input.preflightId}.json`);
    let record: PreflightRecord;
    try {
      record = JSON.parse(await readFile(recordPath, 'utf8')) as PreflightRecord;
    } catch {
      throw new BackupError('NOT_FOUND');
    }
    if (record.used || record.expiresAt < now()) {
      throw new BackupError('INVALID_INPUT', '恢复预检已过期或已使用');
    }
    if (!safeEqualHex(sha256Hex(input.token), record.tokenHash)) {
      throw new BackupError('INVALID_INPUT', '恢复令牌无效');
    }

    const extractedDir = join(backupRoot, record.extractedDir);
    assertInside(backupRoot, extractedDir, '预检目录');
    const manifest = await readManifest(extractedDir);
    // 重新核验副本逐文件 hash/size（预检后可能被篡改）。
    await verifyExtractedFiles(extractedDir, manifest);

    busy = true;
    let candidatePath: string | null = null;
    let fallbackPath: string | null = null;
    let markerWritten = false;
    maintenance.begin();
    try {
      await maintenance.whenIdle();

      // 当前实例一致回退 DB。
      const fallbackDir = join(dataDir, FALLBACK_DIR);
      await mkdir(fallbackDir, { recursive: true });
      fallbackPath = join(fallbackDir, `${randomUUID()}.sqlite`);
      await database.sqlite.backup(fallbackPath);

      // 原图不可变合并（同 UUID 必须 hash 一致）。
      await mergeMediaFiles(extractedDir, manifest, mediaRoot);

      // 候选 DB：复制 + 清 sessions + 校验。
      candidatePath = join(dataDir, `restore-candidate-${randomUUID()}.sqlite`);
      const candidateMeta = await prepareCandidateDatabase(extractedDir, candidatePath);

      const marker = {
        version: 1,
        createdAt: now(),
        phase: 'prepared',
        databaseFilename: DATABASE_FILENAME,
        candidateDb: basename(candidatePath),
        candidateSha256: candidateMeta.sha256,
        fallbackDb: join(FALLBACK_DIR, basename(fallbackPath)),
      };
      await writeJsonAtomic(join(dataDir, PENDING_MARKER_FILENAME), marker);
      markerWritten = true;

      record.used = true;
      await writeJsonAtomic(recordPath, record);
      return { status: 'restart-required' };
    } catch (error) {
      // marker 已写入则保留候选与回退材料，交由启动前逻辑处理。
      if (!markerWritten) {
        if (candidatePath) {
          await rm(candidatePath, { force: true });
        }
        if (fallbackPath) {
          await rm(fallbackPath, { force: true });
        }
      }
      if (error instanceof BackupError) {
        throw error;
      }
      throw new BackupError('INTERNAL_ERROR');
    } finally {
      maintenance.end();
      busy = false;
    }
  }

  /* ---- 服务方法 ---- */

  function readTaskSync(id: string): BackupTaskRecord | null {
    const taskPath = join(taskDir(id), TASK_FILE);
    if (!existsSync(taskPath)) {
      return null;
    }
    try {
      return JSON.parse(readFileSync(taskPath, 'utf8')) as BackupTaskRecord;
    } catch {
      return null;
    }
  }

  return {
    async ensureReady() {
      await mkdir(backupRoot, { recursive: true });
      await mkdir(join(backupRoot, TMP_DIR), { recursive: true });
      await mkdir(join(backupRoot, PREFLIGHT_DIR), { recursive: true });
      // 重启时 queued/running 一律标记失败，不假装 ready。
      let entries: string[];
      try {
        entries = await readdir(backupRoot);
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        const record = await readTask(entry);
        if (record && (record.status === 'queued' || record.status === 'running')) {
          await patchTask(record.id, { status: 'failed', errorCode: 'INTERRUPTED' });
        }
      }
    },

    listBackups() {
      const records: BackupTaskRecord[] = [];
      let entries: string[];
      try {
        entries = readdirSync(backupRoot);
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        const record = readTaskSync(entry);
        if (record) {
          records.push(record);
        }
      }
      records.sort((a, b) => b.createdAt - a.createdAt);
      return records.map(toDto);
    },

    getBackup(id) {
      const record = readTaskSync(id);
      return record ? toDto(record) : null;
    },

    async createBackup() {
      if (busy) {
        throw new BackupError('BUSY');
      }
      busy = true;
      const id = randomUUID();
      const createdAt = now();
      const record: BackupTaskRecord = {
        id,
        status: 'queued',
        createdAt,
        updatedAt: createdAt,
        byteSize: null,
        fileCount: null,
        recordCounts: null,
        errorCode: null,
      };
      try {
        await writeTask(record);
      } catch {
        busy = false;
        throw new BackupError('INTERNAL_ERROR');
      }
      void runBackup(id);
      return { id, status: 'queued' };
    },

    resolveDownload(id) {
      const record = readTaskSync(id);
      if (!record || record.status !== 'ready') {
        return null;
      }
      const zipPath = join(taskDir(id), BACKUP_ZIP_NAME);
      if (!existsSync(zipPath)) {
        return null;
      }
      return { absolutePath: zipPath, filename: `mytravel-backup-${id}.zip` };
    },

    newUploadPath() {
      mkdirSync(join(backupRoot, TMP_DIR), { recursive: true });
      return join(backupRoot, TMP_DIR, `${randomUUID()}.zip`);
    },

    async preflightFromArchiveFile(archivePath, compressedBytes) {
      return runPreflight(archivePath, compressedBytes, false);
    },

    async preflightFromBackup(backupId) {
      const zipPath = join(taskDir(backupId), BACKUP_ZIP_NAME);
      if (!existsSync(zipPath)) {
        throw new BackupError('NOT_FOUND');
      }
      const size = (await stat(zipPath)).size;
      return runPreflight(zipPath, size, true);
    },

    applyRestore,

    notifyRestoreApplied() {
      if (restoreNotified) {
        return;
      }
      restoreNotified = true;
      options.onRestoreApplied?.();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 归档解析与校验（API 与 CLI 共享）
 * ------------------------------------------------------------------ */

export interface InspectLimits {
  compressedMaxBytes: number;
  unpackedMaxBytes: number;
  genericEntryMaxBytes: number;
  originalMaxBytes: number;
  maxEntries: number;
  maxRatio: number;
}

export interface InspectResult {
  manifest: BackupManifest;
  extractedDir: string;
  counts: RecordCounts;
  bytes: { compressed: number; unpacked: number; files: number };
  warnings: string[];
}

const ALLOWED_TOP = new Set(['manifest.json', 'records.json', 'database.sqlite', 'district-catalog.json']);

function normalizeEntryName(rawName: string): string | null {
  if (rawName.endsWith('/')) {
    return null; // 目录条目：跳过。
  }
  if (rawName.includes('\\')) {
    throw new BackupError('INVALID_ARCHIVE', '备份包包含非法路径');
  }
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new BackupError('INVALID_ARCHIVE', '备份包包含绝对路径');
  }
  const parts = rawName.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new BackupError('INVALID_ARCHIVE', '备份包包含非法路径片段');
    }
  }
  return rawName;
}

function isAllowedEntry(name: string): boolean {
  if (ALLOWED_TOP.has(name)) {
    return true;
  }
  return name.startsWith('files/') && name.length > 'files/'.length;
}

function isSymlinkEntry(entry: Entry): boolean {
  const mode = entry.externalFileAttributes >>> 16;
  return (mode & 0o170000) === 0o120000;
}

function openZipFile(path: string): Promise<ZipFile> {
  return new Promise((resolvePromise, rejectPromise) => {
    openZip(
      path,
      { lazyEntries: true, autoClose: true, decodeStrings: true, validateEntrySizes: true },
      (error, zipFile) => {
        if (error || !zipFile) {
          rejectPromise(new BackupError('INVALID_ARCHIVE', '无法读取备份包'));
          return;
        }
        resolvePromise(zipFile);
      },
    );
  });
}

function openEntryStream(zipFile: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolvePromise, rejectPromise) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        rejectPromise(new BackupError('INVALID_ARCHIVE', '无法读取备份包条目'));
        return;
      }
      resolvePromise(stream);
    });
  });
}

export async function inspectArchive(input: {
  archivePath: string;
  workDir: string;
  compressedBytes: number;
  limits: InspectLimits;
}): Promise<InspectResult> {
  const { archivePath, workDir, compressedBytes, limits } = input;
  if (compressedBytes > limits.compressedMaxBytes) {
    throw new BackupError('PAYLOAD_TOO_LARGE', '备份包超出大小限制');
  }

  const extractedDir = join(workDir, 'extracted');
  await mkdir(extractedDir, { recursive: true });

  const zipFile = await openZipFile(archivePath);
  const seen = new Set<string>();
  const extracted = new Map<string, { sha256: string; byteSize: number }>();
  let entryCount = 0;
  let unpackedTotal = 0;

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          zipFile.close();
        } catch {
          // 忽略关闭错误。
        }
        rejectPromise(
          error instanceof BackupError
            ? error
            : new BackupError('INVALID_ARCHIVE', '备份包无法解析'),
        );
      };

      const handleEntry = async (entry: Entry): Promise<void> => {
        const name = normalizeEntryName(entry.fileName);
        if (name === null) {
          return;
        }
        entryCount += 1;
        if (entryCount > limits.maxEntries) {
          throw new BackupError('INVALID_ARCHIVE', '备份包条目过多');
        }
        if (!isAllowedEntry(name)) {
          throw new BackupError('INVALID_ARCHIVE', '备份包包含不允许的条目');
        }
        if (seen.has(name)) {
          throw new BackupError('INVALID_ARCHIVE', '备份包包含重复条目');
        }
        seen.add(name);
        if (isSymlinkEntry(entry)) {
          throw new BackupError('INVALID_ARCHIVE', '备份包包含符号链接');
        }

        const size = entry.uncompressedSize;
        const cap = name.startsWith('files/')
          ? limits.originalMaxBytes
          : name === 'database.sqlite'
            ? limits.unpackedMaxBytes
            : limits.genericEntryMaxBytes;
        if (size > cap) {
          throw new BackupError('PAYLOAD_TOO_LARGE', '备份包单个条目超出限制');
        }
        unpackedTotal += size;
        if (unpackedTotal > limits.unpackedMaxBytes) {
          throw new BackupError('PAYLOAD_TOO_LARGE', '备份包解压后超出限制');
        }
        if (compressedBytes > 0 && unpackedTotal / compressedBytes > limits.maxRatio) {
          throw new BackupError('INVALID_ARCHIVE', '备份包压缩比异常');
        }

        const dest = join(extractedDir, name);
        assertInside(extractedDir, dest, '解压条目');
        await mkdir(dirname(dest), { recursive: true });

        const stream = await openEntryStream(zipFile, entry);
        const hash = createHash('sha256');
        let byteSize = 0;
        stream.on('data', (chunk: Buffer) => {
          byteSize += chunk.length;
          if (byteSize > cap) {
            stream.destroy(new BackupError('PAYLOAD_TOO_LARGE', '备份包条目超出限制'));
            return;
          }
          hash.update(chunk);
        });
        await pipeline(stream, createWriteStream(dest, { flags: 'wx' }));
        if (byteSize !== size) {
          throw new BackupError('INVALID_ARCHIVE', '备份包条目大小不一致');
        }
        extracted.set(name, { sha256: hash.digest('hex'), byteSize });
      };

      zipFile.on('entry', (entry: Entry) => {
        handleEntry(entry)
          .then(() => {
            if (!settled) {
              zipFile.readEntry();
            }
          })
          .catch(fail);
      });
      zipFile.on('end', () => {
        if (!settled) {
          settled = true;
          resolvePromise();
        }
      });
      zipFile.on('error', fail);
      zipFile.readEntry();
    });
  } finally {
    try {
      zipFile.close();
    } catch {
      // 忽略关闭错误。
    }
  }

  // manifest 必须存在且格式严格。
  const manifestPath = join(extractedDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new BackupError('INVALID_ARCHIVE', '备份包缺少 manifest');
  }
  const manifest = await readManifest(extractedDir);
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupError('INVALID_ARCHIVE', '备份包版本不受支持');
  }

  const warnings: string[] = [];
  for (const file of manifest.files) {
    if (file.path === 'manifest.json') {
      throw new BackupError('INVALID_ARCHIVE', 'manifest 不得自引用');
    }
    if (file.path.startsWith('files/')) {
      const relative = file.path.slice('files/'.length);
      assertControlledRelative(relative, '资源');
    } else if (!ALLOWED_TOP.has(file.path)) {
      throw new BackupError('INVALID_ARCHIVE', 'manifest 含未知条目');
    }
    const actual = extracted.get(file.path);
    if (!actual) {
      throw new BackupError('INVALID_ARCHIVE', 'manifest 引用的文件缺失');
    }
    if (actual.sha256 !== file.sha256 || actual.byteSize !== file.byteSize) {
      throw new BackupError('INVALID_ARCHIVE', '备份包文件校验不一致');
    }
  }

  for (const name of extracted.keys()) {
    if (name === 'manifest.json') {
      continue;
    }
    if (!manifest.files.some((file) => file.path === name)) {
      warnings.push('备份包含未在 manifest 声明的文件');
    }
  }

  if (!existsSync(join(extractedDir, 'database.sqlite'))) {
    throw new BackupError('INVALID_ARCHIVE', '备份包缺少数据库');
  }
  if (!existsSync(join(extractedDir, 'records.json'))) {
    throw new BackupError('INVALID_ARCHIVE', '备份包缺少记录文件');
  }
  const catalogPath = join(extractedDir, 'district-catalog.json');
  if (!existsSync(catalogPath)) {
    throw new BackupError('INVALID_ARCHIVE', '备份包缺少目录文件，不能视为完整新备份');
  }
  await validateDistrictCatalog(catalogPath, manifest);

  const counts = await validateExtractedDatabase(extractedDir, manifest);

  return {
    manifest,
    extractedDir,
    counts,
    bytes: { compressed: compressedBytes, unpacked: unpackedTotal, files: extracted.size },
    warnings,
  };
}

async function readManifest(extractedDir: string): Promise<BackupManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(extractedDir, 'manifest.json'), 'utf8'));
  } catch {
    throw new BackupError('INVALID_ARCHIVE', 'manifest 无法解析');
  }
  const result = backupManifestSchema.safeParse(parsed);
  if (!result.success) {
    throw new BackupError('INVALID_ARCHIVE', 'manifest 结构无效');
  }
  return result.data;
}

/** 校验目录文件存在且版本与 manifest.catalogVersion 一致，缺失即拒绝（不冒充完整新备份）。 */
async function validateDistrictCatalog(
  catalogPath: string,
  manifest: BackupManifest,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(catalogPath, 'utf8'));
  } catch {
    throw new BackupError('INVALID_ARCHIVE', '目录文件无法解析');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new BackupError('INVALID_ARCHIVE', '目录文件结构无效');
  }
  const meta = (parsed as { meta?: unknown }).meta;
  const version =
    typeof meta === 'object' &&
    meta !== null &&
    typeof (meta as { version?: unknown }).version === 'string'
      ? (meta as { version: string }).version
      : null;
  if (version === null) {
    throw new BackupError('INVALID_ARCHIVE', '目录文件缺少版本');
  }
  if (version !== manifest.catalogVersion) {
    throw new BackupError('INVALID_ARCHIVE', '目录版本与 manifest 不一致');
  }
}

/** 应用前重新核验已解压副本的逐文件 hash/size，防止预检后被篡改。 */
async function verifyExtractedFiles(
  extractedDir: string,
  manifest: BackupManifest,
): Promise<void> {
  for (const file of manifest.files) {
    const target = join(extractedDir, file.path);
    if (!existsSync(target)) {
      throw new BackupError('INVALID_ARCHIVE', '备份文件缺失');
    }
    const meta = await hashFile(target);
    if (meta.sha256 !== file.sha256 || meta.byteSize !== file.byteSize) {
      throw new BackupError('INVALID_ARCHIVE', '备份文件校验不一致');
    }
  }
}

const REQUIRED_TABLES = [
  'users',
  'regions',
  'footprints',
  'sessions',
  'visits',
  'visit_drafts',
  'app_settings',
  'photos',
  'media_jobs',
  'schema_migration_journal',
];

const REQUIRED_INDEXES = [
  'footprints_user_region_unique',
  'footprints_user_id_idx',
  'sessions_user_id_idx',
  'visits_user_region_idx',
  'visits_user_lifecycle_idx',
  'visit_drafts_user_idx',
  'photos_user_idempotency_unique',
  'photos_user_region_idx',
  'photos_user_visit_idx',
  'photos_user_status_idx',
  'media_jobs_status_idx',
  'media_jobs_photo_idx',
];

const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
  users: ['id', 'singleton_slot', 'password_hash'],
  photos: ['id', 'relative_original', 'sha256', 'bytes', 'status'],
  schema_migration_journal: ['number', 'name', 'sha256'],
};

async function validateExtractedDatabase(
  extractedDir: string,
  manifest: BackupManifest,
): Promise<RecordCounts> {
  const dbPath = join(extractedDir, 'database.sqlite');
  const conn = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = conn.pragma('integrity_check') as Array<Record<string, unknown>>;
    const first = integrity[0];
    const ok = first && Object.values(first)[0] === 'ok';
    if (!ok) {
      throw new BackupError('INVALID_ARCHIVE', '备份数据库完整性校验失败');
    }
    const fk = conn.pragma('foreign_key_check') as unknown[];
    if (fk.length > 0) {
      throw new BackupError('INVALID_ARCHIVE', '备份数据库外键校验失败');
    }

    const master = conn
      .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','view')")
      .all() as Array<{ type: string; name: string }>;
    if (master.length > 0) {
      throw new BackupError('INVALID_ARCHIVE', '备份数据库含未知触发器或视图');
    }

    const tables = new Set(
      (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>).map((row) => row.name),
    );
    for (const table of REQUIRED_TABLES) {
      if (!tables.has(table)) {
        throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需表');
      }
    }

    const indexes = new Set(
      (conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>).map((row) => row.name),
    );
    for (const index of REQUIRED_INDEXES) {
      if (!indexes.has(index)) {
        throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需索引');
      }
    }

    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const actual = new Set(
        (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      for (const column of columns) {
        if (!actual.has(column)) {
          throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需列');
        }
      }
    }

    const journal = conn
      .prepare('SELECT number, name, sha256 FROM schema_migration_journal ORDER BY number')
      .all() as Array<{ number: number; name: string; sha256: string }>;
    for (const row of journal) {
      const known = MIGRATIONS.find((migration) => migration.number === row.number);
      if (!known) {
        throw new BackupError('INVALID_ARCHIVE', '备份数据库迁移版本未知');
      }
      if (known.name !== row.name || hashMigrationSql(known.sql) !== row.sha256) {
        throw new BackupError('INVALID_ARCHIVE', '备份数据库迁移校验不一致');
      }
    }

    const users = conn.prepare('SELECT COUNT(*) AS n, MIN(singleton_slot) AS s FROM users').get() as {
      n: number;
      s: number | null;
    };
    if (users.n > 1 || (users.n === 1 && users.s !== 1)) {
      throw new BackupError('INVALID_ARCHIVE', '备份数据库账户不合法');
    }

    // 记录与原图一致：每条 photos 引用的原图必须在包内且 hash/size 一致。
    const photoRows = conn
      .prepare('SELECT relative_original, sha256, bytes FROM photos')
      .all() as Array<{ relative_original: string; sha256: string; bytes: number }>;
    const byPath = new Map(manifest.files.map((file) => [file.path, file]));
    for (const row of photoRows) {
      assertControlledRelative(row.relative_original, '照片原图');
      const entry = byPath.get(`files/${row.relative_original}`);
      if (!entry || entry.sha256 !== row.sha256 || entry.byteSize !== row.bytes) {
        throw new BackupError('INVALID_ARCHIVE', '备份记录与原图不一致');
      }
    }

    return countFrom(conn);
  } finally {
    conn.close();
  }
}

/* ------------------------------------------------------------------ *
 * 媒体合并 / 候选库（API 与 CLI 共享）
 * ------------------------------------------------------------------ */

export async function mergeMediaFiles(
  extractedDir: string,
  manifest: BackupManifest,
  mediaDir: string,
): Promise<number> {
  const root = resolve(mediaDir);
  let copied = 0;
  for (const file of manifest.files) {
    if (!file.path.startsWith('files/')) {
      continue;
    }
    const relative = file.path.slice('files/'.length);
    assertControlledRelative(relative, '资源');
    const src = join(extractedDir, file.path);
    const dest = join(root, relative);
    assertInside(root, dest, '媒体目标');
    if (existsSync(dest)) {
      const existing = await hashFile(dest);
      if (existing.sha256 !== file.sha256 || existing.byteSize !== file.byteSize) {
        throw new BackupError('CONFLICT', '现有原图与备份内容冲突');
      }
      continue;
    }
    await mkdir(dirname(dest), { recursive: true });
    const part = `${dest}.part-${randomUUID()}`;
    await copyFile(src, part);
    await rename(part, dest);
    copied += 1;
  }
  return copied;
}

export async function prepareCandidateDatabase(
  extractedDir: string,
  candidatePath: string,
): Promise<{ sha256: string; byteSize: number }> {
  await copyFile(join(extractedDir, 'database.sqlite'), candidatePath);
  const conn = new Database(candidatePath);
  try {
    conn.pragma('foreign_keys = ON');
    conn.exec('DELETE FROM sessions;');
    const integrity = conn.pragma('integrity_check') as Array<Record<string, unknown>>;
    const first = integrity[0];
    if (!first || Object.values(first)[0] !== 'ok') {
      throw new BackupError('INVALID_ARCHIVE', '候选数据库完整性校验失败');
    }
    if ((conn.pragma('foreign_key_check') as unknown[]).length > 0) {
      throw new BackupError('INVALID_ARCHIVE', '候选数据库外键校验失败');
    }
  } finally {
    conn.close();
  }
  return hashFile(candidatePath);
}

/* ------------------------------------------------------------------ *
 * 启动前应用待处理恢复
 * ------------------------------------------------------------------ */

interface PendingMarker {
  version: number;
  createdAt: number;
  phase: string;
  databaseFilename: string;
  candidateDb: string;
  candidateSha256: string;
  fallbackDb: string;
}

const SAFE_CANDIDATE_SQLITE =
  /^restore-candidate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite$/i;
const SAFE_FALLBACK_SQLITE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite$/i;

/** 严格校验 marker 字段类型，避免 `as` 掩盖非法 JSON。 */
function isPendingMarkerShape(value: unknown): value is PendingMarker {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.version === 'number' &&
    typeof record.createdAt === 'number' &&
    typeof record.phase === 'string' &&
    typeof record.databaseFilename === 'string' &&
    typeof record.candidateDb === 'string' &&
    typeof record.candidateSha256 === 'string' &&
    typeof record.fallbackDb === 'string'
  );
}

/**
 * 解析回退数据库相对路径：只接受固定的 `restore-fallback/<uuid>.sqlite`。
 * 拒绝绝对路径、目录穿越、任意子目录与非法文件名，兼容 Windows/POSIX 分隔符。
 */
function parseFallbackRelative(value: string): string | null {
  const parts = value.split(/[\\/]/);
  if (parts.length !== 2 || parts[0] !== FALLBACK_DIR) {
    return null;
  }
  return SAFE_FALLBACK_SQLITE.test(parts[1]) ? parts[1] : null;
}

export interface ApplyPendingResult {
  applied: boolean;
  failed?: boolean;
  message?: string;
}

function verifyDatabaseFile(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  let conn: SqliteConnection | null = null;
  try {
    conn = new Database(path, { readonly: true, fileMustExist: true });
    const integrity = conn.pragma('integrity_check') as Array<Record<string, unknown>>;
    const first = integrity[0];
    if (!first || Object.values(first)[0] !== 'ok') {
      return false;
    }
    if ((conn.pragma('foreign_key_check') as unknown[]).length > 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    conn?.close();
  }
}

/**
 * 启动前（打开 DB 之前）应用待处理恢复。
 * - 校验 marker 路径 / 版本 / 候选 checksum。
 * - 保留旧 DB + WAL/SHM 到回退目录，原子替换候选 DB，移走旧 WAL。
 * - 候选通过 integrity/FK 后记录结果并清 marker；失败回滚旧 DB 并保留诊断。
 * - 中间崩溃可恢复或回滚，不产生数据库 / 媒体不匹配。
 */
export async function applyPendingRestore(config: AppConfig): Promise<ApplyPendingResult> {
  const dataDir = resolve(findRepoRoot(), config.DATA_DIR);
  const markerPath = join(dataDir, PENDING_MARKER_FILENAME);
  if (!existsSync(markerPath)) {
    return { applied: false };
  }

  let marker: PendingMarker;
  try {
    const parsed: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
    if (!isPendingMarkerShape(parsed)) {
      return { applied: false, failed: true, message: '恢复标记字段类型非法' };
    }
    marker = parsed;
  } catch {
    return { applied: false, failed: true, message: '恢复标记无法解析' };
  }
  if (marker.version !== 1) {
    return { applied: false, failed: true, message: '恢复标记版本不支持' };
  }
  const fallbackFile = parseFallbackRelative(marker.fallbackDb);
  if (
    marker.databaseFilename !== DATABASE_FILENAME ||
    !SAFE_CANDIDATE_SQLITE.test(marker.candidateDb) ||
    fallbackFile === null
  ) {
    return { applied: false, failed: true, message: '恢复标记路径非法' };
  }

  const dbPath = join(dataDir, marker.databaseFilename);
  const candidatePath = join(dataDir, marker.candidateDb);
  const fallbackPath = join(dataDir, FALLBACK_DIR, fallbackFile);
  assertInside(dataDir, candidatePath, '恢复候选数据库');
  assertInside(dataDir, fallbackPath, '恢复回退数据库');
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const fallbackWal = `${fallbackPath}-wal`;
  const fallbackShm = `${fallbackPath}-shm`;

  const restoreOld = async (): Promise<void> => {
    if (existsSync(fallbackPath)) {
      await rm(dbPath, { force: true });
      await rename(fallbackPath, dbPath);
      await moveIfExists(fallbackWal, walPath);
      await moveIfExists(fallbackShm, shmPath);
    }
  };

  try {
    if (!existsSync(dbPath) && existsSync(fallbackPath)) {
      // 崩溃在替换前：回滚旧库。
      await restoreOld();
      await rm(markerPath, { force: true });
      return { applied: false };
    }

    if (existsSync(dbPath) && !existsSync(candidatePath)) {
      // 崩溃在替换后：核验当前库。
      if (verifyDatabaseFile(dbPath)) {
        await rm(markerPath, { force: true });
        return { applied: true };
      }
      await restoreOld();
      return { applied: false, failed: true, message: '恢复后数据库校验失败，已回滚' };
    }

    if (!existsSync(candidatePath)) {
      return { applied: false, failed: true, message: '恢复候选数据库缺失' };
    }

    const candidateMeta = await hashFile(candidatePath);
    if (candidateMeta.sha256 !== marker.candidateSha256) {
      // 保留候选与 marker 作为诊断，服务保持不启动，不掩盖问题。
      return { applied: false, failed: true, message: '恢复候选数据库校验不一致' };
    }

    // 保留旧 DB + WAL/SHM，再原子替换候选。
    await mkdir(dirname(fallbackPath), { recursive: true });
    await moveIfExists(dbPath, fallbackPath);
    await moveIfExists(walPath, fallbackWal);
    await moveIfExists(shmPath, fallbackShm);
    await rename(candidatePath, dbPath);

    if (!verifyDatabaseFile(dbPath)) {
      await restoreOld();
      return { applied: false, failed: true, message: '恢复后数据库校验失败，已回滚' };
    }

    await writeJsonAtomic(join(dataDir, 'restore-result.json'), {
      appliedAt: Date.now(),
      databaseFilename: marker.databaseFilename,
    });
    await rm(markerPath, { force: true });
    return { applied: true };
  } catch {
    try {
      await restoreOld();
    } catch {
      // 回滚失败时保留诊断，不删除资产。
    }
    return { applied: false, failed: true, message: '应用恢复失败，已尽力回滚' };
  }
}

/* ------------------------------------------------------------------ *
 * CLI：隔离目录恢复（可测试）
 * ------------------------------------------------------------------ */

export interface RestoreArchiveOptions {
  archivePath: string;
  dataDir: string;
  mediaDir: string;
  apply: boolean;
  confirm?: boolean;
  photoMaxBytes?: number;
}

export interface RestoreArchiveSummary {
  status: 'ready';
  applied: boolean;
  counts: RecordCounts;
  bytes: { compressed: number; unpacked: number; files: number };
  warnings: string[];
}

function assertNotSymlink(path: string): void {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      throw new BackupError('INVALID_INPUT', '目标目录不能是符号链接');
    }
  } catch (error) {
    if (error instanceof BackupError) {
      throw error;
    }
    // 目标不存在时允许后续创建。
  }
}

export async function restoreArchive(options: RestoreArchiveOptions): Promise<RestoreArchiveSummary> {
  assertNotSymlink(options.dataDir);
  assertNotSymlink(options.mediaDir);

  const compressedBytes = (await stat(options.archivePath)).size;
  const limits: InspectLimits = {
    compressedMaxBytes: RESTORE_LIMITS.compressedMaxBytes,
    unpackedMaxBytes: RESTORE_LIMITS.unpackedMaxBytes,
    genericEntryMaxBytes: RESTORE_LIMITS.genericEntryMaxBytes,
    originalMaxBytes: (options.photoMaxBytes ?? 31457280) + ORIGINAL_OVERHEAD_BYTES,
    maxEntries: RESTORE_LIMITS.maxEntries,
    maxRatio: RESTORE_LIMITS.maxRatio,
  };

  const workDir = await mkdtemp(join(tmpdir(), 'mytravel-restore-'));
  try {
    const result = await inspectArchive({
      archivePath: options.archivePath,
      workDir,
      compressedBytes,
      limits,
    });

    if (options.apply) {
      await mkdir(options.dataDir, { recursive: true });
      await mkdir(options.mediaDir, { recursive: true });
      const dbPath = join(options.dataDir, DATABASE_FILENAME);
      if (existsSync(dbPath) && !options.confirm) {
        throw new BackupError('CONFLICT', '目标数据库已存在且未确认覆盖');
      }
      assertNotSymlink(dbPath);

      await mergeMediaFiles(result.extractedDir, result.manifest, options.mediaDir);

      const candidatePath = join(options.dataDir, `restore-candidate-${randomUUID()}.sqlite`);
      try {
        await prepareCandidateDatabase(result.extractedDir, candidatePath);
        await rm(dbPath, { force: true });
        await rm(`${dbPath}-wal`, { force: true });
        await rm(`${dbPath}-shm`, { force: true });
        await rename(candidatePath, dbPath);
      } finally {
        await rm(candidatePath, { force: true });
      }
    }

    return {
      status: 'ready',
      applied: options.apply,
      counts: result.counts,
      bytes: result.bytes,
      warnings: result.warnings,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
