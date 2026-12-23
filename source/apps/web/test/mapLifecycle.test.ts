import { describe, expect, it, vi } from 'vitest';
import {
  CITY_ZOOM,
  createAmapMapAdapter,
  getActiveInstanceCount,
  NATIONAL_ZOOM,
  STREET_ZOOM,
} from '../src/features/map/amapAdapter';
import type { AmapSdkLoader } from '../src/features/map/sdkLoader';
import type {
  AmapControl,
  AmapDistrictLayer,
  AmapEventHandler,
  AmapMap,
  AmapSdk,
} from '../src/features/map/types';
import { parseAmapSdk } from '../src/features/map/types';

interface MockConfig {
  failCountry?: boolean;
  failControl?: boolean;
  failToolBar?: boolean;
  pickCapable?: boolean;
  pickThrows?: boolean;
  pickResult?: unknown;
  searchBehavior?: (keyword: string, callback: (status: string, result: unknown) => void) => void;
  searchThrows?: boolean;
}

interface MockState {
  mapsCreated: number;
  mapsDestroyed: number;
  layersCreated: number;
  layersDestroyed: number;
  controlsDestroyed: number;
  setStylesCalls: number;
  showCalls: number;
  hideCalls: number;
  added: number;
  removed: number;
  controlsAdded: number;
  onCalls: string[];
  offCalls: string[];
  searchCalls: string[];
  zoomCalls: Array<{ zoom: number; center: [number, number] }>;
  handlers: Map<string, AmapEventHandler[]>;
  lastContainer: HTMLElement | null;
  lastOptions: Record<string, unknown> | null;
}

/** 合成 HTMLElement 替身：不依赖 JSDOM，只用于传给被注入的 mock Map。 */
function createContainer(): HTMLElement {
  return { tagName: 'DIV' } as unknown as HTMLElement;
}

function createMockSdk(config: MockConfig = {}): { sdk: AmapSdk; state: MockState } {
  const state: MockState = {
    mapsCreated: 0,
    mapsDestroyed: 0,
    layersCreated: 0,
    layersDestroyed: 0,
    controlsDestroyed: 0,
    setStylesCalls: 0,
    showCalls: 0,
    hideCalls: 0,
    added: 0,
    removed: 0,
    controlsAdded: 0,
    onCalls: [],
    offCalls: [],
    searchCalls: [],
    zoomCalls: [],
    handlers: new Map(),
    lastContainer: null,
    lastOptions: null,
  };

  class MockMap implements AmapMap {
    zoom = NATIONAL_ZOOM;

    constructor(container: HTMLElement, options: Record<string, unknown>) {
      state.lastContainer = container;
      state.lastOptions = options;
      state.mapsCreated += 1;
    }

    on(event: string, handler: AmapEventHandler): void {
      state.handlers.set(event, [...(state.handlers.get(event) ?? []), handler]);
      state.onCalls.push(event);
    }

    off(event: string, handler: AmapEventHandler): void {
      state.handlers.set(
        event,
        (state.handlers.get(event) ?? []).filter((item) => item !== handler),
      );
      state.offCalls.push(event);
    }

    add(): void {
      state.added += 1;
    }

    remove(): void {
      state.removed += 1;
    }

    addControl(): void {
      state.controlsAdded += 1;
    }

    getZoom(): number {
      return this.zoom;
    }

    setZoomAndCenter(zoom: number, center: [number, number]): void {
      this.zoom = zoom;
      state.zoomCalls.push({ zoom, center });
    }

    destroy(): void {
      state.mapsDestroyed += 1;
    }
  }

  class MockLayer implements AmapDistrictLayer {
    setStyles(): void {
      state.setStylesCalls += 1;
    }

    show(): void {
      state.showCalls += 1;
    }

    hide(): void {
      state.hideCalls += 1;
    }

    destroy(): void {
      state.layersDestroyed += 1;
    }
  }

  class MockCountry extends MockLayer {
    getDistrictByContainerPos?: (pixel: unknown) => unknown;

    constructor() {
      super();
      state.layersCreated += 1;
      if (config.failCountry) {
        throw new Error('synthetic Country construction failure');
      }
      if (config.pickCapable !== false) {
        this.getDistrictByContainerPos = () => {
          if (config.pickThrows) {
            throw new Error('synthetic pick failure');
          }
          return config.pickResult ?? null;
        };
      }
    }
  }

  class MockScale implements AmapControl {
    constructor() {
      if (config.failControl) {
        throw new Error('synthetic control construction failure');
      }
    }

    destroy(): void {
      state.controlsDestroyed += 1;
    }
  }

  class MockToolBar implements AmapControl {
    constructor() {
      if (config.failToolBar) {
        throw new Error('synthetic toolbar construction failure');
      }
    }

    destroy(): void {
      state.controlsDestroyed += 1;
    }
  }

  class MockDistrictSearch {
    search(
      keyword: string,
      callback: (status: string, result: unknown) => void,
    ): void {
      state.searchCalls.push(keyword);
      if (config.searchThrows) {
        throw new Error('synthetic search failure');
      }
      if (config.searchBehavior) {
        config.searchBehavior(keyword, callback);
        return;
      }
      callback('complete', {
        districtList: [{ name: '合成城市', adcode: keyword, center: [120, 30] }],
      });
    }
  }

  const DistrictLayer = Object.assign(() => undefined, { Country: MockCountry });
  const sdk = {
    Map: MockMap,
    DistrictLayer,
    Scale: MockScale,
    ToolBar: MockToolBar,
    DistrictSearch: MockDistrictSearch,
  } as unknown as AmapSdk;

  return { sdk, state };
}

