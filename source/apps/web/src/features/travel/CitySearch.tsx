import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CATALOG_PROVINCES,
  FOOTPRINT_STATUSES,
  searchCatalogCities,
  type CatalogCity,
  type FootprintRecordDto,
  type FootprintStatus,
} from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { useCities, useSettings, useTravel } from './TravelProvider';

const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const CARD =
  'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const LINK_BUTTON =
  'inline-flex items-center rounded-[10px] bg-accent px-3 py-1.5 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

function statusLabel(status: FootprintStatus): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

function sourceSummary(record: FootprintRecordDto): string {
  const parts: string[] = [];
  if (record.sources.manual) {
    parts.push('手动标记');
  }
  if (record.sources.publishedVisitCount > 0) {
    parts.push(`旅行 ${record.sources.publishedVisitCount} 次`);
  }
  if ((record.photoCount ?? 0) > 0) {
    parts.push(`照片 ${record.photoCount} 张`);
  }
  return parts.length > 0 ? parts.join(' · ') : '暂无来源';
}

/**
 * 城市页（/cities）：已保存城市记忆与全目录搜索。
 * - 已保存城市按状态/省份/名称筛选，包含未收录目录的历史或自定义 adcode。
 * - 全目录搜索复用 CATALOG_CATALOG 数据，覆盖大陆 369 + 港澳台附项，可按 31 省过滤；
 *   空查询不展示全量，避免一次渲染数百按钮。
 * - 本页不依赖地图：地图失败时仍可查看、搜索、标记与写旅行。
 */
