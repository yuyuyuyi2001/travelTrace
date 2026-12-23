/**
 * 官方 loader 的动态加载入口。
 *
 * 只有本文件引用真实 npm 包 @amap/amap-jsapi-loader；
 * 采用动态 import，避免在非浏览器环境（测试）导入时求值。
 *
 * 官方 1.0.1 的 load() 在内部 failed 状态下会立即 reject（记住首次失败），
 * 只有公开的 reset() 能把内部状态复位为 notload。这里缓存 load 时解析到的
 * loader 句柄，resetFn 通过公开 reset() 复位它；不触碰任何私有字段。
 * 边界：reset() 只复位 loader 内部状态与 window.AMap，不能取消已发起的脚本请求。
 */

import type { AmapLoadFn } from './types';
import { isRecord } from './types';
import type { AmapResetFn } from './sdkLoader';

type LoaderLoad = (options: Record<string, unknown>) => Promise<unknown>;

interface ResolvedLoader {
  readonly load: LoaderLoad;
  /** 公开 reset；入口不提供时为 null。 */
  readonly reset: (() => void) | null;
}

/** 运行时校验 unknown 入口：函数入口或含 load 方法的对象入口。 */
function toResolvedLoader(value: unknown): ResolvedLoader | null {
  if (typeof value === 'function') {
    return {
      load: (options) => (value as (arg: unknown) => unknown)(options) as Promise<unknown>,
      reset: null,
    };
  }
  if (isRecord(value) && typeof value.load === 'function') {
    const load = value.load as (arg: unknown) => unknown;
    const reset = value.reset;
    return {
      load: (options) => load.call(value, options) as Promise<unknown>,
      reset:
        typeof reset === 'function'
          ? () => {
              (reset as () => unknown).call(value);
            }
          : null,
    };
  }
  return null;
}

/** 解析模块默认导出：默认导出为含 load 的对象，或直接是可调用入口。 */
function resolveLoader(mod: unknown): ResolvedLoader {
  if (isRecord(mod)) {
    const fromDefault = toResolvedLoader(mod.default);
    if (fromDefault) {
      return fromDefault;
    }
  }
  const direct = toResolvedLoader(mod);
  if (direct) {
    return direct;
  }
  throw new Error('官方地图 loader 入口不可用');
}

// 缓存最近一次 load 解析到的官方 loader 句柄，供同步 reset 使用；不导出。
let resolvedLoader: ResolvedLoader | null = null;

export const officialAmapLoadFn: AmapLoadFn = async (options) => {
  const mod: unknown = await import('@amap/amap-jsapi-loader');
  const loader = resolveLoader(mod);
  resolvedLoader = loader;
  return await loader.load({
    key: options.key,
    version: options.version,
    plugins: [...options.plugins],
  });
};

/**
 * 通过公开 reset() 复位官方 loader。应在一次 load 之后调用；
 * 若入口没有 reset（非常规包装）或尚未 load，则保持无操作。
 */
export const officialAmapResetFn: AmapResetFn = () => {
  resolvedLoader?.reset?.();
};