function emit(state: MockState, event: string, payload?: unknown): void {
  for (const handler of [...(state.handlers.get(event) ?? [])]) {
    handler(payload);
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createFakeLoader(loadFn: () => Promise<AmapSdk>): AmapSdkLoader {
  let pending: Promise<AmapSdk> | null = null;
  return {
    load(): Promise<AmapSdk> {
      if (!pending) {
        pending = loadFn();
      }
      return pending;
    },
    reset(): void {
      pending = null;
    },
  };
}

const SERVICE_HOST = '/_AMapService';

describe('parseAmapSdk 形状校验', () => {
  it('接受官方 function namespace（DistrictLayer 为函数且带 Country 构造器）', () => {
    const { sdk } = createMockSdk();
    expect(parseAmapSdk(sdk)).toBe(sdk);
  });

  it('接受普通对象形态的 namespace', () => {
    const value = {
      Map: () => undefined,
      Scale: () => undefined,
      ToolBar: () => undefined,
      DistrictSearch: () => undefined,
      DistrictLayer: { Country: () => undefined },
    };
    expect(parseAmapSdk(value)).toBe(value);
  });

  it('拒绝缺少构造器或非对象的坏形态', () => {
    expect(parseAmapSdk(null)).toBeNull();
    expect(parseAmapSdk('amap')).toBeNull();
    expect(parseAmapSdk([])).toBeNull();
    expect(parseAmapSdk({})).toBeNull();
    expect(
      parseAmapSdk({ Map: () => undefined, Scale: () => undefined, ToolBar: () => undefined }),
    ).toBeNull();
    expect(
      parseAmapSdk({
        Map: () => undefined,
        Scale: () => undefined,
        ToolBar: () => undefined,
        DistrictLayer: {},
      }),
    ).toBeNull();
    expect(
      parseAmapSdk({
        Map: () => undefined,
        Scale: () => undefined,
        ToolBar: () => undefined,
        DistrictLayer: { Country: 'nope' },
      }),
    ).toBeNull();
    expect(
      parseAmapSdk({
        Map: 'not-a-constructor',
        Scale: () => undefined,
        ToolBar: () => undefined,
        DistrictLayer: { Country: () => undefined },
      }),
    ).toBeNull();
  });
});

describe('适配器生命周期', () => {
  it('重复 init 共享同一 Promise，Map 只创建一次', async () => {
    const { sdk, state } = createMockSdk();
    const gate = deferred<AmapSdk>();
    const container = createContainer();
    const adapter = createAmapMapAdapter({
      container,
      loader: createFakeLoader(() => gate.promise),
      serviceHost: SERVICE_HOST,
    });

    const first = adapter.init();
    const second = adapter.init();
    expect(first).toBe(second);

    gate.resolve(sdk);
    await first;

    expect(state.mapsCreated).toBe(1);
    expect(state.lastContainer).toBe(container);
    expect(state.lastOptions?.zoom).toBe(NATIONAL_ZOOM);
    expect(state.onCalls).toContain('zoomend');
    expect(state.onCalls).toContain('click');
    expect(state.onCalls).toContain('mousemove');
    expect(adapter.getDiagnostics().mapCreated).toBe(true);
    adapter.destroy();
  });

  it('setDistrictStatus 只更新样式，不重建地图', async () => {
    const { sdk, state } = createMockSdk();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();
    const activeAfterInit = getActiveInstanceCount();

    adapter.setDistrictStatus('330100', 'visited');
    adapter.setDistrictStatus('320100', 'passed');
    adapter.setDistrictStatus('bad-code', 'visited');

    expect(state.setStylesCalls).toBe(2);
    expect(state.mapsCreated).toBe(1);
    expect(getActiveInstanceCount()).toBe(activeAfterInit);
    adapter.destroy();
  });

  it('街道视角隐藏行政区填充，全国视角恢复显示', async () => {
    const { sdk, state } = createMockSdk();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();

    adapter.setStreetView();
    expect(state.hideCalls).toBe(1);
    expect(state.showCalls).toBe(0);
    expect(adapter.getDiagnostics().zoom).toBe(STREET_ZOOM);
    expect(adapter.getDiagnostics().districtLayerVisible).toBe(false);

    adapter.setNationalView();
    expect(state.showCalls).toBe(1);
    expect(adapter.getDiagnostics().zoom).toBe(NATIONAL_ZOOM);
    expect(adapter.getDiagnostics().districtLayerVisible).toBe(true);
    adapter.destroy();
  });

  it('destroy 幂等、解绑全部事件并将活跃计数归零', async () => {
    const { sdk, state } = createMockSdk();
    const baseline = getActiveInstanceCount();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();
    expect(getActiveInstanceCount()).toBe(baseline + 1);

    adapter.destroy();
    expect(state.mapsDestroyed).toBe(1);
    expect(state.offCalls).toContain('zoomend');
    expect(state.offCalls).toContain('click');
    expect(state.offCalls).toContain('mousemove');
    expect(state.layersDestroyed).toBe(1);
    expect(state.controlsDestroyed).toBe(2);
    expect(getActiveInstanceCount()).toBe(baseline);
    expect(adapter.getDiagnostics().mapCreated).toBe(false);

    adapter.destroy();
    expect(state.mapsDestroyed).toBe(1);
    expect(getActiveInstanceCount()).toBe(baseline);
  });

  it('loader 在 destroy 之后才完成时不创建地图', async () => {
    const { sdk, state } = createMockSdk();
    const baseline = getActiveInstanceCount();
    const gate = deferred<AmapSdk>();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => gate.promise),
      serviceHost: SERVICE_HOST,
    });

    const pending = adapter.init();
    adapter.destroy();
    gate.resolve(sdk);
    await pending;

    expect(state.mapsCreated).toBe(0);
    expect(getActiveInstanceCount()).toBe(baseline);
  });

  it('Country 构造失败时回滚 Map 且不登记活跃实例', async () => {
    const { sdk, state } = createMockSdk({ failCountry: true });
    const baseline = getActiveInstanceCount();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });

    await expect(adapter.init()).rejects.toThrow('synthetic Country construction failure');

    expect(state.mapsCreated).toBe(1);
    expect(state.mapsDestroyed).toBe(1);
    expect(getActiveInstanceCount()).toBe(baseline);
  });

  it('Scale 构造失败时回滚 Map 与图层且不登记活跃实例', async () => {
    const { sdk, state } = createMockSdk({ failControl: true });
    const baseline = getActiveInstanceCount();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });

    await expect(adapter.init()).rejects.toThrow('synthetic control construction failure');

    expect(state.mapsCreated).toBe(1);
    expect(state.mapsDestroyed).toBe(1);
    expect(state.layersDestroyed).toBe(1);
    expect(getActiveInstanceCount()).toBe(baseline);
  });

  it('ToolBar 构造失败时回滚已构造的 Scale、Map 与图层', async () => {
    const { sdk, state } = createMockSdk({ failToolBar: true });
    const baseline = getActiveInstanceCount();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });

    await expect(adapter.init()).rejects.toThrow('synthetic toolbar construction failure');

    expect(state.mapsCreated).toBe(1);
    expect(state.mapsDestroyed).toBe(1);
    expect(state.layersDestroyed).toBe(1);
    // Scale 已成功构造，必须一并回滚销毁。
    expect(state.controlsDestroyed).toBe(1);
    expect(getActiveInstanceCount()).toBe(baseline);
  });
});

