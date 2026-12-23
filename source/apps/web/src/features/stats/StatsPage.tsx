import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CATALOG_META } from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { useTravel } from '../travel/TravelProvider';

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'inline-flex items-center rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

function formatPercent(value: number | null): string {
  if (value === null) {
    return '—';
  }
  return `${(value * 100).toFixed(1)}%`;
}

/** 简单条形：始终附带文本数值，不依赖 hover。 */
function Bar({ value, max }: { readonly value: number; readonly max: number }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className="h-3 w-full overflow-hidden rounded-full bg-surface-muted" aria-hidden="true">
      <div className="h-3 rounded-full bg-accent" style={{ width: `${pct}%` }} />
    </div>
  );
}

/**
 * 高级统计（/stats）：真实 readStats，可选年份筛选。
 * - 「当前累计」与「筛选口径」清晰区分：城市/省份/路过/覆盖率/照片为累计；旅行与活跃年份随筛选。
 * - 图表为 SVG/HTML 条形，均带文本值，不需要 hover；手机单列。
 * - 未知首次年 / 未知开始年 / 仅年精度（月份待定）单列，绝不绘造到某一年。
 */
export function StatsPage() {
  const { api } = useTravel();
  const [year, setYear] = useState<number | undefined>(undefined);

  const allStatsQuery = useQuery({
    queryKey: ['stats', 'all'],
    queryFn: ({ signal }) => api.readStats({}, { signal }),
  });

  const scopedQuery = useQuery({
    queryKey: ['stats', year ?? 'all'],
    queryFn: ({ signal }) => api.readStats(year !== undefined ? { year } : {}, { signal }),
    enabled: year !== undefined,
  });

  const all = allStatsQuery.data;
  const scoped = year !== undefined ? scopedQuery.data : all;

  const years = useMemo(
    () => (all ? [...all.annual.map((item) => item.year)].sort((a, b) => b - a) : []),
    [all],
  );

  if (allStatsQuery.isLoading) {
    return (
      <p className="text-sm text-ink-secondary" aria-busy="true">
        正在加载统计…
      </p>
    );
  }

  if (allStatsQuery.isError || !all) {
    return (
      <section className={CARD} role="alert">
        <h1 className="text-lg font-medium text-danger">无法加载统计</h1>
        <p className="mt-2 text-sm text-ink-secondary">
          {allStatsQuery.error instanceof ContentApiError ? allStatsQuery.error.message : '加载失败，请稍后重试。'}
        </p>
        <button type="button" className={`mt-3 ${SECONDARY}`} onClick={() => void allStatsQuery.refetch()}>
          重试
        </button>
      </section>
    );
  }

  const annualMax = Math.max(1, ...all.annual.map((item) => Math.max(item.newCities, item.visits)));
  const cumulativeMax = Math.max(1, ...all.annual.map((item) => item.cumulativeCities));
  const monthly = scoped?.monthly ?? [];
  const monthlyMax = Math.max(1, ...monthly.map((item) => item.visits));
  const provinceMax = Math.max(1, ...all.provinces.map((item) => item.totalCities));
  const rankTop = (scoped?.cityRank ?? []).slice(0, 10);
  const photoTop = all.photoRank.slice(0, 10);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">统计</h1>
          <p className="text-sm text-ink-secondary">累计足迹与按旅行日期的年度变化。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm text-ink-secondary">
            年份
            <select
              className={FIELD}
              value={year !== undefined ? String(year) : ''}
              aria-label="按年份筛选统计"
              onChange={(event) => setYear(event.target.value === '' ? undefined : Number(event.target.value))}
            >
              <option value="">全部年份</option>
              {years.map((value) => (
                <option key={value} value={String(value)}>
                  {value}年
                </option>
              ))}
            </select>
          </label>
          <Link to="/timeline" className={SECONDARY}>
            查看时间轴
          </Link>
        </div>
      </div>

      <section className={CARD} aria-labelledby="stats-summary-title">
        <h2 id="stats-summary-title" className="text-lg font-medium">
          概览
        </h2>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <div>
            <h3 className="text-sm font-medium text-ink-secondary">当前累计</h3>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div>
                <dt className="text-xs text-ink-secondary">到访城市</dt>
                <dd className="text-ink">{all.visitedCities} 座</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-secondary">到访省份</dt>
                <dd className="text-ink">{all.visitedProvinces} 个</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-secondary">路过城市</dt>
                <dd className="text-ink">{all.passedCities} 座</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-secondary">累计照片</dt>
                <dd className="text-ink">{all.photoCount} 张</dd>
              </div>
            </dl>
          </div>
          <div>
            <h3 className="text-sm font-medium text-ink-secondary">
              {year !== undefined ? `${year}年筛选` : '全部已发布旅行'}
            </h3>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div>
                <dt className="text-xs text-ink-secondary">旅行</dt>
                <dd className="text-ink">{scoped?.publishedVisits ?? 0} 次</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-secondary">活跃年份</dt>
                <dd className="text-ink">{scoped?.activeYears ?? 0} 年</dd>
              </div>
            </dl>
            <p className="mt-2 text-xs text-ink-secondary">照片与覆盖率始终为累计口径，不随年份筛选变化。</p>
          </div>
        </div>
      </section>

      <section className={CARD} aria-labelledby="stats-coverage-title">
        <h2 id="stats-coverage-title" className="text-lg font-medium">
          全国覆盖率
        </h2>
        <p className="mt-1 text-sm text-ink-secondary">
          2023 大陆城市记录单元（含自治州等），目录版本 {all.catalogVersion}。
        </p>
        <div className="mt-2 text-sm text-ink">
          大陆命中 {all.mainlandVisitedCities} / {CATALOG_META.totalCities}（{formatPercent(all.coverage)}）
        </div>
        <p className="mt-1 text-xs text-ink-secondary">
          港澳台附项 {all.otherVisitedCities} 座 · 未映射自定义 adcode {all.unmappedVisitedCities} 座（均不计入大陆分母）。
        </p>
        <ul className="mt-2 flex flex-wrap gap-2 text-xs">
          {all.otherRegions.map((region) => (
            <li
              key={region.adcode}
              className="rounded-full bg-surface-muted px-2 py-0.5 text-ink-secondary"
            >
              {region.name}：{region.visited ? '已记录' : '未记录'}
            </li>
          ))}
        </ul>
        {!all.coverageAvailable ? (
          <p className="mt-2 text-xs text-ink-secondary" role="status">
            目录快照尚未就绪，暂不显示覆盖率百分比。
          </p>
        ) : null}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className={CARD} aria-labelledby="stats-annual-title">
          <h2 id="stats-annual-title" className="text-lg font-medium">
            年度新增城市与旅行数
          </h2>
          {all.annual.length === 0 ? (
            <p className="mt-3 text-sm text-ink-secondary">暂无按年份可统计的旅行。</p>
          ) : (
            <ul className="mt-3 flex flex-col gap-3">
              {all.annual.map((item) => (
                <li key={item.year}>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-ink">{item.year}年</span>
                    <span className="text-xs text-ink-secondary">
                      新增 {item.newCities} 城 · 旅行 {item.visits} 次
                    </span>
                  </div>
                  <div className="mt-1 flex flex-col gap-1">
                    <Bar value={item.newCities} max={annualMax} />
                    <Bar value={item.visits} max={annualMax} />
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-ink-secondary">上条为新增城市，下条为旅行次数。</p>
        </section>

        <section className={CARD} aria-labelledby="stats-cumulative-title">
          <h2 id="stats-cumulative-title" className="text-lg font-medium">
            累计到访城市变化
          </h2>
          {all.annual.length === 0 ? (
            <p className="mt-3 text-sm text-ink-secondary">暂无累计数据。</p>
          ) : (
            <ul className="mt-3 flex flex-col gap-3">
              {all.annual.map((item) => (
                <li key={item.year}>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-ink">{item.year}年</span>
                    <span className="text-xs text-ink-secondary">累计 {item.cumulativeCities} 城</span>
                  </div>
                  <div className="mt-1">
                    <Bar value={item.cumulativeCities} max={cumulativeMax} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={CARD} aria-labelledby="stats-monthly-title">
          <h2 id="stats-monthly-title" className="text-lg font-medium">
            月度分布（{year !== undefined ? `${year}年` : '全部年份'}）
          </h2>
          <ul className="mt-3 flex flex-col gap-2">
            {monthly.map((item) => (
              <li key={item.month}>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-ink">{item.month}月</span>
                  <span className="text-xs text-ink-secondary">{item.visits} 次</span>
                </div>
                <div className="mt-1">
                  <Bar value={item.visits} max={monthlyMax} />
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-secondary">只知年份、不知月份的旅行不计入具体月份。</p>
        </section>

        <section className={CARD} aria-labelledby="stats-provinces-title">
          <h2 id="stats-provinces-title" className="text-lg font-medium">
            31 省覆盖（累计）
          </h2>
          <ul className="mt-3 flex max-h-80 flex-col gap-2 overflow-y-auto">
            {all.provinces.map((province) => (
              <li key={province.code}>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-ink">{province.name}</span>
                  <span className="text-xs text-ink-secondary">
                    {province.visitedCities}/{province.totalCities} · {formatPercent(province.coverage)}
                  </span>
                </div>
                <div className="mt-1">
                  <Bar value={province.visitedCities} max={provinceMax} />
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className={CARD} aria-labelledby="stats-rank-title">
          <h2 id="stats-rank-title" className="text-lg font-medium">
            到访最多（{year !== undefined ? `${year}年` : '全部年份'}）
          </h2>
          {rankTop.length === 0 ? (
            <p className="mt-3 text-sm text-ink-secondary">暂无可排行的旅行。</p>
          ) : (
            <ol className="mt-3 flex flex-col gap-2 text-sm">
              {rankTop.map((item, index) => (
                <li key={item.regionId} className="flex items-center justify-between gap-2">
                  <span className="text-ink">
                    {index + 1}. {item.name}
                  </span>
                  <span className="text-xs text-ink-secondary">
                    旅行 {item.visits} 次 · 实际到访 {item.actualVisits} 次 · 照片 {item.photoCount} 张
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className={CARD} aria-labelledby="stats-photo-rank-title">
          <h2 id="stats-photo-rank-title" className="text-lg font-medium">
            照片最多（累计）
          </h2>
          {photoTop.length === 0 ? (
            <p className="mt-3 text-sm text-ink-secondary">暂无照片记录。</p>
          ) : (
            <ol className="mt-3 flex flex-col gap-2 text-sm">
              {photoTop.map((item, index) => (
                <li key={item.regionId} className="flex items-center justify-between gap-2">
                  <span className="text-ink">
                    {index + 1}. {item.name}
                  </span>
                  <span className="text-xs text-ink-secondary">{item.photoCount} 张</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section className={CARD} aria-labelledby="stats-unknown-title">
        <h2 id="stats-unknown-title" className="text-lg font-medium">
          待定桶（不计入具体年份）
        </h2>
        <ul className="mt-2 flex flex-col gap-1 text-sm text-ink-secondary">
          <li>首次年份待定的城市：{all.unknownFirstYearCities} 座</li>
          <li>开始年份不详的旅行：{all.unknownStartYearVisits} 次</li>
          <li>只知年份、月份待定的旅行：{all.unknownStartMonthVisits} 次</li>
        </ul>
        <p className="mt-2 text-xs text-ink-secondary">
          这些记录不会被绘造到某一年，也不参与年度新增与月度分布。
        </p>
      </section>

      <section className={CARD}>
        <details>
          <summary className="cursor-pointer text-sm font-medium text-ink">统计口径说明</summary>
          <p className="mt-2 text-xs text-ink-secondary">{all.scopeNote}</p>
          <p className="mt-1 text-xs text-ink-secondary">规则版本 {all.rulesVersion} · 目录版本 {all.catalogVersion}</p>
        </details>
      </section>
    </div>
  );
}
