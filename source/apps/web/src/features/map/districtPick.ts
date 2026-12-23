/**
 * 区域拾取结果的归一化与“可记录城市单元”判定。
 *
 * 设计约束：
 * - 拾取原始值是 SDK 返回的 unknown，只读取明确字段，不复制或存储地理要素集合。
 * - 归一化输出只包含名称/编码/层级/必要父市码，不含边界、坐标或原始对象。
 * - “可记录城市单元”判定只依据层级与公开编码，绝不通过六位截断推断特殊单位；
 *   省、县不会被误当成城市记录。
 */

import { isRecord } from './types';
import { normalizeDistrictCode } from './districtStatus';

export type DistrictLevel = 'province' | 'city' | 'district' | 'unknown';

/** 归一化后的拾取结果；字段为产品实际需要的全部信息。 */
export interface DistrictPick {
  readonly name: string;
  readonly code: string;
  readonly level: DistrictLevel;
  /** 原始层级字符串（已小写去空白），仅用于诊断，不参与产品判定。 */
  readonly rawLevel: string;
  /** 必要的父级市编码（来自公开 adcode_cit）；无或非法时为 null。 */
  readonly parentCityCode: string | null;
}

export const LEVEL_LABELS: Record<DistrictLevel, string> = {
  province: '省级',
  city: '地级',
  district: '区县',
  unknown: '未知',
};

const LEVEL_MAP: Record<string, DistrictLevel> = {
  province: 'province',
  city: 'city',
  district: 'district',
};

/** 直辖市编码：按整体一座城市记录，与省级其他单位区分。 */
export const MUNICIPALITY_CODES: readonly string[] = ['110000', '120000', '310000', '500000'];

function readField(source: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(source, key)) {
    return source[key];
  }
  const nested = source.properties;
  if (isRecord(nested) && Object.prototype.hasOwnProperty.call(nested, key)) {
    return nested[key];
  }
  return undefined;
}

/** 按候选字段顺序读取第一个非空字符串；无匹配返回空串。 */
function readFirstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = readField(source, key);
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return '';
}

/**
 * 真实 SDK 的 Country 拾取结果名称字段为 NAME_CHN（见 M03 实际核查），
 * 兼容个别构建可能使用的小写 name；两者都缺失则视为无名，不猜测。
 */
const PICK_NAME_FIELDS: readonly string[] = ['NAME_CHN', 'name'];

function normalizeLevel(value: unknown): { level: DistrictLevel; rawLevel: string } {
  if (typeof value === 'string') {
    const raw = value.trim().toLowerCase();
    return { level: LEVEL_MAP[raw] ?? 'unknown', rawLevel: raw };
  }
  return { level: 'unknown', rawLevel: '' };
}

/**
 * 归一化拾取原始值。空命中、海面、外国或缺少合法名称/编码时返回 null，
 * 由调用方明确“未命中”，绝不伪造或继承旧结果。
 */
export function normalizePick(raw: unknown): DistrictPick | null {
  if (!isRecord(raw)) {
    return null;
  }
  // 外国区域明确拒绝：仅在 SOC 字段存在且不是 CHN 时判定；缺失不推断。
  const socValue = readField(raw, 'SOC');
  if (typeof socValue === 'string' && socValue.trim() && socValue.trim().toUpperCase() !== 'CHN') {
    return null;
  }
  const name = readFirstString(raw, PICK_NAME_FIELDS);
  if (!name) {
    return null;
  }
  const code = normalizeDistrictCode(readField(raw, 'adcode'));
  if (!code) {
    return null;
  }
  const { level, rawLevel } = normalizeLevel(readField(raw, 'level'));
  const parentCityCode = normalizeDistrictCode(readField(raw, 'adcode_cit'));
  return { name, code, level, rawLevel, parentCityCode };
}

export type RecordableReason = 'city' | 'municipality' | 'province' | 'district' | 'unknown';

export interface RecordableCity {
  readonly recordable: boolean;
  readonly cityCode: string | null;
  readonly reason: RecordableReason;
}

/**
 * 判定拾取结果是否可作为“城市记录单元”。
 * - 地级市（level=city）可记录。
 * - 直辖市（level=province 且编码属于四大直辖市）按整体一座城市记录。
 * - 其他省级、区县与未知层级不可记录，避免把省/县误选为市。
 * 这里不使用 adcode_cit 推断父市，父市继承规则留待 M03-B 特殊矩阵实测后确认。
 */
export function resolveRecordableCity(pick: DistrictPick | null): RecordableCity {
  if (!pick) {
    return { recordable: false, cityCode: null, reason: 'unknown' };
  }
  if (pick.level === 'city') {
    return { recordable: true, cityCode: pick.code, reason: 'city' };
  }
  if (pick.level === 'province') {
    if (MUNICIPALITY_CODES.includes(pick.code)) {
      return { recordable: true, cityCode: pick.code, reason: 'municipality' };
    }
    return { recordable: false, cityCode: null, reason: 'province' };
  }
  if (pick.level === 'district') {
    return { recordable: false, cityCode: null, reason: 'district' };
  }
  return { recordable: false, cityCode: null, reason: 'unknown' };
}