describe('区域拾取能力与点击', () => {
  it('公开拾取存在时点击命中输出归一化名称/编码/层级', async () => {
    const pickResult = {
      NAME_CHN: '杭州市',
      adcode: '330100',
      adcode_cit: '330100',
      level: 'city',
      SOC: 'CHN',
    };
    const { sdk, state } = createMockSdk({ pickResult });
    const onPick = vi.fn();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
      onPick,
    });
    await adapter.init();

    expect(adapter.isPickAvailable()).toBe(true);
    expect(adapter.getDiagnostics().pickAvailable).toBe(true);

    emit(state, 'click', { pixel: { x: 10, y: 20 } });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith({
      name: '杭州市',
      code: '330100',
      level: 'city',
      rawLevel: 'city',
      parentCityCode: '330100',
    });
    adapter.destroy();
  });

  it('空命中或坏形态输出 null，不伪造命中', async () => {
    const { sdk, state } = createMockSdk({ pickResult: null });
    const onPick = vi.fn();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
      onPick,
    });
    await adapter.init();

    emit(state, 'click', { pixel: { x: 1, y: 1 } });
    emit(state, 'click', {});
    expect(onPick).toHaveBeenCalledTimes(2);
    expect(onPick).toHaveBeenNthCalledWith(1, null);
    expect(onPick).toHaveBeenNthCalledWith(2, null);
    adapter.destroy();
  });

  it('拾取方法缺失时能力为 false 且点击输出 null', async () => {
    const { sdk, state } = createMockSdk({ pickCapable: false });
    const onPick = vi.fn();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
      onPick,
    });
    await adapter.init();

    expect(adapter.isPickAvailable()).toBe(false);
    emit(state, 'click', { pixel: { x: 1, y: 1 } });
    expect(onPick).toHaveBeenCalledWith(null);
    adapter.destroy();
  });

  it('拾取方法抛异常时输出 null 而非崩溃', async () => {
    const { sdk, state } = createMockSdk({ pickThrows: true });
    const onPick = vi.fn();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
      onPick,
    });
    await adapter.init();

    emit(state, 'click', { pixel: { x: 1, y: 1 } });
    expect(onPick).toHaveBeenCalledWith(null);
    adapter.destroy();
  });
});

