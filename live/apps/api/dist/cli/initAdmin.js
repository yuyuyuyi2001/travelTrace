import { join, resolve } from 'node:path';
import { createConfig, findRepoRoot } from '../config.js';
import { openDatabase } from '../db/database.js';
import { initializeAdministrator } from '../auth/authService.js';
/**
 * 单管理员初始化 CLI。
 * - 从 stdin 接收一次 JSON `{username,password}`，上限 4096 字节。
 * - 不使用命令行参数，不打印密码/哈希/路径/堆栈。
 * - 成功打印“管理员已初始化”；失败打印固定中文并以退出码 1 结束。
 * 用法：node apps/api/dist/cli/initAdmin.js
 */
const STDIN_LIMIT_BYTES = 4096;
const DATABASE_FILENAME = 'travel.sqlite';
const SUCCESS_MESSAGE = '管理员已初始化';
const FAILURE_MESSAGE = '管理员初始化失败';
/** 读取 stdin，超过上限返回 null（不把内容读入内存）。 */
async function readStdin(limit) {
    const chunks = [];
    let total = 0;
    for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > limit) {
            return null;
        }
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}
function fail() {
    process.stderr.write(`${FAILURE_MESSAGE}\n`);
    process.exitCode = 1;
}
async function main() {
    const raw = await readStdin(STDIN_LIMIT_BYTES);
    if (raw === null) {
        fail();
        return;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        fail();
        return;
    }
    if (typeof parsed !== 'object' || parsed === null) {
        fail();
        return;
    }
    const { username, password } = parsed;
    if (typeof username !== 'string' || typeof password !== 'string') {
        fail();
        return;
    }
    let databasePath;
    try {
        const config = createConfig();
        databasePath = join(resolve(findRepoRoot(), config.DATA_DIR), DATABASE_FILENAME);
    }
    catch {
        fail();
        return;
    }
    let database;
    try {
        database = openDatabase(databasePath);
    }
    catch {
        fail();
        return;
    }
    try {
        await initializeAdministrator(database, { username, password });
        process.stdout.write(`${SUCCESS_MESSAGE}\n`);
    }
    catch {
        fail();
    }
    finally {
        try {
            database.close();
        }
        catch {
            // 已关闭或关闭失败时忽略，退出码已确定。
        }
    }
}
void main();
//# sourceMappingURL=initAdmin.js.map