import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SessionDto } from '@mytravel/shared';
import { AuthApiError, login, logout, readSession } from '../../lib/authApi';

type Status =
  | { status: 'checking' }
  | { status: 'check-error'; message: string }
  | { status: 'anonymous' }
  | { status: 'authenticated'; session: SessionDto };

export interface AuthGateProps {
  /** 已登录时渲染；onLogout 触发注销，成功后子组件卸载（地图随之销毁）。 */
  readonly children: (session: SessionDto, onLogout: () => void) => ReactNode;
}

const PRIMARY_BUTTON =
  'rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2';

const FIELD =
  'rounded-[10px] border border-line bg-canvas px-3 py-2 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

/**
 * 登录闸门。
 * - 首次 readSession 显示“正在检查登录状态…”。
 * - 匿名显示带 label 的账号/密码表单；提交时禁用防重复，成功后清空密码。
 * - 失败清空密码、保留账号并给出中文可读错误；连接类错误提供重试。
 * - 注销成功回到登录界面并卸载子组件；失败留在当前界面并可重试。
 * - 请求被取消或组件卸载后，迟到结果不写回状态。密码不落任何全局存储；CSRF 仅内存。
 */
export function AuthGate({ children }: AuthGateProps) {
  const [status, setStatus] = useState<Status>({ status: 'checking' });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  const beginRequest = useCallback((): AbortController => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    return controller;
  }, []);

  const checkSession = useCallback(async () => {
    const controller = beginRequest();
    setStatus({ status: 'checking' });
    try {
      const session = await readSession({ signal: controller.signal });
      if (controller.signal.aborted || !mountedRef.current) {
        return;
      }
      setStatus(session ? { status: 'authenticated', session } : { status: 'anonymous' });
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) {
        return;
      }
      setStatus({
        status: 'check-error',
        message: error instanceof AuthApiError ? error.message : '检查登录状态失败，请重试。',
      });
    }
  }, [beginRequest]);

  useEffect(() => {
    mountedRef.current = true;
    void checkSession();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [checkSession]);

  const onSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (submitting) {
        return;
      }
      const controller = beginRequest();
      setSubmitting(true);
      setLoginError(null);
      try {
        const session = await login(username, password, { signal: controller.signal });
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        setPassword('');
        setStatus({ status: 'authenticated', session });
      } catch (error) {
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        setPassword('');
        setLoginError(error instanceof AuthApiError ? error.message : '登录失败，请稍后重试。');
      } finally {
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    },
    [beginRequest, password, submitting, username],
  );

  const handleLogout = useCallback(async () => {
    if (status.status !== 'authenticated') {
      return;
    }
    const controller = beginRequest();
    setLogoutError(null);
    try {
      await logout(status.session.csrfToken, { signal: controller.signal });
      if (controller.signal.aborted || !mountedRef.current) {
        return;
      }
      setPassword('');
      setStatus({ status: 'anonymous' });
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) {
        return;
      }
      setLogoutError(error instanceof AuthApiError ? error.message : '退出登录失败，请重试。');
    }
  }, [beginRequest, status]);

  if (status.status === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas px-4 text-ink">
        <p aria-busy="true" className="text-sm text-ink-secondary">
          正在检查登录状态…
        </p>
      </div>
    );
  }

  if (status.status === 'check-error') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas px-4 text-ink">
        <section
          role="alert"
          className="w-full max-w-sm rounded-[14px] border border-line bg-surface p-6 text-center"
        >
          <h1 className="text-xl font-semibold tracking-tight">山海足迹</h1>
          <h2 className="mt-4 text-lg font-medium text-danger">无法检查登录状态</h2>
          <p className="mt-2 text-sm text-ink-secondary">{status.message}</p>
          <button type="button" onClick={() => void checkSession()} className={`mt-4 ${PRIMARY_BUTTON}`}>
            重试
          </button>
        </section>
      </div>
    );
  }

  if (status.status === 'anonymous') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas px-4 text-ink">
        <section className="w-full max-w-sm rounded-[14px] border border-line bg-surface p-6">
          <h1 className="text-xl font-semibold tracking-tight">山海足迹</h1>
          <p className="mt-1 text-sm text-ink-secondary">请登录后查看你的私密旅行记忆。</p>
          <form className="mt-6 flex flex-col gap-4" onSubmit={onSubmit} noValidate>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">账号</span>
              <input
                type="text"
                name="username"
                autoComplete="username"
                required
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                disabled={submitting}
                className={FIELD}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">密码</span>
              <input
                type="password"
                name="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={submitting}
                className={FIELD}
              />
            </label>
            {loginError ? (
              <p role="alert" className="text-sm text-danger">
                {loginError}
              </p>
            ) : null}
            <button type="submit" disabled={submitting} className={PRIMARY_BUTTON}>
              {submitting ? '正在登录…' : '登录'}
            </button>
          </form>
        </section>
      </div>
    );
  }

  return (
    <>
      {logoutError ? (
        <div
          role="alert"
          className="fixed inset-x-0 top-0 z-50 flex items-center justify-center gap-3 bg-danger px-4 py-2 text-sm text-white"
        >
          <span>退出登录失败：{logoutError}</span>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="rounded-[8px] border border-white/60 px-3 py-1 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            重试
          </button>
        </div>
      ) : null}
      {children(status.session, () => void handleLogout())}
    </>
  );
}
