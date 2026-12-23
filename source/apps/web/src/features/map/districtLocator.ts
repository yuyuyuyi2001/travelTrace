/**
 * 城市定位：把官方 DistrictSearch 的 callback 形态收敛为可取消的 Promise。
 *
 * 边界：
 * - 只在用户选中试验城市时调用；不做 hover 远端查询，不使用 Geocoder/POI/设备定位。
 * - 所有返回值按 unknown 校验；center 只接受公开 getLng/getLat 或合法 [lng, lat] 数组。
 * - 超时 8 秒；同一当前选择的并发请求合并为同一请求；切换选择立即把旧请求判定 STALE
 *   并清理其计时器，之后迟到的旧回调一律忽略，不删除或覆盖新选择建立的记录。
 * - 不持久存储 provider 返回，也不写日志；失败只暴露稳定中文错误。
 */

import { isRecord } from './types';
import { normalizeDistrictCode } from './districtStatus';

export const DISTRICT_SEARCH_TIMEOUT_MS = 8_000;

export type DistrictLocateErrorCode =
  | 'TIMEOUT'
  | 'NO_RESULT'
  | 'INVALID_RESULT'
  | 'FAILED'
  | 'STALE'
  | 'UNAVAILABLE';

const MESSAGES: Record<DistrictLocateErrorCode, string> = {
  TIMEOUT: '定位超时，请稍后重试。',
  NO_RESULT: '未找到该城市的定位结果。',
  INVALID_RESULT: '定位结果不可用，请稍后重试。',
  FAILED: '定位失败，请稍后重试。',
  STALE: '定位请求已取消。',
  UNAVAILABLE: '搜索定位不可用。',
};

export class DistrictLocateError extends Error {
  readonly code: DistrictLocateErrorCode;

  constructor(code: DistrictLocateErrorCode) {
    super(MESSAGES[code]);
    this.name = 'DistrictLocateError';
    this.code = code;
  }
}

/** 定位结果；只保留名称/编码/中心点。 */
export interface CityLocation {
  readonly name: string;
  readonly code: string;
  readonly center: [number, number];
}

export interface DistrictSearchLike {
  search(keyword: string, callback: (status: string, result: unknown) => void): void;
}

export interface CityLocateInput {
  readonly code: string;
  readonly name: string;
}

