import {
  CATALOG_META,
  CATALOG_PROVINCES,
  STATS_RULES_VERSION,
  businessDateBounds,
  businessDateStartMonth,
  businessDateStartYear,
  findCatalogCity,
  footprintStatusAtLeast,
  type StatsDto,
  type TimelineMeta,
  type VisitDto,
} from '@mytravel/shared';
import type { DatabaseHandle } from '../db/database.js';
import {
  createFootprintRepository,
  type FootprintRecord,
} from '../repositories/footprintRepository.js';
import { createTravelRepository } from '../repositories/travelRepository.js';
import { photoCountsByRegion } from './mediaService.js';

export type StatisticsErrorCode = 'INVALID_INPUT';

export class StatisticsError extends Error {
  readonly code: StatisticsErrorCode;

  constructor(code: StatisticsErrorCode, message: string) {
    super(message);
    this.name = 'StatisticsError';
    this.code = code;
  }
}

export interface StatsOptions {
  readonly year?: number;
  /** 独立月份筛选：无 year 时也生效，且不含仅 year 精度项。 */
  readonly month?: number;
  /** 仅统计开始日期 unknown 的旅行（明确 query unknown=true，绝不用 createdAt 推断）。 */
  readonly unknown?: boolean;
}

export interface TimelineOptions {
  readonly year?: number;
  readonly month?: number;
  /** 独立日期待补充筛选：true 只看 startDate.precision unknown，false 只看有日期的。 */
  readonly unknown?: boolean;
  readonly regionId?: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface TimelineResult {
  readonly data: VisitDto[];
  readonly meta: TimelineMeta;
}

interface TimelineEntry {
  readonly visit: VisitDto;
  /** 排序键：YYYYMMDD 数值；unknown 为 null（排在最后）。 */
  readonly key: number | null;
}

function compareEntries(a: TimelineEntry, b: TimelineEntry): number {
  if (a.key === null && b.key === null) {
    return a.visit.id < b.visit.id ? -1 : a.visit.id > b.visit.id ? 1 : 0;
  }
  if (a.key === null) {
    return 1;
  }
  if (b.key === null) {
    return -1;
  }
  if (a.key !== b.key) {
    return b.key - a.key;
  }
  return a.visit.id < b.visit.id ? -1 : a.visit.id > b.visit.id ? 1 : 0;
}

function encodeCursor(entry: TimelineEntry): string {
  return Buffer.from(JSON.stringify({ k: entry.key, i: entry.visit.id }), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(raw: string): TimelineEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new StatisticsError('INVALID_INPUT', '游标无效');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new StatisticsError('INVALID_INPUT', '游标无效');
  }
  const { k, i } = parsed as { k?: unknown; i?: unknown };
  const keyValid = k === null || (typeof k === 'number' && Number.isInteger(k));
  if (!keyValid || typeof i !== 'string' || i.length === 0) {
    throw new StatisticsError('INVALID_INPUT', '游标无效');
  }
  return { key: (k as number | null) ?? null, visit: { id: i } as unknown as VisitDto };
}

/**
 * 时间轴：published 非删除，按开始日期倒序，unknown 最后，稳定 id 兜底。
 * year 与 month 各自独立筛选：month 无 year 时同样生效，且不含仅 year 精度项（不虚构日期）。
 */
export function computeTimeline(
  database: DatabaseHandle,
  userId: string,
  options: TimelineOptions,
): TimelineResult {
  const travel = createTravelRepository(database);
  const all = travel.listVisits(userId, {
    lifecycle: 'published',
    deleted: false,
    ...(options.regionId !== undefined ? { regionId: options.regionId } : {}),
  });

  const filtered = all.filter((visit) => {
    // unknown 是独立筛选：year / month 仍各自独立处理，只知年不算月份。
    const isUnknown = visit.startDate.precision === 'unknown';
    if (options.unknown === true && !isUnknown) {
      return false;
    }
    if (options.unknown === false && isUnknown) {
      return false;
    }
    if (options.year !== undefined && businessDateStartYear(visit.startDate) !== options.year) {
      return false;
    }
    if (options.month !== undefined && businessDateStartMonth(visit.startDate) !== options.month) {
      return false;
    }
    return true;
  });

  const entries: TimelineEntry[] = filtered.map((visit) => ({
    visit,
    key: businessDateBounds(visit.startDate)?.start ?? null,
  }));
  entries.sort(compareEntries);

  const cursorEntry = options.cursor !== undefined ? decodeCursor(options.cursor) : null;
  const remaining =
    cursorEntry === null
      ? entries
      : entries.filter((entry) => compareEntries(entry, cursorEntry) > 0);

  const page = remaining.slice(0, options.limit);
  const nextCursor = remaining.length > options.limit && page.length > 0
    ? encodeCursor(page[page.length - 1] as TimelineEntry)
    : null;

  const years = Array.from(
    new Set(
      entries
        .map((entry) => businessDateStartYear(entry.visit.startDate))
        .filter((year): year is number => year !== null),
    ),
  ).sort((a, b) => b - a);

  const unknownCount = entries.filter((entry) => entry.key === null).length;

  return {
    data: page.map((entry) => entry.visit),
    meta: { nextCursor, years, unknownCount },
  };
}

interface CityFirstYear {
  readonly year: number | null;
  readonly undetermined: boolean;
}

/** 每座已到访城市首次可确定年份；任一 qualifying 未知年证据即归“首次年份待定”。 */
function computeCityFirstYears(
  footprints: readonly FootprintRecord[],
  visits: readonly VisitDto[],
): Map<string, CityFirstYear> {
  const visitsByRegion = new Map<string, VisitDto[]>();
  for (const visit of visits) {
    const list = visitsByRegion.get(visit.regionId);
    if (list) {
      list.push(visit);
    } else {
      visitsByRegion.set(visit.regionId, [visit]);
    }
  }

  const result = new Map<string, CityFirstYear>();
  for (const footprint of footprints) {
    if (!footprintStatusAtLeast(footprint.effectiveStatus, 'visited')) {
      continue;
    }
    let hasUnknownEvidence = false;
    const knownYears: number[] = [];

    if (footprint.manualStatus !== null && footprintStatusAtLeast(footprint.manualStatus, 'visited')) {
      const manualYear = footprint.manualDate ? businessDateStartYear(footprint.manualDate) : null;
      if (manualYear === null) {
        hasUnknownEvidence = true;
      } else {
        knownYears.push(manualYear);
      }
    }

    for (const visit of visitsByRegion.get(footprint.regionId) ?? []) {
      if (!footprintStatusAtLeast(visit.visitStatus, 'visited')) {
        continue;
      }
      const year = businessDateStartYear(visit.startDate);
      if (year === null) {
        hasUnknownEvidence = true;
      } else {
        knownYears.push(year);
      }
    }

    if (hasUnknownEvidence || knownYears.length === 0) {
      result.set(footprint.regionId, { year: null, undetermined: true });
    } else {
      result.set(footprint.regionId, { year: Math.min(...knownYears), undetermined: false });
    }
  }
  return result;
}

/**
 * 统计：只基于非删除 published 旅行与当前足迹。
 * 城市去重、路过单列；新城市按首次可确定年，未知年证据归“首次年份待定”。
 */
export function computeStats(
  database: DatabaseHandle,
  userId: string,
  options: StatsOptions = {},
): StatsDto {
  const footprintRepo = createFootprintRepository(database);
  const travelRepo = createTravelRepository(database);

  const footprints = footprintRepo.listFootprints(userId);
  const allVisits = travelRepo.listVisits(userId, { lifecycle: 'published', deleted: false });

  const yearFilter = options.year;
  const monthFilter = options.month;
  const unknownFilter = options.unknown === true;
  const scopedVisits = allVisits.filter((visit) => {
    if (unknownFilter) {
      return visit.startDate.precision === 'unknown';
    }
    if (yearFilter !== undefined && businessDateStartYear(visit.startDate) !== yearFilter) {
      return false;
    }
    if (monthFilter !== undefined && businessDateStartMonth(visit.startDate) !== monthFilter) {
      return false;
    }
    return true;
  });

  const visitedFootprints = footprints.filter((footprint) =>
    footprintStatusAtLeast(footprint.effectiveStatus, 'visited'),
  );
  const passedFootprints = footprints.filter((footprint) => footprint.effectiveStatus === 'passed');
  const passedCities = passedFootprints.length;

  // 到访城市按目录分类去重：大陆命中 / 港澳台附项 / 未映射自定义 adcode。
  const mainlandVisitedAdcodes = new Set<string>();
  const otherVisitedAdcodes = new Set<string>();
  const unmappedVisitedAdcodes = new Set<string>();
  const visitedProvinceCodes = new Set<string>();
  for (const footprint of visitedFootprints) {
    const city = findCatalogCity(footprint.adcode);
    if (!city) {
      unmappedVisitedAdcodes.add(footprint.adcode);
      continue;
    }
    if (city.scope === 'mainland' && city.coverageEligible) {
      mainlandVisitedAdcodes.add(city.adcode);
      visitedProvinceCodes.add(city.provinceCode);
    } else {
      otherVisitedAdcodes.add(city.adcode);
    }
  }

  const mainlandVisitedCities = mainlandVisitedAdcodes.size;
  const otherVisitedCities = otherVisitedAdcodes.size;
  const unmappedVisitedCities = unmappedVisitedAdcodes.size;
  const visitedCities = mainlandVisitedCities + otherVisitedCities + unmappedVisitedCities;
  const visitedProvinces = visitedProvinceCodes.size;

  const catalogTotal = CATALOG_META.totalCities;
  const coverage = catalogTotal > 0 ? mainlandVisitedCities / catalogTotal : null;
  const coverageAvailable = catalogTotal > 0;

  // 年度新增城市：始终基于全部已到访证据（不受 year 筛选影响）。
  const firstYears = computeCityFirstYears(footprints, allVisits);
  const newCitiesByYear = new Map<number, number>();
  let unknownFirstYearCities = 0;
  for (const first of firstYears.values()) {
    if (first.undetermined || first.year === null) {
      unknownFirstYearCities += 1;
    } else {
      newCitiesByYear.set(first.year, (newCitiesByYear.get(first.year) ?? 0) + 1);
    }
  }

  const visitsByYear = new Map<number, number>();
  for (const visit of allVisits) {
    const year = businessDateStartYear(visit.startDate);
    if (year !== null) {
      visitsByYear.set(year, (visitsByYear.get(year) ?? 0) + 1);
    }
  }

  const allYears = Array.from(new Set([...newCitiesByYear.keys(), ...visitsByYear.keys()])).sort(
    (a, b) => a - b,
  );
  let cumulative = 0;
  const annualAll = allYears.map((year) => {
    const newCities = newCitiesByYear.get(year) ?? 0;
    cumulative += newCities;
    return {
      year,
      newCities,
      visits: visitsByYear.get(year) ?? 0,
      cumulativeCities: cumulative,
    };
  });
  const annual =
    yearFilter === undefined
      ? annualAll
      : annualAll.filter((item) => item.year === yearFilter);

  const monthlyCounts = new Array<number>(12).fill(0);
  for (const visit of scopedVisits) {
    const month = businessDateStartMonth(visit.startDate);
    if (month !== null) {
      monthlyCounts[month - 1] += 1;
    }
  }
  const monthly = monthlyCounts.map((visits, index) => ({ month: index + 1, visits }));

  const activeYears =
    yearFilter === undefined
      ? visitsByYear.size
      : (visitsByYear.get(yearFilter) ?? 0) > 0
        ? 1
        : 0;

  const regionNames = new Map(footprints.map((footprint) => [footprint.regionId, footprint.name]));
  const photoCounts = photoCountsByRegion(database, userId);
  const totalPhotoCount = Array.from(photoCounts.values()).reduce((sum, value) => sum + value, 0);

  const rankMap = new Map<
    string,
    { regionId: string; name: string; visits: number; actualVisits: number; photoCount: number }
  >();
  for (const visit of scopedVisits) {
    const existing = rankMap.get(visit.regionId);
    const actual = footprintStatusAtLeast(visit.visitStatus, 'visited') ? 1 : 0;
    if (existing) {
      existing.visits += 1;
      existing.actualVisits += actual;
    } else {
      rankMap.set(visit.regionId, {
        regionId: visit.regionId,
        name: regionNames.get(visit.regionId) ?? visit.regionName,
        visits: 1,
        actualVisits: actual,
        photoCount: photoCounts.get(visit.regionId) ?? 0,
      });
    }
  }
  const cityRank = Array.from(rankMap.values()).sort((a, b) =>
    a.visits !== b.visits ? b.visits - a.visits : a.regionId < b.regionId ? -1 : 1,
  );

  // 真实照片排行：仅含有照片的城市，按照片数降序。
  const photoRank = Array.from(photoCounts.entries())
    .map(([regionId, photoCount]) => ({
      regionId,
      name: regionNames.get(regionId) ?? regionId,
      photoCount,
    }))
    .filter((entry) => entry.photoCount > 0)
    .sort((a, b) =>
      a.photoCount !== b.photoCount ? b.photoCount - a.photoCount : a.regionId < b.regionId ? -1 : 1,
    );

  // 大陆 31 省全列表：目录分母 + 当前累计到访分子。
  const provinceVisitedCounts = new Map<string, number>();
  for (const adcode of mainlandVisitedAdcodes) {
    const city = findCatalogCity(adcode);
    if (!city) {
      continue;
    }
    provinceVisitedCounts.set(
      city.provinceCode,
      (provinceVisitedCounts.get(city.provinceCode) ?? 0) + 1,
    );
  }
  const provinces = CATALOG_PROVINCES.map((province) => {
    const visitedCityCount = provinceVisitedCounts.get(province.code) ?? 0;
    return {
      code: province.code,
      name: province.name,
      visitedCities: visitedCityCount,
      totalCities: province.totalCities,
      coverage: province.totalCities > 0 ? visitedCityCount / province.totalCities : null,
    };
  }).sort((a, b) =>
    a.visitedCities !== b.visitedCities
      ? b.visitedCities - a.visitedCities
      : a.code < b.code
        ? -1
        : 1,
  );

  const otherRegions = CATALOG_META.otherRegionCodes.map((adcode) => {
    const city = findCatalogCity(adcode);
    return {
      adcode,
      name: city?.name ?? adcode,
      visited: otherVisitedAdcodes.has(adcode),
    };
  });

  const unknownStartYearVisits =
    yearFilter === undefined
      ? allVisits.filter((visit) => visit.startDate.precision === 'unknown').length
      : 0;
  const unknownStartMonthVisits = allVisits.filter((visit) => {
    if (visit.startDate.precision !== 'year') {
      return false;
    }
    return yearFilter === undefined || visit.startDate.year === yearFilter;
  }).length;

  return {
    visitedCities,
    passedCities,
    visitedProvinces,
    publishedVisits: scopedVisits.length,
    photoCount: totalPhotoCount,
    annual,
    monthly,
    cityRank,
    photoRank,
    provinces,
    otherRegions,
    activeYears,
    unknownFirstYearCities,
    unknownStartYearVisits,
    unknownStartMonthVisits,
    rulesVersion: STATS_RULES_VERSION,
    scopeNote:
      '城市/覆盖率/照片为当前累计口径；旅行/月份/访问排行按筛选口径。港澳台与未映射自定义城市不计入大陆覆盖率分母。',
    catalogVersion: CATALOG_META.version,
    coverageAvailable,
    coverage,
    mainlandVisitedCities,
    otherVisitedCities,
    unmappedVisitedCities,
  };
}
