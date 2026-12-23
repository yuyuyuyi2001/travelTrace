import {
  CATALOG_PROVINCE_COUNTS,
  CATALOG_PROVINCES,
  CITY_CATALOG,
} from './catalogData.js';

/**
 * 城市目录共享契约。
 *
 * - 数据由 packages/shared/scripts/importCatalog.mjs 从国家统计局 2023-06-30 快照生成，
 *   写入 catalogData.ts 的纯 TS 字面量，运行期不依赖巨大数据包。
 * - 业务主键仍是数据库 UUID（regions.id）；adcode 仅作目录查询与匹配，绝不替代主键。
 * - 不存地图边界与中心点。
 *
 * 覆盖率分母策略：
 * - 大陆 369 单元（4 直辖市 + 333 地级 + 32 省直辖县级）coverageEligible=true，计入分母。
 * - 香港/澳门/台湾 scope='other'、coverageEligible=false，只作整体记忆单元，不计入大陆分母，
 *   也不伪装成完整的台湾城市目录。
 */

export type CatalogScope = 'mainland' | 'other';

export type CatalogKind =
  | 'city'
  | 'prefecture'
  | 'municipality'
  | 'county-level'
  | 'sar'
  | 'province';

export interface CatalogCity {
  readonly adcode: string;
  readonly name: string;
  readonly provinceCode: string;
  readonly provinceName: string;
  readonly kind: CatalogKind;
  readonly scope: CatalogScope;
  readonly coverageEligible: boolean;
  readonly aliases: readonly string[];
}

export interface CatalogProvince {
  readonly code: string;
  readonly name: string;
  readonly totalCities: number;
}

export interface CatalogMeta {
  readonly version: string;
  readonly source: string;
  readonly sourceVersion: string;
  readonly license: string;
  readonly sha256: string;
  readonly scopePolicy: string;
  readonly totalCities: number;
  readonly provinceCount: number;
  readonly provinceCounts: Readonly<Record<string, number>>;
  readonly provinces: readonly CatalogProvince[];
  readonly otherRegionCodes: readonly string[];
  readonly searchResultLimit: number;
}

export { CITY_CATALOG, CATALOG_PROVINCES, CATALOG_PROVINCE_COUNTS };

export const CATALOG_VERSION = 'mainland-city-units-2023-v1';
export const CATALOG_SOURCE = 'modood/Administrative-divisions-of-China dist/pca-code.json';
export const CATALOG_SOURCE_VERSION = '2023-06-30';
export const CATALOG_LICENSE = 'WTFPL v2';
export const CATALOG_SHA256 =
  '83b7536f853ad16beb4d37b92890a3fd7bb9d33d4f37e7c8885fb948749a9bc4';
export const CATALOG_SEARCH_LIMIT = 30;
export const CATALOG_OTHER_REGION_CODES = ['710000', '810000', '820000'] as const;

const CATALOG_SCOPE_POLICY =
  '大陆 369 单元（4 直辖市 + 333 地级 + 32 省直辖县级）计入覆盖率分母；' +
  '香港/澳门/台湾为 scope=other 的整体记忆单元，不计入大陆分母。';

const CATALOG_BY_ADCODE: ReadonlyMap<string, CatalogCity> = new Map(
  CITY_CATALOG.map((city) => [city.adcode, city] as const),
);

/** 大陆可计入分母的目录单元总数（生成数据为空时为 0，生成后为 369）。 */
const CATALOG_TOTAL_MAINLAND_CITIES = Object.values(CATALOG_PROVINCE_COUNTS).reduce(
  (sum, count) => sum + count,
  0,
);

export const CATALOG_META: CatalogMeta = {
  version: CATALOG_VERSION,
  source: CATALOG_SOURCE,
  sourceVersion: CATALOG_SOURCE_VERSION,
  license: CATALOG_LICENSE,
  sha256: CATALOG_SHA256,
  scopePolicy: CATALOG_SCOPE_POLICY,
  totalCities: CATALOG_TOTAL_MAINLAND_CITIES,
  provinceCount: CATALOG_PROVINCES.length,
  provinceCounts: CATALOG_PROVINCE_COUNTS,
  provinces: CATALOG_PROVINCES,
  otherRegionCodes: CATALOG_OTHER_REGION_CODES,
  searchResultLimit: CATALOG_SEARCH_LIMIT,
};

/** 按 adcode 精确查找目录单元（含 scope=other 附项）。 */
export function findCatalogCity(adcode: string): CatalogCity | undefined {
  return CATALOG_BY_ADCODE.get(adcode);
}

function matchesCity(city: CatalogCity, query: string): boolean {
  if (city.name.toLowerCase().includes(query)) {
    return true;
  }
  if (city.adcode.includes(query)) {
    return true;
  }
  return city.aliases.some((alias) => alias.toLowerCase().includes(query));
}

/**
 * 目录搜索：匹配名称 / 别名 / adcode，限 30 条结果。
 * 可按 provinceCode 过滤；空查询返回空数组（空查询分页请用 listCatalogCities）。
 */
export function searchCatalogCities(query: string, provinceCode?: string): CatalogCity[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return [];
  }
  const pool =
    provinceCode === undefined
      ? CITY_CATALOG
      : CITY_CATALOG.filter((city) => city.provinceCode === provinceCode);
  const results: CatalogCity[] = [];
  for (const city of pool) {
    if (matchesCity(city, normalized)) {
      results.push(city);
      if (results.length >= CATALOG_SEARCH_LIMIT) {
        break;
      }
    }
  }
  return results;
}

/** 空查询分页：按 adcode 顺序返回目录单元（可选 provinceCode 过滤）。 */
export function listCatalogCities(options: {
  readonly provinceCode?: string;
  readonly limit: number;
  readonly offset: number;
}): CatalogCity[] {
  const pool =
    options.provinceCode === undefined
      ? CITY_CATALOG
      : CITY_CATALOG.filter((city) => city.provinceCode === options.provinceCode);
  return pool.slice(options.offset, options.offset + options.limit);
}