export interface CityLocator {
  /** 发起定位；同一编码并发合并；切换后旧结果忽略。 */
  locate(input: CityLocateInput): Promise<CityLocation>;
  /** 丢弃所有在途请求（卸载时调用），之后旧回调一律忽略。 */
  cancel(): void;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidLngLat(lng: number, lat: number): boolean {
  return lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;
}

/** center 只接受公开 getLng/getLat 或合法 [lng, lat] 数组。 */
function extractCenter(value: unknown): [number, number] | null {
  if (Array.isArray(value)) {
    if (value.length < 2) {
      return null;
    }
    const [lng, lat] = value;
    return isFiniteNumber(lng) && isFiniteNumber(lat) && isValidLngLat(lng, lat) ? [lng, lat] : null;
  }
  if (isRecord(value)) {
    const getLng = value.getLng;
    const getLat = value.getLat;
    if (typeof getLng === 'function' && typeof getLat === 'function') {
      try {
        const lng = (getLng as () => unknown).call(value);
        const lat = (getLat as () => unknown).call(value);
        return isFiniteNumber(lng) && isFiniteNumber(lat) && isValidLngLat(lng, lat)
          ? [lng, lat]
          : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 从 unknown 的 districtList 解析出与请求编码一致的唯一定位。
 * 只接受 adcode 与请求 code 完全相等的条目（不做六位截断或名称模糊匹配），
 * 坏形态、无匹配或缺少合法名称/中心点都返回 null。
 */
export function parseDistrictLocation(result: unknown, expectedCode: string): CityLocation | null {
  if (!isRecord(result)) {
    return null;
  }
  const expected = normalizeDistrictCode(expectedCode);
  if (!expected) {
    return null;
  }
  const list = result.districtList;
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }
  for (const item of list) {
    if (!isRecord(item)) {
      continue;
    }
    const code = normalizeDistrictCode(item.adcode);
    if (code !== expected) {
      continue;
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const center = extractCenter(item.center);
    return name && center ? { name, code, center } : null;
  }
  return null;
}

interface InflightRecord {
  readonly promise: Promise<CityLocation>;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  settle(result: CityLocation | DistrictLocateError): void;
}

export interface CreateCityLocatorOptions {
  readonly search: DistrictSearchLike;
  readonly timeoutMs?: number;
}

export function createCityLocator(options: CreateCityLocatorOptions): CityLocator {
  const timeoutMs = options.timeoutMs ?? DISTRICT_SEARCH_TIMEOUT_MS;
  const inflight = new Map<string, InflightRecord>();
  let generation = 0;
  let disposed = false;

  const locate = (input: CityLocateInput): Promise<CityLocation> => {
    if (disposed) {
      return Promise.reject(new DistrictLocateError('STALE'));
    }
    const code = normalizeDistrictCode(input.code);
    if (!code) {
      return Promise.reject(new DistrictLocateError('INVALID_RESULT'));
    }
    const existing = inflight.get(code);
    if (existing && !existing.settled) {
      // 并发同一当前选择：合并为同一请求。
      return existing.promise;
    }

    // 切换到新的选择：立即把之前所有在途请求判定 STALE 并清理其计时器，
    // 使迟到的旧回调无法删除或覆盖随后建立的新记录（含同编码的新请求）。
    for (const record of [...inflight.values()]) {
      record.settle(new DistrictLocateError('STALE'));
    }
    inflight.clear();

    // 新的选择递增 generation；更早的在途请求回调会被判定为 STALE 并忽略。
    generation += 1;
    const myGeneration = generation;

    let resolveFn!: (value: CityLocation) => void;
    let rejectFn!: (reason: unknown) => void;
    const promise = new Promise<CityLocation>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const record: InflightRecord = {
      promise,
      settled: false,
      timer: undefined,
      settle(result) {
        if (record.settled) {
          return;
        }
        record.settled = true;
        // 立即清除计时器，避免 cancel/成功/失败后仍残留挂起的定时器。
        if (record.timer !== undefined) {
          clearTimeout(record.timer);
          record.timer = undefined;
        }
        // 只删除属于自己的记录：迟到旧回调已 settled 会提前返回，
        // 这里再按记录身份兜底，避免误删同编码的新选择记录。
        if (inflight.get(code) === record) {
          inflight.delete(code);
        }
        if (result instanceof DistrictLocateError) {
          rejectFn(result);
        } else {
          resolveFn(result);
        }
      },
    };
    inflight.set(code, record);

    const isStale = (): boolean => disposed || myGeneration !== generation;

    record.timer = setTimeout(() => {
      record.settle(new DistrictLocateError(isStale() ? 'STALE' : 'TIMEOUT'));
    }, timeoutMs);

    try {
      // 按请求编码查询（keyword 使用 code），随后校验返回 adcode 与请求一致。
      options.search.search(code, (status, result) => {
        if (record.settled) {
          return;
        }
        if (isStale()) {
          record.settle(new DistrictLocateError('STALE'));
          return;
        }
        if (status !== 'complete') {
          record.settle(new DistrictLocateError('FAILED'));
          return;
        }
        const location = parseDistrictLocation(result, code);
        record.settle(location ?? new DistrictLocateError('NO_RESULT'));
      });
    } catch {
      record.settle(new DistrictLocateError('FAILED'));
    }

    return promise;
  };

  const cancel = (): void => {
    disposed = true;
    generation += 1;
    // settle 内部会清除对应计时器，保证立即结算且不留挂起定时器。
    for (const record of [...inflight.values()]) {
      record.settle(new DistrictLocateError('STALE'));
    }
    inflight.clear();
  };

  return { locate, cancel };
}
