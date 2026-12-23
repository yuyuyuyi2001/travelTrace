import { MAP_STATUSES, POC_TEST_CITIES, STATUS_TOKENS, type MapStatus } from './districtStatus';

export interface MapExperimentToolsProps {
  readonly statuses: Readonly<Record<string, MapStatus>>;
  readonly onSetStatus: (code: string, status: MapStatus) => void;
  readonly onNationalView: () => void;
  readonly onStreetView: () => void;
  readonly onRefreshDiagnostics: () => void;
}

const BUTTON =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

/**
 * 地图试验工具：临时城市状态仅存内存，刷新即清空。
 * 状态受控于上层单一状态源，与城市面板保持同步。
 */
export function MapExperimentTools({
  statuses,
  onSetStatus,
  onNationalView,
  onStreetView,
  onRefreshDiagnostics,
}: MapExperimentToolsProps) {
  const handleChange = (code: string, status: MapStatus) => {
    onSetStatus(code, status);
    onRefreshDiagnostics();
  };

  return (
    <details className="rounded-[14px] border border-line bg-surface p-4">
      <summary className="cursor-pointer text-sm font-medium text-ink">
        地图试验工具（临时）
      </summary>
      <p className="mt-2 text-xs leading-relaxed text-ink-secondary">
        以下为验收用临时标识，仅保存在内存中，刷新页面即清空；不代表真实旅行、照片或统计。
        可在城市面板搜索或直接点击地图城市，本工具与城市面板共享同一临时状态。
      </p>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className={BUTTON}
          onClick={() => {
            onNationalView();
            onRefreshDiagnostics();
          }}
        >
          全国视角
        </button>
        <button
          type="button"
          className={BUTTON}
          onClick={() => {
            onStreetView();
            onRefreshDiagnostics();
          }}
        >
          街道视角
        </button>
      </div>

      <ul className="mt-3 flex flex-col gap-2">
        {POC_TEST_CITIES.map((city) => {
          const current = statuses[city.code] ?? 'unvisited';
          return (
            <li key={city.code} className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 text-sm text-ink">
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 rounded-[3px] border"
                  style={{
                    backgroundColor: STATUS_TOKENS[current].fill,
                    borderColor: STATUS_TOKENS[current].stroke,
                  }}
                />
                {city.name}
                <span className="text-xs text-ink-secondary">（{city.code}）</span>
              </span>
              <label className="text-xs text-ink-secondary">
                状态
                <select
                  className="ml-1 rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  value={current}
                  onChange={(event) => handleChange(city.code, event.target.value as MapStatus)}
                >
                  {MAP_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {STATUS_TOKENS[status].label}
                    </option>
                  ))}
                </select>
              </label>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
