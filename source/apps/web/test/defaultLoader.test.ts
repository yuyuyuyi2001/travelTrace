import { beforeEach, describe, expect, it, vi } from 'vitest';

// 合成官方 loader：记住首次失败，只有公开 reset() 后才能成功；不访问网络。
const { mockLoader } = vi.hoisted(() => ({
  mockLoader: {
    load: vi.fn(),
    reset: vi.fn(),
  },
}));

vi.mock('@amap/amap-jsapi-loader', () => ({ default: mockLoader }));

import {
  officialAmapLoadFn,
  officialAmapResetFn,
} from '../src/features/map/defaultLoader';
import type { AmapLoadOptions } from '../src/features/map/types';

/** 合成 SDK 形状：满足 parseAmapSdk 的构造器校验，不访问网络。 */
function validSdk(): unknown {
  return {
    Map: () => undefined,
    Scale: () => undefined,
    ToolBar: () => undefined,
    DistrictSearch: () => undefined,
    DistrictLayer: Object.assign(() => undefined, { Country: () => undefined }),
  };
}

const OPTIONS: AmapLoadOptions = {
  key: 'synthetic-key',
  version: '2.0',
  plugins: ['AMap.DistrictLayer', 'AMap.DistrictSearch', 'AMap.Scale', 'AMap.ToolBar'],
};

describe('officialAmap loader 桥接', () => {
  beforeEach(() => {
    mockLoader.load.mockReset();
    mockLoader.reset.mockReset();
  });

  it('首次失败后公开 reset 被实际调用，复位后才能再次成功', async () => {
    const okSdk = validSdk();
    let failed = false;
    let attempted = false;
    mockLoader.load.mockImplementation(() => {
      if (failed) {
        return Promise.reject(new Error('official loader in failed state'));
      }
      if (!attempted) {
        attempted = true;
        failed = true;
        return Promise.reject(new Error('first attempt blocked'));
      }
      return Promise.resolve(okSdk);
    });
    mockLoader.reset.mockImplementation(() => {
      failed = false;
    });

    await expect(officialAmapLoadFn(OPTIONS)).rejects.toThrow();

    officialAmapResetFn();
    expect(mockLoader.reset).toHaveBeenCalledTimes(1);

    await expect(officialAmapLoadFn(OPTIONS)).resolves.toBe(okSdk);
    expect(mockLoader.load).toHaveBeenCalledTimes(2);
  });

  it('原样传递 key/version/plugins，成功不触发 reset', async () => {
    const okSdk = validSdk();
    mockLoader.load.mockResolvedValue(okSdk);

    await expect(officialAmapLoadFn(OPTIONS)).resolves.toBe(okSdk);
    expect(mockLoader.load).toHaveBeenCalledWith({
      key: 'synthetic-key',
      version: '2.0',
      plugins: ['AMap.DistrictLayer', 'AMap.DistrictSearch', 'AMap.Scale', 'AMap.ToolBar'],
    });
    expect(mockLoader.reset).not.toHaveBeenCalled();
  });
});
