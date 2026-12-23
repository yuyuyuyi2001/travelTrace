import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  CATALOG_PROVINCES,
  FOOTPRINT_STATUSES,
  searchCatalogCities,
  type CatalogCity,
  type FootprintRecordDto,
  type FootprintStatus,
  type SettingsMapMode,
} from '@mytravel/shared';
import { STATUS_TOKENS, type MapStatus } from './districtStatus';
import type { CityLocateState } from './useAmapMap';

/** 已解析的选中城市视图模型：全部字段来自持久记录或目录，不含任何 SDK 对象。 */
export interface CityPanelSelection {
  readonly code: string;
  readonly name: string;
  readonly provinceName: string | null;
  readonly regionId: string | null;
  readonly effectiveStatus: FootprintStatus;
  readonly manualStatus: FootprintStatus | null;
  readonly manualDateLabel: string | null;
  readonly note: string | null;
  readonly publishedVisitCount: number;
  readonly revision: number;
}

export interface CityPanelProps {
  readonly selection: CityPanelSelection | null;
  readonly savedCities: readonly FootprintRecordDto[];
  readonly mapMode: SettingsMapMode;
  readonly locateState: CityLocateState;
  readonly pickNotice: string | null;
  readonly pickAvailable: boolean;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly savedNotice: string | null;
  readonly onFocusCity: (city: { readonly code: string; readonly name: string }) => void;
  readonly onCloseCity: () => void;
  readonly onRetryLocate: () => void;
  readonly onSaveStatus: (status: FootprintStatus | null) => void;
  readonly onNationalView: () => void;
}

const INPUT =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const BUTTON =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const LINK_BUTTON =
  'inline-flex items-center rounded-[10px] bg-accent px-3 py-1.5 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

function statusLabel(status: FootprintStatus): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

/**
 * 城市搜索与记忆面板：
 * - 搜索使用完整大陆目录（369 + 港澳台附项），可按 31 省筛选；空查询不展示全部。
 * - 选中城市展示持久状态与来源，可写旅行 / 查看城市记忆 / 标记状态（显式保存）。
 * - 已保存城市（含未收录目录的历史/自定义 adcode）始终可从这里重新进入。
 */
