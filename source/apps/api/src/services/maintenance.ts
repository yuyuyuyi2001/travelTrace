/**
 * 全实例维护锁。
 *
 * - 备份 / 恢复期间标记 active：新业务写请求返回 503，媒体上传与处理暂停取新任务。
 * - 上传与媒体处理通过 track() 计入 active 计数；维护方 whenIdle() 等待达一致点。
 * - 同一进程内只应创建一个实例，由 server 注入给 content 与 media，避免各模块各持一份。
 */

export class MaintenanceError extends Error {
  readonly code = 'MAINTENANCE';

  constructor(message = '系统正在维护，请稍后再试') {
    super(message);
    this.name = 'MaintenanceError';
    this.code = 'MAINTENANCE';
  }
}

export interface MaintenanceLock {
  /** 当前是否处于维护中。 */
  isActive(): boolean;
  /** 开始维护（幂等）。 */
  begin(): void;
  /** 结束维护。 */
  end(): void;
  /**
   * 跟踪一个可能改变磁盘/DB 一致性的异步操作。
   * 维护中调用直接抛出 MaintenanceError（新业务写 503）。
   */
  track<T>(fn: () => Promise<T>): Promise<T>;
  /** 跟踪一个同步短操作（事务）。 */
  trackSync<T>(fn: () => T): T;
  /** 当前跟踪中的操作数。 */
  activeCount(): number;
  /** 等待所有跟踪中的操作完成，达到一致点。 */
  whenIdle(): Promise<void>;
}

export function createMaintenanceLock(): MaintenanceLock {
  let active = false;
  let inFlight = 0;
  let idleResolvers: Array<() => void> = [];

  function settleIfIdle(): void {
    if (inFlight === 0 && idleResolvers.length > 0) {
      const resolvers = idleResolvers;
      idleResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  function beginTrack(): void {
    if (active) {
      throw new MaintenanceError();
    }
    inFlight += 1;
  }

  function endTrack(): void {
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

    async track<T>(fn: () => Promise<T>): Promise<T> {
      beginTrack();
      try {
        return await fn();
      } finally {
        endTrack();
      }
    },

    trackSync<T>(fn: () => T): T {
      beginTrack();
      try {
        return fn();
      } finally {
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
      return new Promise<void>((resolve) => {
        idleResolvers.push(resolve);
      });
    },
  };
}
