/**
 * 地图生命周期 Hook：把 Map/图层的创建、销毁与状态更新收敛到单一 effect。
 * 普通状态/面板变化不重建地图；配置缺失时不请求 SDK。
 *
 * 与产品持久化协作：
 * - 城市着色来自持久足迹的 effectiveStatus，由 MapView 通过 syncDistrictStatuses 同步；
 *   增/减/清空都会精确写回适配层，先前点亮后降为未到访的编码会被显式清回 unvisited。
 * - 地图模式（district/standard）通过 setDistrictLayerEnabled 开关行政区填充，不重建 Map。
 * - 选中只更新 React 状态（编码/名称），绝不把 AMap 对象写入业务数据，也不发起远端请求。
 */

import { useCallback, useEffect, useReducer, useRef, useState, type RefObject } from 'react';
import type { AmapRuntimeConfig } from '@mytravel/shared';
import type { MapStatus } from './districtStatus';
import { normalizeDistrictCode } from './districtStatus';
import { AmapSdkLoadError, createAmapSdkLoader, type AmapSdkLoader } from './sdkLoader';
import { officialAmapLoadFn, officialAmapResetFn } from './defaultLoader';
import {
  createAmapMapAdapter,
  type AmapMapAdapter,
  type MapDiagnostics,
} from './amapAdapter';
import { LEVEL_LABELS, resolveRecordableCity, type DistrictPick } from './districtPick';
import { DistrictLocateError } from './districtLocator';
import {
  citySelectionReducer,
  initialCitySelection,
  type CitySelectionState,
} from './citySelection';

export type MapLoadState =
  | { status: 'unconfigured' }
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'failed'; message: string };

export type CityLocateState =
  | { readonly status: 'idle' }
  | { readonly status: 'locating' }
  | { readonly status: 'failed'; readonly message: string };

export interface UseAmapMapResult {
  readonly state: MapLoadState;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly retry: () => void;
  /** 持久状态表同步（全量）：新增/变更写入，移除的编码清回 unvisited。 */
  readonly syncDistrictStatuses: (statuses: Readonly<Record<string, MapStatus>>) => void;
  readonly setDistrictLayerEnabled: (enabled: boolean) => void;
  readonly setNationalView: () => void;
  /** 容器尺寸变化后重算画布（隐藏再显示时调用）。 */
  readonly resize: () => void;
  readonly diagnostics: MapDiagnostics | null;
  readonly refreshDiagnostics: () => void;
  /** 当前选中城市（仅编码/名称，非 SDK 对象）。 */
  readonly selection: CitySelectionState;
  /** 当前 hover 拾取（已节流）；用于中文提示。 */
  readonly hover: DistrictPick | null;
  /** 点击拾取的即时反馈文案（不可记录/未命中/识别不可用）。 */
  readonly pickNotice: string | null;
  readonly locateState: CityLocateState;
  /** 当前 SDK 是否提供公开区域拾取能力。 */
  readonly pickAvailable: boolean;
  /** 搜索选中或深链返回：设置选中城市并请求 DistrictSearch 定位。 */
  readonly focusCity: (city: { readonly code: string; readonly name: string }) => void;
  readonly closeCity: () => void;
  readonly retryLocate: () => void;
}

// 同一 Key 的 loader 全局复用，实现跨挂载/重试的请求合并。
const loaderCache = new Map<string, AmapSdkLoader>();

function getSharedLoader(key: string): AmapSdkLoader {
  const existing = loaderCache.get(key);
  if (existing) {
    return existing;
  }
  const created = createAmapSdkLoader({
    loadFn: officialAmapLoadFn,
    resetFn: officialAmapResetFn,
    key,
  });
  loaderCache.set(key, created);
  return created;
}

