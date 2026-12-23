import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database, {} from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createConfig } from '../config.js';
import * as schema from '../db/schema.js';
import { applyMigrations } from '../db/migrations.js';
import { createPhotoImportService, PhotoImportError, } from '../services/photoImportService.js';
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
export function parseImportPhotosArgs(argv) {
    const values = new Map();
    let apply = false;
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === '--apply') {
            if (apply)
                return null;
            apply = true;
            continue;
        }
        if (!token.startsWith('--'))
            return null;
        const key = token.slice(2);
        if (!['database', 'media-dir', 'manifest', 'receipt', 'report'].includes(key))
            return null;
        const value = argv[index + 1];
        if (!value || value.startsWith('--') || values.has(key))
            return null;
        values.set(key, value);
        index += 1;
    }
    const database = values.get('database');
    const mediaDir = values.get('media-dir');
    const manifest = values.get('manifest');
    const receipt = values.get('receipt');
    const report = values.get('report');
    if (!database || !mediaDir || !manifest || !report || !isAbsolute(report))
        return null;
    return {
        database,
        mediaDir,
        manifest,
        ...(receipt ? { receipt } : {}),
        report,
        apply,
    };
}
/** Copy a consistent DB snapshot, then migrate only the disposable copy for preflight. */
export async function createPhotoImportPreflightSnapshot(databasePath) {
    const sourcePath = resolve(databasePath);
    await assertNoSymlinkComponents(sourcePath);
    const sourceInfo = await lstat(sourcePath);
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
        throw new PhotoImportError('INVALID_MANIFEST');
    }
    const directory = await mkdtemp(join(tmpdir(), 'mytravel-photo-import-preflight-'));
    const candidatePath = join(directory, 'preflight.sqlite');
    let source = null;
    let candidate = null;
    try {
        source = new Database(sourcePath, { readonly: true, fileMustExist: true });
        await source.backup(candidatePath);
        source.close();
        source = null;
        candidate = new Database(candidatePath, { fileMustExist: true });
        candidate.pragma('foreign_keys = ON');
        applyMigrations(candidate);
        candidate.close();
        candidate = null;
        return { directory, databasePath: candidatePath };
    }
    catch {
        try {
            source?.close();
        }
        catch {
            // Preserve a sanitized failure and still clean the disposable snapshot.
        }
        try {
            candidate?.close();
        }
        catch {
            // The candidate is disposable.
        }
        await rm(directory, { recursive: true, force: true });
        throw new PhotoImportError('DATABASE_WRITE_FAILED');
    }
}
function usage() {
    return [
        '用法：node importPhotos.js --database <travel.sqlite> --media-dir <媒体目录> --manifest <normalized.json> --report <受保护目录\u002Freport.json> [--receipt <upload-receipt.json>] [--apply]',
        '默认只执行预检；仅明确传入 --apply 才会新增迁移、写照片与审计回执。报告路径必须是绝对路径，报告以仅当前用户可读写的权限创建。',
        'apply 前必须停止 mytravel.service，并确认没有其它进程访问同一 SQLite 数据库；进程内锁不构成跨进程维护边界。',
    ].join('\n');
}
async function assertNoSymlinkComponents(path) {
    const absolute = resolve(path);
    const components = [];
    let current = absolute;
    while (true) {
        components.unshift(current);
        const parent = dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    for (const component of components) {
        try {
            if ((await lstat(component)).isSymbolicLink())
                throw new PhotoImportError('INVALID_MANIFEST');
        }
        catch (error) {
            if (error instanceof PhotoImportError)
                throw error;
            if (error.code === 'ENOENT')
                return;
            throw new PhotoImportError('INVALID_MANIFEST');
        }
    }
}
async function readJsonInput(path, code) {
    try {
        const absolute = resolve(path);
        await assertNoSymlinkComponents(absolute);
        const info = await lstat(absolute);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INPUT_BYTES) {
            throw new PhotoImportError(code);
        }
        const bytes = await readFile(absolute);
        if (bytes.length > MAX_INPUT_BYTES)
            throw new PhotoImportError(code);
        return { value: JSON.parse(bytes.toString('utf8')), bytes };
    }
    catch (error) {
        if (error instanceof PhotoImportError)
            throw error;
        throw new PhotoImportError(code);
    }
}
async function reserveReportFile(path) {
    const absolute = resolve(path);
    const parent = dirname(absolute);
    await assertNoSymlinkComponents(parent);
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
        throw new PhotoImportError('INVALID_MANIFEST');
    }
    try {
        await lstat(absolute);
        throw new PhotoImportError('INVALID_MANIFEST');
    }
    catch (error) {
        if (error instanceof PhotoImportError)
            throw error;
        if (error.code !== 'ENOENT') {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
    }
    try {
        return await open(absolute, 'wx', 0o600);
    }
    catch {
        throw new PhotoImportError('INVALID_MANIFEST');
    }
}
function openHandle(databasePath, readonly) {
    const sqlite = new Database(databasePath, { readonly, fileMustExist: true });
    try {
        sqlite.pragma('foreign_keys = ON');
        sqlite.pragma('busy_timeout = 5000');
        return {
            sqlite,
            db: drizzle(sqlite, { schema }),
            close() {
                sqlite.close();
            },
        };
    }
    catch (error) {
        sqlite.close();
        throw error;
    }
}
function closeDatabaseHandle(handle) {
    if (!handle)
        return;
    try {
        handle.close();
    }
    catch {
        // The CLI reports stable codes only; close failures do not expose paths or SQL.
    }
}
function summaryFrom(report) {
    return {
        batchId: report.batchId,
        status: report.status,
        counts: report.counts,
        code: report.items.find((item) => item.errorCode)?.errorCode ?? null,
    };
}
async function writeReport(handle, report) {
    await handle.writeFile(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
}
export async function runImportPhotos(argv, dependencies = {}) {
    if (argv.length === 1 && argv[0] === '--help') {
        process.stdout.write(`${usage()}\n`);
        return 0;
    }
    const options = parseImportPhotosArgs(argv);
    if (!options) {
        process.stderr.write(`${usage()}\n`);
        return 2;
    }
    let prepared = null;
    let reportFile = null;
    let snapshotDir = null;
    let candidateHandle = null;
    let writeHandle = null;
    try {
        const dbPath = resolve(options.database);
        const mediaDir = resolve(options.mediaDir);
        await assertNoSymlinkComponents(dbPath);
        const dbInfo = await lstat(dbPath);
        if (!dbInfo.isFile() || dbInfo.isSymbolicLink())
            throw new PhotoImportError('INVALID_MANIFEST');
        const manifestInput = await readJsonInput(options.manifest, 'INVALID_MANIFEST');
        const receiptInput = options.receipt
            ? await readJsonInput(options.receipt, 'INVALID_RECEIPT')
            : undefined;
        const manifestSha256 = createHash('sha256').update(manifestInput.bytes).digest('hex');
        const config = dependencies.config ?? createConfig();
        const storageDependency = dependencies.originalStorage
            ? { originalStorage: dependencies.originalStorage }
            : {};
        const snapshot = await createPhotoImportPreflightSnapshot(dbPath);
        snapshotDir = snapshot.directory;
        candidateHandle = openHandle(snapshot.databasePath, false);
        const originalStorageService = createPhotoImportService({
            database: candidateHandle,
            mediaRoot: mediaDir,
            config,
            ...storageDependency,
        });
        prepared = await originalStorageService.prepare({
            manifest: manifestInput.value,
            manifestSha256,
            ...(receiptInput ? { receipt: receiptInput.value } : {}),
        });
        closeDatabaseHandle(candidateHandle);
        candidateHandle = null;
        reportFile = await reserveReportFile(options.report);
        let report = prepared.report;
        if (options.apply) {
            writeHandle = openHandle(dbPath, false);
            applyMigrations(writeHandle.sqlite);
            const writeService = createPhotoImportService({
                database: writeHandle,
                mediaRoot: mediaDir,
                config,
                ...storageDependency,
            });
            if (prepared.readyToApply) {
                try {
                    report = writeService.apply(prepared);
                }
                catch (error) {
                    const code = error instanceof PhotoImportError ? error.code : 'DATABASE_WRITE_FAILED';
                    report = writeService.recordFailure(prepared, code);
                }
            }
            else {
                report = writeService.recordFailure(prepared, prepared.report.items.find((item) => item.errorCode)?.errorCode ?? 'DATABASE_CONFLICT');
            }
            closeDatabaseHandle(writeHandle);
            writeHandle = null;
        }
        await writeReport(reportFile, report);
        reportFile = null;
        const summary = summaryFrom(report);
        process.stdout.write(`${JSON.stringify(summary)}\n`);
        return report.status === 'failed' ? 1 : 0;
    }
    catch (error) {
        const code = error instanceof PhotoImportError ? error.code : 'IMPORT_FAILED';
        if (reportFile) {
            try {
                await writeReport(reportFile, {
                    batchId: prepared?.batchId ?? '',
                    status: 'failed',
                    code,
                });
                reportFile = null;
            }
            catch {
                // Keep the CLI error surface limited to the stable status code.
            }
        }
        process.stderr.write(`${JSON.stringify({ status: 'failed', code, batchId: prepared?.batchId ?? null })}\n`);
        return 1;
    }
    finally {
        closeDatabaseHandle(candidateHandle);
        closeDatabaseHandle(writeHandle);
        if (snapshotDir) {
            try {
                await rm(snapshotDir, { recursive: true, force: true });
            }
            catch {
                // Cleanup failure must not print paths or overwrite the import result.
            }
        }
        if (reportFile) {
            try {
                await reportFile.close();
            }
            catch {
                // The report writer may already have closed it before an I/O error.
            }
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
    void runImportPhotos(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    }).catch(() => {
        process.stderr.write(`${JSON.stringify({ status: 'failed', code: 'IMPORT_FAILED', batchId: null })}\n`);
        process.exitCode = 1;
    });
}
//# sourceMappingURL=importPhotos.js.map