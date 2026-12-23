import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCityLocator,
  DISTRICT_SEARCH_TIMEOUT_MS,
  parseDistrictLocation,
  type DistrictSearchLike,
} from '../src/features/map/districtLocator';

afterEach(() => {
  vi.useRealTimers();
});

type SearchCallback = (status: string, result: unknown) => void;

function createSearch(
  handler: (keyword: string, callback: SearchCallback) => void,
): { search: DistrictSearchLike; calls: string[] } {
  const calls: string[] = [];
  const search: DistrictSearchLike = {
    search(keyword, callback) {
      calls.push(keyword);
      handler(keyword, callback);
    },
  };
  return { search, calls };
}

function success(keyword: string, callback: SearchCallback): void {
  callback('complete', {
    districtList: [{ name: `城市${keyword}`, adcode: keyword, center: [120, 30] }],
  });
}

describe('parseDistrictLocation 校验', () => {
  it('只接受与请求编码一致的条目', () => {
    const result = {
      districtList: [
        { name: '别的', adcode: '999999', center: [1, 1] },
        { name: '杭州市', adcode: '330100', center: [120.15, 30.28] },
      ],
    };
    expect(parseDistrictLocation(result, '330100')).toEqual({
      name: '杭州市',
      code: '330100',
      center: [120.15, 30.28],
    });
    expect(parseDistrictLocation(result, '320100')).toBeNull();
  });

  it('坏形态、空列表与缺少中心点都返回 null', () => {
    expect(parseDistrictLocation(null, '330100')).toBeNull();
    expect(parseDistrictLocation({}, '330100')).toBeNull();
    expect(parseDistrictLocation({ districtList: [] }, '330100')).toBeNull();
    expect(
      parseDistrictLocation({ districtList: [{ name: '杭州市', adcode: '330100' }] }, '330100'),
    ).toBeNull();
    expect(parseDistrictLocation({ districtList: [{ name: '杭州市', adcode: '330100', center: [999, 999] }] }, '330100')).toBeNull();
  });

  it('center 支持公开 getLng/getLat', () => {
    const result = {
      districtList: [
        {
          name: '杭州市',
          adcode: '330100',
          center: { getLng: () => 120.15, getLat: () => 30.28 },
        },
      ],
    };
    expect(parseDistrictLocation(result, '330100')).toEqual({
      name: '杭州市',
      code: '330100',
      center: [120.15, 30.28],
    });
  });
});

