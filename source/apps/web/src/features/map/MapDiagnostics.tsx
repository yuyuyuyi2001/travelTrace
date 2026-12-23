import type { MapDiagnostics as Diagnostics } from './amapAdapter';

export interface MapDiagnosticsProps {
  readonly diagnostics: Diagnostics | null;
  readonly isDev: boolean;
  readonly onRefresh: () => void;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap gap-2 text-xs">
      <span className="text-ink-secondary">{label}</span>
      <span className="font-mono text-ink">{value}</span>
    </div>
  );
}

/**
 * 开发模式诊断区：只输出实例计数、instanceId、样式更新次数、zoom
 * 以及少量 props 字段名与行政代码样例；不含 Key、URL、边界坐标或数据集合。
 */
export function MapDiagnostics({ diagnostics, isDev, onRefresh }: MapDiagnosticsProps) {
  return (
    <details className="rounded-[14px] border border-line bg-surface-muted p-4">
      <summary className="cursor-pointer text-sm font-medium text-ink">开发诊断（折叠）</summary>
      <div className="mt-2 flex flex-col gap-2">
        <button
          type="button"
          className="self-start rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          onClick={onRefresh}
        >
          刷新诊断
        </button>
        {!isDev ? (
          <p className="text-xs text-ink-secondary">诊断信息仅在开发模式展示。</p>
        ) : !diagnostics ? (
          <p className="text-xs text-ink-secondary">地图尚未就绪，暂无诊断数据。</p>
        ) : (
          <>
            <Row label="地图实例总数" value={String(diagnostics.activeInstances)} />
            <Row label="当前 instanceId" value={String(diagnostics.instanceId)} />
            <Row label="地图已创建" value={diagnostics.mapCreated ? '是' : '否'} />
            <Row label="样式更新次数" value={String(diagnostics.styleUpdateCount)} />
            <Row label="当前 zoom" value={String(diagnostics.zoom)} />
            <Row
              label="行政区图层可见"
              value={diagnostics.districtLayerVisible ? '是' : '否'}
            />
            <Row
              label="区域识别可用"
              value={diagnostics.pickAvailable ? '是' : '否'}
            />
            <Row
              label="fill props 字段名"
              value={diagnostics.observedPropFields.join(', ') || '（尚未观察到）'}
            />
            <Row label="行政代码样例" value={diagnostics.codeSamples.join(', ') || '（无）'} />
            <div className="mt-1 flex flex-col gap-1">
              {diagnostics.unverified.map((item) => (
                <span key={item} className="text-xs text-ink-secondary">
                  未验证：{item}
                </span>
              ))}
            </div>
          </>
        )}
      </div>
    </details>
  );
}
