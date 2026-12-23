import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { RESTORE_CONFIRMATION_PHRASE } from '@mytravel/shared';
import { BackupError, restoreArchive } from '../services/backupService.js';

export { restoreArchive };
export type { RestoreArchiveOptions, RestoreArchiveSummary } from '../services/backupService.js';

/**
 * 离线恢复 CLI：默认仅预检；--apply 且确认口令匹配时，在隔离目录恢复 DB 与全部原图。
 * - 只输出摘要，不打印密码、原始路径或原始错误堆栈。
 * - 复用与 API 相同的归档解析 / 候选库 / 原图合并核心，非重复弱实现。
 */

interface CliOptions {
  archivePath: string;
  dataDir: string;
  mediaDir: string;
  apply: boolean;
  confirm: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions | null {
  const values = new Map<string, string>();
  let apply = false;
  let confirm = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--apply') {
      apply = true;
      continue;
    }
    if (token === '--confirm') {
      const next = argv[index + 1];
      if (next === undefined) {
        return null;
      }
      confirm = next === RESTORE_CONFIRMATION_PHRASE;
      index += 1;
      continue;
    }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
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
  return { archivePath, dataDir, mediaDir, apply, confirm };
}

function usage(): string {
  return [
    '用法：node restore.js --archive <zip> --data-dir <dir> --media-dir <dir> [--apply --confirm "恢复并替换当前数据"]',
    '默认仅预检，不写入任何目标目录。',
  ].join('\n');
}

async function run(argv: readonly string[]): Promise<number> {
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
    const summary = await restoreArchive({
      archivePath: options.archivePath,
      dataDir: options.dataDir,
      mediaDir: options.mediaDir,
      apply: options.apply,
      confirm: options.confirm,
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          status: summary.status,
          applied: summary.applied,
          counts: summary.counts,
          bytes: summary.bytes,
          warnings: summary.warnings.length,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    // 固定中文提示，不回显原始错误或路径。
    const code = error instanceof BackupError ? error.code : 'INTERNAL_ERROR';
    process.stderr.write(`恢复失败：${code}\n`);
    return 1;
  }
}

// 仅直接执行时运行；被 import（测试）时不读取任何参数、不访问文件系统。
const entry = process.argv[1];
let entryHref: string | null = null;
if (entry) {
  try {
    entryHref = pathToFileURL(realpathSync(entry)).href;
  } catch {
    entryHref = null;
  }
}
if (entryHref !== null && entryHref === import.meta.url) {
  void run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
