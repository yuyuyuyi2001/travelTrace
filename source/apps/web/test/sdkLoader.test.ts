import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AmapSdkLoadError,
  createAmapSdkLoader,
  DEFAULT_SDK_TIMEOUT_MS,
} from '../src/features/map/sdkLoader';
import type { AmapLoadOptions } from '../src/features/map/types';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 合成 SDK 形状：只满足 parseAmapSdk 的构造器校验，不访问网络。 */
function validSdk(): unknown {
  return {
    Map: () => undefined,
    Scale: () => undefined,
    ToolBar: () => undefined,
    DistrictSearch: () => undefined,
    DistrictLayer: Object.assign(() => undefined, { Country: () => undefined }),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('createAmapSdkLoader', () => {
  it('并发 load 合并为同一请求，并固定 2.0 与插件', async () => {
    const calls: AmapLoadOptions[] = [];
    const gate = deferred<unknown>();
    const sdk = validSdk();
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      loadFn: (options) => {
        calls.push(options);
        return gate.promise;
      },
    });

    const first = loader.load();
    const second = loader.load();
    expect(first).toBe(second);
    expect(calls).toHaveLength(1);
    expect(calls[0].version).toBe('2.0');
    expect(calls[0].key).toBe('synthetic-key');
    expect([...calls[0].plugins]).toEqual([
      'AMap.DistrictLayer',
      'AMap.DistrictSearch',
      'AMap.Scale',
      'AMap.ToolBar',
    ]);

    gate.resolve(sdk);
    await expect(first).resolves.toBe(sdk);
  });

  it('成功返回 SDK 形态，坏形态转为 INVALID_SDK', async () => {
    const sdk = validSdk();
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      loadFn: () => Promise.resolve(sdk),
    });
    await expect(loader.load()).resolves.toBe(sdk);

    const badLoader = createAmapSdkLoader({
      key: 'synthetic-key',
      loadFn: () => Promise.resolve({ nope: true }),
    });
    const error = await badLoader.load().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AmapSdkLoadError);
    expect((error as AmapSdkLoadError).code).toBe('INVALID_SDK');
    expect((error as Error).message).toBe('地图服务返回的结构不可用，请稍后重试。');
  });

  it('缺少 DistrictSearch 构造器的 SDK 稳定判为 INVALID_SDK', async () => {
    const withoutSearch = {
      Map: () => undefined,
      Scale: () => undefined,
      ToolBar: () => undefined,
      DistrictLayer: Object.assign(() => undefined, { Country: () => undefined }),
    };
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      loadFn: () => Promise.resolve(withoutSearch),
    });
    const error = await loader.load().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AmapSdkLoadError);
    expect((error as AmapSdkLoadError).code).toBe('INVALID_SDK');
    expect((error as Error).message).toBe('地图服务返回的结构不可用，请稍后重试。');
  });

  it('原始失败中的合成秘密不进入稳定错误，且下一次 load 可成功', async () => {
    const secret = 'SYNTHETIC_SECRET_DO_NOT_LEAK_1234567890';
    const okSdk = validSdk();
    let attempts = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      loadFn: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            new Error(`request failed key=${secret} at https://synthetic.invalid/amap?key=${secret}`),
          );
        }
        return Promise.resolve(okSdk);
      },
    });

    const firstError = await loader.load().catch((reason: unknown) => reason);
    expect(firstError).toBeInstanceOf(AmapSdkLoadError);
    expect((firstError as AmapSdkLoadError).code).toBe('LOAD_FAILED');
    expect((firstError as Error).message).toBe('地图加载失败，请检查网络后重试。');
    expect((firstError as Error).message).not.toContain(secret);

    await expect(loader.load()).resolves.toBe(okSdk);
    expect(attempts).toBe(2);
  });

  it('超时转为稳定错误，清理计时器并允许重试', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const okSdk = validSdk();
    let attempts = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      timeoutMs: 10,
      loadFn: () => {
        attempts += 1;
        if (attempts === 1) {
          return new Promise<unknown>(() => undefined);
        }
        return Promise.resolve(okSdk);
      },
    });

    const timeoutError = await loader.load().catch((reason: unknown) => reason);
    expect(timeoutError).toBeInstanceOf(AmapSdkLoadError);
    expect((timeoutError as AmapSdkLoadError).code).toBe('TIMEOUT');
    expect((timeoutError as Error).message).toBe('地图加载超时，请检查网络后重试。');
    expect(clearSpy).toHaveBeenCalled();

    await expect(loader.load()).resolves.toBe(okSdk);
    expect(attempts).toBe(2);
  });

  it('失败后复位底层 loader 一次，成功路径不再复位', async () => {
    const resetFn = vi.fn();
    const okSdk = validSdk();
    let attempts = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      resetFn,
      loadFn: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error('first attempt blocked'));
        }
        return Promise.resolve(okSdk);
      },
    });

    await expect(loader.load()).rejects.toBeInstanceOf(AmapSdkLoadError);
    expect(resetFn).toHaveBeenCalledTimes(1);

    await expect(loader.load()).resolves.toBe(okSdk);
    // 成功保持缓存，不触发 reset。
    expect(resetFn).toHaveBeenCalledTimes(1);
  });

  it('模拟官方 loader 记住首次失败：只有 resetFn 复位后才允许重试成功', async () => {
    const okSdk = validSdk();
    let failed = false;
    let attempted = false;
    let resetCount = 0;
    const loadFn = vi.fn(() => {
      if (failed) {
        // 官方内部仍处于 failed：立即拒绝，与真实 1.0.1 行为一致。
        return Promise.reject(new Error('official loader in failed state'));
      }
      if (!attempted) {
        attempted = true;
        failed = true;
        return Promise.reject(new Error('first attempt blocked'));
      }
      return Promise.resolve(okSdk);
    });
    const resetFn = vi.fn(() => {
      failed = false;
      resetCount += 1;
    });
    const loader = createAmapSdkLoader({ key: 'synthetic-key', loadFn, resetFn });

    const firstError = await loader.load().catch((reason: unknown) => reason);
    expect(firstError).toBeInstanceOf(AmapSdkLoadError);
    expect((firstError as AmapSdkLoadError).code).toBe('LOAD_FAILED');
    expect(resetCount).toBe(1);

    // 底层已复位，下一次 load 才真正重发并成功。
    await expect(loader.load()).resolves.toBe(okSdk);
    expect(loadFn).toHaveBeenCalledTimes(2);
  });

  it('resetFn 抛异常时仍抛出稳定的脱敏错误', async () => {
    const secret = 'SYNTHETIC_SECRET_DO_NOT_LEAK_1234567890';
    const resetFn = vi.fn(() => {
      throw new Error(`reset failed key=${secret}`);
    });
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      resetFn,
      loadFn: () => Promise.reject(new Error(`load failed key=${secret}`)),
    });

    const error = await loader.load().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AmapSdkLoadError);
    expect((error as AmapSdkLoadError).code).toBe('LOAD_FAILED');
    expect((error as Error).message).toBe('地图加载失败，请检查网络后重试。');
    expect((error as Error).message).not.toContain(secret);
    expect(resetFn).toHaveBeenCalledTimes(1);
  });

  it('显式 reset() 复位底层 loader 并允许重新加载', async () => {
    const resetFn = vi.fn();
    const sdkA = validSdk();
    const sdkB = validSdk();
    let calls = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      resetFn,
      loadFn: () => {
        calls += 1;
        return Promise.resolve(calls === 1 ? sdkA : sdkB);
      },
    });

    await expect(loader.load()).resolves.toBe(sdkA);
    expect(resetFn).not.toHaveBeenCalled();

    loader.reset();
    expect(resetFn).toHaveBeenCalledTimes(1);

    await expect(loader.load()).resolves.toBe(sdkB);
  });

  it('旧 attempt 的 late 失败不清空新 attempt 的缓存，也不重复复位', async () => {
    const resetFn = vi.fn();
    const sdk = validSdk();
    let rejectFirst!: (reason: unknown) => void;
    const firstGate = new Promise<unknown>((_resolve, reject) => {
      rejectFirst = reject;
    });
    let calls = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      resetFn,
      loadFn: () => {
        calls += 1;
        return calls === 1 ? firstGate : Promise.resolve(sdk);
      },
    });

    const first = loader.load();
    loader.reset();
    const second = loader.load();
    expect(second).not.toBe(first);
    expect(resetFn).toHaveBeenCalledTimes(1);

    await expect(second).resolves.toBe(sdk);
    expect(loader.load()).toBe(second);

    // 旧 attempt 之后才失败：不得清空新 attempt 的缓存，也不应再次复位。
    rejectFirst(new Error('late failure'));
    await expect(first).rejects.toBeInstanceOf(AmapSdkLoadError);

    expect(loader.load()).toBe(second);
    expect(resetFn).toHaveBeenCalledTimes(1);
  });

  it('超时复位底层 loader，且底层 late 成功不污染新 attempt 的缓存', async () => {
    const resetFn = vi.fn();
    const okSdk = validSdk();
    const lateSdk = validSdk();
    let resolveLate!: (value: unknown) => void;
    const lateGate = new Promise<unknown>((resolve) => {
      resolveLate = resolve;
    });
    let calls = 0;
    const loader = createAmapSdkLoader({
      key: 'synthetic-key',
      timeoutMs: 10,
      resetFn,
      loadFn: () => {
        calls += 1;
        return calls === 1 ? lateGate : Promise.resolve(okSdk);
      },
    });

    const timeoutError = await loader.load().catch((reason: unknown) => reason);
    expect((timeoutError as AmapSdkLoadError).code).toBe('TIMEOUT');
    expect(resetFn).toHaveBeenCalledTimes(1);

    const second = loader.load();
    await expect(second).resolves.toBe(okSdk);

    // 第一次的底层 promise 迟到成功：race 已结束，不得改变新 attempt 的缓存。
    resolveLate(lateSdk);
    await Promise.resolve();
    expect(loader.load()).toBe(second);
  });

  it('默认超时常量为 15 秒', () => {
    expect(DEFAULT_SDK_TIMEOUT_MS).toBe(15_000);
  });
});
