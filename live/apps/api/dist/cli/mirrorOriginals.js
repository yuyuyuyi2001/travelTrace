import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { remoteOriginalsFileSchema } from '@mytravel/shared';
import Database from 'better-sqlite3';
import { createConfig } from '../config.js';
import { BackupError, copyOriginalsToMirror, } from '../services/backupService.js';
import { createOriginalStorage, originalReferenceFromPhoto, } from '../services/originalStorage.js';
function parseArgs(argv) {
    const values = new Map();
    let useConfig = false;
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === '--use-config') {
            if (useConfig)
                return null;
            useConfig = true;
            continue;
        }
        if (!token.startsWith('--'))
            return null;
        const key = token.slice(2);
        if (!['database', 'media-dir', 'manifest', 'target-dir', 'mirror-dir'].includes(key))
            return null;
        const value = argv[index + 1];
        if (!value || value.startsWith('--') || values.has(key))
            return null;
        values.set(key, value);
        index += 1;
    }
    const databasePath = values.get('database');
    const mediaDir = values.get('media-dir');
    const manifestPath = values.get('manifest');
    const targetDir = values.get('target-dir');
    const sourceMirrorDir = values.get('mirror-dir');
    if (!targetDir || (!databasePath && !manifestPath) || (sourceMirrorDir && useConfig))
        return null;
    if (databasePath && !mediaDir)
        return null;
    if (!sourceMirrorDir && !useConfig)
        return null;
    return {
        ...(databasePath ? { databasePath } : {}),
        ...(mediaDir ? { mediaDir } : {}),
        ...(manifestPath ? { manifestPath } : {}),
        targetDir,
        ...(sourceMirrorDir ? { sourceMirrorDir } : {}),
        useConfig,
    };
}
function usage() {
    return [
        '用法一：node mirrorOriginals.js --database <travel.sqlite> --media-dir <媒体目录> --target-dir <独立镜像目录> [--manifest <remote-originals.json>] [--mirror-dir <已有镜像根> | --use-config]',
        '用法二：node mirrorOriginals.js --manifest <remote-originals.json> --target-dir <独立镜像目录> [--mirror-dir <已有镜像根> | --use-config]',
        '数据库模式复制其中全部原图；清单模式按版本化远端索引复制远端原图。目标文件名沿用 originals/<uuid>.<ext>。',
        '目标已存在且 SHA/大小相同则复用；内容冲突会拒绝覆盖。不会删除源或目标文件，只输出计数摘要。',
    ].join('\n');
}
function readManifest(path) {
    let parsed;
    try {
        parsed = JSON.parse(requireText(path));
    }
    catch {
        throw new BackupError('INVALID_ARCHIVE', '原图清单无法解析');
    }
    const result = remoteOriginalsFileSchema.safeParse(parsed);
    if (!result.success) {
        throw new BackupError('INVALID_ARCHIVE', '原图清单结构无效');
    }
    return result.data.originals.map((item) => ({
        photoId: item.photoId,
        reference: {
            storage: 'object',
            profileId: item.profileId,
            objectKey: item.objectKey,
            relativePath: item.relativePath,
            bytes: item.bytes,
            sha256: item.sha256,
            contentType: item.contentType,
        },
    }));
}
function requireText(path) {
    // sync read is limited to the small versioned index; raw SDK errors never reach stdout.
    return readFileSync(path, 'utf8');
}
function sameRemoteReferences(databaseItems, manifestItems) {
    const byPhoto = new Map(manifestItems.map((item) => [item.photoId, item.reference]));
    const databaseRemote = databaseItems.filter((item) => item.reference.storage === 'object');
    if (byPhoto.size !== databaseRemote.length)
        return false;
    return databaseRemote.every((item) => {
        const indexed = byPhoto.get(item.photoId);
        return (indexed?.profileId === item.reference.profileId &&
            indexed.objectKey === item.reference.objectKey &&
            indexed.relativePath === item.reference.relativePath &&
            indexed.sha256 === item.reference.sha256 &&
            indexed.bytes === item.reference.bytes &&
            indexed.contentType === item.reference.contentType);
    });
}
async function readDatabaseItems(databasePath) {
    const absolute = resolve(databasePath);
    const info = lstatSync(absolute);
    if (!info.isFile() || info.isSymbolicLink()) {
        throw new BackupError('INVALID_INPUT', '数据库路径必须是普通文件');
    }
    const snapshotDir = await mkdtemp(resolve(tmpdir(), 'mytravel-mirror-db-'));
    const snapshotPath = resolve(snapshotDir, 'database.sqlite');
    const source = new Database(absolute, { readonly: true, fileMustExist: true });
    try {
        await source.backup(snapshotPath);
    }
    finally {
        source.close();
    }
    const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
        const columns = new Set(snapshot.prepare('PRAGMA table_info(photos)').all().map((row) => row.name));
        const required = [
            'original_storage',
            'original_profile_id',
            'original_object_key',
            'relative_original',
            'bytes',
            'sha256',
            'content_type',
        ];
        if (!required.every((column) => columns.has(column))) {
            throw new BackupError('INVALID_ARCHIVE', '数据库缺少原图定位列');
        }
        const rows = snapshot
            .prepare(`SELECT id,
                original_storage AS originalStorage,
                original_profile_id AS originalProfileId,
                original_object_key AS originalObjectKey,
                relative_original AS relativeOriginal,
                bytes,
                sha256,
                content_type AS contentType
           FROM photos
          ORDER BY id`)
            .all();
        return {
            items: rows.map((row) => ({
                photoId: row.id,
                reference: originalReferenceFromPhoto(row),
            })),
            snapshotDir,
        };
    }
    catch (error) {
        await rm(snapshotDir, { recursive: true, force: true });
        throw error;
    }
    finally {
        snapshot.close();
    }
}
async function run(argv) {
    const options = parseArgs(argv);
    if (!options) {
        process.stderr.write(`${usage()}\n`);
        return 2;
    }
    const targetDir = resolve(options.targetDir);
    const sourceMirrorDir = options.sourceMirrorDir ? resolve(options.sourceMirrorDir) : undefined;
    if (sourceMirrorDir) {
        const overlaps = targetDir === sourceMirrorDir ||
            targetDir.startsWith(`${sourceMirrorDir}${sep}`) ||
            sourceMirrorDir.startsWith(`${targetDir}${sep}`);
        if (overlaps) {
            process.stderr.write('拒绝使用重叠的源与目标镜像目录\n');
            return 2;
        }
    }
    if (options.mediaDir) {
        const mediaDir = resolve(options.mediaDir);
        if (targetDir === mediaDir ||
            targetDir.startsWith(`${mediaDir}${sep}`) ||
            mediaDir.startsWith(`${targetDir}${sep}`)) {
            process.stderr.write('目标镜像目录不能与源媒体目录重叠\n');
            return 2;
        }
    }
    if (options.databasePath) {
        const databaseDir = resolve(dirname(options.databasePath));
        if (targetDir === databaseDir || targetDir.startsWith(`${databaseDir}${sep}`)) {
            process.stderr.write('目标镜像目录不能放在数据库目录内\n');
            return 2;
        }
    }
    let snapshotDir = null;
    try {
        const config = options.useConfig ? createConfig() : undefined;
        let items;
        if (options.databasePath) {
            const snapshot = await readDatabaseItems(options.databasePath);
            items = snapshot.items;
            snapshotDir = snapshot.snapshotDir;
            if (options.manifestPath) {
                const manifestItems = readManifest(options.manifestPath);
                if (!sameRemoteReferences(items, manifestItems)) {
                    throw new BackupError('CONFLICT', '版本化清单与数据库远端引用不一致');
                }
            }
        }
        else {
            items = readManifest(options.manifestPath);
        }
        const originalStorage = config
            ? createOriginalStorage(config, options.mediaDir ?? targetDir)
            : undefined;
        const summary = await copyOriginalsToMirror({
            items,
            targetDir,
            maxBytes: (config?.PHOTO_MAX_BYTES ?? 31457280) + 1024 * 1024,
            ...(originalStorage ? { originalStorage } : {}),
            ...(sourceMirrorDir ? { sourceMirrorDir } : {}),
        });
        process.stdout.write(`${JSON.stringify({
            status: 'ready',
            originals: items.length,
            copied: summary.copied,
            reused: summary.reused,
            byteSize: summary.byteSize,
        }, null, 2)}\n`);
        return 0;
    }
    catch (error) {
        const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
        process.stderr.write(`原图镜像迁移失败：${code}\n`);
        return 1;
    }
    finally {
        if (snapshotDir) {
            await rm(snapshotDir, { recursive: true, force: true });
        }
    }
}
const entry = process.argv[1];
let entryHref = null;
if (entry) {
    try {
        entryHref = pathToFileURL(realpathSync(entry)).href;
    }
    catch {
        entryHref = null;
    }
}
if (entryHref !== null && entryHref === import.meta.url) {
    void run(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}
//# sourceMappingURL=mirrorOriginals.js.map