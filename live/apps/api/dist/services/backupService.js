import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, statfs, rename, rm, stat, writeFile, } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { BACKUP_APP_VERSION, BACKUP_FORMAT_VERSION, BACKUP_LEGACY_FORMAT_VERSION, CATALOG_META, CITY_CATALOG, RESTORE_PREFLIGHT_TTL_MS, backupManifestSchema, remoteOriginalsFileSchema, storageConfigDescriptionSchema, } from '@mytravel/shared';
import archiver from 'archiver';
import Database, {} from 'better-sqlite3';
import { open as openZip } from 'yauzl';
import { findRepoRoot } from '../config.js';
import { applyMigrations, MIGRATIONS, hashMigrationSql } from '../db/migrations.js';
import { createOriginalStorage, originalReferenceFromPhoto, } from './originalStorage.js';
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
};
/** 明确启用的离线完整包预算；任何一项仍有固定上限。 */
export const OFFLINE_FULL_LIMITS = {
    compressedMaxBytes: 20 * 1024 * 1024 * 1024,
    unpackedMaxBytes: 20 * 1024 * 1024 * 1024,
    maxConfiguredBytes: 20 * 1024 * 1024 * 1024,
};
const ORIGINAL_OVERHEAD_BYTES = 1024 * 1024;
const RESTORE_TEMP_SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
const ERROR_MESSAGES = {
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
    code;
    constructor(code, message) {
        super(message ?? ERROR_MESSAGES[code]);
        this.name = 'BackupError';
        this.code = code;
    }
}
export function resolveStoragePaths(config, repoRoot = findRepoRoot()) {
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
const CONTROLLED_REL = /^(originals|thumbs|displays)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$/i;
function assertControlledRelative(relative, field) {
    if (typeof relative !== 'string' || !CONTROLLED_REL.test(relative)) {
        throw new BackupError('INVALID_ARCHIVE', `${field} 不是受控资源路径`);
    }
}
function sha256Hex(value) {
    return createHash('sha256').update(value).digest('hex');
}
function safeEqualHex(a, b) {
    const bufferA = Buffer.from(a, 'utf8');
    const bufferB = Buffer.from(b, 'utf8');
    if (bufferA.length !== bufferB.length) {
        return false;
    }
    return timingSafeEqual(bufferA, bufferB);
}
async function hashFile(path) {
    const hash = createHash('sha256');
    let byteSize = 0;
    const stream = createReadStream(path);
    stream.on('data', (chunk) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        byteSize += bytes.length;
        hash.update(bytes);
    });
    await finished(stream);
    return { sha256: hash.digest('hex'), byteSize };
}
async function copyAndHash(src, dest) {
    await mkdir(dirname(dest), { recursive: true });
    const hash = createHash('sha256');
    let byteSize = 0;
    const stream = createReadStream(src);
    stream.on('data', (chunk) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        byteSize += bytes.length;
        hash.update(bytes);
    });
    await pipeline(stream, createWriteStream(dest, { flags: 'wx' }));
    return { sha256: hash.digest('hex'), byteSize };
}
async function writeJsonAtomic(path, value) {
    const tmp = `${path}.tmp-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    // Windows 上 rename 覆盖已存在目标会失败，先删除再改名。
    await rm(path, { force: true });
    await rename(tmp, path);
}
async function moveIfExists(src, dest) {
    if (!existsSync(src)) {
        return;
    }
    await mkdir(dirname(dest), { recursive: true });
    await rename(src, dest);
}
function assertInside(root, target, field) {
    const resolvedRoot = resolve(root);
    const resolved = resolve(target);
    if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + sep)) {
        throw new BackupError('INVALID_ARCHIVE', `${field} 越出受控目录`);
    }
}
/** archiver 7 的默认导出即工厂函数（CJS `module.exports`）；@types 未覆盖 store，这里补全所需方法。 */
function createArchiver() {
    return archiver;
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
    'photo_import_batches',
    'photo_import_items',
];
/** 备份兼容性计数仍是固定的八类业务记录；导入台账由 records.json / SQLite 快照保存。 */
const COUNTED_TABLES = [
    'users',
    'regions',
    'footprints',
    'visits',
    'visit_drafts',
    'app_settings',
    'photos',
    'media_jobs',
];
const COUNT_KEYS = {
    users: 'users',
    regions: 'regions',
    footprints: 'footprints',
    visits: 'visits',
    visit_drafts: 'visitDrafts',
    app_settings: 'appSettings',
    photos: 'photos',
    media_jobs: 'mediaJobs',
};
function countFrom(conn) {
    const counts = {
        users: 0,
        regions: 0,
        footprints: 0,
        visits: 0,
        visitDrafts: 0,
        appSettings: 0,
        photos: 0,
        mediaJobs: 0,
    };
    for (const table of COUNTED_TABLES) {
        const row = conn.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
        counts[COUNT_KEYS[table]] = row.n;
    }
    return counts;
}
function buildDistrictCatalog(regions) {
    return JSON.stringify({
        meta: CATALOG_META,
        cities: CITY_CATALOG,
        regions: regions.map((row) => ({
            id: row.id,
            adcode: row.adcode,
            name: row.name,
            provinceName: row.province_name,
        })),
    }, null, 2);
}
function photoRecordToOriginalReference(row) {
    return originalReferenceFromPhoto({
        originalStorage: row.originalStorage,
        originalProfileId: row.originalProfileId,
        originalObjectKey: row.originalObjectKey,
        relativeOriginal: row.relativeOriginal,
        bytes: row.bytes,
        sha256: row.sha256,
        contentType: row.contentType,
    });
}
async function assertNoSymlinkComponents(path) {
    const absolute = resolve(path);
    const parts = [];
    let current = absolute;
    while (true) {
        parts.unshift(current);
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    for (const part of parts) {
        try {
            if ((await lstat(part)).isSymbolicLink()) {
                throw new BackupError('INVALID_INPUT', '镜像路径包含符号链接');
            }
        }
        catch (error) {
            if (error instanceof BackupError) {
                throw error;
            }
            if (error.code === 'ENOENT') {
                throw new BackupError('INVALID_INPUT', '镜像路径不存在');
            }
            throw new BackupError('INVALID_INPUT', '镜像路径不可访问');
        }
    }
}
async function assertNoExistingSymlinkComponents(path) {
    const absolute = resolve(path);
    const parts = [];
    let current = absolute;
    while (true) {
        parts.unshift(current);
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    for (const part of parts) {
        try {
            if ((await lstat(part)).isSymbolicLink()) {
                throw new BackupError('INVALID_INPUT', '目标路径包含符号链接');
            }
        }
        catch (error) {
            if (error instanceof BackupError) {
                throw error;
            }
            if (error.code === 'ENOENT') {
                return;
            }
            throw new BackupError('INVALID_INPUT', '目标路径不可访问');
        }
    }
}
/** 只读取受控 originals/<uuid>.<ext> 镜像文件，并核验实际字节。 */
export async function readVerifiedOriginalMirror(mirrorDir, reference, maxBytes) {
    assertControlledRelative(reference.relativePath, '镜像原图');
    const root = resolve(mirrorDir);
    const target = resolve(root, reference.relativePath);
    assertInside(root, target, '镜像原图');
    await assertNoSymlinkComponents(root);
    await assertNoSymlinkComponents(target);
    try {
        const info = await lstat(target);
        if (!info.isFile() || info.size > maxBytes) {
            throw new BackupError('INVALID_ARCHIVE', '镜像原图类型或大小无效');
        }
        const content = await readFile(target);
        if (content.length !== reference.bytes || sha256Hex(content) !== reference.sha256) {
            throw new BackupError('CONFLICT', '镜像原图内容核验失败');
        }
        return content;
    }
    catch (error) {
        if (error instanceof BackupError) {
            throw error;
        }
        if (error.code === 'ENOENT') {
            throw new BackupError('NOT_FOUND', '镜像缺少被引用原图');
        }
        throw new BackupError('INVALID_INPUT', '镜像原图不可读取');
    }
}
/** 读取已应用迁移的有序前缀，并核对每条记录与固定迁移定义一致。 */
function readBackupSchemaVersions(sqlite) {
    const rows = sqlite
        .prepare('SELECT number, name, sha256 FROM schema_migration_journal ORDER BY number')
        .all();
    if (rows.length > MIGRATIONS.length) {
        throw new BackupError('INVALID_ARCHIVE', '数据库迁移清单含未知版本');
    }
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        const migration = MIGRATIONS[index];
        if (!migration ||
            row.number !== migration.number ||
            row.name !== migration.name ||
            row.sha256 !== hashMigrationSql(migration.sql)) {
            throw new BackupError('INVALID_ARCHIVE', '数据库迁移清单不连续或校验不一致');
        }
    }
    return rows.map(({ number, name, sha256 }) => ({ number, name, sha256 }));
}
function assertManifestSchemaVersionsMatchJournal(manifest, journal) {
    const declared = [...manifest.schemaVersions].sort((left, right) => left.number - right.number);
    if (declared.length !== journal.length) {
        throw new BackupError('INVALID_ARCHIVE', 'manifest 迁移清单与数据库不一致');
    }
    for (let index = 0; index < journal.length; index += 1) {
        const actual = journal[index];
        const listed = declared[index];
        if (listed.number !== actual.number ||
            listed.name !== actual.name ||
            listed.sha256 !== actual.sha256) {
            throw new BackupError('INVALID_ARCHIVE', 'manifest 迁移清单与数据库不一致');
        }
    }
}
/** 只迁移离线导出的候选快照，不触碰只读打开的源数据库。 */
function migrateFullExportSnapshot(snapshotPath) {
    const candidate = new Database(snapshotPath);
    try {
        candidate.pragma('foreign_keys = ON');
        applyMigrations(candidate);
        const versions = readBackupSchemaVersions(candidate);
        if (versions.length !== MIGRATIONS.length) {
            throw new BackupError('INVALID_ARCHIVE', '完整备份候选快照迁移未完成');
        }
    }
    catch (error) {
        if (error instanceof BackupError) {
            throw error;
        }
        throw new BackupError('INVALID_ARCHIVE', '源数据库快照无法迁移到当前结构');
    }
    finally {
        candidate.close();
    }
}
/** 从同一 SQLite 快照构造 v2 归档；API 与离线完整导出共用该实现。 */
async function buildBackupArchiveFromSnapshot(options) {
    const { snapshotPath, workingDir, archivePath, mediaRoot, mode, originalStorage, now } = options;
    const recordsPath = join(workingDir, 'records.json');
    const manifestPath = join(workingDir, 'manifest.json');
    const filesDir = join(workingDir, 'files');
    const catalogPath = join(workingDir, 'district-catalog.json');
    const remoteOriginalsPath = join(workingDir, 'remote-originals.json');
    const storageConfigPath = join(workingDir, 'storage-config.json');
    const snapshot = new Database(snapshotPath);
    let counts;
    let regions;
    let photosInSnapshot;
    let schemaVersions;
    try {
        snapshot.pragma('foreign_keys = ON');
        snapshot.exec('DELETE FROM sessions;');
        schemaVersions = readBackupSchemaVersions(snapshot);
        const tables = {};
        const existingTables = new Set(snapshot.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
        for (const table of EXCHANGE_TABLES) {
            // Older snapshots predate the import audit migration; keep exporting their
            // existing exchange rows without making these two new tables mandatory.
            if (!existingTables.has(table))
                continue;
            tables[table] = snapshot.prepare(`SELECT * FROM ${table}`).all();
        }
        await writeFile(recordsPath, JSON.stringify({ formatVersion: BACKUP_FORMAT_VERSION, exportedAt: now(), tables }, null, 2), 'utf8');
        regions = snapshot
            .prepare('SELECT id, adcode, name, province_name FROM regions ORDER BY adcode')
            .all();
        counts = countFrom(snapshot);
        photosInSnapshot = snapshot
            .prepare(`SELECT id,
                original_storage AS originalStorage,
                original_profile_id AS originalProfileId,
                original_object_key AS originalObjectKey,
                relative_original AS relativeOriginal,
                relative_thumb AS relativeThumb,
                relative_display AS relativeDisplay,
                bytes,
                sha256,
                content_type AS contentType
           FROM photos
          ORDER BY id`)
            .all();
    }
    finally {
        snapshot.close();
    }
    const warnings = [];
    await mkdir(filesDir, { recursive: true });
    const manifestFiles = [];
    const seenPaths = new Set();
    const unpackedBudget = mode === 'full' ? OFFLINE_FULL_LIMITS.unpackedMaxBytes : RESTORE_LIMITS.unpackedMaxBytes;
    const currentMediaBytes = () => manifestFiles
        .filter((file) => file.path.startsWith('files/'))
        .reduce((total, file) => total + file.byteSize, 0);
    const addBuffer = async (relative, content) => {
        assertControlledRelative(relative, '照片资源');
        if (seenPaths.has(relative)) {
            throw new BackupError('CONFLICT', '多个照片引用同一原图路径');
        }
        if (currentMediaBytes() + content.length > unpackedBudget) {
            throw new BackupError('PAYLOAD_TOO_LARGE', '备份媒体内容超过对应容量预算');
        }
        seenPaths.add(relative);
        const archivePath = `files/${relative}`;
        const target = join(workingDir, archivePath);
        assertInside(workingDir, target, '备份资源');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { flag: 'wx' });
        const meta = await hashFile(target);
        manifestFiles.push({ path: archivePath, sha256: meta.sha256, byteSize: meta.byteSize });
    };
    const addVariant = async (relative) => {
        if (!relative || seenPaths.has(relative)) {
            return;
        }
        assertControlledRelative(relative, '照片衍生图');
        seenPaths.add(relative);
        const source = join(mediaRoot, relative);
        if (!existsSync(source)) {
            warnings.push('备份缺少非原图衍生文件');
            return;
        }
        await assertNoSymlinkComponents(source);
        if (!(await lstat(source)).isFile()) {
            warnings.push('备份跳过无效的衍生文件');
            return;
        }
        const variantInfo = await stat(source);
        if (currentMediaBytes() + variantInfo.size > unpackedBudget) {
            throw new BackupError('PAYLOAD_TOO_LARGE', '备份媒体内容超过对应容量预算');
        }
        const archivePath = `files/${relative}`;
        const target = join(workingDir, archivePath);
        assertInside(workingDir, target, '备份资源');
        await mkdir(dirname(target), { recursive: true });
        const meta = await copyAndHash(source, target);
        manifestFiles.push({ path: archivePath, sha256: meta.sha256, byteSize: meta.byteSize });
    };
    const remoteOriginals = [];
    let localSourceCount = 0;
    for (const row of photosInSnapshot) {
        const reference = photoRecordToOriginalReference(row);
        assertControlledRelative(reference.relativePath, '照片原图');
        if (mode === 'reference' && reference.storage === 'object') {
            remoteOriginals.push({
                photoId: row.id,
                profileId: reference.profileId,
                objectKey: reference.objectKey,
                relativePath: reference.relativePath,
                sha256: reference.sha256,
                bytes: reference.bytes,
                contentType: reference.contentType,
            });
        }
        if (reference.storage === 'local') {
            localSourceCount += 1;
        }
        if (mode === 'full' || reference.storage === 'local') {
            if (reference.bytes > options.photoMaxBytes) {
                throw new BackupError('PAYLOAD_TOO_LARGE', '原图超过配置的照片大小限制');
            }
            let content;
            try {
                if (reference.storage === 'local' && !options.mirrorDir) {
                    const localPath = join(mediaRoot, reference.relativePath);
                    await assertNoSymlinkComponents(localPath);
                    if (!(await lstat(localPath)).isFile()) {
                        throw new BackupError('INVALID_ARCHIVE', '本地原图文件类型无效');
                    }
                }
                content = options.mirrorDir
                    ? await readVerifiedOriginalMirror(options.mirrorDir, reference, options.photoMaxBytes)
                    : await originalStorage.readOriginal(reference, options.photoMaxBytes);
            }
            catch (error) {
                if (error instanceof BackupError) {
                    throw error;
                }
                throw new BackupError('INVALID_ARCHIVE', '无法核验备份所需的原图');
            }
            await addBuffer(reference.relativePath, content);
        }
        await addVariant(row.relativeThumb);
        await addVariant(row.relativeDisplay);
    }
    remoteOriginals.sort((left, right) => left.photoId.localeCompare(right.photoId));
    const remoteFile = { schemaVersion: 1, originals: remoteOriginals };
    const remoteParsed = remoteOriginalsFileSchema.safeParse(remoteFile);
    if (!remoteParsed.success) {
        throw new BackupError('INVALID_ARCHIVE', '远端原图清单无效');
    }
    const remoteProfiles = [...new Set(remoteOriginals.map((item) => item.profileId))].sort();
    const backend = remoteOriginals.length === 0
        ? 'local'
        : localSourceCount > 0
            ? 'mixed'
            : 'object';
    const storageDescription = {
        schemaVersion: 1,
        backend,
        remoteProfiles,
        credentialsRequiredSeparately: remoteProfiles.length > 0,
    };
    const storageParsed = storageConfigDescriptionSchema.safeParse(storageDescription);
    if (!storageParsed.success) {
        throw new BackupError('INVALID_ARCHIVE', '存储配置说明无效');
    }
    await writeFile(remoteOriginalsPath, JSON.stringify(remoteFile, null, 2), 'utf8');
    const remoteMeta = await hashFile(remoteOriginalsPath);
    manifestFiles.push({ path: 'remote-originals.json', sha256: remoteMeta.sha256, byteSize: remoteMeta.byteSize });
    await writeFile(storageConfigPath, JSON.stringify(storageDescription, null, 2), 'utf8');
    const storageMeta = await hashFile(storageConfigPath);
    manifestFiles.push({ path: 'storage-config.json', sha256: storageMeta.sha256, byteSize: storageMeta.byteSize });
    const recordsMeta = await hashFile(recordsPath);
    manifestFiles.push({ path: 'records.json', sha256: recordsMeta.sha256, byteSize: recordsMeta.byteSize });
    await writeFile(catalogPath, buildDistrictCatalog(regions), 'utf8');
    const catalogMeta = await hashFile(catalogPath);
    manifestFiles.push({ path: 'district-catalog.json', sha256: catalogMeta.sha256, byteSize: catalogMeta.byteSize });
    const dbMeta = await hashFile(snapshotPath);
    manifestFiles.push({ path: 'database.sqlite', sha256: dbMeta.sha256, byteSize: dbMeta.byteSize });
    const manifest = {
        formatVersion: BACKUP_FORMAT_VERSION,
        appVersion: BACKUP_APP_VERSION,
        catalogVersion: CATALOG_META.version,
        createdAt: now(),
        schemaVersions,
        recordCounts: counts,
        files: manifestFiles,
        mode,
        packageOriginalCount: mode === 'full' ? photosInSnapshot.length : photosInSnapshot.filter((row) => row.originalStorage === 'local').length,
        remoteOriginalCount: remoteOriginals.length,
        remoteOriginalsPath: 'remote-originals.json',
        storageConfigPath: 'storage-config.json',
    };
    const manifestParsed = backupManifestSchema.safeParse(manifest);
    if (!manifestParsed.success) {
        throw new BackupError('INVALID_ARCHIVE', '备份 manifest 结构无效');
    }
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const manifestSize = (await stat(manifestPath)).size;
    const unpackedSize = manifestFiles.reduce((total, file) => total + file.byteSize, manifestSize);
    if (unpackedSize > unpackedBudget) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '备份解包体积超过对应容量预算');
    }
    const tmpZip = join(workingDir, `backup.zip.tmp-${randomUUID()}`);
    const output = createWriteStream(tmpZip, { flags: 'wx' });
    const archive = createArchiver()('zip', { zlib: { level: 9 } });
    await new Promise((resolvePromise, rejectPromise) => {
        output.on('close', () => resolvePromise());
        output.on('error', rejectPromise);
        archive.on('error', rejectPromise);
        archive.pipe(output);
        archive.file(manifestPath, { name: 'manifest.json', store: true });
        archive.file(recordsPath, { name: 'records.json', store: true });
        archive.file(snapshotPath, { name: 'database.sqlite', store: true });
        archive.file(catalogPath, { name: 'district-catalog.json', store: true });
        archive.file(remoteOriginalsPath, { name: 'remote-originals.json', store: true });
        archive.file(storageConfigPath, { name: 'storage-config.json', store: true });
        archive.directory(filesDir, 'files', { store: true });
        void archive.finalize();
    });
    const archiveStat = await stat(tmpZip);
    const compressedBudget = mode === 'full' ? OFFLINE_FULL_LIMITS.compressedMaxBytes : RESTORE_LIMITS.compressedMaxBytes;
    if (archiveStat.size > compressedBudget) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '备份压缩文件超过对应容量预算');
    }
    try {
        await link(tmpZip, archivePath);
    }
    catch (error) {
        if (error.code === 'EEXIST') {
            throw new BackupError('CONFLICT', '输出归档已存在');
        }
        throw error;
    }
    await rm(tmpZip, { force: true });
    const fileCount = manifestFiles.length;
    return {
        fileCount,
        recordCounts: counts,
        packageOriginalCount: mode === 'full' ? photosInSnapshot.length : photosInSnapshot.filter((row) => row.originalStorage === 'local').length,
        remoteOriginalCount: remoteOriginals.length,
        warnings,
    };
}
/** 离线完整包导出：只读打开源库，用 SQLite backup 生成一致快照。 */
export async function exportFullBackupArchive(options) {
    const archivePath = resolve(options.outputPath);
    const parent = dirname(archivePath);
    await mkdir(parent, { recursive: true });
    await assertNoExistingSymlinkComponents(parent);
    await assertNoSymlinkComponents(options.databasePath);
    if (existsSync(options.mediaRoot)) {
        await assertNoSymlinkComponents(options.mediaRoot);
    }
    try {
        await lstat(archivePath);
        throw new BackupError('CONFLICT', '输出归档已存在');
    }
    catch (error) {
        if (error instanceof BackupError) {
            throw error;
        }
        if (error.code !== 'ENOENT') {
            throw new BackupError('INVALID_INPUT', '输出路径不可用');
        }
    }
    const workingDir = await mkdtemp(join(parent, '.mytravel-backup-export-'));
    try {
        const snapshotPath = join(workingDir, 'database.sqlite');
        const source = new Database(resolve(options.databasePath), { readonly: true, fileMustExist: true });
        try {
            await source.backup(snapshotPath);
        }
        finally {
            source.close();
        }
        migrateFullExportSnapshot(snapshotPath);
        const originalStorage = options.originalStorage ?? createOriginalStorage(options.config, options.mediaRoot);
        await preflightFullExportSpace({
            snapshotPath,
            mediaRoot: options.mediaRoot,
            outputParent: parent,
            photoMaxBytes: options.photoMaxBytes ?? options.config.PHOTO_MAX_BYTES,
        });
        const built = await buildBackupArchiveFromSnapshot({
            snapshotPath,
            workingDir,
            archivePath,
            mediaRoot: resolve(options.mediaRoot),
            mode: 'full',
            originalStorage,
            photoMaxBytes: options.photoMaxBytes ?? options.config.PHOTO_MAX_BYTES,
            ...(options.mirrorDir ? { mirrorDir: options.mirrorDir } : {}),
            now: options.now ?? (() => Date.now()),
        });
        return {
            archivePath,
            byteSize: (await stat(archivePath)).size,
            fileCount: built.fileCount,
            counts: built.recordCounts,
            packageOriginalCount: built.packageOriginalCount,
            remoteOriginalCount: built.remoteOriginalCount,
            warnings: built.warnings.length,
        };
    }
    finally {
        await rm(workingDir, { recursive: true, force: true });
    }
}
async function preflightFullExportSpace(input) {
    const conn = new Database(input.snapshotPath, { readonly: true, fileMustExist: true });
    let sourceBytes = (await stat(input.snapshotPath)).size;
    try {
        const rows = conn
            .prepare('SELECT bytes, relative_thumb, relative_display FROM photos')
            .all();
        for (const row of rows) {
            if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0 || row.bytes > input.photoMaxBytes) {
                throw new BackupError('INVALID_ARCHIVE', '数据库原图大小元数据无效');
            }
            sourceBytes += row.bytes;
            for (const relative of [row.relative_thumb, row.relative_display]) {
                if (!relative)
                    continue;
                assertControlledRelative(relative, '照片衍生图');
                const path = join(input.mediaRoot, relative);
                if (!existsSync(path))
                    continue;
                await assertNoSymlinkComponents(path);
                const info = await lstat(path);
                if (!info.isFile())
                    continue;
                sourceBytes += info.size;
            }
        }
    }
    finally {
        conn.close();
    }
    const requiredBytes = sourceBytes * 2 + 64 * 1024 * 1024;
    const capacity = await filesystemCapacity(input.outputParent);
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes > capacity.availableBytes) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '完整备份输出空间不足');
    }
}
function toDto(record) {
    return {
        id: record.id,
        status: record.status,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        byteSize: record.byteSize,
        fileCount: record.fileCount,
        recordCounts: record.recordCounts,
        ...(record.mode ? { mode: record.mode } : {}),
        ...(record.formatVersion ? { formatVersion: record.formatVersion } : {}),
        ...(record.packageOriginalCount !== undefined
            ? { packageOriginalCount: record.packageOriginalCount }
            : {}),
        ...(record.remoteOriginalCount !== undefined
            ? { remoteOriginalCount: record.remoteOriginalCount }
            : {}),
        errorCode: record.errorCode,
    };
}
export function createBackupService(options) {
    const { database, config, maintenance } = options;
    const now = options.now ?? (() => Date.now());
    const paths = resolveStoragePaths(config);
    const { dataDir, mediaRoot, backupRoot } = paths;
    const originalStorage = options.originalStorage ?? createOriginalStorage(config, mediaRoot);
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
    function taskDir(id) {
        return join(backupRoot, id);
    }
    async function readTask(id) {
        try {
            const raw = await readFile(join(taskDir(id), TASK_FILE), 'utf8');
            return JSON.parse(raw);
        }
        catch {
            return null;
        }
    }
    async function writeTask(record) {
        await mkdir(taskDir(record.id), { recursive: true });
        await writeJsonAtomic(join(taskDir(record.id), TASK_FILE), record);
    }
    async function patchTask(id, patch) {
        const current = await readTask(id);
        if (!current) {
            return;
        }
        await writeTask({ ...current, ...patch, updatedAt: now() });
    }
    function countCurrent() {
        return countFrom(database.sqlite);
    }
    /* ---- 备份文件收集 ---- */
    async function buildZip(id) {
        const dir = taskDir(id);
        const snapshotPath = join(dir, 'database.sqlite');
        const zipPath = join(dir, BACKUP_ZIP_NAME);
        await database.sqlite.backup(snapshotPath);
        try {
            const built = await buildBackupArchiveFromSnapshot({
                snapshotPath,
                workingDir: dir,
                archivePath: zipPath,
                mediaRoot,
                mode: 'reference',
                originalStorage,
                photoMaxBytes: config.PHOTO_MAX_BYTES,
                now,
            });
            const zipStat = await stat(zipPath);
            await patchTask(id, {
                status: 'ready',
                byteSize: zipStat.size,
                fileCount: built.fileCount,
                recordCounts: built.recordCounts,
                mode: 'reference',
                formatVersion: BACKUP_FORMAT_VERSION,
                packageOriginalCount: built.packageOriginalCount,
                remoteOriginalCount: built.remoteOriginalCount,
                errorCode: built.warnings.length > 0 ? 'WARNINGS' : null,
            });
        }
        finally {
            for (const leftover of [
                'database.sqlite',
                'records.json',
                'manifest.json',
                'district-catalog.json',
                'remote-originals.json',
                'storage-config.json',
            ]) {
                await rm(join(dir, leftover), { force: true });
            }
            await rm(join(dir, 'files'), { recursive: true, force: true });
            const leftovers = await readdir(dir).catch(() => []);
            for (const leftover of leftovers.filter((name) => name.startsWith('backup.zip.tmp-'))) {
                await rm(join(dir, leftover), { force: true });
            }
        }
    }
    async function runBackup(id) {
        try {
            await patchTask(id, { status: 'running' });
            maintenance.begin();
            try {
                await maintenance.whenIdle();
                await buildZip(id);
            }
            finally {
                maintenance.end();
            }
        }
        catch (error) {
            const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
            await patchTask(id, { status: 'failed', errorCode: code });
        }
        finally {
            busy = false;
        }
    }
    /* ---- 预检 ---- */
    async function runPreflight(archivePath, compressedBytes, keepArchive) {
        const id = randomUUID();
        const workDir = join(backupRoot, PREFLIGHT_DIR, id);
        await mkdir(workDir, { recursive: true });
        let preflightSaved = false;
        try {
            const result = await inspectArchive({ archivePath, workDir, compressedBytes, limits });
            if (result.mode === 'reference') {
                await verifyRemoteOriginalSources({
                    references: result.remoteOriginals,
                    maxBytes: config.PHOTO_MAX_BYTES + ORIGINAL_OVERHEAD_BYTES,
                    originalStorage,
                });
            }
            const token = randomBytes(32).toString('hex');
            const createdAt = now();
            const record = {
                id,
                createdAt,
                expiresAt: createdAt + RESTORE_PREFLIGHT_TTL_MS,
                tokenHash: sha256Hex(token),
                extractedDir: join(PREFLIGHT_DIR, id, 'extracted'),
                counts: result.counts,
                bytes: result.bytes,
                mode: result.mode,
                formatVersion: result.formatVersion,
                packageOriginalCount: result.packageOriginalCount,
                remoteOriginalCount: result.remoteOriginalCount,
                remoteOriginals: result.remoteOriginals,
                warnings: result.warnings,
                used: false,
            };
            await writeJsonAtomic(join(backupRoot, PREFLIGHT_DIR, `${id}.json`), record);
            preflightSaved = true;
            return {
                id,
                status: 'ready',
                token,
                expiresAt: record.expiresAt,
                mode: result.mode,
                formatVersion: result.formatVersion,
                packageOriginalCount: result.packageOriginalCount,
                remoteOriginalCount: result.remoteOriginalCount,
                counts: result.counts,
                currentCounts: countCurrent(),
                bytes: result.bytes,
                warnings: result.warnings,
            };
        }
        finally {
            if (!keepArchive) {
                await rm(archivePath, { force: true });
            }
            if (!preflightSaved) {
                await rm(workDir, { recursive: true, force: true });
            }
        }
    }
    /* ---- 恢复应用 ---- */
    async function applyRestore(input) {
        if (busy) {
            throw new BackupError('BUSY');
        }
        const recordPath = join(backupRoot, PREFLIGHT_DIR, `${input.preflightId}.json`);
        let record;
        try {
            record = JSON.parse(await readFile(recordPath, 'utf8'));
        }
        catch {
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
        const validated = await validateExtractedDatabase(extractedDir, manifest);
        busy = true;
        let candidatePath = null;
        let fallbackPath = null;
        let markerWritten = false;
        maintenance.begin();
        try {
            await maintenance.whenIdle();
            // 当前实例一致回退 DB。
            const fallbackDir = join(dataDir, FALLBACK_DIR);
            await mkdir(fallbackDir, { recursive: true });
            fallbackPath = join(fallbackDir, `${randomUUID()}.sqlite`);
            await database.sqlite.backup(fallbackPath);
            // 预检后再次读取对象实际字节，避免清单或对象变化后继续应用。
            if (validated.mode === 'reference') {
                await verifyRemoteOriginalSources({
                    references: validated.remoteOriginals,
                    maxBytes: config.PHOTO_MAX_BYTES + ORIGINAL_OVERHEAD_BYTES,
                    originalStorage,
                });
            }
            // 原图不可变合并（同 UUID 必须 hash 一致）。
            await mergeMediaFiles(extractedDir, manifest, mediaRoot);
            // 候选 DB：复制 + 清 sessions + 校验。
            candidatePath = join(dataDir, `restore-candidate-${randomUUID()}.sqlite`);
            const candidateMeta = await prepareCandidateDatabase(extractedDir, candidatePath, {
                forceLocalOriginals: validated.mode === 'full',
            });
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
        }
        catch (error) {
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
        }
        finally {
            maintenance.end();
            busy = false;
        }
    }
    /* ---- 服务方法 ---- */
    function readTaskSync(id) {
        const taskPath = join(taskDir(id), TASK_FILE);
        if (!existsSync(taskPath)) {
            return null;
        }
        try {
            return JSON.parse(readFileSync(taskPath, 'utf8'));
        }
        catch {
            return null;
        }
    }
    return {
        async ensureReady() {
            await mkdir(backupRoot, { recursive: true });
            await mkdir(join(backupRoot, TMP_DIR), { recursive: true });
            await mkdir(join(backupRoot, PREFLIGHT_DIR), { recursive: true });
            // 重启时 queued/running 一律标记失败，不假装 ready。
            let entries;
            try {
                entries = await readdir(backupRoot);
            }
            catch {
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
            const records = [];
            let entries;
            try {
                entries = readdirSync(backupRoot);
            }
            catch {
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
            const record = {
                id,
                status: 'queued',
                createdAt,
                updatedAt: createdAt,
                byteSize: null,
                fileCount: null,
                recordCounts: null,
                mode: 'reference',
                formatVersion: BACKUP_FORMAT_VERSION,
                errorCode: null,
            };
            try {
                await writeTask(record);
            }
            catch {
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
/** 在开始写入单个 ZIP 条目前保留有限的临时卷空间。 */
export function assertRestoreEntryCapacity(availableBytes, entryBytes, reserveBytes = RESTORE_TEMP_SPACE_RESERVE_BYTES) {
    if (!Number.isFinite(availableBytes) ||
        !Number.isSafeInteger(entryBytes) ||
        !Number.isSafeInteger(reserveBytes) ||
        availableBytes < 0 ||
        entryBytes < 0 ||
        reserveBytes < 0 ||
        entryBytes + reserveBytes > availableBytes) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '解压目标可用空间不足');
    }
}
/** 计算合并包内媒体和镜像原图后实际需要写入的恢复目标空间。 */
export function calculateRestoreOutputBytes(files, remoteOriginals) {
    if (files.some((file) => !Number.isSafeInteger(file.byteSize) || file.byteSize < 0) ||
        remoteOriginals.some((item) => !Number.isSafeInteger(item.bytes) || item.bytes <= 0)) {
        throw new BackupError('INVALID_ARCHIVE', '恢复文件容量无效');
    }
    const mediaBytes = files
        .filter((file) => file.path.startsWith('files/'))
        .reduce((total, file) => total + file.byteSize, 0) +
        remoteOriginals.reduce((total, item) => total + item.bytes, 0);
    const databaseBytes = files.find((file) => file.path === 'database.sqlite')?.byteSize ?? 0;
    if (!Number.isSafeInteger(mediaBytes) || !Number.isSafeInteger(databaseBytes)) {
        throw new BackupError('INVALID_ARCHIVE', '恢复文件容量无效');
    }
    return { mediaBytes, databaseBytes };
}
const V1_ALLOWED_TOP = new Set(['manifest.json', 'records.json', 'database.sqlite', 'district-catalog.json']);
const V2_ALLOWED_TOP = new Set([
    ...V1_ALLOWED_TOP,
    'remote-originals.json',
    'storage-config.json',
]);
const ALL_ALLOWED_TOP = new Set([...V1_ALLOWED_TOP, ...V2_ALLOWED_TOP]);
function normalizeEntryName(rawName) {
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
function isAllowedEntry(name) {
    if (ALL_ALLOWED_TOP.has(name)) {
        return true;
    }
    return name.startsWith('files/') && name.length > 'files/'.length;
}
function isSymlinkEntry(entry) {
    const mode = entry.externalFileAttributes >>> 16;
    return (mode & 0o170000) === 0o120000;
}
function openZipFile(path) {
    return new Promise((resolvePromise, rejectPromise) => {
        openZip(path, { lazyEntries: true, autoClose: true, decodeStrings: true, validateEntrySizes: true }, (error, zipFile) => {
            if (error || !zipFile) {
                rejectPromise(new BackupError('INVALID_ARCHIVE', '无法读取备份包'));
                return;
            }
            resolvePromise(zipFile);
        });
    });
}
function openEntryStream(zipFile, entry) {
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
export async function inspectArchive(input) {
    const { archivePath, workDir, compressedBytes, limits } = input;
    if (compressedBytes > limits.compressedMaxBytes) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '备份包超出大小限制');
    }
    const extractedDir = join(workDir, 'extracted');
    await mkdir(extractedDir, { recursive: true });
    await assertNoExistingSymlinkComponents(extractedDir);
    const zipFile = await openZipFile(archivePath);
    const seen = new Set();
    const extracted = new Map();
    let entryCount = 0;
    let unpackedTotal = 0;
    try {
        await new Promise((resolvePromise, rejectPromise) => {
            let settled = false;
            const fail = (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    zipFile.close();
                }
                catch {
                    // 忽略关闭错误。
                }
                rejectPromise(error instanceof BackupError
                    ? error
                    : new BackupError('INVALID_ARCHIVE', '备份包无法解析'));
            };
            const handleEntry = async (entry) => {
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
                await assertNoExistingSymlinkComponents(dirname(dest));
                const capacity = await filesystemCapacity(dirname(dest));
                assertRestoreEntryCapacity(capacity.availableBytes, size);
                const stream = await openEntryStream(zipFile, entry);
                const hash = createHash('sha256');
                let byteSize = 0;
                stream.on('data', (chunk) => {
                    byteSize += chunk.length;
                    if (byteSize > size) {
                        stream.destroy(new BackupError('INVALID_ARCHIVE', '备份包条目大小不一致'));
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
            zipFile.on('entry', (entry) => {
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
    }
    finally {
        try {
            zipFile.close();
        }
        catch {
            // 忽略关闭错误。
        }
    }
    // manifest 必须存在且格式严格。
    const manifestPath = join(extractedDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
        throw new BackupError('INVALID_ARCHIVE', '备份包缺少 manifest');
    }
    const manifest = await readManifest(extractedDir);
    const allowedTop = manifest.formatVersion === BACKUP_LEGACY_FORMAT_VERSION ? V1_ALLOWED_TOP : V2_ALLOWED_TOP;
    const warnings = [];
    const manifestPaths = new Set();
    for (const file of manifest.files) {
        if (file.path === 'manifest.json') {
            throw new BackupError('INVALID_ARCHIVE', 'manifest 不得自引用');
        }
        if (manifestPaths.has(file.path)) {
            throw new BackupError('INVALID_ARCHIVE', 'manifest 含重复文件');
        }
        manifestPaths.add(file.path);
        if (file.path.startsWith('files/')) {
            const relative = file.path.slice('files/'.length);
            assertControlledRelative(relative, '资源');
        }
        else if (!allowedTop.has(file.path)) {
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
        if (!manifestPaths.has(name)) {
            throw new BackupError('INVALID_ARCHIVE', '备份包含未在 manifest 声明的文件');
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
    const validated = await validateExtractedDatabase(extractedDir, manifest);
    return {
        manifest,
        extractedDir,
        counts: validated.counts,
        bytes: { compressed: compressedBytes, unpacked: unpackedTotal, files: extracted.size },
        mode: validated.mode,
        formatVersion: manifest.formatVersion,
        packageOriginalCount: validated.packageOriginalCount,
        remoteOriginalCount: validated.remoteOriginals.length,
        remoteOriginals: validated.remoteOriginals,
        warnings,
    };
}
/** 引用型恢复必须核验对象实际字节；HEAD/ETag 或用户元数据不构成验证。 */
export async function verifyRemoteOriginalSources(input) {
    for (const item of input.references) {
        const reference = {
            storage: 'object',
            profileId: item.profileId,
            objectKey: item.objectKey,
            relativePath: item.relativePath,
            bytes: item.bytes,
            sha256: item.sha256,
            contentType: item.contentType,
        };
        try {
            if (input.mirrorDir) {
                await readVerifiedOriginalMirror(input.mirrorDir, reference, input.maxBytes);
                continue;
            }
            if (!input.originalStorage) {
                throw new BackupError('INVALID_INPUT', '引用型恢复需要远端存储或原图镜像');
            }
            const verified = await input.originalStorage.verifyOriginal(reference, input.maxBytes);
            if (!verified.exists || !verified.matches || verified.bytes !== item.bytes || verified.sha256 !== item.sha256) {
                throw new BackupError('INVALID_ARCHIVE', '远端原图实际字节核验失败');
            }
        }
        catch (error) {
            if (error instanceof BackupError && error.code === 'INVALID_INPUT') {
                throw error;
            }
            // 不向 API/CLI 回显对象 Key、endpoint 或 SDK 原始错误。
            throw new BackupError('INVALID_ARCHIVE', '远端原图不可用或内容不匹配');
        }
    }
}
async function readManifest(extractedDir) {
    let parsed;
    try {
        parsed = JSON.parse(await readFile(join(extractedDir, 'manifest.json'), 'utf8'));
    }
    catch {
        throw new BackupError('INVALID_ARCHIVE', 'manifest 无法解析');
    }
    const result = backupManifestSchema.safeParse(parsed);
    if (!result.success) {
        throw new BackupError('INVALID_ARCHIVE', 'manifest 结构无效');
    }
    return result.data;
}
/** 校验目录文件存在且版本与 manifest.catalogVersion 一致，缺失即拒绝（不冒充完整新备份）。 */
async function validateDistrictCatalog(catalogPath, manifest) {
    let parsed;
    try {
        parsed = JSON.parse(await readFile(catalogPath, 'utf8'));
    }
    catch {
        throw new BackupError('INVALID_ARCHIVE', '目录文件无法解析');
    }
    if (typeof parsed !== 'object' || parsed === null) {
        throw new BackupError('INVALID_ARCHIVE', '目录文件结构无效');
    }
    const meta = parsed.meta;
    const version = typeof meta === 'object' &&
        meta !== null &&
        typeof meta.version === 'string'
        ? meta.version
        : null;
    if (version === null) {
        throw new BackupError('INVALID_ARCHIVE', '目录文件缺少版本');
    }
    if (version !== manifest.catalogVersion) {
        throw new BackupError('INVALID_ARCHIVE', '目录版本与 manifest 不一致');
    }
}
/** 应用前重新核验已解压副本的逐文件 hash/size，防止预检后被篡改。 */
async function verifyExtractedFiles(extractedDir, manifest) {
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
const REQUIRED_COLUMNS = {
    users: ['id', 'singleton_slot', 'password_hash'],
    photos: ['id', 'relative_original', 'sha256', 'bytes', 'status'],
    schema_migration_journal: ['number', 'name', 'sha256'],
};
async function validateExtractedDatabase(extractedDir, manifest) {
    const dbPath = join(extractedDir, 'database.sqlite');
    const conn = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        const integrity = conn.pragma('integrity_check');
        const first = integrity[0];
        const ok = first && Object.values(first)[0] === 'ok';
        if (!ok) {
            throw new BackupError('INVALID_ARCHIVE', '备份数据库完整性校验失败');
        }
        const fk = conn.pragma('foreign_key_check');
        if (fk.length > 0) {
            throw new BackupError('INVALID_ARCHIVE', '备份数据库外键校验失败');
        }
        const master = conn
            .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','view')")
            .all();
        if (master.length > 0) {
            throw new BackupError('INVALID_ARCHIVE', '备份数据库含未知触发器或视图');
        }
        const tables = new Set(conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
        for (const table of REQUIRED_TABLES) {
            if (!tables.has(table)) {
                throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需表');
            }
        }
        const indexes = new Set(conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all().map((row) => row.name));
        for (const index of REQUIRED_INDEXES) {
            if (!indexes.has(index)) {
                throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需索引');
            }
        }
        for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
            const actual = new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
            for (const column of columns) {
                if (!actual.has(column)) {
                    throw new BackupError('INVALID_ARCHIVE', '备份数据库缺少必需列');
                }
            }
        }
        const journal = readBackupSchemaVersions(conn);
        assertManifestSchemaVersionsMatchJournal(manifest, journal);
        const users = conn.prepare('SELECT COUNT(*) AS n, MIN(singleton_slot) AS s FROM users').get();
        if (users.n > 1 || (users.n === 1 && users.s !== 1)) {
            throw new BackupError('INVALID_ARCHIVE', '备份数据库账户不合法');
        }
        const formatVersion = manifest.formatVersion;
        const mode = manifest.formatVersion === BACKUP_LEGACY_FORMAT_VERSION ? 'full' : manifest.mode;
        let remoteOriginals = [];
        if (manifest.formatVersion === BACKUP_FORMAT_VERSION) {
            for (const path of ['remote-originals.json', 'storage-config.json']) {
                if (!existsSync(join(extractedDir, path))) {
                    throw new BackupError('INVALID_ARCHIVE', 'v2 备份缺少原图索引或配置说明');
                }
            }
            let remotePayload;
            let storagePayload;
            try {
                remotePayload = JSON.parse(await readFile(join(extractedDir, 'remote-originals.json'), 'utf8'));
                storagePayload = JSON.parse(await readFile(join(extractedDir, 'storage-config.json'), 'utf8'));
            }
            catch {
                throw new BackupError('INVALID_ARCHIVE', 'v2 原图索引或配置说明无法解析');
            }
            const remoteParsed = remoteOriginalsFileSchema.safeParse(remotePayload);
            const storageParsed = storageConfigDescriptionSchema.safeParse(storagePayload);
            if (!remoteParsed.success || !storageParsed.success) {
                throw new BackupError('INVALID_ARCHIVE', 'v2 原图索引或配置说明结构无效');
            }
            remoteOriginals = remoteParsed.data.originals;
            if (remoteOriginals.length !== manifest.remoteOriginalCount ||
                storageParsed.data.remoteProfiles.join('\n') !==
                    [...new Set(remoteOriginals.map((item) => item.profileId))].sort().join('\n') ||
                storageParsed.data.credentialsRequiredSeparately !== (remoteOriginals.length > 0)) {
                throw new BackupError('INVALID_ARCHIVE', 'v2 原图计数或配置说明不一致');
            }
            const remoteIds = new Set();
            for (const item of remoteOriginals) {
                if (remoteIds.has(item.photoId)) {
                    throw new BackupError('INVALID_ARCHIVE', '远端原图清单含重复照片');
                }
                remoteIds.add(item.photoId);
            }
        }
        const photoColumns = new Set(conn.prepare('PRAGMA table_info(photos)').all().map((row) => row.name));
        const hasStorageColumns = photoColumns.has('original_storage') &&
            photoColumns.has('original_profile_id') &&
            photoColumns.has('original_object_key');
        if (formatVersion === BACKUP_FORMAT_VERSION && !hasStorageColumns) {
            throw new BackupError('INVALID_ARCHIVE', 'v2 数据库缺少原图定位列');
        }
        const photoRows = conn
            .prepare(hasStorageColumns
            ? `SELECT id, relative_original, sha256, bytes, content_type,
                    original_storage, original_profile_id, original_object_key
               FROM photos`
            : `SELECT id, relative_original, sha256, bytes, content_type,
                    'local' AS original_storage, NULL AS original_profile_id,
                    NULL AS original_object_key
               FROM photos`)
            .all();
        const byPath = new Map(manifest.files.map((file) => [file.path, file]));
        const remoteById = new Map(remoteOriginals.map((item) => [item.photoId, item]));
        const photoPaths = new Set();
        let localCount = 0;
        let packagedCount = 0;
        for (const row of photoRows) {
            assertControlledRelative(row.relative_original, '照片原图');
            if (photoPaths.has(row.relative_original)) {
                throw new BackupError('INVALID_ARCHIVE', '数据库重复引用原图路径');
            }
            photoPaths.add(row.relative_original);
            const entry = byPath.get(`files/${row.relative_original}`);
            const remote = remoteById.get(row.id);
            const isObject = row.original_storage === 'object';
            if (isObject && formatVersion === BACKUP_FORMAT_VERSION && mode === 'reference') {
                if (!row.original_profile_id ||
                    !row.original_object_key ||
                    !remote ||
                    remote.profileId !== row.original_profile_id ||
                    remote.objectKey !== row.original_object_key ||
                    remote.relativePath !== row.relative_original ||
                    remote.sha256 !== row.sha256 ||
                    remote.bytes !== row.bytes ||
                    remote.contentType !== row.content_type) {
                    throw new BackupError('INVALID_ARCHIVE', '数据库与远端原图清单不一致');
                }
            }
            else if (!isObject) {
                localCount += 1;
                if (row.original_profile_id !== null || row.original_object_key !== null || remote) {
                    throw new BackupError('INVALID_ARCHIVE', '本地原图包含远端定位');
                }
            }
            else if (mode === 'full' && remote) {
                throw new BackupError('INVALID_ARCHIVE', '完整包不得保留远端原图依赖');
            }
            else if (formatVersion === BACKUP_LEGACY_FORMAT_VERSION && remote) {
                throw new BackupError('INVALID_ARCHIVE', 'v1 备份不得包含 v2 远端原图清单');
            }
            const mustBePackaged = formatVersion === BACKUP_LEGACY_FORMAT_VERSION || mode === 'full' || !isObject;
            if (mustBePackaged) {
                if (!entry || entry.sha256 !== row.sha256 || entry.byteSize !== row.bytes) {
                    throw new BackupError('INVALID_ARCHIVE', '备份记录与原图不一致');
                }
                packagedCount += 1;
            }
            else if (entry) {
                throw new BackupError('INVALID_ARCHIVE', '引用型备份意外包含远端原图字节');
            }
        }
        if (formatVersion === BACKUP_FORMAT_VERSION &&
            ((mode === 'reference' &&
                remoteById.size !== photoRows.filter((row) => row.original_storage === 'object').length) ||
                (mode === 'full' && remoteById.size !== 0))) {
            throw new BackupError('INVALID_ARCHIVE', '远端原图清单未与数据库逐条匹配');
        }
        for (const file of manifest.files) {
            if (file.path.startsWith('files/originals/')) {
                const relative = file.path.slice('files/'.length);
                if (!photoPaths.has(relative)) {
                    throw new BackupError('INVALID_ARCHIVE', '备份含未引用的原图文件');
                }
            }
        }
        if (manifest.formatVersion === BACKUP_FORMAT_VERSION) {
            if (packagedCount !== manifest.packageOriginalCount ||
                remoteOriginals.length !== manifest.remoteOriginalCount) {
                throw new BackupError('INVALID_ARCHIVE', 'manifest 原图计数与数据库不一致');
            }
            const expectedBackend = remoteOriginals.length === 0 ? 'local' : localCount > 0 ? 'mixed' : 'object';
            const configDescription = storageConfigDescriptionSchema.parse(JSON.parse(await readFile(join(extractedDir, 'storage-config.json'), 'utf8')));
            if (configDescription.backend !== expectedBackend) {
                throw new BackupError('INVALID_ARCHIVE', '存储配置说明与数据库不一致');
            }
        }
        const counts = countFrom(conn);
        if (Object.keys(counts).some((key) => counts[key] !== manifest.recordCounts[key])) {
            throw new BackupError('INVALID_ARCHIVE', 'manifest 记录计数与数据库不一致');
        }
        return {
            counts,
            mode,
            packageOriginalCount: formatVersion === BACKUP_LEGACY_FORMAT_VERSION ? photoRows.length : packagedCount,
            remoteOriginals,
        };
    }
    finally {
        conn.close();
    }
}
/* ------------------------------------------------------------------ *
 * 媒体合并 / 候选库（API 与 CLI 共享）
 * ------------------------------------------------------------------ */
export async function mergeMediaFiles(extractedDir, manifest, mediaDir) {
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
            await assertNoExistingSymlinkComponents(dirname(dest));
            if ((await lstat(dest)).isSymbolicLink()) {
                throw new BackupError('INVALID_INPUT', '媒体目标不能是符号链接');
            }
            const existing = await hashFile(dest);
            if (existing.sha256 !== file.sha256 || existing.byteSize !== file.byteSize) {
                throw new BackupError('CONFLICT', '现有原图与备份内容冲突');
            }
            continue;
        }
        await assertNoExistingSymlinkComponents(dirname(dest));
        await mkdir(dirname(dest), { recursive: true });
        const part = `${dest}.part-${randomUUID()}`;
        await copyFile(src, part);
        await rename(part, dest);
        copied += 1;
    }
    return copied;
}
export async function mergeMirrorOriginals(references, mirrorDir, mediaDir, maxBytes) {
    const root = resolve(mediaDir);
    let copied = 0;
    for (const item of references) {
        const reference = {
            storage: 'object',
            profileId: item.profileId,
            objectKey: item.objectKey,
            relativePath: item.relativePath,
            bytes: item.bytes,
            sha256: item.sha256,
            contentType: item.contentType,
        };
        const dest = join(root, item.relativePath);
        assertInside(root, dest, '镜像恢复目标');
        if (existsSync(dest)) {
            await assertNoExistingSymlinkComponents(dirname(dest));
            if ((await lstat(dest)).isSymbolicLink()) {
                throw new BackupError('INVALID_INPUT', '镜像恢复目标不能是符号链接');
            }
            const existing = await hashFile(dest);
            if (existing.byteSize !== item.bytes || existing.sha256 !== item.sha256) {
                throw new BackupError('CONFLICT', '镜像原图与现有媒体内容冲突');
            }
            continue;
        }
        const content = await readVerifiedOriginalMirror(mirrorDir, reference, maxBytes);
        await assertNoExistingSymlinkComponents(dirname(dest));
        await mkdir(dirname(dest), { recursive: true });
        const part = `${dest}.part-${randomUUID()}`;
        await writeFile(part, content, { flag: 'wx' });
        try {
            await link(part, dest);
            copied += 1;
        }
        catch (error) {
            if (error.code === 'EEXIST') {
                const existing = await hashFile(dest);
                if (existing.byteSize !== item.bytes || existing.sha256 !== item.sha256) {
                    throw new BackupError('CONFLICT', '镜像原图与现有媒体内容冲突');
                }
            }
            else {
                throw error;
            }
        }
        finally {
            await rm(part, { force: true });
        }
    }
    return copied;
}
/** 将稳定逻辑原图路径复制到独立镜像目录，不覆盖冲突内容，也不删除任一侧。 */
export async function copyOriginalsToMirror(options) {
    const targetRoot = resolve(options.targetDir);
    const seenPhotoIds = new Set();
    const seenPaths = new Map();
    let missingBytes = 0;
    for (const item of options.items) {
        if (seenPhotoIds.has(item.photoId)) {
            throw new BackupError('INVALID_ARCHIVE', '原图清单包含重复照片');
        }
        seenPhotoIds.add(item.photoId);
        assertControlledRelative(item.reference.relativePath, '原图镜像路径');
        const previousHash = seenPaths.get(item.reference.relativePath);
        if (previousHash && previousHash !== item.reference.sha256) {
            throw new BackupError('CONFLICT', '原图镜像路径存在内容冲突');
        }
        seenPaths.set(item.reference.relativePath, item.reference.sha256);
        if (item.reference.bytes > options.maxBytes) {
            throw new BackupError('PAYLOAD_TOO_LARGE', '原图超过镜像读取上限');
        }
        const target = resolve(targetRoot, item.reference.relativePath);
        assertInside(targetRoot, target, '原图镜像目标');
        if (!existsSync(target)) {
            missingBytes += item.reference.bytes;
        }
    }
    await assertNoExistingSymlinkComponents(targetRoot);
    const capacity = await filesystemCapacity(targetRoot);
    if (missingBytes > capacity.availableBytes) {
        throw new BackupError('PAYLOAD_TOO_LARGE', '原图镜像目标空间不足');
    }
    await mkdir(targetRoot, { recursive: true });
    await assertNoSymlinkComponents(targetRoot);
    let copied = 0;
    let reused = 0;
    let byteSize = 0;
    for (const item of options.items) {
        const reference = item.reference;
        const target = resolve(targetRoot, reference.relativePath);
        assertInside(targetRoot, target, '原图镜像目标');
        if (existsSync(target)) {
            const existing = await readVerifiedOriginalMirror(targetRoot, reference, options.maxBytes);
            byteSize += existing.length;
            reused += 1;
            continue;
        }
        let content;
        try {
            if (options.sourceMirrorDir) {
                content = await readVerifiedOriginalMirror(options.sourceMirrorDir, reference, options.maxBytes);
            }
            else if (options.originalStorage) {
                content = await options.originalStorage.readOriginal(reference, options.maxBytes);
            }
            else {
                throw new BackupError('INVALID_INPUT', '复制 OSS 原图需要配置或已验证镜像');
            }
        }
        catch (error) {
            if (error instanceof BackupError && error.code === 'INVALID_INPUT') {
                throw error;
            }
            throw new BackupError('INVALID_ARCHIVE', '源原图不可用或内容不匹配');
        }
        await assertNoExistingSymlinkComponents(dirname(target));
        await mkdir(dirname(target), { recursive: true });
        await assertNoSymlinkComponents(dirname(target));
        const part = `${target}.part-${randomUUID()}`;
        await writeFile(part, content, { flag: 'wx' });
        try {
            await link(part, target);
            const verified = await readVerifiedOriginalMirror(targetRoot, reference, options.maxBytes);
            if (!verified.equals(content)) {
                throw new BackupError('CONFLICT', '镜像写入后核验失败');
            }
            copied += 1;
            byteSize += verified.length;
        }
        catch (error) {
            if (error.code === 'EEXIST') {
                const existing = await readVerifiedOriginalMirror(targetRoot, reference, options.maxBytes);
                reused += 1;
                byteSize += existing.length;
            }
            else {
                throw error;
            }
        }
        finally {
            await rm(part, { force: true });
        }
    }
    return { copied, reused, byteSize };
}
export async function prepareCandidateDatabase(extractedDir, candidatePath, options = {}) {
    await copyFile(join(extractedDir, 'database.sqlite'), candidatePath);
    const conn = new Database(candidatePath);
    try {
        conn.pragma('foreign_keys = ON');
        conn.exec('DELETE FROM sessions;');
        // 只在候选副本上增量应用新迁移；不改迁移 SQL/hash，不要求旧包已有新列。
        applyMigrations(conn);
        if (options.forceLocalOriginals) {
            conn.prepare(`UPDATE photos
            SET original_storage = 'local',
                original_profile_id = NULL,
                original_object_key = NULL
          WHERE original_storage = 'object'`).run();
        }
        const integrity = conn.pragma('integrity_check');
        const first = integrity[0];
        if (!first || Object.values(first)[0] !== 'ok') {
            throw new BackupError('INVALID_ARCHIVE', '候选数据库完整性校验失败');
        }
        if (conn.pragma('foreign_key_check').length > 0) {
            throw new BackupError('INVALID_ARCHIVE', '候选数据库外键校验失败');
        }
    }
    finally {
        conn.close();
    }
    return hashFile(candidatePath);
}
const SAFE_CANDIDATE_SQLITE = /^restore-candidate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite$/i;
const SAFE_FALLBACK_SQLITE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite$/i;
/** 严格校验 marker 字段类型，避免 `as` 掩盖非法 JSON。 */
function isPendingMarkerShape(value) {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const record = value;
    return (typeof record.version === 'number' &&
        typeof record.createdAt === 'number' &&
        typeof record.phase === 'string' &&
        typeof record.databaseFilename === 'string' &&
        typeof record.candidateDb === 'string' &&
        typeof record.candidateSha256 === 'string' &&
        typeof record.fallbackDb === 'string');
}
/**
 * 解析回退数据库相对路径：只接受固定的 `restore-fallback/<uuid>.sqlite`。
 * 拒绝绝对路径、目录穿越、任意子目录与非法文件名，兼容 Windows/POSIX 分隔符。
 */
function parseFallbackRelative(value) {
    const parts = value.split(/[\\/]/);
    if (parts.length !== 2 || parts[0] !== FALLBACK_DIR) {
        return null;
    }
    return SAFE_FALLBACK_SQLITE.test(parts[1]) ? parts[1] : null;
}
function verifyDatabaseFile(path) {
    if (!existsSync(path)) {
        return false;
    }
    let conn = null;
    try {
        conn = new Database(path, { readonly: true, fileMustExist: true });
        const integrity = conn.pragma('integrity_check');
        const first = integrity[0];
        if (!first || Object.values(first)[0] !== 'ok') {
            return false;
        }
        if (conn.pragma('foreign_key_check').length > 0) {
            return false;
        }
        return true;
    }
    catch {
        return false;
    }
    finally {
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
export async function applyPendingRestore(config) {
    const dataDir = resolve(findRepoRoot(), config.DATA_DIR);
    const markerPath = join(dataDir, PENDING_MARKER_FILENAME);
    if (!existsSync(markerPath)) {
        return { applied: false };
    }
    let marker;
    try {
        const parsed = JSON.parse(await readFile(markerPath, 'utf8'));
        if (!isPendingMarkerShape(parsed)) {
            return { applied: false, failed: true, message: '恢复标记字段类型非法' };
        }
        marker = parsed;
    }
    catch {
        return { applied: false, failed: true, message: '恢复标记无法解析' };
    }
    if (marker.version !== 1) {
        return { applied: false, failed: true, message: '恢复标记版本不支持' };
    }
    const fallbackFile = parseFallbackRelative(marker.fallbackDb);
    if (marker.databaseFilename !== DATABASE_FILENAME ||
        !SAFE_CANDIDATE_SQLITE.test(marker.candidateDb) ||
        fallbackFile === null) {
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
    const restoreOld = async () => {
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
    }
    catch {
        try {
            await restoreOld();
        }
        catch {
            // 回滚失败时保留诊断，不删除资产。
        }
        return { applied: false, failed: true, message: '应用恢复失败，已尽力回滚' };
    }
}
function assertNotSymlink(path) {
    try {
        const info = lstatSync(path);
        if (info.isSymbolicLink()) {
            throw new BackupError('INVALID_INPUT', '目标目录不能是符号链接');
        }
    }
    catch (error) {
        if (error instanceof BackupError) {
            throw error;
        }
        // 目标不存在时允许后续创建。
    }
}
async function filesystemCapacity(path) {
    let current = resolve(path);
    while (true) {
        try {
            const [fsInfo, fileInfo] = await Promise.all([statfs(current), stat(current)]);
            return { dev: fileInfo.dev, availableBytes: fsInfo.bavail * fsInfo.bsize };
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                throw new BackupError('INVALID_INPUT', '恢复目标空间不可读取');
            }
            const parent = dirname(current);
            if (parent === current) {
                throw new BackupError('INVALID_INPUT', '恢复目标空间不可读取');
            }
            current = parent;
        }
    }
}
async function preflightRestoreSpace(input) {
    const { mediaBytes, databaseBytes } = calculateRestoreOutputBytes(input.manifest.files, input.remoteOriginals);
    const requirements = [
        { path: input.mediaDir, bytes: mediaBytes },
        { path: input.dataDir, bytes: databaseBytes + 64 * 1024 * 1024 },
    ];
    const byDevice = new Map();
    for (const item of requirements) {
        await assertNoExistingSymlinkComponents(item.path);
        const capacity = await filesystemCapacity(item.path);
        const current = byDevice.get(capacity.dev);
        byDevice.set(capacity.dev, {
            needed: (current?.needed ?? 0) + item.bytes,
            available: current?.available ?? capacity.availableBytes,
        });
    }
    for (const capacity of byDevice.values()) {
        if (capacity.needed > capacity.available) {
            throw new BackupError('PAYLOAD_TOO_LARGE', '恢复目标可用空间不足');
        }
    }
}
export async function restoreArchive(options) {
    assertNotSymlink(options.dataDir);
    assertNotSymlink(options.mediaDir);
    const hasLimitOverride = options.maxCompressedBytes !== undefined || options.maxUnpackedBytes !== undefined;
    if (hasLimitOverride && !options.offlineFull) {
        throw new BackupError('INVALID_INPUT', '容量覆盖仅能与 --offline-full 一起使用');
    }
    const configuredCompressed = options.maxCompressedBytes ?? OFFLINE_FULL_LIMITS.compressedMaxBytes;
    const configuredUnpacked = options.maxUnpackedBytes ?? OFFLINE_FULL_LIMITS.unpackedMaxBytes;
    if (options.offlineFull &&
        (configuredCompressed <= 0 ||
            configuredUnpacked <= 0 ||
            configuredCompressed > OFFLINE_FULL_LIMITS.maxConfiguredBytes ||
            configuredUnpacked > OFFLINE_FULL_LIMITS.maxConfiguredBytes)) {
        throw new BackupError('INVALID_INPUT', '离线容量必须为正数且不能超过 20 GiB');
    }
    const compressedBytes = (await stat(options.archivePath)).size;
    const limits = {
        compressedMaxBytes: options.offlineFull ? configuredCompressed : RESTORE_LIMITS.compressedMaxBytes,
        unpackedMaxBytes: options.offlineFull ? configuredUnpacked : RESTORE_LIMITS.unpackedMaxBytes,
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
        if (options.offlineFull && result.mode !== 'full') {
            throw new BackupError('INVALID_INPUT', '--offline-full 只接受完整备份');
        }
        if (result.mode === 'reference') {
            await verifyRemoteOriginalSources({
                references: result.remoteOriginals,
                maxBytes: (options.photoMaxBytes ?? 31457280) + ORIGINAL_OVERHEAD_BYTES,
                ...(options.mirrorDir ? { mirrorDir: options.mirrorDir } : {}),
                ...(options.originalStorage ? { originalStorage: options.originalStorage } : {}),
            });
        }
        await preflightRestoreSpace({
            dataDir: options.dataDir,
            mediaDir: options.mediaDir,
            manifest: result.manifest,
            remoteOriginals: options.mirrorDir ? result.remoteOriginals : [],
        });
        if (options.apply) {
            await assertNoExistingSymlinkComponents(options.dataDir);
            await assertNoExistingSymlinkComponents(options.mediaDir);
            await mkdir(options.dataDir, { recursive: true });
            await mkdir(options.mediaDir, { recursive: true });
            const dbPath = join(options.dataDir, DATABASE_FILENAME);
            if (existsSync(dbPath) && !options.confirm) {
                throw new BackupError('CONFLICT', '目标数据库已存在且未确认覆盖');
            }
            assertNotSymlink(dbPath);
            await mergeMediaFiles(result.extractedDir, result.manifest, options.mediaDir);
            if (result.mode === 'reference' && options.mirrorDir) {
                await mergeMirrorOriginals(result.remoteOriginals, options.mirrorDir, options.mediaDir, (options.photoMaxBytes ?? 31457280) + ORIGINAL_OVERHEAD_BYTES);
            }
            const candidatePath = join(options.dataDir, `restore-candidate-${randomUUID()}.sqlite`);
            try {
                await prepareCandidateDatabase(result.extractedDir, candidatePath, {
                    forceLocalOriginals: result.mode === 'full' || (result.mode === 'reference' && !!options.mirrorDir),
                });
                await rm(dbPath, { force: true });
                await rm(`${dbPath}-wal`, { force: true });
                await rm(`${dbPath}-shm`, { force: true });
                await rename(candidatePath, dbPath);
            }
            finally {
                await rm(candidatePath, { force: true });
            }
        }
        return {
            status: 'ready',
            applied: options.apply,
            mode: result.mode,
            formatVersion: result.formatVersion,
            packageOriginalCount: result.packageOriginalCount,
            remoteOriginalCount: result.remoteOriginalCount,
            counts: result.counts,
            bytes: result.bytes,
            warnings: result.warnings,
        };
    }
    finally {
        await rm(workDir, { recursive: true, force: true });
    }
}
//# sourceMappingURL=backupService.js.map