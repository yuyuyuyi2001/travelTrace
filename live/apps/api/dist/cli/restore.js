import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { RESTORE_CONFIRMATION_PHRASE } from '@mytravel/shared';
import { createConfig } from '../config.js';
import { BackupError, OFFLINE_FULL_LIMITS, restoreArchive, } from '../services/backupService.js';
import { createOriginalStorage } from '../services/originalStorage.js';
export { restoreArchive };
function parseArgs(argv) {
    const values = new Map();
    let apply = false;
    let confirm = false;
    let offlineFull = false;
    let useConfig = false;
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === '--apply') {
            if (apply)
                return null;
            apply = true;
            continue;
        }
        if (token === '--offline-full') {
            if (offlineFull)
                return null;
            offlineFull = true;
            continue;
        }
        if (token === '--use-config') {
            if (useConfig)
                return null;
            useConfig = true;
            continue;
        }
        if (token === '--confirm') {
            const next = argv[index + 1];
            if (next === undefined || next.startsWith('--') || values.has('confirm')) {
                return null;
            }
            confirm = next === RESTORE_CONFIRMATION_PHRASE;
            values.set('confirm', next);
            index += 1;
            continue;
        }
        if (token.startsWith('--')) {
            const key = token.slice(2);
            const next = argv[index + 1];
            if (next === undefined || next.startsWith('--')) {
                return null;
            }
            if (!['archive', 'data-dir', 'media-dir', 'mirror-dir', 'max-compressed-bytes', 'max-unpacked-bytes'].includes(key)) {
                return null;
            }
            if (values.has(key)) {
                return null;
            }
            values.set(key, next);
            index += 1;
            continue;
        }
        return null;
    }
    const archivePath = values.get('archive');
    const dataDir = values.get('data-dir');
    const mediaDir = values.get('media-dir');
    if (!archivePath || !dataDir || !mediaDir) {
        return null;
    }
    if (values.has('confirm') && !apply)
        return null;
    const parseBudget = (name) => {
        const value = values.get(name);
        if (value === undefined)
            return undefined;
        if (!/^\d+$/.test(value))
            return NaN;
        const number = Number(value);
        return Number.isSafeInteger(number) ? number : NaN;
    };
    const maxCompressedBytes = parseBudget('max-compressed-bytes');
    const maxUnpackedBytes = parseBudget('max-unpacked-bytes');
    if (Number.isNaN(maxCompressedBytes) ||
        Number.isNaN(maxUnpackedBytes) ||
        ((!offlineFull) && (maxCompressedBytes !== undefined || maxUnpackedBytes !== undefined)) ||
        (maxCompressedBytes !== undefined && maxCompressedBytes > OFFLINE_FULL_LIMITS.maxConfiguredBytes) ||
        (maxUnpackedBytes !== undefined && maxUnpackedBytes > OFFLINE_FULL_LIMITS.maxConfiguredBytes)) {
        return null;
    }
    const mirrorDir = values.get('mirror-dir');
    return {
        archivePath,
        dataDir,
        mediaDir,
        apply,
        confirm,
        offlineFull,
        ...(maxCompressedBytes !== undefined ? { maxCompressedBytes } : {}),
        ...(maxUnpackedBytes !== undefined ? { maxUnpackedBytes } : {}),
        ...(mirrorDir ? { mirrorDir } : {}),
        useConfig,
    };
}
function usage() {
    return [
        '用法：node restore.js --archive <zip> --data-dir <dir> --media-dir <dir> [--mirror-dir <镜像根> | --use-config] [--offline-full [--max-compressed-bytes <上限> --max-unpacked-bytes <上限>]] [--apply --confirm "恢复并替换当前数据"]',
        '默认只做预检。引用型恢复需匹配镜像，或显式 --use-config 使用当前服务端 OSS 配置。',
        `--offline-full 仅接受 full 包，默认压缩/解包上限均为 ${OFFLINE_FULL_LIMITS.maxConfiguredBytes} 字节；可分别调低，上限不能调高。`,
        '完整包预检会核对解包和目标所需磁盘空间；应用需同时提供 --apply 与确认口令。',
    ].join('\n');
}
async function run(argv) {
    const options = parseArgs(argv);
    if (!options) {
        process.stderr.write(`${usage()}\n`);
        return 2;
    }
    if (options.apply && !options.confirm) {
        process.stderr.write('拒绝覆盖：--apply 需要匹配的 --confirm 口令\n');
        return 2;
    }
    try {
        const config = options.useConfig ? createConfig() : undefined;
        const originalStorage = config && !options.mirrorDir
            ? createOriginalStorage(config, options.mediaDir)
            : undefined;
        const summary = await restoreArchive({
            archivePath: options.archivePath,
            dataDir: options.dataDir,
            mediaDir: options.mediaDir,
            apply: options.apply,
            confirm: options.confirm,
            offlineFull: options.offlineFull,
            ...(options.maxCompressedBytes !== undefined
                ? { maxCompressedBytes: options.maxCompressedBytes }
                : {}),
            ...(options.maxUnpackedBytes !== undefined ? { maxUnpackedBytes: options.maxUnpackedBytes } : {}),
            ...(options.mirrorDir ? { mirrorDir: options.mirrorDir } : {}),
            ...(originalStorage ? { originalStorage } : {}),
            ...(config ? { photoMaxBytes: config.PHOTO_MAX_BYTES } : {}),
        });
        process.stdout.write(`${JSON.stringify({
            status: summary.status,
            applied: summary.applied,
            mode: summary.mode,
            formatVersion: summary.formatVersion,
            packageOriginalCount: summary.packageOriginalCount,
            remoteOriginalCount: summary.remoteOriginalCount,
            counts: summary.counts,
            bytes: summary.bytes,
            warnings: summary.warnings.length,
        }, null, 2)}\n`);
        return 0;
    }
    catch (error) {
        // 固定中文提示，不回显原始错误或路径。
        const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
        process.stderr.write(`恢复失败：${code}\n`);
        return 1;
    }
}
// 仅直接执行时运行；被 import（测试）时不读取任何参数、不访问文件系统。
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
//# sourceMappingURL=restore.js.map