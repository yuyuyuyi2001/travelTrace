import { MAP_STATUSES, STATUS_TOKENS } from './districtStatus';

/** 五状态图例：颜色始终与文字标签同时呈现，不靠颜色单独区分。 */
export function MapLegend() {
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] border border-line bg-surface px-3 py-2"
      aria-label="访问状态图例"
    >
      <span className="text-xs font-medium text-ink-secondary">图例</span>
      {MAP_STATUSES.map((status) => {
        const token = STATUS_TOKENS[status];
        return (
          <span key={status} className="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
            <span
              aria-hidden="true"
              className="inline-block h-3 w-3 rounded-[3px] border"
              style={{ backgroundColor: token.fill, borderColor: token.stroke }}
            />
            {token.label}
          </span>
        );
      })}
    </div>
  );
}
