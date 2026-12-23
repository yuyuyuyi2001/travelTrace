import { runtimeConfigSchema, type AmapRuntimeConfig } from '@mytravel/shared';

const RUNTIME_CONFIG_URL = '/api/v1/runtime-config';
const DEFAULT_TIMEOUT_MS = 8000;

/** 稳定的前端运行配置错误，code 供测试与日志使用，message 直接面向用户。 */
export class RuntimeConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RuntimeConfigError';
    this.code = code;
  }
}

export interface FetchRuntimeConfigOptions {
  /** 外部取消信号（组件卸载或发起新请求时使用）。 */
  readonly signal?: AbortSignal;
  /** 内部有界超时；测试可注入较短值，不向用户暴露。 */
  readonly timeoutMs?: number;
}

/**
 * 读取公开运行配置。
 * - 请求 no-store，避免拿到缓存的旧配置。
 * - 有界超时，并响应外部取消信号。
 * - 用 shared runtimeConfigSchema 解析，非法 JSON/字段返回中文稳定错误，
 *   绝不把坏对象渲染到界面。
 */
export async function fetchRuntimeConfig(
  options: FetchRuntimeConfigOptions = {},
): Promise<AmapRuntimeConfig> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const external = options.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) {
      controller.abort(external.reason);
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    let response: Response;
    try {
      response = await fetch(RUNTIME_CONFIG_URL, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch {
      if (external?.aborted) {
        throw new RuntimeConfigError('ABORTED', '已取消读取运行配置。');
      }
      if (controller.signal.aborted) {
        throw new RuntimeConfigError('TIMEOUT', '读取运行配置超时，请确认本地 API 已启动后重试。');
      }
      throw new RuntimeConfigError('NETWORK', '无法连接到本地 API，请确认 API 已启动（npm run dev）。');
    }

    if (!response.ok) {
      throw new RuntimeConfigError('STATUS', `运行配置接口返回状态 ${response.status}。`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new RuntimeConfigError('INVALID_JSON', '运行配置响应不是合法 JSON。');
    }

    const parsed = runtimeConfigSchema.safeParse(payload);
    if (!parsed.success) {
      throw new RuntimeConfigError('INVALID_SHAPE', '运行配置响应字段不合法。');
    }
    return parsed.data.data.amap;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}
