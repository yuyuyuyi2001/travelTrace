import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QueryClient, QueryClientProvider, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { APP_TIMEZONE, type SessionDto, type SettingsDto } from '@mytravel/shared';
import * as contentApi from '../../lib/contentApi';
import {
  ContentApiError,
  SESSION_EXPIRED_EVENT,
  type CityDetail,
  type ContentRequestOptions,
  type ListVisitsParams,
  type ReadStatsParams,
  type ReadTimelineParams,
  type TimelinePage,
} from '../../lib/contentApi';
import type {
  ChangePasswordInput,
  CreateVisitInput,
  DeleteVisitInput,
  FootprintCityInput,
  FootprintRecordDto,
  PutVisitDraftInput,
  RestoreVisitInput,
  SaveManualFootprintInput,
  StatsDto,
  UpdateSettingsInput,
  UpdateVisitInput,
  VisitDraftDto,
  VisitDto,
} from '@mytravel/shared';

/**
 * 登录后的数据上下文：会话、绑定 CSRF 的 api、TanStack QueryClient、统一缓存失效。
 *
 * 设计约束：
 * - QueryClient 在「当前登录树」内创建；注销/会话过期时 clear()，绝不残留上一账号的私密缓存
 *   （照片等）。Provider 卸载时也清理，避免跨登录复用旧数据。
 * - CSRF token 只保存在内存中的 api 绑定里，绝不写 localStorage/sessionStorage。
 * - 401 由 contentApi 派发 SESSION_EXPIRED_EVENT，这里监听后清缓存并回调 onSessionExpired，
 *   由 AuthGate 注销回到登录界面。
 * - 全局 UI 状态若需要，只用 Zustand；这里不承载业务数据副本。
 */

/** 统一的缓存资源标识，供 invalidateTravel 使用。 */
export type TravelResource =
  | 'cities'
  | 'city'
  | 'visits'
  | 'timeline'
  | 'stats'
  | 'photos'
  | 'settings';

const ALL_RESOURCES: readonly TravelResource[] = [
  'cities',
  'city',
  'visits',
  'timeline',
  'stats',
  'photos',
  'settings',
];

/** 稳定的查询键：与 invalidateTravel 的前缀失效保持一致。 */
export const travelKeys = {
  cities: ['cities'] as const,
  city: (regionId: string) => ['city', regionId] as const,
  visits: ['visits'] as const,
  timeline: ['timeline'] as const,
  stats: ['stats'] as const,
  photos: ['photos'] as const,
  settings: ['settings'] as const,
};

/** 绑定当前会话 CSRF 的 API 访问对象；读请求无需 token，写请求自动附带。 */
export interface TravelApi {
  readonly csrfToken: string;
  listCities(options?: ContentRequestOptions): Promise<FootprintRecordDto[]>;
  ensureCity(city: FootprintCityInput, options?: ContentRequestOptions): Promise<FootprintRecordDto>;
  readCity(regionId: string, options?: ContentRequestOptions): Promise<CityDetail>;
  saveFootprint(input: SaveManualFootprintInput, options?: ContentRequestOptions): Promise<FootprintRecordDto>;
  listVisits(params?: ListVisitsParams, options?: ContentRequestOptions): Promise<VisitDto[]>;
  createVisit(input: CreateVisitInput, options?: ContentRequestOptions): Promise<VisitDto>;
  readVisit(visitId: string, options?: ContentRequestOptions): Promise<VisitDto>;
  updateVisit(visitId: string, input: UpdateVisitInput, options?: ContentRequestOptions): Promise<VisitDto>;
  readVisitDraft(visitId: string, options?: ContentRequestOptions): Promise<VisitDraftDto | null>;
  saveVisitDraft(visitId: string, input: PutVisitDraftInput, options?: ContentRequestOptions): Promise<VisitDraftDto>;
  deleteVisit(visitId: string, input: DeleteVisitInput, options?: ContentRequestOptions): Promise<VisitDto>;
  restoreVisit(visitId: string, input: RestoreVisitInput, options?: ContentRequestOptions): Promise<VisitDto>;
  readTimeline(params?: ReadTimelineParams, options?: ContentRequestOptions): Promise<TimelinePage>;
  readStats(params?: ReadStatsParams, options?: ContentRequestOptions): Promise<StatsDto>;
  readSettings(options?: ContentRequestOptions): Promise<SettingsDto>;
  saveSettings(input: UpdateSettingsInput, options?: ContentRequestOptions): Promise<SettingsDto>;
  changePassword(input: ChangePasswordInput, options?: ContentRequestOptions): Promise<void>;
}