export function CitySearch() {
  const { api, invalidateTravel } = useTravel();
  const citiesQuery = useCities();
  const settingsQuery = useSettings();

  const [statusFilter, setStatusFilter] = useState<FootprintStatus | ''>('');
  const [provinceFilter, setProvinceFilter] = useState('');
  const [nameFilter, setNameFilter] = useState('');

  const [query, setQuery] = useState('');
  const [catalogProvince, setCatalogProvince] = useState('');
  const [submitted, setSubmitted] = useState(false);

  const [markingCode, setMarkingCode] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cities = citiesQuery.data ?? [];
  const defaultStatus = settingsQuery.data?.defaultVisitStatus ?? 'visited';

  const filteredCities = useMemo(() => {
    const keyword = nameFilter.trim().toLowerCase();
    return cities.filter((record) => {
      if (statusFilter && record.effectiveStatus !== statusFilter) {
        return false;
      }
      if (provinceFilter && record.provinceName !== provinceFilter) {
        return false;
      }
      if (keyword) {
        const haystack = `${record.name} ${record.adcode}`.toLowerCase();
        if (!haystack.includes(keyword)) {
          return false;
        }
      }
      return true;
    });
  }, [cities, statusFilter, provinceFilter, nameFilter]);

  const savedByAdcode = useMemo(() => {
    const index = new Map<string, FootprintRecordDto>();
    for (const record of cities) {
      index.set(record.adcode, record);
    }
    return index;
  }, [cities]);

  const results = useMemo(
    () => searchCatalogCities(query, catalogProvince || undefined),
    [query, catalogProvince],
  );
  const trimmed = query.trim();
  const showNoResult = submitted && trimmed.length > 0 && results.length === 0;

  const markCity = async (city: CatalogCity, status: FootprintStatus) => {
    const existing = savedByAdcode.get(city.adcode);
    setMarkingCode(city.adcode);
    setNotice(null);
    setError(null);
    try {
      await api.saveFootprint({
        city: { adcode: city.adcode, name: city.name, provinceName: city.provinceName },
        manualStatus: status,
        expectedRevision: existing?.revision ?? 0,
      });
      invalidateTravel('cities', 'city', 'timeline', 'stats', 'photos');
      setNotice(`已标记 ${city.name} 为「${statusLabel(status)}」。`);
    } catch (caught) {
      setError(
        caught instanceof ContentApiError && caught.code === 'REVISION_CONFLICT'
          ? '内容已在别处更新，请重新加载后再修改。'
          : caught instanceof ContentApiError
            ? caught.message
            : '标记失败，请重试。',
      );
    } finally {
      setMarkingCode(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <section className={CARD} aria-labelledby="saved-cities-title">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="saved-cities-title" className="text-lg font-medium">
            我的城市记忆（{cities.length}）
          </h2>
          <Link to="/" className={LINK_BUTTON}>
            去地图记录
          </Link>
        </div>

        {citiesQuery.isLoading ? (
          <p className="mt-3 text-sm text-ink-secondary" aria-busy="true">
            正在加载城市记忆…
          </p>
        ) : null}
        {citiesQuery.isError ? (
          <div className="mt-3" role="alert">
            <p className="text-sm text-danger">
              {citiesQuery.error instanceof ContentApiError
                ? citiesQuery.error.message
                : '加载城市记忆失败，请重试。'}
            </p>
            <button type="button" className={`mt-2 ${SECONDARY}`} onClick={() => void citiesQuery.refetch()}>
              重试
            </button>
          </div>
        ) : null}

        {cities.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <label className="flex items-center gap-1 text-sm">
              状态
              <select
                className={FIELD}
                value={statusFilter}
                aria-label="按状态筛选"
                onChange={(event) => setStatusFilter(event.target.value as FootprintStatus | '')}
              >
                <option value="">全部状态</option>
                {FOOTPRINT_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1 text-sm">
              省份
              <select
                className={FIELD}
                value={provinceFilter}
                aria-label="按省份筛选"
                onChange={(event) => setProvinceFilter(event.target.value)}
              >
                <option value="">全部省份</option>
                {CATALOG_PROVINCES.map((province) => (
                  <option key={province.code} value={province.name}>
                    {province.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1 text-sm">
              名称
              <input
                type="search"
                className={FIELD}
                value={nameFilter}
                aria-label="按名称筛选"
                placeholder="城市名或编码"
                onChange={(event) => setNameFilter(event.target.value)}
              />
            </label>
          </div>
        ) : null}

        {cities.length === 0 && !citiesQuery.isLoading && !citiesQuery.isError ? (
          <p className="mt-3 text-sm text-ink-secondary">
            还没有保存的城市记忆。可在下方搜索城市并标记，或前往地图点亮你的足迹。
          </p>
        ) : null}

        {cities.length > 0 && filteredCities.length === 0 ? (
          <p className="mt-3 text-sm text-ink-secondary">没有符合筛选条件的城市。</p>
        ) : null}

        {filteredCities.length > 0 ? (
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {filteredCities.map((record) => (
              <li key={record.regionId} className="rounded-[12px] border border-line bg-surface-muted p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink">{record.name}</span>
                  <span className="rounded-full bg-surface px-2 py-0.5 text-xs text-ink-secondary">
                    {statusLabel(record.effectiveStatus)}
                  </span>
                </div>
                <p className="mt-1 text-xs text-ink-secondary">
                  {record.provinceName ?? '省份未记录'} · {record.adcode}
                </p>
                <p className="mt-1 text-xs text-ink-secondary">{sourceSummary(record)}</p>
                <Link to={`/cities/${record.regionId}`} className={`mt-2 ${SECONDARY}`}>
                  查看城市记忆
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className={CARD} aria-labelledby="catalog-search-title">
        <h2 id="catalog-search-title" className="text-lg font-medium">
          全目录搜索
        </h2>
        <p className="mt-1 text-sm text-ink-secondary">
          覆盖大陆城市记录单元与港澳台记忆单元，可按省份筛选；搜索后可直接记一程或标记状态。
        </p>

        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setSubmitted(true);
          }}
        >
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-ink-secondary">城市名称、别名或编码</span>
            <input
              type="search"
              className={FIELD}
              value={query}
              placeholder="例如 杭州 或 330100"
              onChange={(event) => {
                setQuery(event.target.value);
                setSubmitted(false);
              }}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-ink-secondary">省份</span>
            <select
              className={FIELD}
              value={catalogProvince}
              aria-label="按省份筛选目录"
              onChange={(event) => {
                setCatalogProvince(event.target.value);
                setSubmitted(false);
              }}
            >
              <option value="">全部省份</option>
              {CATALOG_PROVINCES.map((province) => (
                <option key={province.code} value={province.code}>
                  {province.name}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className={SECONDARY}>
            搜索
          </button>
        </form>

        {showNoResult ? (
          <p className="mt-3 text-sm text-ink-secondary" role="status">
            未找到匹配的城市，请检查名称、别名或编码。
          </p>
        ) : null}
        {!submitted && trimmed.length === 0 ? (
          <p className="mt-3 text-sm text-ink-secondary">输入关键词后查看匹配结果。</p>
        ) : null}

        {notice ? (
          <p className="mt-3 text-sm text-ink-secondary" role="status">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="mt-3 text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}

        {results.length > 0 ? (
          <ul className="mt-3 flex flex-col gap-2">
            {results.map((city) => {
              const existing = savedByAdcode.get(city.adcode);
              const busy = markingCode === city.adcode;
              return (
                <li
                  key={city.adcode}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-line bg-surface-muted p-3"
                >
                  <div>
                    <span className="font-medium text-ink">{city.name}</span>
                    <span className="ml-1 text-xs text-ink-secondary">
                      （{city.adcode} · {city.provinceName}
                      {city.scope === 'other' ? ' · 另列记忆' : ''}）
                    </span>
                    {existing ? (
                      <span className="ml-1 text-xs text-ink-secondary">
                        · 已保存（{statusLabel(existing.effectiveStatus)}）
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Link
                      to={`/visits/new?adcode=${encodeURIComponent(city.adcode)}&name=${encodeURIComponent(
                        city.name,
                      )}&province=${encodeURIComponent(city.provinceName)}`}
                      className={LINK_BUTTON}
                    >
                      记一程
                    </Link>
                    <button
                      type="button"
                      className={SECONDARY}
                      disabled={busy}
                      onClick={() => void markCity(city, defaultStatus)}
                    >
                      {busy ? '正在标记…' : `标记为${statusLabel(defaultStatus)}`}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    </div>
  );
}
