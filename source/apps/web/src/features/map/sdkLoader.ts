/**
 * SDK 加载编排：请求合并、有界超时、失败可重试。
 *
 * - 并发 load() 共享同一个 Promise，避免 StrictMode / 重复挂载重复请求。
 * - 超时与失败都转成稳定的中文错误，绝不原样透传可能带 Key 的 SDK 错误或 URL。
 * - 失败后清空缓存并复位底层 loader（若注入了 resetFn），允许下一次 load 真正重发；
 *   成功后复用同一 SDK 实例，成功与普通 UI 更新都不触发 reset。
 * - 只有失败或显式 reset() 才复位底层；旧的 late 结果不会清掉新 attempt 的缓存。
 *
 * 实现边界：resetFn 只能复位官方 loader 的内部状态与 window.AMap，
 * 不能取消已经发起的脚本网络请求；超时后底层脚本仍可能迟到完成。
 */

import type { AmapLoadFn, AmapSdk } from './types';
import { parseAmapSdk } from './types';

export const DEFAULT_SDK_TIMEOUT_MS = 15_000;

export type AmapSdkLoadErrorCode = 'TIMEOUT' | 'INVALID_SDK' | 'LOAD_FAILED';

/** 复位底层 loader 的注入点；同步返回或返回 Promise 都接受。 */
export type AmapResetFn = () => void | Promise<void>;

export class AmapSdkLoadError extends Error {
  readonly code: AmapSdkLoadErrorCode;

  constructor(code: AmapSdkLoadErrorCode, message: string) {
    super(message);
    this.name = 'AmapSdkLoadError';
    this.code = code;
  }
}

export interface AmapSdkLoader {
  /** 加载并返回 SDK；并发调用合并为同一请求。 */
  load(): Promise<AmapSdk>;
  /** 丢弃缓存（例如需要强制重新加载），并复位底层 loader。 */
  reset(): void;
}

export interface CreateAmapSdkLoaderOptions {
  readonly loadFn: AmapLoadFn;
  readonly key: string;
  readonly timeoutMs?: number;
  /** 失败或显式 reset 时复位底层 loader；成功与普通 UI 更新不调用。 */
  readonly resetFn?: AmapResetFn;
}

const SDK_PLUGINS: readonly string[] = [
  'AMap.DistrictLayer',
  'AMap.DistrictSearch',
  'AMap.Scale',
  'AMap.ToolBar',
];

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function createAmapSdkLoader(options: CreateAmapSdkLoaderOptions): AmapSdkLoader {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SDK_TIMEOUT_MS;
  const resetFn = options.resetFn;
  let pending: Promise<AmapSdk> | null = null;
  // 每次真正发起新请求时递增，用于识别 late 结果，避免旧 attempt 清掉新 attempt 的缓存。
  let generation = 0;

  // 复位底层 loader：同步异常与异步拒绝都吞掉，绝不覆盖稳定中文提示。
  const resetUnderlying = (): void => {
    if (!resetFn) {
      return;
    }
    try {
      const outcome: unknown = resetFn();
      if (isThenable(outcome)) {
        void Promise.resolve(outcome).catch(() => undefined);
      }
    } catch {
      // 底层 reset 抛错不能取代稳定中文提示，静默忽略。
    }
  };

  const start = async (): Promise<AmapSdk> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        options.loadFn({
          key: options.key,
          version: '2.0',
          plugins: SDK_PLUGINS,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new AmapSdkLoadError('TIMEOUT', '地图加载超时，请检查网络后重试。'));
          }, timeoutMs);
        }),
      ]);
      const sdk = parseAmapSdk(raw);
      if (!sdk) {
        throw new AmapSdkLoadError('INVALID_SDK', '地图服务返回的结构不可用，请稍后重试。');
      }
      return sdk;
    } catch (error) {
      if (error instanceof AmapSdkLoadError) {
        throw error;
      }
      // 不原样透传 SDK 原始错误（可能包含 Key 或完整请求地址）。
      throw new AmapSdkLoadError('LOAD_FAILED', '地图加载失败，请检查网络后重试。');
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  return {
    load(): Promise<AmapSdk> {
      if (pending) {
        return pending;
      }
      const current = ++generation;
      const attempt = start().catch((error: unknown) => {
        // 仅当仍是当前 attempt 时才清缓存并复位；late failure 不得影响新 attempt。
        if (current === generation) {
          pending = null;
          resetUnderlying();
        }
        throw error;
      });
      pending = attempt;
      return pending;
    },
    reset(): void {
      // 显式重置：丢弃缓存并复位底层 loader。
      pending = null;
      resetUnderlying();
    },
  };
}