export function createTravelApi(csrfToken: string): TravelApi {
  const write = { csrfToken } as const;
  return {
    csrfToken,
    listCities: (options) => contentApi.listCities(options),
    ensureCity: (city, options) => contentApi.ensureCity(city, { ...options, ...write }),
    readCity: (regionId, options) => contentApi.readCity(regionId, options),
    saveFootprint: (input, options) => contentApi.saveFootprint(input, { ...options, ...write }),
    listVisits: (params, options) => contentApi.listVisits(params, options),
    createVisit: (input, options) => contentApi.createVisit(input, { ...options, ...write }),
    readVisit: (visitId, options) => contentApi.readVisit(visitId, options),
    updateVisit: (visitId, input, options) => contentApi.updateVisit(visitId, input, { ...options, ...write }),
    readVisitDraft: (visitId, options) => contentApi.readVisitDraft(visitId, options),
    saveVisitDraft: (visitId, input, options) =>
      contentApi.saveVisitDraft(visitId, input, { ...options, ...write }),
    deleteVisit: (visitId, input, options) => contentApi.deleteVisit(visitId, input, { ...options, ...write }),
    restoreVisit: (visitId, input, options) => contentApi.restoreVisit(visitId, input, { ...options, ...write }),
    readTimeline: (params, options) => contentApi.readTimeline(params, options),
    readStats: (params, options) => contentApi.readStats(params, options),
    readSettings: (options) => contentApi.readSettings(options),
    saveSettings: (input, options) => contentApi.saveSettings(input, { ...options, ...write }),
    changePassword: (input, options) => contentApi.changePassword(input, { ...options, ...write }),
  };
}

interface TravelContextValue {
  readonly session: SessionDto;
  readonly api: TravelApi;
  /** 统一失效：不传资源时失效全部（cities/city/visits/timeline/stats/photos/settings）。 */
  readonly invalidateTravel: (...resources: TravelResource[]) => void;
}

const TravelContext = createContext<TravelContextValue | null>(null);

export interface TravelProviderProps {
  readonly session: SessionDto;
  /** 会话过期（401）时回调；通常为 AuthGate 的注销。 */
  readonly onSessionExpired: () => void;
  readonly children: ReactNode;
}

/** 将当前主题应用到 <html data-theme>；system 时监听 prefers-color-scheme。 */
function useAppliedTheme(theme: SettingsDto['theme'] | undefined): void {
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const root = document.documentElement;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const resolvedTheme = theme ?? 'system';
    const apply = () => {
      const resolved = resolvedTheme === 'system' ? (media.matches ? 'dark' : 'light') : resolvedTheme;
      root.dataset.theme = resolved;
    };
    apply();
    if (resolvedTheme === 'system') {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    return undefined;
  }, [theme]);
}

export function TravelProvider({ session, onSessionExpired, children }: TravelProviderProps) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            gcTime: 5 * 60_000,
            refetchOnWindowFocus: false,
            retry: (failureCount, error) =>
              error instanceof ContentApiError ? error.retryable && failureCount < 1 : failureCount < 1,
          },
        },
      }),
  );

  const api = useMemo(() => createTravelApi(session.csrfToken), [session.csrfToken]);

  // 卸载时清空缓存，避免私密业务与照片缓存残留。
  // 用 mounted 标记 + 微任务区分真实卸载与 StrictMode 的模拟卸载（后者会立即重挂）。
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) {
          queryClient.clear();
        }
      });
    };
  }, [queryClient]);

  // 401 会话过期：清缓存并回到登录界面。
  useEffect(() => {
    const handler = () => {
      queryClient.clear();
      onSessionExpired();
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handler);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handler);
  }, [queryClient, onSessionExpired]);

  // 显式传入本树的 queryClient：Provider 自身 hook 无法看到其返回子树中的 QueryClientProvider。
  const settingsQuery = useQuery(
    {
      queryKey: travelKeys.settings,
      queryFn: ({ signal }) => api.readSettings({ signal }),
    },
    queryClient,
  );
  useAppliedTheme(settingsQuery.data?.theme);

  const invalidateTravel = useCallback(
    (...resources: TravelResource[]) => {
      const targets = resources.length > 0 ? resources : ALL_RESOURCES;
      for (const resource of targets) {
        // city 使用前缀失效，覆盖 ['city', regionId] 全部实例。
        void queryClient.invalidateQueries({ queryKey: resource === 'city' ? ['city'] : [resource] });
      }
    },
    [queryClient],
  );

  const value = useMemo<TravelContextValue>(
    () => ({ session, api, invalidateTravel }),
    [session, api, invalidateTravel],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <TravelContext.Provider value={value}>{children}</TravelContext.Provider>
    </QueryClientProvider>
  );
}

export function useTravel(): TravelContextValue {
  const value = useContext(TravelContext);
  if (!value) {
    throw new Error('useTravel 必须在 TravelProvider 内使用');
  }
  return value;
}

/** 已保存城市列表（含真实照片数）。 */
export function useCities(): UseQueryResult<FootprintRecordDto[]> {
  const { api } = useTravel();
  return useQuery({ queryKey: travelKeys.cities, queryFn: ({ signal }) => api.listCities({ signal }) });
}

/** 用户设置（主题/地图模式/默认状态）。 */
export function useSettings(): UseQueryResult<SettingsDto> {
  const { api } = useTravel();
  return useQuery({ queryKey: travelKeys.settings, queryFn: ({ signal }) => api.readSettings({ signal }) });
}

/** 城市详情（足迹 + 摘要 + 照片数）；visits 只含已发布，草稿另行查询。 */
export function useCity(regionId: string | undefined): UseQueryResult<CityDetail> {
  const { api } = useTravel();
  return useQuery({
    queryKey: travelKeys.city(regionId ?? ''),
    queryFn: ({ signal }) => api.readCity(regionId as string, { signal }),
    enabled: Boolean(regionId),
  });
}

/** 按 Asia/Shanghai 展示时间戳，避免设备时区影响产品文案。 */
export function formatAppDateTime(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(timestamp));
}