describe('createCityLocator', () => {
  it('按请求编码查询并校验返回 adcode', async () => {
    const { search, calls } = createSearch(success);
    const locator = createCityLocator({ search });
    const location = await locator.locate({ code: '330100', name: '杭州' });
    expect(calls).toEqual(['330100']);
    expect(location.code).toBe('330100');
  });

  it('返回 adcode 与请求不一致时判定 NO_RESULT', async () => {
    const { search } = createSearch((_keyword, callback) => {
      callback('complete', {
        districtList: [{ name: '别的城市', adcode: '999999', center: [1, 1] }],
      });
    });
    const locator = createCityLocator({ search });
    await expect(locator.locate({ code: '330100', name: '杭州' })).rejects.toMatchObject({
      code: 'NO_RESULT',
    });
  });

  it('非 complete 状态与搜索抛异常都转为 FAILED', async () => {
    const { search } = createSearch((_keyword, callback) => callback('error', {}));
    const locator = createCityLocator({ search });
    await expect(locator.locate({ code: '330100', name: '杭州' })).rejects.toMatchObject({
      code: 'FAILED',
    });

    const throwing: DistrictSearchLike = {
      search() {
        throw new Error('synthetic search failure');
      },
    };
    const locator2 = createCityLocator({ search: throwing });
    await expect(locator2.locate({ code: '330100', name: '杭州' })).rejects.toMatchObject({
      code: 'FAILED',
    });
  });

  it('非法编码直接 INVALID_RESULT，不发起查询', async () => {
    const { search, calls } = createSearch(success);
    const locator = createCityLocator({ search });
    await expect(locator.locate({ code: 'bad', name: '杭州' })).rejects.toMatchObject({
      code: 'INVALID_RESULT',
    });
    expect(calls).toHaveLength(0);
  });

  it('超时转为 TIMEOUT 并清理计时器', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { search } = createSearch(() => undefined);
    const locator = createCityLocator({ search });
    const pending = locator.locate({ code: '330100', name: '杭州' });
    vi.advanceTimersByTime(DISTRICT_SEARCH_TIMEOUT_MS);
    await expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(clearSpy).toHaveBeenCalled();
  });

  it('并发同一编码合并为同一请求', async () => {
    const callbacks: SearchCallback[] = [];
    const { search, calls } = createSearch((_keyword, callback) => {
      callbacks.push(callback);
    });
    const locator = createCityLocator({ search });
    const first = locator.locate({ code: '330100', name: '杭州' });
    const second = locator.locate({ code: '330100', name: '杭州' });
    expect(first).toBe(second);
    expect(calls).toHaveLength(1);
    callbacks[0]('complete', {
      districtList: [{ name: '杭州市', adcode: '330100', center: [120, 30] }],
    });
    await expect(first).resolves.toMatchObject({ code: '330100' });
  });

  it('切换选择后旧结果判定 STALE，不覆盖新选择', async () => {
    const callbacks = new Map<string, SearchCallback>();
    const { search } = createSearch((keyword, callback) => {
      callbacks.set(keyword, callback);
    });
    const locator = createCityLocator({ search });
    const first = locator.locate({ code: '330100', name: '杭州' });
    const second = locator.locate({ code: '320100', name: '南京' });

    callbacks.get('330100')?.('complete', {
      districtList: [{ name: '杭州市', adcode: '330100', center: [120, 30] }],
    });
    await expect(first).rejects.toMatchObject({ code: 'STALE' });

    callbacks.get('320100')?.('complete', {
      districtList: [{ name: '南京市', adcode: '320100', center: [118, 32] }],
    });
    await expect(second).resolves.toMatchObject({ code: '320100' });
  });

  it('A→B→A：最后A发起独立有效请求，迟到旧回调不覆盖新请求', async () => {
    const callbacks = new Map<string, SearchCallback[]>();
    const { search, calls } = createSearch((keyword, callback) => {
      const list = callbacks.get(keyword) ?? [];
      list.push(callback);
      callbacks.set(keyword, list);
    });
    const locator = createCityLocator({ search });
    const a = locator.locate({ code: '330100', name: '杭州' });
    const b = locator.locate({ code: '320100', name: '南京' });
    const aAgain = locator.locate({ code: '330100', name: '杭州' });

    // 三次都发起独立请求（不把旧A合并给新A）。
    expect(calls).toEqual(['330100', '320100', '330100']);
    expect(aAgain).not.toBe(a);

    // 切换即立即把旧A、旧B判定 STALE。
    await expect(a).rejects.toMatchObject({ code: 'STALE' });
    await expect(b).rejects.toMatchObject({ code: 'STALE' });

    // 迟到的旧A回调（索引0）不删除也不覆盖新A记录。
    callbacks.get('330100')?.[0]('complete', {
      districtList: [{ name: '杭州市', adcode: '330100', center: [120, 30] }],
    });
    callbacks.get('330100')?.[1]('complete', {
      districtList: [{ name: '杭州市', adcode: '330100', center: [121, 31] }],
    });
    await expect(aAgain).resolves.toEqual({ name: '杭州市', code: '330100', center: [121, 31] });
  });

  it('切换选择立即结算旧请求并清理其计时器', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { search } = createSearch(() => undefined);
    const locator = createCityLocator({ search });
    const a = locator.locate({ code: '330100', name: '杭州' });
    locator.locate({ code: '320100', name: '南京' });

    // 无需等待旧回调或超时，切换即立即结算旧A。
    await expect(a).rejects.toMatchObject({ code: 'STALE' });
    expect(clearSpy).toHaveBeenCalled();
  });

  it('cancel 立即结算并清理计时器，之后 locate 返回 STALE', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { search } = createSearch(() => undefined);
    const locator = createCityLocator({ search });
    const pending = locator.locate({ code: '330100', name: '杭州' });
    locator.cancel();
    await expect(pending).rejects.toMatchObject({ code: 'STALE' });
    expect(clearSpy).toHaveBeenCalled();

    await expect(locator.locate({ code: '320100', name: '南京' })).rejects.toMatchObject({
      code: 'STALE',
    });
  });
});
