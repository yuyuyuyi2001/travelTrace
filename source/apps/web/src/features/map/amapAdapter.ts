/**
 * 地图适配器：由单一生命周期拥有 Map、图层与事件监听。
 *
 * 职责：
 * - init() 校验安全代理 -> 加载 SDK -> 创建 Map/Country/Scale/ToolBar 并注册事件。
 * - destroy() 清除 hover 计时器、解绑事件、取消在途定位、销毁图层/控件/地图。
 * - late loader completion（卸载后才加载完成）不创建孤儿实例。
 * - 状态更新只调用 setStyles，绝不重建地图。
 * - 区域拾取按运行时能力检查：缺失时明确不可用，不伪造命中、不改调私有字段。
 */

import type {
  AmapControl,
  AmapDistrictLayer,
  AmapEventHandler,
  AmapMap,
  AmapSdk,
} from './types';
import { isRecord } from './types';
import type { AmapSdkLoader } from './sdkLoader';
import type { MapStatus } from './districtStatus';
import {
  DEFAULT_CODE_FIELDS,
  isSafeFieldName,
  normalizeDistrictCode,
  resolveDistrictStatus,
  STATUS_TOKENS,
} from './districtStatus';
import { normalizePick, type DistrictPick } from './districtPick';
import {
  createCityLocator,
  DistrictLocateError,
  type CityLocateInput,
  type CityLocation,
  type CityLocator,
} from './districtLocator';

export const NATIONAL_ZOOM = 4;
export const STREET_ZOOM = 17;
/**
 * 城市周边行政区视角：低于 FILL_HIDE_ZOOM，确保搜索定位后区域图层继续显示与渲染，
 * 点击可命中城市行政区；不保证街道级识别，街道细节由 STREET_ZOOM 视角单独处理。
 */
export const CITY_ZOOM = 6;
/** 高于此 zoom 隐藏行政区填充，避免遮挡街道细节；恢复全国视角重新显示。 */
export const FILL_HIDE_ZOOM = 7;
/** hover 拾取节流间隔，避免高频 mousemove 反复计算；仅本地计算，不发请求。 */
export const HOVER_THROTTLE_MS = 100;
/** 安全代理唯一允许的同源固定路径。 */
export const AMAP_SERVICE_PATH = '/_AMapService';
const NATIONAL_CENTER: [number, number] = [104, 35];
const POC_STREET_CENTER: [number, number] = [120.15, 30.28];
const MAX_OBSERVED_FIELDS = 12;
const MAX_CODE_SAMPLES = 4;

export type DistrictPickHandler = (pick: DistrictPick | null) => void;

export interface MapDiagnostics {
  readonly instanceId: number;
  readonly activeInstances: number;
  readonly mapCreated: boolean;
  readonly styleUpdateCount: number;
  readonly zoom: number;
  readonly districtLayerVisible: boolean;
  /** 当前 SDK 是否提供公开区域拾取能力；缺失时识别不可用。 */
  readonly pickAvailable: boolean;
  /** 最多若干 fill 回调看到的 props 字段名（已过滤为合法标识符）。 */
  readonly observedPropFields: readonly string[];
  /** 最多若干行政代码样例（仅数字），不含边界或坐标。 */
  readonly codeSamples: readonly string[];
  /** 明确标注尚未验证的映射，避免把诊断值当成结论。 */
  readonly unverified: readonly string[];
}

let nextInstanceId = 1;
let activeInstanceCount = 0;

/** 供诊断与测试读取的活跃地图实例数。 */
export function getActiveInstanceCount(): number {
  return activeInstanceCount;
}

export interface AmapAdapterOptions {
  readonly container: HTMLElement;
  readonly loader: AmapSdkLoader;
  readonly serviceHost: string;
  readonly origin?: string;
  readonly codeFields?: readonly string[];
  readonly nationalZoom?: number;
  readonly streetZoom?: number;
  readonly cityZoom?: number;
  readonly fillHideZoom?: number;
  /** 点击拾取回调；空命中/不可记录由上层判定，适配器只提供归一化结果。 */
  readonly onPick?: DistrictPickHandler;
  /** hover 拾取回调（已节流）；不触发任何远端请求。 */
  readonly onHover?: DistrictPickHandler;
}

