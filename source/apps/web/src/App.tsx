import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  NavLink,
  Route,
  Routes,
  RouterProvider,
  createBrowserRouter,
  useLocation,
} from 'react-router-dom';
import type { AmapRuntimeConfig, SessionDto } from '@mytravel/shared';
import { AuthGate } from './features/auth/AuthGate';
import { TravelProvider } from './features/travel/TravelProvider';
import { MapView } from './features/map/MapView';
import { fetchRuntimeConfig } from './lib/api';

// 非首页内容路由按需加载，避免 Tiptap 等编辑器依赖进入首屏入口包。
const CitySearch = lazy(() =>
  import('./features/travel/CitySearch').then((m) => ({ default: m.CitySearch })),
);
const CityPage = lazy(() =>
  import('./features/travel/CityPage').then((m) => ({ default: m.CityPage })),
);
const VisitEditor = lazy(() =>
  import('./features/travel/VisitEditor').then((m) => ({ default: m.VisitEditor })),
);
const VisitPage = lazy(() =>
  import('./features/travel/VisitPage').then((m) => ({ default: m.VisitPage })),
);
const TimelinePage = lazy(() =>
  import('./features/timeline/TimelinePage').then((m) => ({ default: m.TimelinePage })),
);
const StatsPage = lazy(() =>
  import('./features/stats/StatsPage').then((m) => ({ default: m.StatsPage })),
);
const SettingsPage = lazy(() =>
  import('./features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; config: AmapRuntimeConfig }
  | { status: 'error'; message: string };

interface NavItem {
  readonly to: string;
  readonly label: string;
  readonly end?: boolean;
}

const NAV_ITEMS: readonly NavItem[] = [
  { to: '/', label: '地图', end: true },
  { to: '/cities', label: '城市' },
  { to: '/timeline', label: '时间轴' },
  { to: '/stats', label: '统计' },
  { to: '/settings', label: '设置' },
];

const ACTION_BUTTON =
  'mt-4 rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2';

/**
 * 应用根：用 createBrowserRouter 提供 DataRouter 上下文（供后续 VisitEditor 使用 useBlocker），
 * 根 wildcard 路由渲染 AuthGate，登录后内部再用 <Routes> 匹配正式深链。
 * 未登录时不挂载地图、也不请求地图配置。
 */
const router = createBrowserRouter([{ path: '*', element: <AppRoot /> }]);

export default function App() {
  return <RouterProvider router={router} />;
}

function AppRoot() {
  return (
    <AuthGate>
      {(session, onLogout) => (
        <TravelProvider session={session} onSessionExpired={onLogout}>
          <AppShell session={session} onLogout={onLogout} />
        </TravelProvider>
      )}
    </AuthGate>
  );
}

interface AppShellProps {
  readonly session: SessionDto;
  readonly onLogout: () => void;
}

function AppShell({ session, onLogout }: AppShellProps) {
  const location = useLocation();
  const isMapRoute = location.pathname === '/';
  // 登录后首次进入地图才挂载 MapView；离开后隐藏但保留同一实例，避免普通导航重建地图。
  const [mapActivated, setMapActivated] = useState(isMapRoute);

  useEffect(() => {
    if (isMapRoute) {
      setMapActivated(true);
    }
  }, [isMapRoute]);

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    [
      'inline-flex items-center rounded-[10px] px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
      isActive ? 'bg-accent-soft text-accent' : 'text-ink-secondary hover:text-ink',
    ].join(' ');

  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div>
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">山海足迹</h1>
            <p className="text-sm text-ink-secondary">私密旅行记忆 · 地图探索</p>
          </div>
          <div className="flex flex-col items-start gap-2 sm:items-end">
            <div className="flex items-center gap-3">
              <span className="text-sm text-ink-secondary">账号：{session.user.username}</span>
              <button
                type="button"
                onClick={onLogout}
                className="rounded-[10px] border border-line px-3 py-1.5 text-sm font-medium text-ink-secondary hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                退出登录
              </button>
            </div>
            <nav aria-label="主导航" className="hidden md:block">
              <ul className="flex flex-wrap gap-2">
                {NAV_ITEMS.map((item) => (
                  <li key={item.to}>
                    <NavLink to={item.to} end={item.end} className={navLinkClass}>
                      {item.label}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </nav>
          </div>
        </div>
      </header>

      <main
        className={`mx-auto w-full flex-1 px-4 py-4 sm:px-6 mt-bottom-nav-safe ${
          isMapRoute ? 'max-w-none' : 'max-w-6xl'
        }`}
      >
        {mapActivated ? (
          <div className={isMapRoute ? '' : 'hidden'} aria-hidden={!isMapRoute}>
            <MapArea active={isMapRoute} />
          </div>
        ) : null}

        <div className={isMapRoute ? 'hidden' : ''} aria-hidden={isMapRoute}>
          <Suspense fallback={<RouteLoading />}>
            <Routes>
              <Route path="/cities" element={<CitySearch />} />
              <Route path="/cities/:id" element={<CityPage />} />
              <Route path="/visits/new" element={<VisitEditor />} />
              <Route path="/visits/:id" element={<VisitPage />} />
              <Route path="/visits/:id/edit" element={<VisitEditor />} />
              <Route path="/timeline" element={<TimelinePage />} />
              <Route path="/stats" element={<StatsPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </div>
      </main>

      <footer className="border-t border-line bg-surface-muted mt-bottom-nav-safe">
        <div className="mx-auto w-full max-w-6xl px-4 py-4 text-xs text-ink-secondary sm:px-6">
          地图版权与审图信息按高德官方要求保持可见。
        </div>
      </footer>

      <nav
        aria-label="底部导航"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface md:hidden"
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      >
        <ul className="flex items-stretch justify-around">
          {NAV_ITEMS.map((item) => (
            <li key={item.to} className="flex-1">
              <NavLink
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  [
                    'flex min-h-[56px] items-center justify-center px-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
                    isActive ? 'text-accent' : 'text-ink-secondary',
                  ].join(' ')
                }
              >
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

/**
 * 地图区域：懒加载运行配置，只在首次进入地图后挂载。
 * 配置/地图失败不影响城市、文字、照片、时间轴与统计页面。
 */
function MapArea({ active }: { active: boolean }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setState({ status: 'loading' });
    try {
      const config = await fetchRuntimeConfig({ signal: controller.signal });
      if (controller.signal.aborted) {
        return;
      }
      setState({ status: 'ready', config });
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      setState({
        status: 'error',
        message: error instanceof Error ? error.message : '读取运行配置时发生未知错误。',
      });
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  if (state.status === 'loading') {
    return (
      <section
        className="flex min-h-[420px] items-center justify-center rounded-[14px] border border-line bg-surface p-6 text-center"
        aria-busy="true"
      >
        <p className="text-sm text-ink-secondary">正在准备地图…</p>
      </section>
    );
  }

  if (state.status === 'error') {
    return (
      <section
        className="flex min-h-[420px] flex-col items-center justify-center rounded-[14px] border border-line bg-surface p-6 text-center"
        role="alert"
      >
        <h2 className="text-lg font-medium text-danger">无法读取运行配置</h2>
        <p className="mt-2 max-w-md text-sm text-ink-secondary">{state.message}</p>
        <button type="button" onClick={() => void load()} className={ACTION_BUTTON}>
          重试
        </button>
      </section>
    );
  }

  const { config } = state;
  if (!config.configured || !config.webJsKey) {
    return (
      <section className="flex min-h-[420px] flex-col items-center justify-center rounded-[14px] border border-line bg-surface p-6 text-center">
        <h2 className="text-lg font-medium">地图尚未完成配置</h2>
        <p className="mt-2 max-w-md text-sm leading-relaxed text-ink-secondary">
          补齐地图密钥与安全配置后，请重启服务并刷新。城市、时间轴与统计页面不受影响。
        </p>
        <button type="button" onClick={() => void load()} className={ACTION_BUTTON}>
          刷新配置
        </button>
      </section>
    );
  }

  return <MapView config={config} active={active} />;
}

function RouteLoading() {
  return (
    <section
      className="flex min-h-[240px] items-center justify-center rounded-[14px] border border-line bg-surface p-6 text-center"
      aria-busy="true"
    >
      <p className="text-sm text-ink-secondary">正在加载页面…</p>
    </section>
  );
}

function NotFound() {
  return (
    <section className="rounded-[14px] border border-line bg-surface p-6 text-center" role="alert">
      <h1 className="text-lg font-medium">页面不存在</h1>
      <p className="mt-2 text-sm text-ink-secondary">请从上方导航重新进入。</p>
    </section>
  );
}