export function CityPanel({
  selection,
  savedCities,
  mapMode,
  locateState,
  pickNotice,
  pickAvailable,
  saving,
  saveError,
  savedNotice,
  onFocusCity,
  onCloseCity,
  onRetryLocate,
  onSaveStatus,
  onNationalView,
}: CityPanelProps) {
  const [query, setQuery] = useState('');
  const [provinceCode, setProvinceCode] = useState('');
  const [submitted, setSubmitted] = useState(false);

  const results = useMemo(
    () => searchCatalogCities(query, provinceCode || undefined),
    [query, provinceCode],
  );
  const trimmed = query.trim();
  const showNoResult = submitted && trimmed.length > 0 && results.length === 0;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    const first: CatalogCity | undefined = results[0];
    if (first) {
      onFocusCity({ code: first.adcode, name: first.name });
    }
  };

  const selectedStatus = selection ? selection.effectiveStatus : 'unvisited';

  return (
    <details
      open
      className="w-full rounded-[14px] border border-line bg-surface p-4 lg:w-80 lg:shrink-0"
    >
      <summary className="cursor-pointer text-sm font-medium text-ink">城市搜索与记忆</summary>

      <form className="mt-3 flex flex-col gap-2" onSubmit={handleSubmit}>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">
          搜索城市名称、别名或编码
          <input
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSubmitted(false);
            }}
            placeholder="例如 杭州 或 330100"
            aria-label="搜索城市名称或编码"
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">
          按省份筛选
          <select
            className={INPUT}
            value={provinceCode}
            aria-label="按省份筛选"
            onChange={(event) => {
              setProvinceCode(event.target.value);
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
        <button type="submit" className={BUTTON}>
          搜索并定位
        </button>
      </form>

      {showNoResult ? (
        <p className="mt-2 text-xs text-ink-secondary" role="status">
          未找到匹配的城市，请检查名称、别名或编码。
        </p>
      ) : null}

      {results.length > 0 ? (
        <ul className="mt-2 flex max-h-56 flex-col gap-1 overflow-y-auto">
          {results.map((city) => (
            <li key={city.adcode}>
              <button
                type="button"
                className="w-full rounded-[8px] px-2 py-1 text-left text-sm text-ink hover:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                onClick={() => {
                  setSubmitted(true);
                  onFocusCity({ code: city.adcode, name: city.name });
                }}
              >
                {city.name}
                <span className="ml-1 text-xs text-ink-secondary">
                  （{city.adcode} · {city.provinceName}
                  {city.scope === 'other' ? ' · 另列记忆' : ''}）
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {mapMode === 'standard' ? (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-secondary">
          当前为简洁地图模式，行政区填充已关闭；仍可通过搜索与已保存城市记录查看与编辑记忆。
        </p>
      ) : null}

      <hr className="my-3 border-line" />

      {selection ? (
        <div className="flex flex-col gap-2">
          <div className="text-sm text-ink">
            {selection.name}
            <span className="ml-1 text-xs text-ink-secondary">
              （{selection.code}
              {selection.provinceName ? ` · ${selection.provinceName}` : ''}）
            </span>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs text-ink-secondary">
            <dt>当前状态</dt>
            <dd className="text-ink">{statusLabel(selectedStatus)}</dd>
            <dt>手动标记</dt>
            <dd className="text-ink">
              {selection.manualStatus ? statusLabel(selection.manualStatus) : '未标记'}
              {selection.manualDateLabel ? ` · ${selection.manualDateLabel}` : ''}
            </dd>
            <dt>旅行记录</dt>
            <dd className="text-ink">{selection.publishedVisitCount} 次已发布</dd>
          </dl>
          {selection.note ? (
            <p className="rounded-[8px] bg-surface-muted px-2 py-1 text-xs text-ink-secondary">
              备注：{selection.note}
            </p>
          ) : null}

          <label className="flex items-center gap-2 text-xs text-ink-secondary">
            标记状态
            <select
              className={INPUT}
              value={selection.manualStatus ?? ''}
              aria-label="标记状态"
              disabled={saving}
              onChange={(event) => {
                const value = event.target.value;
                onSaveStatus(value === '' ? null : (value as FootprintStatus));
              }}
            >
              <option value="">清除手动标记</option>
              {FOOTPRINT_STATUSES.filter((status) => status !== 'unvisited').map((status) => (
                <option key={status} value={status}>
                  {statusLabel(status)}
                </option>
              ))}
            </select>
          </label>

          {saving ? (
            <p className="text-xs text-ink-secondary" role="status">
              正在保存标记…
            </p>
          ) : null}
          {saveError ? (
            <p className="text-xs text-danger" role="alert">
              {saveError}
            </p>
          ) : null}
          {savedNotice ? (
            <p className="text-xs text-ink-secondary" role="status">
              {savedNotice}
            </p>
          ) : null}

          {locateState.status === 'locating' ? (
            <p className="text-xs text-ink-secondary" role="status">
              正在定位…
            </p>
          ) : null}
          {locateState.status === 'failed' ? (
            <div className="flex flex-col gap-1">
              <p className="text-xs text-danger" role="alert">
                {locateState.message}
              </p>
              <button type="button" className={BUTTON} onClick={onRetryLocate}>
                重试定位
              </button>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Link
              to={`/visits/new?adcode=${encodeURIComponent(selection.code)}&name=${encodeURIComponent(
                selection.name,
              )}${selection.provinceName ? `&province=${encodeURIComponent(selection.provinceName)}` : ''}`}
              className={LINK_BUTTON}
            >
              写旅行
            </Link>
            {selection.regionId ? (
              <Link to={`/cities/${selection.regionId}`} className={BUTTON}>
                查看城市记忆
              </Link>
            ) : null}
            <button type="button" className={BUTTON} onClick={onCloseCity}>
              关闭详情
            </button>
            <button type="button" className={BUTTON} onClick={onNationalView}>
              回到全国
            </button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-ink-secondary">
          点击地图上的城市，或在上方搜索并定位一个城市。
        </p>
      )}

      {pickNotice ? (
        <p className="mt-2 text-xs text-ink-secondary" role="status">
          {pickNotice}
        </p>
      ) : null}
      {!pickAvailable ? (
        <p className="mt-2 text-xs text-ink-secondary">
          当前地图未提供区域识别能力，请使用搜索定位。
        </p>
      ) : null}

      <hr className="my-3 border-line" />

      <section aria-label="已保存城市">
        <h3 className="text-xs font-medium text-ink-secondary">已保存城市（{savedCities.length}）</h3>
        {savedCities.length === 0 ? (
          <p className="mt-1 text-xs text-ink-secondary">还没有保存的城市记忆，先搜索并标记一座城市吧。</p>
        ) : (
          <ul className="mt-1 flex max-h-44 flex-col gap-1 overflow-y-auto">
            {savedCities.map((city) => (
              <li key={city.regionId}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2 py-1 text-left text-sm text-ink hover:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  onClick={() => onFocusCity({ code: city.adcode, name: city.name })}
                >
                  <span className="truncate">
                    {city.name}
                    {city.provinceName ? (
                      <span className="ml-1 text-xs text-ink-secondary">{city.provinceName}</span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-xs text-ink-secondary">
                    {statusLabel(city.effectiveStatus)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </details>
  );
}