export interface AmapMapAdapter {
  init(): Promise<void>;
  destroy(): void;
  setDistrictStatus(code: string, status: MapStatus): void;
  setNationalView(): void;
  setStreetView(): void;
  /**
   * 行政区填充层总开关（设置 mapMode 用）。
   * 只与既有 zoom 隐藏规则组合（enabled && zoom < fillHideZoom 才显示），
   * 复用 layer.show/hide，不新增任何 SDK 方法。
   */
  setDistrictLayerEnabled(enabled: boolean): void;
  /** 容器尺寸变化（隐藏后重新显示）时重算画布；无该方法时静默忽略。 */
  resize(): void;
  /** 当前 SDK 是否提供公开区域拾取能力。 */
  isPickAvailable(): boolean;
  /** 按选择查询 DistrictSearch 定位并聚焦城市级视角；旧结果由 locator 判定为 STALE。 */
  locateCity(input: CityLocateInput): Promise<CityLocation>;
  /** 取消所有在途定位（切换/卸载时调用）。 */
  cancelLocate(): void;
  getDiagnostics(): MapDiagnostics;
}

/** 安全代理地址非法时的稳定错误；消息不含原始值。 */
export class AmapServiceHostError extends Error {
  constructor() {
    super('地图代理地址配置无效。');
    this.name = 'AmapServiceHostError';
  }
}

/**
 * 只接受当前源固定路径 `/_AMapService`：
 * - 相对路径必须精确等于该路径；
 * - 绝对地址必须与当前 origin 同源且路径一致；
 * 其他路径或跨源一律抛出稳定错误，绝不回显原值。
 */
export function resolveServiceHost(serviceHost: string, origin: string): string {
  const trimmed = serviceHost.trim();
  if (!trimmed) {
    throw new AmapServiceHostError();
  }
  let path = trimmed;
  let absoluteOrigin: string | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new AmapServiceHostError();
    }
    absoluteOrigin = parsed.origin;
    path = parsed.pathname;
  }
  const normalizedPath = path.replace(/\/+$/, '') || '/';
  if (normalizedPath !== AMAP_SERVICE_PATH) {
    throw new AmapServiceHostError();
  }
  const base = origin.trim().replace(/\/+$/, '');
  if (absoluteOrigin !== null) {
    if (!base || absoluteOrigin !== base) {
      throw new AmapServiceHostError();
    }
    return `${base}${AMAP_SERVICE_PATH}`;
  }
  return base ? `${base}${AMAP_SERVICE_PATH}` : AMAP_SERVICE_PATH;
}

/** 加载 SDK 前设置安全代理；只设置 serviceHost，绝不设置 securityJsCode。 */
export function applySecurityConfig(serviceHost: string, origin?: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  const resolvedOrigin = origin ?? window.location.origin;
  window._AMapSecurityConfig = { serviceHost: resolveServiceHost(serviceHost, resolvedOrigin) };
}

interface MapListener {
  readonly event: string;
  readonly handler: AmapEventHandler;
}

function offAll(map: AmapMap, listeners: readonly MapListener[]): void {
  for (const { event, handler } of listeners) {
    try {
      map.off(event, handler);
    } catch {
      // 事件可能已随地图销毁，忽略。
    }
  }
}

function safeDestroyMap(
  map: AmapMap,
  layer: AmapDistrictLayer | null,
  controls: readonly AmapControl[],
  listeners: readonly MapListener[],
): void {
  offAll(map, listeners);
  if (layer) {
    try {
      if (typeof layer.destroy === 'function') {
        layer.destroy();
      } else {
        map.remove(layer);
      }
    } catch {
      // 图层销毁失败不应阻断后续清理。
    }
  }
  for (const control of controls) {
    try {
      control?.destroy?.();
    } catch {
      // 控件销毁失败忽略。
    }
  }
  try {
    map.destroy();
  } catch {
    // 地图销毁失败忽略，避免卸载时抛错。
  }
}