export function useAmapMap(config: AmapRuntimeConfig): UseAmapMapResult {
  const configured = config.configured && Boolean(config.webJsKey);
  const [state, setState] = useState<MapLoadState>(() =>
    configured ? { status: 'loading' } : { status: 'unconfigured' },
  );
  const [attempt, setAttempt] = useState(0);
  const [diagnostics, setDiagnostics] = useState<MapDiagnostics | null>(null);
  const [selection, dispatch] = useReducer(citySelectionReducer, initialCitySelection);
  const [hover, setHover] = useState<DistrictPick | null>(null);
  const [pickNotice, setPickNotice] = useState<string | null>(null);
  const [locateState, setLocateState] = useState<CityLocateState>({ status: 'idle' });
  const [pickAvailable, setPickAvailable] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<AmapMapAdapter | null>(null);
  const selectionRef = useRef(selection);
  const pickAvailableRef = useRef(false);
  const locateGenRef = useRef(0);
  /** 持久状态镜像（同步维护，供重试重建后重放）。 */
  const statusesRef = useRef<Record<string, MapStatus>>({});

  const webJsKey = config.webJsKey;
  const serviceHost = config.serviceHost;

  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  const handlePick = useCallback((pick: DistrictPick | null) => {
    if (!pickAvailableRef.current) {
      setPickNotice('当前地图未提供区域识别能力，请使用搜索定位。');
      return;
    }
    if (!pick) {
      setPickNotice('未识别到可记录的城市区域，请点击城市范围。');
      return;
    }
    const recordable = resolveRecordableCity(pick);
    if (!recordable.recordable || !recordable.cityCode) {
      setPickNotice(`“${pick.name}”是${LEVEL_LABELS[pick.level]}，不能作为城市记录单元。`);
      return;
    }
    setPickNotice(null);
    // 有效地图点击切换选择：立即取消当前搜索定位并使其结果失效，
    // 防止迟到的搜索定位回调移动地图覆盖新选择；不发起新的远端请求，
    // 状态源与地图实例保持不变。
    locateGenRef.current += 1;
    adapterRef.current?.cancelLocate();
    setLocateState({ status: 'idle' });
    dispatch({
      type: 'select-city',
      city: { code: recordable.cityCode, name: pick.name, source: 'map' },
    });
  }, []);

  const handleHover = useCallback((pick: DistrictPick | null) => {
    setHover(pick);
  }, []);

  useEffect(() => {
    if (!configured || !webJsKey) {
      setState({ status: 'unconfigured' });
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const adapter = createAmapMapAdapter({
      container,
      loader: getSharedLoader(webJsKey),
      serviceHost,
      origin: typeof window !== 'undefined' ? window.location.origin : undefined,
      onPick: handlePick,
      onHover: handleHover,
    });
    adapterRef.current = adapter;
    let cancelled = false;
    setState({ status: 'loading' });

    adapter
      .init()
      .then(() => {
        if (cancelled) {
          return;
        }
        setState({ status: 'ready' });
        const available = adapter.isPickAvailable();
        pickAvailableRef.current = available;
        setPickAvailable(available);
        // 重试后重建 Map：把当前持久状态重新应用到新图层的查表。
        for (const [code, status] of Object.entries(statusesRef.current)) {
          adapter.setDistrictStatus(code, status);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        pickAvailableRef.current = false;
        setPickAvailable(false);
        // 只回显适配层生成的稳定中文错误；构造器/网络错误可能包含原始 URL 或 Key，
        // 一律折叠成通用提示，绝不透传 error.message。
        setState({
          status: 'failed',
          message:
            error instanceof AmapSdkLoadError ? error.message : '地图初始化失败，请重试。',
        });
      });

    return () => {
      cancelled = true;
      adapter.destroy();
      if (adapterRef.current === adapter) {
        adapterRef.current = null;
      }
    };
  }, [configured, webJsKey, serviceHost, attempt, handlePick, handleHover]);

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);

  /**
   * 全量同步持久状态：
   * - 新表中出现的编码写入对应状态；
   * - 之前出现过但新表中不存在的编码显式写回 unvisited，避免“亮过又降级”漏清。
   */
  const syncDistrictStatuses = useCallback((statuses: Readonly<Record<string, MapStatus>>) => {
    const next: Record<string, MapStatus> = {};
    for (const [rawCode, status] of Object.entries(statuses)) {
      const code = normalizeDistrictCode(rawCode);
      if (!code) {
        continue;
      }
      next[code] = status;
      adapterRef.current?.setDistrictStatus(code, status);
    }
    for (const code of Object.keys(statusesRef.current)) {
      if (!(code in next)) {
        adapterRef.current?.setDistrictStatus(code, 'unvisited');
      }
    }
    statusesRef.current = next;
  }, []);

  const setDistrictLayerEnabled = useCallback((enabled: boolean) => {
    adapterRef.current?.setDistrictLayerEnabled(enabled);
  }, []);

  const setNationalView = useCallback(() => {
    adapterRef.current?.setNationalView();
  }, []);

  const resize = useCallback(() => {
    adapterRef.current?.resize();
  }, []);

  const refreshDiagnostics = useCallback(() => {
    const adapter = adapterRef.current;
    setDiagnostics(adapter ? adapter.getDiagnostics() : null);
  }, []);

  const focusCity = useCallback((city: { readonly code: string; readonly name: string }) => {
    dispatch({ type: 'select-city', city: { code: city.code, name: city.name, source: 'search' } });
    const adapter = adapterRef.current;
    if (!adapter) {
      setLocateState({ status: 'failed', message: '地图尚未就绪，请稍后重试。' });
      return;
    }
    const generation = locateGenRef.current + 1;
    locateGenRef.current = generation;
    setLocateState({ status: 'locating' });
    adapter
      .locateCity({ code: city.code, name: city.name })
      .then(() => {
        if (generation === locateGenRef.current) {
          setLocateState({ status: 'idle' });
        }
      })
      .catch((error: unknown) => {
        if (generation !== locateGenRef.current) {
          return;
        }
        // 旧请求被切换/卸载判定为 STALE：不覆盖当前选择的状态。
        if (error instanceof DistrictLocateError && error.code === 'STALE') {
          return;
        }
        setLocateState({
          status: 'failed',
          message: error instanceof DistrictLocateError ? error.message : '定位失败，请稍后重试。',
        });
      });
  }, []);

  const closeCity = useCallback(() => {
    locateGenRef.current += 1;
    adapterRef.current?.cancelLocate();
    setLocateState({ status: 'idle' });
    setPickNotice(null);
    dispatch({ type: 'close-city' });
  }, []);

  const retryLocate = useCallback(() => {
    const selected = selectionRef.current.selected;
    if (selected) {
      focusCity({ code: selected.code, name: selected.name });
    }
  }, [focusCity]);

  return {
    state,
    containerRef,
    retry,
    syncDistrictStatuses,
    setDistrictLayerEnabled,
    setNationalView,
    resize,
    diagnostics,
    refreshDiagnostics,
    selection,
    hover,
    pickNotice,
    locateState,
    pickAvailable,
    focusCity,
    closeCity,
    retryLocate,
  };
}
