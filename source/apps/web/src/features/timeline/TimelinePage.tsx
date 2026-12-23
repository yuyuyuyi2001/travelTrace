import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  businessDateDisplay,
  businessDateStartMonth,
  businessDateStartYear,
  richBodyToPlainText,
  type TravelType,
  type VisitDto,
} from '@mytravel/shared';
import { ContentApiError, photoFileUrl } from '../../lib/contentApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { useCities, useTravel } from '../travel/TravelProvider';

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'inline-flex items-center rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

const TRAVEL_TYPE_LABELS: Record<TravelType, string> = {
  leisure: '休闲',
  business: '商务',
  family: '家庭',
  other: '其他',
};

const PAGE_LIMIT = 20;

function statusLabel(status: VisitDto['visitStatus']): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

function bodyExcerpt(visit: VisitDto): string {
  const text = richBodyToPlainText(visit.body).replace(/\s+/g, ' ').trim();
  if (!text) {
    return '（暂无正文）';
  }
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

function precisionTag(visit: VisitDto): string | null {
  if (visit.startDate.precision === 'month') {
    return '日不详';
  }
  if (visit.startDate.precision === 'year') {
    return '月份不详';
  }
  return null;
}

interface MonthGroup {
  readonly month: number;
  readonly visits: VisitDto[];
}

interface YearGroup {
  readonly year: number;
  readonly months: MonthGroup[];
  readonly unknownMonth: VisitDto[];
}

/** 按开始日期的已知程度分组；unknown 与「月份不详」单独成组，绝不用创建年冒充旅行年。 */
function groupVisits(visits: readonly VisitDto[]): { years: YearGroup[]; undated: VisitDto[] } {
  const yearMap = new Map<number, { months: Map<number, VisitDto[]>; unknownMonth: VisitDto[] }>();
  const undated: VisitDto[] = [];

  for (const visit of visits) {
    const year = businessDateStartYear(visit.startDate);
    if (year === null) {
      undated.push(visit);
      continue;
    }
    const month = businessDateStartMonth(visit.startDate);
    let bucket = yearMap.get(year);
    if (!bucket) {
      bucket = { months: new Map(), unknownMonth: [] };
      yearMap.set(year, bucket);
    }
    if (month === null) {
      bucket.unknownMonth.push(visit);
    } else {
      const list = bucket.months.get(month);
      if (list) {
        list.push(visit);
      } else {
        bucket.months.set(month, [visit]);
      }
    }
  }

  const years = Array.from(yearMap.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([year, bucket]) => ({
      year,
      months: Array.from(bucket.months.entries())
        .sort((a, b) => b[0] - a[0])
        .map(([month, list]) => ({ month, visits: list })),
      unknownMonth: bucket.unknownMonth,
    }));

  return { years, undated };
}

/**
 * 时间轴（/timeline）：真实 readTimeline，按年/月分组卡片。
 * - year / month / city(regionId) / unknown 筛选写入 URLSearchParams，支持刷新与深链。
 * - 游标分页「加载更多」；切换筛选即换 queryKey，旧页不会混入或迟到覆盖。
 * - 年份目录来自未筛选时间轴的 meta.years，筛某年后其它年份选项仍在。
 */
export function TimelinePage() {
  const { api } = useTravel();
  const [searchParams, setSearchParams] = useSearchParams();
  const citiesQuery = useCities();
  const cities = citiesQuery.data ?? [];

  const yearParam = searchParams.get('year');
  const monthParam = searchParams.get('month');
  const cityParam = searchParams.get('city');
  const unknownParam = searchParams.get('unknown');

  const year = yearParam && /^\d{1,4}$/.test(yearParam) ? Number(yearParam) : undefined;
  const month = monthParam && /^\d{1,2}$/.test(monthParam) ? Number(monthParam) : undefined;
  const regionId = cityParam || undefined;
  const unknown = unknownParam === 'true' ? true : unknownParam === 'false' ? false : undefined;

  const cityByRegion = useMemo(() => {
    const map = new Map<string, { adcode: string; name: string }>();
    for (const record of cities) {
      map.set(record.regionId, { adcode: record.adcode, name: record.name });
    }
    return map;
  }, [cities]);

  // 未筛选的时间轴只取第一页，用于真实的年份目录与待补数量。
  const catalogQuery = useQuery({
    queryKey: ['timeline', 'catalog'],
    queryFn: ({ signal }) => api.readTimeline({ limit: 1 }, { signal }),
  });
  const catalogYears = catalogQuery.data?.meta.years ?? [];
  const unknownCount = catalogQuery.data?.meta.unknownCount ?? 0;

  const timelineQuery = useInfiniteQuery({
    queryKey: ['timeline', 'list', { year, month, regionId, unknown }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.readTimeline(
        {
          ...(year !== undefined ? { year } : {}),
          ...(month !== undefined ? { month } : {}),
          ...(regionId !== undefined ? { regionId } : {}),
          ...(unknown !== undefined ? { unknown } : {}),
          ...(pageParam !== undefined ? { cursor: pageParam } : {}),
          limit: PAGE_LIMIT,
        },
        { signal },
      ),
    getNextPageParam: (lastPage) => lastPage.meta.nextCursor ?? undefined,
  });

  const visits = useMemo(
    () => timelineQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [timelineQuery.data],
  );
  const grouped = useMemo(() => groupVisits(visits), [visits]);

  const updateFilter = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === '') {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    setSearchParams(next, { replace: true });
  };

  const hasActiveFilter = Boolean(yearParam || monthParam || cityParam || unknownParam);

  const renderCard = (visit: VisitDto) => {
    const adcode = cityByRegion.get(visit.regionId)?.adcode ?? null;
    const tag = precisionTag(visit);
    return (
      <li key={visit.id} className="rounded-[12px] border border-line bg-surface p-3">
        <div className="flex gap-3">
          <div className="h-20 w-28 shrink-0 overflow-hidden rounded-[10px] border border-line bg-surface-muted">
            {visit.coverPhotoId ? (
              <img
                src={photoFileUrl(visit.coverPhotoId, 'thumb')}
                alt={`${visit.title}封面照片`}
                loading="lazy"
                className="aspect-[4/3] h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-ink-secondary">无封面</div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link to={`/visits/${visit.id}`} className="font-medium text-ink hover:text-accent">
                {visit.title}
              </Link>
              <span className="rounded-full bg-surface-muted px-2 py-0.5 text-xs text-ink-secondary">
                {statusLabel(visit.visitStatus)}
              </span>
              {tag ? (
                <span className="rounded-full bg-surface-muted px-2 py-0.5 text-xs text-ink-secondary">{tag}</span>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-ink-secondary">
              {visit.regionName} · {businessDateDisplay(visit.startDate)} · {TRAVEL_TYPE_LABELS[visit.travelType]}
            </p>
            <p className="mt-1 text-sm text-ink-secondary">{bodyExcerpt(visit)}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Link to={`/visits/${visit.id}`} className={SECONDARY}>
                查看日记
              </Link>
              {adcode ? (
                <Link
                  to={`/?adcode=${encodeURIComponent(adcode)}&name=${encodeURIComponent(visit.regionName)}`}
                  className={SECONDARY}
                >
                  在地图查看
                </Link>
              ) : null}
            </div>
          </div>
        </div>
      </li>
    );
  };

  const renderGroup = (title: string, list: readonly VisitDto[], key: string) => (
    <div key={key} className="mt-4">
      <h3 className="text-sm font-medium text-ink-secondary">{title}（{list.length}）</h3>
      <ul className="mt-2 flex flex-col gap-3">{list.map(renderCard)}</ul>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">时间轴</h1>
          <p className="text-sm text-ink-secondary">按旅行日期浏览已发布的记忆，日期不详的单独列出。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to="/" className={SECONDARY}>
            打开地图
          </Link>
          <Link to="/cities" className={SECONDARY}>
            选择城市写旅行
          </Link>
        </div>
      </div>

      <section className={CARD} aria-label="时间轴筛选">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">
            年份
            <select
              className={FIELD}
              value={yearParam ?? ''}
              aria-label="按年份筛选"
              onChange={(event) => updateFilter('year', event.target.value)}
            >
              <option value="">全部年份</option>
              {catalogYears.map((value) => (
                <option key={value} value={String(value)}>
                  {value}年
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">
            月份
            <select
              className={FIELD}
              value={monthParam ?? ''}
              aria-label="按月份筛选"
              onChange={(event) => updateFilter('month', event.target.value)}
            >
              <option value="">全部月份</option>
              {Array.from({ length: 12 }, (_, index) => index + 1).map((value) => (
                <option key={value} value={String(value)}>
                  {value}月
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">
            城市
            <select
              className={FIELD}
              value={cityParam ?? ''}
              aria-label="按城市筛选"
              onChange={(event) => updateFilter('city', event.target.value)}
            >
              <option value="">全部城市</option>
              {cities.map((record) => (
                <option key={record.regionId} value={record.regionId}>
                  {record.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">
            日期完整度
            <select
              className={FIELD}
              value={unknownParam ?? ''}
              aria-label="按日期完整度筛选"
              onChange={(event) => updateFilter('unknown', event.target.value)}
            >
              <option value="">全部</option>
              <option value="false">仅有日期</option>
              <option value="true">仅日期待补充（{unknownCount}）</option>
            </select>
          </label>
          {hasActiveFilter ? (
            <button type="button" className={SECONDARY} onClick={() => setSearchParams(new URLSearchParams(), { replace: true })}>
              清除筛选
            </button>
          ) : null}
        </div>
      </section>

      {timelineQuery.isLoading ? (
        <p className="text-sm text-ink-secondary" aria-busy="true">
          正在加载时间轴…
        </p>
      ) : null}

      {timelineQuery.isError ? (
        <section className={CARD} role="alert">
          <h2 className="text-base font-medium text-danger">无法加载时间轴</h2>
          <p className="mt-2 text-sm text-ink-secondary">
            {timelineQuery.error instanceof ContentApiError
              ? timelineQuery.error.message
              : '加载失败，请稍后重试。'}
          </p>
          <button type="button" className={`mt-3 ${SECONDARY}`} onClick={() => void timelineQuery.refetch()}>
            重试
          </button>
        </section>
      ) : null}

      {!timelineQuery.isLoading && !timelineQuery.isError && visits.length === 0 ? (
        <section className={CARD}>
          <h2 className="text-base font-medium">还没有可展示的旅行</h2>
          <p className="mt-2 text-sm text-ink-secondary">
            {hasActiveFilter
              ? '当前筛选条件下没有已发布的旅行，试试调整筛选。'
              : '发布一条旅行后，它会按日期出现在这里。'}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link to="/cities" className={SECONDARY}>
              选择城市写旅行
            </Link>
            <Link to="/" className={SECONDARY}>
              打开地图
            </Link>
          </div>
        </section>
      ) : null}

      {!timelineQuery.isLoading && !timelineQuery.isError && visits.length > 0 ? (
        <section className={CARD} aria-label="旅行时间轴">
          {grouped.years.map((group) => (
            <div key={group.year} className="border-b border-line pb-4 last:border-b-0">
              <h2 className="mt-2 text-lg font-semibold tracking-tight">{group.year}年</h2>
              {group.unknownMonth.length > 0
                ? renderGroup('月份不详', group.unknownMonth, `unknown-${group.year}`)
                : null}
              {group.months.map((monthGroup) =>
                renderGroup(`${group.year}年${monthGroup.month}月`, monthGroup.visits, `${group.year}-${monthGroup.month}`),
              )}
            </div>
          ))}
          {grouped.undated.length > 0 ? (
            <div className="pt-2">
              <h2 className="text-lg font-semibold tracking-tight">日期待补充</h2>
              <p className="text-xs text-ink-secondary">这些旅行尚未填写日期，不会归入任何年份。</p>
              {renderGroup('待补充日期', grouped.undated, 'undated')}
            </div>
          ) : null}

          <div className="mt-4 flex justify-center">
            {timelineQuery.hasNextPage ? (
              <button
                type="button"
                className={SECONDARY}
                disabled={timelineQuery.isFetchingNextPage}
                onClick={() => void timelineQuery.fetchNextPage()}
              >
                {timelineQuery.isFetchingNextPage ? '正在加载…' : '加载更多'}
              </button>
            ) : (
              <p className="text-xs text-ink-secondary">已加载全部记录。</p>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