/** 从官方事件读取 event.pixel；无则返回 undefined，由拾取包装兜底。 */
function readEventPixel(event: unknown): unknown {
  if (isRecord(event) && Object.prototype.hasOwnProperty.call(event, 'pixel')) {
    return event.pixel;
  }
  return undefined;
}

/** 仅在公开拾取方法存在时调用；异常或坏形态一律返回 null，不伪造命中。 */
function safePick(layer: AmapDistrictLayer, pixel: unknown): unknown {
  if (typeof layer.getDistrictByContainerPos !== 'function') {
    return null;
  }
  try {
    return layer.getDistrictByContainerPos(pixel);
  } catch {
    return null;
  }
}

export function createAmapMapAdapter(options: AmapAdapterOptions): AmapMapAdapter {
  const instanceId = nextInstanceId;
  nextInstanceId += 1;

  const codeFields = options.codeFields ?? DEFAULT_CODE_FIELDS;
  const nationalZoom = options.nationalZoom ?? NATIONAL_ZOOM;
  const streetZoom = options.streetZoom ?? STREET_ZOOM;
  const cityZoom = options.cityZoom ?? CITY_ZOOM;
  const fillHideZoom = options.fillHideZoom ?? FILL_HIDE_ZOOM;

  const lookup = new Map<string, MapStatus>();
  const observedFields = new Set<string>();
  const codeSamples = new Set<string>();

  let destroyed = false;
  let initPromise: Promise<void> | null = null;
  let map: AmapMap | null = null;
  let layer: AmapDistrictLayer | null = null;
  let controls: AmapControl[] = [];
  let listeners: MapListener[] = [];
  let sdkRef: AmapSdk | null = null;
  let locator: CityLocator | null = null;
  let pickAvailable = false;
  let styleUpdateCount = 0;
  let currentZoom = nationalZoom;
  let layerVisible = true;
  /** 设置里的地图模式开关：standard 关闭行政区填充，district 打开。 */
  let layerEnabled = true;

  // hover 节流状态：只在本地计算，绝不在 mousemove 时发远端请求。
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let hoverScheduled = false;
  let lastHoverAt = 0;
  let lastHoverPixel: unknown = undefined;

  const clearHoverTimer = (): void => {
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    hoverScheduled = false;
  };

  // style 回调：只做归一化 + 查表 + 记录诊断，不触发 React、不发请求。
  const recordObservation = (props: unknown, code: string | null): void => {
    if (observedFields.size < MAX_OBSERVED_FIELDS && isRecord(props)) {
      for (const key of Object.keys(props)) {
        if (observedFields.size >= MAX_OBSERVED_FIELDS) {
          break;
        }
        if (isSafeFieldName(key)) {
          observedFields.add(key);
        }
      }
    }
    if (code && codeSamples.size < MAX_CODE_SAMPLES) {
      codeSamples.add(code);
    }
  };

  const buildStyles = (): Record<string, unknown> => ({
    fill: (props: unknown): string => {
      const resolved = resolveDistrictStatus(props, lookup, codeFields);
      recordObservation(props, resolved.code);
      return STATUS_TOKENS[resolved.status].fill;
    },
    'nation-stroke': '#8A978C',
    'coastline-stroke': '#8A978C',
    'province-stroke': '#9AA69B',
    'city-stroke': '#B4BDB2',
  });

  const applyStyles = (): void => {
    if (!layer) {
      return;
    }
    layer.setStyles(buildStyles());
    styleUpdateCount += 1;
  };

  const updateLayerVisibility = (zoom: number): void => {
    currentZoom = zoom;
    if (!layer) {
      return;
    }
    // 模式开关与 zoom 规则同时满足才显示；任一关闭即隐藏。
    const shouldShow = layerEnabled && zoom < fillHideZoom;
    if (shouldShow === layerVisible) {
      return;
    }
    try {
      if (shouldShow) {
        layer.show();
      } else {
        layer.hide();
      }
      layerVisible = shouldShow;
    } catch {
      // 某些实现可能不支持 show/hide；保留当前可见性，诊断区暴露真实状态。
    }
  };

  const runInit = async (): Promise<void> => {
    // 代理地址非法会在设置阶段抛出稳定错误，绝不把原值带进渲染流程。
    applySecurityConfig(options.serviceHost, options.origin);
    const sdk = await options.loader.load();
    // late loader completion：卸载后才加载完成，不再创建地图，避免孤儿。
    if (destroyed) {
      return;
    }

    // 任一步（Country / 控件构造 / add / addControl / on）失败都必须回滚已创建的资源，
    // 绝不把半成品登记为活跃实例，也不泄漏已创建的 Map。
    let createdMap: AmapMap | null = null;
    let createdLayer: AmapDistrictLayer | null = null;
    const createdControls: AmapControl[] = [];
    const createdListeners: MapListener[] = [];
    try {
      const mapInstance = new sdk.Map(options.container, {
        zoom: nationalZoom,
        center: NATIONAL_CENTER,
        viewMode: '2D',
        resizeEnable: true,
      });
      createdMap = mapInstance;
      const layerInstance = new sdk.DistrictLayer.Country({
        zIndex: 10,
        SOC: 'CHN',
        depth: 2,
        styles: buildStyles(),
      });
      createdLayer = layerInstance;
      // 每个控件构造成功后立即纳入回滚列表，避免后续构造失败漏掉前一个控件。
      const scale = new sdk.Scale();
      createdControls.push(scale);
      const toolBar = new sdk.ToolBar({ position: { top: '72px', right: '16px' } });
      createdControls.push(toolBar);
      mapInstance.add(layerInstance);
      mapInstance.addControl(scale);
      mapInstance.addControl(toolBar);

      const pickCapable = typeof layerInstance.getDistrictByContainerPos === 'function';

      const zoomListener: AmapEventHandler = () => {
        updateLayerVisibility(mapInstance.getZoom());
      };
      mapInstance.on('zoomend', zoomListener);
      createdListeners.push({ event: 'zoomend', handler: zoomListener });

      const clickListener: AmapEventHandler = (event) => {
        const pick = pickCapable
          ? normalizePick(safePick(layerInstance, readEventPixel(event)))
          : null;
        options.onPick?.(pick);
      };
      mapInstance.on('click', clickListener);
      createdListeners.push({ event: 'click', handler: clickListener });

      const hoverListener: AmapEventHandler = (event) => {
        lastHoverPixel = readEventPixel(event);
        const elapsed = Date.now() - lastHoverAt;
        if (elapsed >= HOVER_THROTTLE_MS) {
          clearHoverTimer();
          lastHoverAt = Date.now();
          options.onHover?.(
            pickCapable ? normalizePick(safePick(layerInstance, lastHoverPixel)) : null,
          );
          return;
        }
        if (!hoverScheduled) {
          hoverScheduled = true;
          hoverTimer = setTimeout(() => {
            hoverTimer = null;
            hoverScheduled = false;
            lastHoverAt = Date.now();
            options.onHover?.(
              pickCapable ? normalizePick(safePick(layerInstance, lastHoverPixel)) : null,
            );
          }, HOVER_THROTTLE_MS - elapsed);
        }
      };
      mapInstance.on('mousemove', hoverListener);
      createdListeners.push({ event: 'mousemove', handler: hoverListener });
    } catch (error) {
      if (createdMap) {
        clearHoverTimer();
        safeDestroyMap(createdMap, createdLayer, createdControls, createdListeners);
      }
      throw error;
    }

    // 竞态兜底：创建过程中被卸载，则立即清理，不登记为活跃实例。
    if (destroyed) {
      if (createdMap) {
        clearHoverTimer();
        safeDestroyMap(createdMap, createdLayer, createdControls, createdListeners);
      }
      return;
    }
    if (!createdMap) {
      return;
    }

    map = createdMap;
    layer = createdLayer;
    controls = createdControls;
    listeners = createdListeners;
    sdkRef = sdk;
    pickAvailable = typeof createdLayer?.getDistrictByContainerPos === 'function';
    currentZoom = createdMap.getZoom();
    layerVisible = true;
    // 初始化即应用模式开关（standard 时立即隐藏填充），避免重挂后短暂显示。
    updateLayerVisibility(currentZoom);
    activeInstanceCount += 1;
  };

  const init = (): Promise<void> => {
    // 合并重复 init：同一 adapter 只创建一次 Map；失败时清空缓存，允许重试。
    if (!initPromise) {
      initPromise = runInit().catch((error: unknown) => {
        initPromise = null;
        throw error;
      });
    }
    return initPromise;
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    clearHoverTimer();
    if (locator) {
      locator.cancel();
      locator = null;
    }
    if (map) {
      safeDestroyMap(map, layer, controls, listeners);
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    map = null;
    layer = null;
    controls = [];
    listeners = [];
    sdkRef = null;
    pickAvailable = false;
  };

  const setDistrictStatus = (code: string, status: MapStatus): void => {
    const normalized = normalizeDistrictCode(code);
    if (!normalized) {
      return;
    }
    lookup.set(normalized, status);
    // 状态变化只更新样式，不重建地图。
    applyStyles();
  };

  const setNationalView = (): void => {
    if (!map) {
      return;
    }
    map.setZoomAndCenter(nationalZoom, NATIONAL_CENTER);
    updateLayerVisibility(nationalZoom);
  };

  const setStreetView = (): void => {
    if (!map) {
      return;
    }
    map.setZoomAndCenter(streetZoom, POC_STREET_CENTER);
    updateLayerVisibility(streetZoom);
  };

  const setDistrictLayerEnabled = (enabled: boolean): void => {
    if (layerEnabled === enabled) {
      return;
    }
    layerEnabled = enabled;
    // 只调整显示/隐藏，不重建地图；zoom 规则继续生效。
    updateLayerVisibility(currentZoom);
  };

  const resize = (): void => {
    // AMap 2.0 的 Map 提供 resize()；不同构建可能存在差异，运行时能力检查后调用。
    const candidate = map as unknown as { resize?: () => void } | null;
    try {
      candidate?.resize?.();
    } catch {
      // 尺寸重算失败不应影响产品交互，静默忽略。
    }
  };

  const isPickAvailable = (): boolean => pickAvailable;

  const locateCity = (input: CityLocateInput): Promise<CityLocation> => {
    if (destroyed || !map || !sdkRef) {
      return Promise.reject(new DistrictLocateError('UNAVAILABLE'));
    }
    if (!locator) {
      try {
        const search = new sdkRef.DistrictSearch({ subdistrict: 0, extensions: 'base' });
        locator = createCityLocator({ search });
      } catch {
        return Promise.reject(new DistrictLocateError('UNAVAILABLE'));
      }
    }
    const activeLocator = locator;
    return activeLocator.locate(input).then((location) => {
      if (!destroyed && map) {
        map.setZoomAndCenter(cityZoom, location.center);
        updateLayerVisibility(cityZoom);
      }
      return location;
    });
  };

  const cancelLocate = (): void => {
    if (locator) {
      locator.cancel();
      locator = null;
    }
  };

  const getDiagnostics = (): MapDiagnostics => ({
    instanceId,
    activeInstances: activeInstanceCount,
    mapCreated: map !== null,
    styleUpdateCount,
    zoom: currentZoom,
    districtLayerVisible: layerVisible,
    pickAvailable,
    observedPropFields: [...observedFields],
    codeSamples: [...codeSamples],
    unverified: [
      '市编码字段名以真机诊断结果为准，未验证前按未到访处理',
      '高 zoom 隐藏行政区填充采用 show/hide，实际可用性待真机核验',
    ],
  });

  return {
    init,
    destroy,
    setDistrictStatus,
    setNationalView,
    setStreetView,
    setDistrictLayerEnabled,
    resize,
    isPickAvailable,
    locateCity,
    cancelLocate,
    getDiagnostics,
  };
}
