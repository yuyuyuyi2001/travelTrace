import { resolve } from 'node:path';
import Fastify, {} from 'fastify';
import { createAuthService, SESSION_COOKIE_NAME } from './auth/authService.js';
import { findRepoRoot } from './config.js';
import { createLoggerOptions } from './logger.js';
import { registerAmapProxyRoutes } from './proxy/amapProxy.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerContentRoutes } from './routes/content.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerRuntimeConfigRoutes } from './routes/runtimeConfig.js';
import { registerWebRoutes } from './routes/web.js';
import { createBackupService } from './services/backupService.js';
import { createMediaService } from './services/mediaService.js';
import { createMaintenanceLock } from './services/maintenance.js';
import { createOriginalStorage } from './services/originalStorage.js';
export function buildServer(options) {
    const { config } = options;
    if (options.originalStorage && config.NODE_ENV !== 'test') {
        throw new Error('原图存储 driver 注入仅允许测试环境');
    }
    const app = Fastify({
        logger: options.logger === false
            ? false
            : createLoggerOptions(config.NODE_ENV === 'test' ? 'silent' : 'info'),
        trustProxy: false,
    });
    registerHealthRoutes(app, config);
    registerRuntimeConfigRoutes(app, config);
    // 有数据库时先注册认证路由（其中注册 @fastify/cookie），
    // 使后续注册的代理能通过 request.cookies 读到会话；无数据库时保持底座行为。
    let authenticate;
    if (options.database) {
        const auth = createAuthService(options.database, options.authNow ? { now: options.authNow } : {});
        // 全实例唯一维护锁：content 与 media 共享，避免各持一份。
        const maintenance = createMaintenanceLock();
        // 媒体根目录：以仓库根为基准解析相对 MEDIA_DIR，得到绝对路径。
        const mediaRoot = resolve(findRepoRoot(), config.MEDIA_DIR);
        const originalStorage = options.originalStorage ?? createOriginalStorage(config, mediaRoot);
        const media = createMediaService({
            database: options.database,
            config,
            maintenance,
            mediaRoot,
            originalStorage,
        });
        registerAuthRoutes(app, { config, auth });
        // 内容路由与认证共享同一 AuthService，userId 只来自 Session。
        registerContentRoutes(app, {
            config,
            auth,
            database: options.database,
            media,
            maintenance,
        });
        // 媒体路由共享同一 AuthService / 维护锁 / 媒体服务。
        registerMediaRoutes(app, {
            config,
            auth,
            database: options.database,
            media,
            maintenance,
        });
        // 备份 / 恢复共享同一维护锁与数据库；上传依赖已注册的 multipart。
        const backup = createBackupService({
            database: options.database,
            config,
            maintenance,
            originalStorage,
            ...(options.onRestoreApplied ? { onRestoreApplied: options.onRestoreApplied } : {}),
        });
        registerBackupRoutes(app, {
            config,
            auth,
            database: options.database,
            backup,
        });
        // 启动前确保媒体目录就绪，再启动处理队列；关闭时停止队列。
        app.addHook('onReady', async () => {
            await media.ensureReady();
            await backup.ensureReady();
            media.start();
        });
        app.addHook('onClose', async () => {
            await media.stop();
        });
        authenticate = (request) => auth.readSession(request.cookies[SESSION_COOKIE_NAME]) !== null;
    }
    registerAmapProxyRoutes(app, {
        config,
        fetchImpl: options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init)),
        upstreamTimeoutMs: options.upstreamTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        ...(authenticate ? { authenticate } : {}),
    });
    if (options.webRoot) {
        // 目录缺失会同步抛出，由启动入口关闭数据库并以固定中文错误退出。
        registerWebRoutes(app, { webRoot: options.webRoot });
    }
    return app;
}
//# sourceMappingURL=server.js.map