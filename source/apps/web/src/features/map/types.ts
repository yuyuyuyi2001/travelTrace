/**
 * 高德 JS API 2.0 适配层的最小自有接口。
 *
 * 只声明本模块实际调用到的能力，全部以 unknown 作为入口，
 * 由 parseAmapSdk 在运行时校验形状；不依赖 SDK 私有属性，也不引入 any 洪泛。
 */

export type AmapEventHandler = (...args: unknown[]) => void;

/** 只覆盖我们实际使用的地图能力。 */
export interface AmapMap {
  on(event: string, handler: AmapEventHandler): void;
  off(event: string, handler: AmapEventHandler): void;
  add(overlay: unknown): void;
  remove(overlay: unknown): void;
  addControl(control: unknown): void;
  getZoom(): number;
  setZoomAndCenter(zoom: number, center: [number, number]): void;
  destroy(): void;
}

/** 行政区图层（Country）最小接口。 */
export interface AmapDistrictLayer {
  setStyles(styles: Record<string, unknown>): void;
  show(): void;
  hide(): void;
  destroy?(): void;
  /**
   * 区域拾取方法。官方 2.0 参考手册未列出，但当前真实 SDK 的
   * Country/World/Province 实例上存在（见 M03_API_EVIDENCE）。
   * 声明为可选：只按运行时能力检查调用，缺失时明确告知识别不可用，
   * 绝不改调私有字段或伪造命中。参数为官方事件 event.pixel。
   */
  getDistrictByContainerPos?(pixel: unknown): unknown;
}

export interface AmapControl {
  destroy?(): void;
}

export interface AmapDistrictLayerNamespace {
  Country: new (options: Record<string, unknown>) => AmapDistrictLayer;
}

/**
 * 行政区查询（DistrictSearch）最小接口。
 * 官方 2.0 公开 search(keyword, callback)，callback(status, result)；
 * result 形状全部按 unknown 校验，不假定字段存在。
 */
export interface AmapDistrictSearch {
  search(keyword: string, callback: (status: string, result: unknown) => void): void;
}

export interface AmapSdk {
  Map: new (container: HTMLElement, options: Record<string, unknown>) => AmapMap;
  DistrictLayer: AmapDistrictLayerNamespace;
  Scale: new (options?: Record<string, unknown>) => AmapControl;
  ToolBar: new (options?: Record<string, unknown>) => AmapControl;
  DistrictSearch: new (options: Record<string, unknown>) => AmapDistrictSearch;
}

export interface AmapLoadOptions {
  readonly key: string;
  readonly version: '2.0';
  readonly plugins: readonly string[];
}

/** 可注入的 SDK 加载函数；测试用 mock，生产用官方 loader。 */
export type AmapLoadFn = (options: AmapLoadOptions) => Promise<unknown>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 官方 2.0 把 DistrictLayer 暴露为带 Country 构造器的 function namespace
 * （sdk.DistrictLayer 本身是 function，sdk.DistrictLayer.Country 是 function）；
 * 个别构建/包装可能是普通对象。两种形态都接受，只校验 Country 是可构造函数，
 * 不依赖任何私有属性。
 */
function hasCountryConstructor(value: unknown): boolean {
  if (typeof value !== 'function' && !isRecord(value)) {
    return false;
  }
  return typeof (value as { Country?: unknown }).Country === 'function';
}

/**
 * 校验 loader 返回值形状：必须能构造 Map / DistrictLayer.Country / Scale / ToolBar / DistrictSearch。
 * 不通过则返回 null，由调用方转成稳定的中文错误，绝不把坏对象带进渲染流程。
 */
export function parseAmapSdk(value: unknown): AmapSdk | null {
  if (!isRecord(value)) {
    return null;
  }
  const { Map, DistrictLayer, Scale, ToolBar, DistrictSearch } = value;
  if (
    typeof Map !== 'function' ||
    typeof Scale !== 'function' ||
    typeof ToolBar !== 'function' ||
    typeof DistrictSearch !== 'function'
  ) {
    return null;
  }
  if (!hasCountryConstructor(DistrictLayer)) {
    return null;
  }
  return value as unknown as AmapSdk;
}
