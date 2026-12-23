import { apiErrorSchema, sessionResponseSchema, type SessionDto } from '@mytravel/shared';

const AUTH_BASE = '/api/v1/auth';
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * 稳定的前端认证错误。
 * - code 供测试/日志使用，message 直接面向用户（固定中文，不回显输入或服务响应）。
 * - retryable 表示界面可安全提供“重试”。
 */
export class AuthApiError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'AuthApiError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface AuthRequestOptions {
  /** 外部取消信号（组件卸载或发起新请求时使用）。 */
  readonly signal?: AbortSignal;
  /** 内部有界超时；测试可注入较短值，不向用户暴露。 */
  readonly timeoutMs?: number;
}

/**
 * 认证接口统一 no-store、same-origin 凭据、有界超时并响应外部取消。
 * consume 在同一 try 内消费 Response（含 body 读取），因此 header 与 body 的
 * 完整生命周期都受 controller 控制：超时/外部取消会真实 abort 正在进行的读取，
 * 而不是只让外层 Promise 提前超时。
 */
async function request<T>(
  path: string,
  init: RequestInit,
  options: AuthRequestOptions,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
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
    const response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    return await consume(response);
  } catch (error) {
    if (external?.aborted) {
      throw new AuthApiError('ABORTED', '请求已取消。');
    }
    if (controller.signal.aborted) {
      throw new AuthApiError('TIMEOUT', '请求超时，请稍后重试。', true);
    }
    if (error instanceof AuthApiError) {
      throw error;
    }
    throw new AuthApiError('NETWORK', '无法连接到服务器，请检查网络后重试。', true);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** 只读取稳定错误 code，忽略服务端 message，避免回显内部细节。 */
async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const payload: unknown = await response.json();
    const parsed = apiErrorSchema.safeParse(payload);
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

/** 按错误 code 映射固定中文提示，绝不回显服务响应或用户输入。 */
function mapError(code: string, fallback: string): { message: string; retryable: boolean } {
  switch (code) {
    case 'INVALID_CREDENTIALS':
      return { message: '用户名或密码不正确。', retryable: false };
    case 'INVALID_INPUT':
      return { message: '登录信息格式不正确，请检查后重试。', retryable: false };
    case 'ADMIN_NOT_INITIALIZED':
      return { message: '系统尚未初始化管理员，请联系维护者。', retryable: false };
    case 'RATE_LIMITED':
      return { message: '登录尝试过于频繁，请稍后再试。', retryable: true };
    case 'FORBIDDEN_ORIGIN':
      return { message: '请求来源不被接受，请刷新页面后重试。', retryable: true };
    default:
      return { message: fallback, retryable: true };
  }
}

async function parseSession(response: Response): Promise<SessionDto> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AuthApiError('INVALID_JSON', '服务器响应无法解析，请稍后重试。', true);
  }
  const parsed = sessionResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AuthApiError('INVALID_SHAPE', '服务器响应格式不正确，请稍后重试。', true);
  }
  return parsed.data.data;
}

/**
 * 登录。password 原样提交（不 trim），只发送到同源接口，
 * 不写入 localStorage / sessionStorage / Cookie / console。
 */
export async function login(
  username: string,
  password: string,
  options: AuthRequestOptions = {},
): Promise<SessionDto> {
  return request(
    `${AUTH_BASE}/login`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ username, password }),
    },
    options,
    async (response) => {
      if (!response.ok) {
        const code = (await readErrorCode(response)) ?? 'LOGIN_FAILED';
        const mapped = mapError(code, '登录失败，请稍后重试。');
        throw new AuthApiError(code, mapped.message, mapped.retryable);
      }
      return parseSession(response);
    },
  );
}

/** 读取当前会话：401 视为匿名（返回 null），其他失败抛可重试错误。 */
export async function readSession(options: AuthRequestOptions = {}): Promise<SessionDto | null> {
  return request(
    `${AUTH_BASE}/session`,
    { method: 'GET', headers: { accept: 'application/json' } },
    options,
    async (response) => {
      if (response.status === 401) {
        return null;
      }
      if (!response.ok) {
        const code = (await readErrorCode(response)) ?? 'SESSION_FAILED';
        const mapped = mapError(code, '读取登录状态失败，请重试。');
        throw new AuthApiError(code, mapped.message, true);
      }
      return parseSession(response);
    },
  );
}

/** 注销：POST 并携带内存中的 CSRF token；401 视为已经匿名，不报错。 */
export async function logout(
  csrfToken: string,
  options: AuthRequestOptions = {},
): Promise<void> {
  await request(
    `${AUTH_BASE}/logout`,
    {
      method: 'POST',
      headers: { accept: 'application/json', 'x-csrf-token': csrfToken },
    },
    options,
    async (response) => {
      if (response.ok || response.status === 401) {
        return;
      }
      const code = (await readErrorCode(response)) ?? 'LOGOUT_FAILED';
      const mapped = mapError(code, '退出登录失败，请重试。');
      throw new AuthApiError(code, mapped.message, true);
    },
  );
}
