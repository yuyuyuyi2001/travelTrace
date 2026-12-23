/**
 * 五状态、Token 颜色与行政区编码归一化。
 *
 * 设计约束：
 * - 状态查表 O(1)，style 回调只做字段归一化与查表，不发请求、不触发 React 状态。
 * - 编码归一化只去空白与校验格式，绝不截码推断特殊单位（如省直辖县级）。
 * - 市编码候选只来自真实 props 的明确字段，缺失即视为未知并保持默认。
 */

import { isRecord } from './types';

export const MAP_STATUSES = ['unvisited', 'passed', 'visited', 'short-stay', 'long-stay'] as const;
export type MapStatus = (typeof MAP_STATUSES)[number];

export interface StatusToken {
  readonly label: string;
  readonly fill: string;
  readonly stroke: string;
}

/** 与 UI_UX_SPEC 的 Token 一一对应；颜色必须与文字标签一起使用。 */
export const STATUS_TOKENS: Record<MapStatus, StatusToken> = {
  unvisited: { label: '未到访', fill: '#D5DBD0', stroke: '#C3CBBE' },
  passed: { label: '路过', fill: '#BCD0B5', stroke: '#A6BEA0' },
  visited: { label: '已到访', fill: '#6A8561', stroke: '#55704E' },
  'short-stay': { label: '短居', fill: '#3B5D47', stroke: '#2E4B38' },
  'long-stay': { label: '长居', fill: '#40556E', stroke: '#33455A' },
};

export function isMapStatus(value: unknown): value is MapStatus {
  return typeof value === 'string' && (MAP_STATUSES as readonly string[]).includes(value);
}

/**
 * 行政区编码归一化：接受 6 位数字字符串（或数字），去空白后校验。
 * 不做任何截断、补零或跨字段推断；不符合即返回 null。
 */
const DISTRICT_CODE_PATTERN = /^\d{6}$/;

export function normalizeDistrictCode(value: unknown): string | null {
  if (typeof value === 'number') {
    // 只接受整数；绝不 Math.trunc，避免把 330100.5 静默截成合法的 330100。
    if (!Number.isInteger(value)) {
      return null;
    }
    const text = String(value);
    return DISTRICT_CODE_PATTERN.test(text) ? text : null;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return DISTRICT_CODE_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * 市编码候选字段。仅为“可能的字段名”，不假定其必然存在；
 * 真实字段名以真机 SDK 诊断为准，缺失时保持未到访默认。
 */
export const DEFAULT_CODE_FIELDS: readonly string[] = [
  'adcode',
  'adcode_c',
  'adcode_city',
  'cityAdcode',
  'citycode',
];

/** 只保留合法的字段名，避免把长文本或可疑键写进诊断。 */
export function isSafeFieldName(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{0,23}$/.test(key);
}

function sourceWithProperties(props: unknown): Record<string, unknown> | null {
  if (!isRecord(props)) {
    return null;
  }
  const nested = props.properties;
  if (isRecord(nested)) {
    // props 自身字段优先，其次 properties 内字段。
    return { ...nested, ...props };
  }
  return props;
}

/** 从真实 props 的明确字段读取市编码候选；无匹配字段返回 null。 */
export function extractDistrictCode(
  props: unknown,
  fields: readonly string[] = DEFAULT_CODE_FIELDS,
): string | null {
  const source = sourceWithProperties(props);
  if (!source) {
    return null;
  }
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      const code = normalizeDistrictCode(source[field]);
      if (code) {
        return code;
      }
    }
  }
  return null;
}

export type StatusLookup = ReadonlyMap<string, MapStatus>;

/** 构建 O(1) 状态索引；非法编码直接忽略，不猜测。 */
export function createStatusLookup(
  entries: Iterable<readonly [string, MapStatus]> = [],
): Map<string, MapStatus> {
  const lookup = new Map<string, MapStatus>();
  for (const [code, status] of entries) {
    const normalized = normalizeDistrictCode(code);
    if (normalized) {
      lookup.set(normalized, status);
    }
  }
  return lookup;
}

export interface ResolvedDistrict {
  readonly status: MapStatus;
  readonly code: string | null;
}

/** 归一化 + 查表，未知编码保持未到访默认。 */
export function resolveDistrictStatus(
  props: unknown,
  lookup: StatusLookup,
  fields: readonly string[] = DEFAULT_CODE_FIELDS,
): ResolvedDistrict {
  const code = extractDistrictCode(props, fields);
  const status = (code ? lookup.get(code) : undefined) ?? 'unvisited';
  return { status, code };
}

/** style 回调专用：只返回填充色，不产生任何副作用。 */
export function resolveFillColor(
  props: unknown,
  lookup: StatusLookup,
  fields: readonly string[] = DEFAULT_CODE_FIELDS,
): string {
  return STATUS_TOKENS[resolveDistrictStatus(props, lookup, fields).status].fill;
}

/** PoC 临时测试标识；不构成正式地区目录，也不代表真实旅行数据。 */
export interface PocTestCity {
  readonly code: string;
  readonly name: string;
}

export const POC_TEST_CITIES: readonly PocTestCity[] = [
  { code: '330100', name: '杭州' },
  { code: '320100', name: '南京' },
  { code: '110000', name: '北京' },
];
