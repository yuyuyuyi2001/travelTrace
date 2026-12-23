import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig, parseConfig } from '../config.js';
import { BackupError, exportFullBackupArchive } from '../services/backupService.js';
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
        if (!['database', 'media-dir', 'output', 'mirror-dir'].includes(key))
            return null;
        const value = argv[index + 1];
        if (!value || value.startsWith('--') || values.has(key))
            return null;
        values.set(key, value);
        index += 1;
    }
    const databasePath = values.get('database');
    const mediaDir = values.get('media-dir');
    const outputPath = values.get('output');
    const mirrorDir = values.get('mirror-dir');
    if (!databasePath ||
        !mediaDir ||
        !outputPath ||
        (!mirrorDir && !useConfig) ||
        (mirrorDir && useConfig))
        return null;
    return {
        databasePath,
        mediaDir,
        outputPath,
        ...(mirrorDir ? { mirrorDir } : {}),
        useConfig,
    };
}
function usage() {
    return [
        '用法：node exportBackup.js --database <travel.sqlite> --media-dir <媒体目录> --output <完整包.zip> [--mirror-dir <镜像根> | --use-config]',
        '只读打开数据库并用 SQLite Online Backup 生成一致快照；始终生成 full v2 包。',
        '提供 --mirror-dir 时只从受控 originals/<uuid>.<ext> 读取并核验原图；没有镜像时须显式 --use-config 读取当前存储配置。',
        '输出 ZIP 采用 STORE 格式，暂存文件与最终包会同时占用空间；请将 --output 放在容量充足的本机或异机目录。',
    ].join('\n');
}
async function run(argv) {
    const options = parseArgs(argv);
    if (!options) {
        process.stderr.write(`${usage()}\n`);
        return 2;
    }
    try {
        const config = options.useConfig
            ? createConfig()
            : parseConfig({ ORIGINAL_STORAGE_BACKEND: 'local' });
        const databasePath = resolve(options.databasePath);
        const mediaDir = resolve(options.mediaDir);
        const outputPath = resolve(options.outputPath);
        const databaseInfo = lstatSync(databasePath);
        if (!databaseInfo.isFile() || databaseInfo.isSymbolicLink()) {
            throw new BackupError('INVALID_INPUT', '数据库路径必须是普通文件');
        }
        const dataDir = resolve(dirname(databasePath));
        if (outputPath.startsWith(`${mediaDir}${sep}`) ||
            outputPath === mediaDir ||
            outputPath.startsWith(`${dataDir}${sep}`) ||
            outputPath === dataDir) {
            throw new BackupError('INVALID_INPUT', '完整包输出必须位于源数据目录之外');
        }
        if (options.mirrorDir) {
            const mirrorRoot = resolve(options.mirrorDir);
            if (outputPath === mirrorRoot || outputPath.startsWith(`${mirrorRoot}${sep}`)) {
                throw new BackupError('INVALID_INPUT', '输出归档不能放在原图镜像目录内');
            }
        }
        const summary = await exportFullBackupArchive({
            databasePath,
            mediaRoot: mediaDir,
            outputPath,
            config,
            ...(options.mirrorDir ? { mirrorDir: options.mirrorDir } : {}),
        });
        process.stdout.write(`${JSON.stringify({
            status: 'ready',
            mode: 'full',
            formatVersion: 2,
            byteSize: summary.byteSize,
            fileCount: summary.fileCount,
            packageOriginalCount: summary.packageOriginalCount,
            remoteOriginalCount: summary.remoteOriginalCount,
            recordCounts: summary.counts,
            warnings: summary.warnings,
        }, null, 2)}\n`);
        return 0;
    }
    catch (error) {
        const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
        process.stderr.write(`完整备份导出失败：${code}\n`);
        return 1;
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
//# sourceMappingURL=exportBackup.js.map