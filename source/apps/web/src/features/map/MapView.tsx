import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { AmapRuntimeConfig, FootprintStatus } from '@mytravel/shared';
import { businessDateDisplay, findCatalogCity } from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { useCities, useSettings, useTravel } from '../travel/TravelProvider';
import { CityPanel, type CityPanelSelection } from './CityPanel';
import { LEVEL_LABELS } from './districtPick';
import { MapDiagnostics } from './MapDiagnostics';
import { MapLegend } from './MapLegend';
import type { MapStatus } from './districtStatus';
import { useAmapMap } from './useAmapMap';

const RETRY_BUTTON =
  'mt-3 rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2';

export interface MapViewProps {
  readonly config: AmapRuntimeConfig;
  /** 当前是否可见；隐藏后再显示时重算画布尺寸。 */
  readonly active: boolean;
}

/**
 * 地图视图：真实高德全国行政区 + 城市搜索/记忆面板 + 五状态图例。
 * - 着色来自持久足迹 effectiveStatus；地图模式开关只切换图层显示，不重建 Map。
 * - 选中只保存编码/名称，绝不把 AMap 对象写入业务；只有显式标记/写旅行才会写服务器。
 * - 深链返回（?adcode=&name=）就绪后自动定位该城市。
 */
export function MapView({ config, active }: MapViewProps) {
  const map = useAmapMap(config);
  const { api, invalidateTravel } = useTravel();
  const citiesQuery = useCities();
  const settingsQuery = useSettings();
  const [searchParams] = useSearchParams();

  const cities = citiesQuery.data ?? [];
  const mapMode = settingsQuery.data?.mapMode ?? 'district';

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const recordByAdcode = useMemo(() => {
    const index = new Map<string, (typeof cities)[number]>();
    for (const record of cities) {
      index.set(record.adcode, record);
    }
    return index;
  }, [cities]);

  // 持久状态 -> 适配层（增/减/清空全量同步）。
  useEffect(() => {
    const statuses: Record<string, MapStatus> = {};
    for (const record of cities) {
      statuses[record.adcode] = record.effectiveStatus;
    }
    map.syncDistrictStatuses(statuses);
  }, [cities, map.syncDistrictStatuses]);

  // 地图模式：district 打开行政区填充，standard 关闭；不重建 Map。
  useEffect(() => {
    map.setDistrictLayerEnabled(mapMode === 'district');
  }, [mapMode, map.setDistrictLayerEnabled]);

  // 隐藏后再显示：重算画布尺寸，避免出现空白。
  useEffect(() => {
    if (active) {
      map.resize();
    }
  }, [active, map.resize]);

  // 深链定位：?adcode=&name= 在地图就绪后聚焦一次。
  const returnAdcode = searchParams.get('adcode');
  const returnName = searchParams.get('name');
  const focusedReturnRef = useRef<string | null>(null);
  useEffect(() => {
    if (map.state.status !== 'ready' || !returnAdcode) {
      return;
    }
    if (focusedReturnRef.current === returnAdcode) {
      return;
    }
    focusedReturnRef.current = returnAdcode;
    const catalog = findCatalogCity(returnAdcode);
    map.focusCity({ code: returnAdcode, name: returnName || catalog?.name || returnAdcode });
  }, [map.state.status, returnAdcode, returnName, map.focusCity]);

  const selectedCode = map.selection.selected?.code ?? null;

  const panelSelection = useMemo<CityPanelSelection | null>(() => {
    if (!selectedCode) {
      return null;
    }
    const record = recordByAdcode.get(selectedCode);
    if (record) {
      return {
        code: record.adcode,
        name: record.name,
        provinceName: record.provinceName,
        regionId: record.regionId,
        effectiveStatus: record.effectiveStatus,
        manualStatus: record.manualStatus,
        manualDateLabel: record.manualDate ? businessDateDisplay(record.manualDate) : null,
        note: record.note,
        publishedVisitCount: record.sources.publishedVisitCount,
        revision: record.revision,
      };
    }
    const catalog = findCatalogCity(selectedCode);
    return {
      code: selectedCode,
      name: catalog?.name ?? map.selection.selected?.name ?? selectedCode,
      provinceName: catalog?.provinceName ?? null,
      regionId: null,
      effectiveStatus: 'unvisited',
      manualStatus: null,
      manualDateLabel: null,
      note: null,
      publishedVisitCount: 0,
      revision: 0,
    };
  }, [selectedCode, recordByAdcode, map.selection.selected?.name]);

  const handleSaveStatus = useCallback(
    async (status: FootprintStatus | null) => {
      const selection = panelSelection;
      if (!selection) {
        return;
      }
      const currentManual = selection.manualStatus;
      // 无变化或对未保存城市“清除”时不做空写，避免无端新建用户记录。
      if (status === currentManual || (status === null && selection.regionId === null)) {
        return;
      }
      setSaving(true);
      setSaveError(null);
      setSavedNotice(null);
      try {
        await api.saveFootprint({
          city: {
            adcode: selection.code,
            name: selection.name,
            ...(selection.provinceName ? { provinceName: selection.provinceName } : {}),
          },
          manualStatus: status,
          expectedRevision: selection.revision,
        });
        invalidateTravel('cities', 'city', 'timeline', 'stats', 'photos');
        setSavedNotice(status ? '已保存手动标记。' : '已清除手动标记。');
      } catch (error) {
        setSaveError(
          error instanceof ContentApiError && error.code === 'REVISION_CONFLICT'
            ? '内容已在别处更新，请重新加载后再修改。'
            : error instanceof ContentApiError
              ? error.message
              : '保存失败，请重试。',
        );
      } finally {
        setSaving(false);
      }
    },
    [api, panelSelection, invalidateTravel],
  );

  return (
    <section className="flex flex-col gap-4" aria-label="地图区域">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div className="relative h-[60vh] min-h-[420px] w-full overflow-hidden rounded-[14px] border border-line bg-surface-muted lg:h-[calc(100vh-11rem)] lg:flex-1">
          <div
            ref={map.containerRef}
            className="absolute inset-0"
            style={{ width: '100%', height: '100%' }}
            aria-label="高德地图"
          />

          {map.hover ? (
            <div
              className="pointer-events-none absolute left-3 top-3 rounded-[8px] border border-line bg-surface/90 px-2 py-1 text-xs text-ink"
              aria-live="polite"
            >
              {map.hover.name}（{LEVEL_LABELS[map.hover.level]}）
            </div>
          ) : null}

          {map.state.status === 'loading' ? (
            <div
              className="absolute inset-0 flex items-center justify-center bg-surface/85 text-sm text-ink-secondary"
              aria-busy="true"
            >
              正在加载地图…
            </div>
          ) : null}

          {map.state.status === 'failed' ? (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center bg-surface/90 px-6 text-center"
              role="alert"
            >
              <h2 className="text-lg font-medium text-danger">地图加载失败</h2>
              <p className="mt-2 max-w-md text-sm text-ink-secondary">
                {map.state.message} 你仍可使用城市、时间轴与统计页面查看和编辑记忆。
              </p>
              <button type="button" onClick={map.retry} className={RETRY_BUTTON}>
                重试
              </button>
            </div>
          ) : null}
        </div>

        <CityPanel
          selection={panelSelection}
          savedCities={cities}
          mapMode={mapMode}
          locateState={map.locateState}
          pickNotice={map.pickNotice}
          pickAvailable={map.pickAvailable}
          saving={saving}
          saveError={saveError}
          savedNotice={savedNotice}
          onFocusCity={map.focusCity}
          onCloseCity={map.closeCity}
          onRetryLocate={map.retryLocate}
          onSaveStatus={handleSaveStatus}
          onNationalView={map.setNationalView}
        />
      </div>

      <MapLegend />

      {import.meta.env.DEV ? (
        <MapDiagnostics
          diagnostics={map.diagnostics}
          isDev
          onRefresh={map.refreshDiagnostics}
        />
      ) : null}
    </section>
  );
}
