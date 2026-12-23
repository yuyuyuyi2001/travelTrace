import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig, describeConfigError, findRepoRoot } from './config.js';
import { openDatabase } from './db/database.js';
import { buildServer } from './server.js';
import { DATABASE_FILENAME, applyPendingRestore } from './services/backupService.js';
function loadConfigOrExit() {
    try {
        return createConfig();
    }
    catch (error) {
        process.stderr.write(`${describeConfigError(error)}\n`);
        process.exitCode = 1;
        return null;
    }
}
/** 解析实际数据库路径：DATA_DIR 可为相对（基于仓库根）或绝对路径。 */
function resolveDatabasePath(config) {
    return join(resolve(findRepoRoot(), config.DATA_DIR), DATABASE_FILENAME);
}
/** 实际前端构建目录：仓库根下的 apps/web/dist，不做任何源码/秘密目录回落。 */
function resolveWebRoot() {
    return resolve(findRepoRoot(), 'apps/web/dist');
}
async function main() {
    const config = loadConfigOrExit();
    if (!config) {
        return;
    }
    // 打开 DB 之前先应用待处理恢复；失败则固定中文错误退出，绝不带病启动。
    const pending = await applyPendingRestore(config);
    if (pending.failed) {
        process.stderr.write('检测到未完成的恢复任务，服务未启动\n');
        process.exitCode = 1;
        return;
    }
    let database;
    try {
        database = openDatabase(resolveDatabasePath(config));
    }
    catch {
        // 不打印路径或堆栈，避免泄露部署细节。
        process.stderr.write('数据库打开失败，服务未启动\n');
        process.exitCode = 1;
        return;
    }
    let app;
    let restoreApplied = false;
    // 恢复应用后：响应已发 → 关闭应用（停媒体、关 DB）→ 退出 75 触发重启。
    const onRestoreApplied = () => {
        if (restoreApplied) {
            return;
        }
        restoreApplied = true;
        app
            .close()
            .then(() => process.exit(75))
            .catch(() => process.exit(75));
    };
    try {
        // 缺 webRoot（构建目录不存在/缺 index.html）时 buildServer 同步抛出。
        app = buildServer({ config, database, webRoot: resolveWebRoot(), onRestoreApplied });
    }
    catch {
        // 固定中文错误，关闭已打开数据库并以失败退出；不泄露路径细节。
        try {
            database.close();
        }
        catch {
            // 关闭失败时仍以失败退出。
        }
        process.stderr.write('服务启动失败，前端构建不可用\n');
        process.exitCode = 1;
        return;
    }
    app.addHook('onClose', async () => {
        database.close();
    });
    if (!config.amap.configured) {
        app.log.warn('地图配置缺失：AMAP_WEB_JS_KEY / AMAP_SECURITY_JSCODE 未完整配置；' +
            'runtime-config 将返回 missing，地图代理保持不可用；健康与内容外壳仍可启动。');
    }
    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        app
            .close()
            .then(() => {
            process.exit(0);
        })
            .catch(() => {
            process.exit(1);
        });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    try {
        await app.listen({ host: config.API_HOST, port: config.API_PORT });
    }
    catch (error) {
        app.log.error(error);
        try {
            await app.close();
        }
        catch {
            // 关闭失败时仍以失败退出。
        }
        process.exitCode = 1;
    }
}
// 仅直接执行时启动；被 import（如测试/CLI）时不运行 main、不读配置、不开库。
// 用 realpathSync 归一化入口，使经软链（如 systemd current 指向 releases/<commit>）执行时，
// 与 Node 规范化后的 import.meta.url 一致；entry 缺失不启动，不存在则安全判为 false。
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
    void main();
}
//# sourceMappingURL=index.js.map