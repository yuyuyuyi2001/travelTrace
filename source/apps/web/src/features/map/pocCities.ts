/**
 * 本地具名 PoC 搜索索引。
 *
 * 重要边界：
 * - 这里只是人工挑选的试验标识，用于 M03 的搜索/定位验证，
 *   不构成正式的全量地区目录，也不代表真实旅行或统计数据。
 * - verified 表示该条目在 M03-A 已由真实 SDK 实测证明；其余条目
 *   需要 M03-B 特殊矩阵实测后才能确认，未验证前必须明确说明。
 * - 只按名称或六位编码做本地筛选，不访问网络、不调用设备定位。
 */

export type PocCityKind =
  | 'city'
  | 'municipality'
  | 'prefecture'
  | 'county-level'
  | 'sar'
  | 'province';

export interface PocCity {
  readonly code: string;
  readonly name: string;
  readonly kind: PocCityKind;
  /** M03-A 是否已用真实 SDK 证明该条目可正常搜索/定位/选择。 */
  readonly verified: boolean;
  /** 非正式说明，例如行政区类别全称。 */
  readonly note?: string;
}

/** 行政区类别中文说明，用于界面标注，避免只靠颜色或编码区分。 */
export const POC_CITY_KIND_LABELS: Record<PocCityKind, string> = {
  city: '地级市',
  municipality: '直辖市',
  prefecture: '自治州/地区/盟',
  'county-level': '省直辖县级',
  sar: '特别行政区',
  province: '省级',
};

/** 人工试验标识；非正式全量目录。 */
export const POC_CITY_INDEX: readonly PocCity[] = [
  { code: '330100', name: '杭州', kind: 'city', verified: true },
  { code: '320100', name: '南京', kind: 'city', verified: true },
  { code: '110000', name: '北京', kind: 'municipality', verified: true },
  { code: '310000', name: '上海', kind: 'municipality', verified: false },
  { code: '222400', name: '延边', kind: 'prefecture', verified: false, note: '延边朝鲜族自治州' },
  { code: '542500', name: '阿里', kind: 'prefecture', verified: false, note: '阿里地区' },
  { code: '152500', name: '锡林郭勒', kind: 'prefecture', verified: false, note: '锡林郭勒盟' },
  { code: '419001', name: '济源', kind: 'county-level', verified: false, note: '河南省直辖县级市' },
  { code: '429021', name: '神农架', kind: 'county-level', verified: false, note: '神农架林区' },
  { code: '810000', name: '香港', kind: 'sar', verified: false },
  { code: '820000', name: '澳门', kind: 'sar', verified: false },
  { code: '710000', name: '台湾', kind: 'province', verified: false },
];

/** 试验索引说明文案，界面与报告共用，避免把试验标识当成正式目录。 */
export const POC_INDEX_NOTICE =
  '以下为人工试验标识，仅用于本地搜索/定位验证，不是正式全量地区目录；标注“未验证”的条目尚未完成真机核验。';

/** 按名称或六位编码做本地筛选；空查询返回空数组，不返回全量。 */
export function searchPocCities(
  query: string,
  cities: readonly PocCity[] = POC_CITY_INDEX,
): readonly PocCity[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) {
    return [];
  }
  return cities.filter((city) => {
    if (city.code.includes(keyword)) {
      return true;
    }
    if (city.name.toLowerCase().includes(keyword)) {
      return true;
    }
    return city.note !== undefined && city.note.toLowerCase().includes(keyword);
  });
}

/** 按编码精确取试验条目；非法或未收录返回 null。 */
export function findPocCity(
  code: string,
  cities: readonly PocCity[] = POC_CITY_INDEX,
): PocCity | null {
  const trimmed = code.trim();
  if (!trimmed) {
    return null;
  }
  return cities.find((city) => city.code === trimmed) ?? null;
}
