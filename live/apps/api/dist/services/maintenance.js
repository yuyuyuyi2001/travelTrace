/**
 * 全实例维护锁。
 *
 * - 备份 / 恢复期间标记 active：新业务写请求返回 503，媒体上传与处理暂停取新任务。
 * - 上传与媒体处理通过 track() 计入 active 计数；维护方 whenIdle() 等待达一致点。
 * - 同一进程内只应创建一个实例，由 server 注入给 content 与 media，避免各模块各持一份。
 */
export class MaintenanceError extends Error {
    code = 'MAINTENANCE';
    constructor(message = '系统正在维护，请稍后再试') {
        super(message);
        this.name = 'MaintenanceError';
        this.code = 'MAINTENANCE';
    }
}
export function createMaintenanceLock() {
    let active = false;
    let inFlight = 0;
    let idleResolvers = [];
    function settleIfIdle() {
        if (inFlight === 0 && idleResolvers.length > 0) {
            const resolvers = idleResolvers;
            idleResolvers = [];
            for (const resolve of resolvers) {
                resolve();
            }
        }
    }
    function beginTrack() {
        if (active) {
            throw new MaintenanceError();
        }
        inFlight += 1;
    }
    function endTrack() {
        inFlight -= 1;
        if (inFlight < 0) {
            inFlight = 0;
        }
        settleIfIdle();
    }
    return {
        isActive() {
            return active;
        },
        begin() {
            active = true;
        },
        end() {
            active = false;
        },
        async track(fn) {
            beginTrack();
            try {
                return await fn();
            }
            finally {
                endTrack();
            }
        },
        trackSync(fn) {
            beginTrack();
            try {
                return fn();
            }
            finally {
                endTrack();
            }
        },
        activeCount() {
            return inFlight;
        },
        whenIdle() {
            if (inFlight === 0) {
                return Promise.resolve();
            }
            return new Promise((resolve) => {
                idleResolvers.push(resolve);
            });
        },
    };
}
//# sourceMappingURL=maintenance.js.map