describe('hover 节流与销毁', () => {
  it('高频 mousemove 被节流到约 100ms，且 destroy 清理计时器', async () => {
    vi.useFakeTimers();
    try {
      const pickResult = { NAME_CHN: '南京市', adcode: '320100', level: 'city' };
      const { sdk, state } = createMockSdk({ pickResult });
      const onHover = vi.fn();
      const adapter = createAmapMapAdapter({
        container: createContainer(),
        loader: createFakeLoader(() => Promise.resolve(sdk)),
        serviceHost: SERVICE_HOST,
        onHover,
      });
      await adapter.init();

      emit(state, 'mousemove', { pixel: { x: 1, y: 1 } });
      expect(onHover).toHaveBeenCalledTimes(1);

      emit(state, 'mousemove', { pixel: { x: 2, y: 2 } });
      // 仍在节流窗口内：不立即触发。
      expect(onHover).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      expect(onHover).toHaveBeenCalledTimes(2);
      expect(onHover).toHaveBeenLastCalledWith({
        name: '南京市',
        code: '320100',
        level: 'city',
        rawLevel: 'city',
        parentCityCode: null,
      });

      // 再次进入节流窗口后卸载：清理计时器，不再触发回调。
      emit(state, 'mousemove', { pixel: { x: 3, y: 3 } });
      adapter.destroy();
      vi.advanceTimersByTime(200);
      expect(onHover).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('城市定位', () => {
  it('按请求编码查询并聚焦城市级视角', async () => {
    const { sdk, state } = createMockSdk();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();

    const location = await adapter.locateCity({ code: '330100', name: '杭州' });
    expect(state.searchCalls).toEqual(['330100']);
    expect(location).toEqual({ name: '合成城市', code: '330100', center: [120, 30] });
    expect(state.zoomCalls.at(-1)).toEqual({ zoom: CITY_ZOOM, center: [120, 30] });
    // 回归：默认成功定位后进入城市周边行政区视角，区域图层保持显示，
    // 保证搜索后点击仍可命中城市行政区，不会因高于隐藏阈值而失去识别能力。
    expect(adapter.getDiagnostics().zoom).toBe(CITY_ZOOM);
    expect(adapter.getDiagnostics().districtLayerVisible).toBe(true);
    adapter.destroy();
  });

  it('adcode 与请求不一致时定位失败且不聚焦', async () => {
    const { sdk, state } = createMockSdk({
      searchBehavior: (_keyword, callback) => {
        callback('complete', {
          districtList: [{ name: '别的城市', adcode: '999999', center: [1, 1] }],
        });
      },
    });
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();

    await expect(adapter.locateCity({ code: '330100', name: '杭州' })).rejects.toMatchObject({
      code: 'NO_RESULT',
    });
    expect(state.zoomCalls).toHaveLength(0);
    adapter.destroy();
  });

  it('地图未就绪时定位返回 UNAVAILABLE', async () => {
    const { sdk } = createMockSdk();
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await expect(adapter.locateCity({ code: '330100', name: '杭州' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  it('destroy 取消在途定位', async () => {
    const lateCallbacks: Array<(status: string, result: unknown) => void> = [];
    const { sdk } = createMockSdk({
      searchBehavior: (_keyword, callback) => {
        lateCallbacks.push(callback);
      },
    });
    const adapter = createAmapMapAdapter({
      container: createContainer(),
      loader: createFakeLoader(() => Promise.resolve(sdk)),
      serviceHost: SERVICE_HOST,
    });
    await adapter.init();

    const pending = adapter.locateCity({ code: '330100', name: '杭州' });
    adapter.destroy();

    await expect(pending).rejects.toMatchObject({ code: 'STALE' });
    // 显式断言：闭包已捕获迟到的 provider 回调，之后才真实触发它。
    expect(lateCallbacks).toHaveLength(1);
    const lateCallback = lateCallbacks[0];
    expect(typeof lateCallback).toBe('function');
    // 迟到的 provider 回调不得覆盖已取消的结果。
    lateCallback('complete', {
      districtList: [{ name: '杭州市', adcode: '330100', center: [120, 30] }],
    });
    await expect(pending).rejects.toMatchObject({ code: 'STALE' });
  });
});
