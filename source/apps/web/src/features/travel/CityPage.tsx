import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  businessDateDisplay,
  richBodyToPlainText,
  type TravelType,
  type VisitDto,
} from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { useCity, useTravel } from './TravelProvider';
import { FootprintEditor } from './FootprintEditor';
import { AlbumUploadGuard, PhotoAlbum } from '../photos/PhotoAlbum';

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const LINK_BUTTON =
  'inline-flex items-center rounded-[10px] bg-accent px-3 py-1.5 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

const TRAVEL_TYPE_LABELS: Record<TravelType, string> = {
  leisure: '休闲',
  business: '商务',
  family: '家庭',
  other: '其他',
};

function visitStatusLabel(status: VisitDto['visitStatus']): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

function visitDateLabel(visit: VisitDto): string {
  const start = businessDateDisplay(visit.startDate);
  if (visit.endDate.precision === 'unknown') {
    return start;
  }
  const end = businessDateDisplay(visit.endDate);
  return end === start ? start : `${start} – ${end}`;
}

function bodyExcerpt(visit: VisitDto): string {
  const text = richBodyToPlainText(visit.body).replace(/\s+/g, ' ').trim();
  if (!text) {
    return '（暂无正文）';
  }
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * 城市记忆页（/cities/:id）：
 * - 足迹与独立城市摘要来自 readCity；旅行列表额外用 lifecycle:'all' 取回草稿，删除的不显示。
 * - 支持手动足迹编辑、删除旅行（照片保留或回收站，均不影响手动标记）、进入日记与相册。
 */
export function CityPage() {
  const { id } = useParams<{ id: string }>();
  const { api, invalidateTravel } = useTravel();
  const cityQuery = useCity(id);

  const visitsQuery = useQuery({
    queryKey: ['visits', id ?? '', 'all'],
    queryFn: ({ signal }) => api.listVisits({ regionId: id, lifecycle: 'all' }, { signal }),
    enabled: Boolean(id),
  });

  const [albumVisitId, setAlbumVisitId] = useState<string | null>(null);
  const [showCityAlbum, setShowCityAlbum] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [photoPolicy, setPhotoPolicy] = useState<'keep' | 'trash'>('keep');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAlbums, setBusyAlbums] = useState<Record<string, boolean>>({});

  const albumBusy = (key: string) => (value: boolean) =>
    setBusyAlbums((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  const anyUploadBusy = Object.values(busyAlbums).some(Boolean);

  const detail = cityQuery.data;
  const visits = visitsQuery.data ?? [];

  const summary = detail?.summary;
  const coverLabel = useMemo(() => {
    if (!detail) {
      return null;
    }
    return detail.footprint.coverPhotoId ? '已设置封面照片' : '尚未设置封面照片';
  }, [detail]);

  const reload = () => {
    void cityQuery.refetch();
    void visitsQuery.refetch();
  };

  const confirmDelete = async (visit: VisitDto) => {
    setBusy(true);
    setDeleteError(null);
    try {
      await api.deleteVisit(visit.id, { expectedRevision: visit.revision, photos: photoPolicy });
      invalidateTravel('visits', 'city', 'timeline', 'stats', 'photos');
      setDeletingId(null);
      await visitsQuery.refetch();
    } catch (caught) {
      setDeleteError(
        caught instanceof ContentApiError && caught.code === 'REVISION_CONFLICT'
          ? '内容已在别处更新，请重新加载后再修改。'
          : caught instanceof ContentApiError
            ? caught.message
            : '删除失败，请重试。',
      );
    } finally {
      setBusy(false);
    }
  };

  if (!id) {
    return <p className="text-sm text-danger">缺少城市标识。</p>;
  }

  if (cityQuery.isLoading) {
    return (
      <p className="text-sm text-ink-secondary" aria-busy="true">
        正在加载城市记忆…
      </p>
    );
  }

  if (cityQuery.isError || !detail) {
    return (
      <section className={CARD} role="alert">
        <h1 className="text-lg font-medium text-danger">无法加载城市记忆</h1>
        <p className="mt-2 text-sm text-ink-secondary">
          {cityQuery.error instanceof ContentApiError
            ? cityQuery.error.message
            : '加载失败，请稍后重试。'}
        </p>
        <button type="button" className={`mt-3 ${SECONDARY}`} onClick={reload}>
          重试
        </button>
        <Link to="/cities" className={`ml-2 mt-3 ${SECONDARY}`}>
          返回城市列表
        </Link>
      </section>
    );
  }

  const { footprint } = detail;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{footprint.name}</h1>
          <p className="text-sm text-ink-secondary">
            {footprint.provinceName ?? '省份未记录'} · {footprint.adcode} · 当前状态：
            {STATUS_TOKENS[footprint.effectiveStatus as MapStatus].label}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to="/cities" className={SECONDARY}>
            返回城市列表
          </Link>
          <Link
            to={`/visits/new?regionId=${encodeURIComponent(footprint.regionId)}`}
            className={LINK_BUTTON}
          >
            写旅行
          </Link>
        </div>
      </div>

      <section className={CARD} aria-labelledby="city-summary-title">
        <h2 id="city-summary-title" className="text-lg font-medium">
          城市摘要
        </h2>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3 lg:grid-cols-4">
          <div>
            <dt className="text-xs text-ink-secondary">已发布旅行</dt>
            <dd className="text-ink">{summary?.publishedVisitCount ?? 0} 次</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">实际到访</dt>
            <dd className="text-ink">{summary?.actualVisitCount ?? 0} 次</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">照片</dt>
            <dd className="text-ink">{detail.photoCount} 张</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">封面</dt>
            <dd className="text-ink">{coverLabel}</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">最早已知日期</dt>
            <dd className="text-ink">
              {summary?.firstKnownDate ? businessDateDisplay(summary.firstKnownDate) : '暂无'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">最近已知日期</dt>
            <dd className="text-ink">
              {summary?.lastKnownDate ? businessDateDisplay(summary.lastKnownDate) : '暂无'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-ink-secondary">日期不详的旅行</dt>
            <dd className="text-ink">{summary?.unknownDateCount ?? 0} 次</dd>
          </div>
        </dl>
        <div className="mt-3">
          <button type="button" className={SECONDARY} onClick={() => setShowCityAlbum((value) => !value)}>
            {showCityAlbum ? '收起城市相册' : '查看城市相册'}
          </button>
        </div>
        {showCityAlbum ? (
          <div className="mt-3">
            <PhotoAlbum regionId={footprint.regionId} onBusyChange={albumBusy('city')} />
          </div>
        ) : null}
      </section>

      <section className={CARD} aria-labelledby="footprint-editor-title">
        <h2 id="footprint-editor-title" className="text-lg font-medium">
          手动足迹
        </h2>
        <p className="mt-1 text-sm text-ink-secondary">
          手动标记与旅行相互独立；清除手动标记不会删除任何旅行记录。
        </p>
        <div className="mt-3">
          <FootprintEditor footprint={footprint} onSaved={reload} onReload={reload} />
        </div>
      </section>

      <section className={CARD} aria-labelledby="city-visits-title">
        <h2 id="city-visits-title" className="text-lg font-medium">
          旅行记录（{visits.length}）
        </h2>

        {visitsQuery.isLoading ? (
          <p className="mt-3 text-sm text-ink-secondary" aria-busy="true">
            正在加载旅行记录…
          </p>
        ) : null}
        {visitsQuery.isError ? (
          <div className="mt-3" role="alert">
            <p className="text-sm text-danger">
              {visitsQuery.error instanceof ContentApiError
                ? visitsQuery.error.message
                : '加载旅行记录失败，请重试。'}
            </p>
            <button type="button" className={`mt-2 ${SECONDARY}`} onClick={() => void visitsQuery.refetch()}>
              重试
            </button>
          </div>
        ) : null}

        {visits.length === 0 && !visitsQuery.isLoading && !visitsQuery.isError ? (
          <p className="mt-3 text-sm text-ink-secondary">
            还没有旅行记录，点击右上角「写旅行」开始记录。
          </p>
        ) : null}

        {visits.length > 0 ? (
          <ul className="mt-3 flex flex-col gap-3">
            {visits.map((visit) => (
              <li key={visit.id} className="rounded-[12px] border border-line bg-surface-muted p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">{visit.title}</span>
                  {visit.lifecycle === 'draft' ? (
                    <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">草稿</span>
                  ) : null}
                  <span className="rounded-full bg-surface px-2 py-0.5 text-xs text-ink-secondary">
                    {visitStatusLabel(visit.visitStatus)}
                  </span>
                </div>
                <p className="mt-1 text-xs text-ink-secondary">
                  {visitDateLabel(visit)} · {TRAVEL_TYPE_LABELS[visit.travelType]} · 照片 {visit.photoCount} 张
                </p>
                <p className="mt-1 text-sm text-ink-secondary">{bodyExcerpt(visit)}</p>

                <div className="mt-2 flex flex-wrap gap-2">
                  <Link to={`/visits/${visit.id}`} className={SECONDARY}>
                    查看日记
                  </Link>
                  <Link to={`/visits/${visit.id}/edit`} className={SECONDARY}>
                    编辑日记
                  </Link>
                  <button
                    type="button"
                    className={SECONDARY}
                    onClick={() => setAlbumVisitId((current) => (current === visit.id ? null : visit.id))}
                  >
                    {albumVisitId === visit.id ? '收起相册' : '相册'}
                  </button>
                  {deletingId === visit.id ? null : (
                    <button
                      type="button"
                      className={SECONDARY}
                      onClick={() => {
                        setDeletingId(visit.id);
                        setDeleteError(null);
                        setPhotoPolicy('keep');
                      }}
                    >
                      删除
                    </button>
                  )}
                </div>

                {albumVisitId === visit.id ? (
                  <div className="mt-3">
                    <PhotoAlbum
                      regionId={footprint.regionId}
                      visitId={visit.id}
                      onBusyChange={albumBusy(`visit:${visit.id}`)}
                    />
                  </div>
                ) : null}

                {deletingId === visit.id ? (
                  <div className="mt-3 rounded-[10px] border border-line bg-surface p-3" role="group" aria-label="删除确认">
                    <p className="text-sm text-ink">确认删除「{visit.title}」？手动足迹不受影响。</p>
                    <div className="mt-2 flex flex-wrap gap-3 text-sm">
                      <label className="flex items-center gap-1">
                        <input
                          type="radio"
                          name={`photos-${visit.id}`}
                          checked={photoPolicy === 'keep'}
                          onChange={() => setPhotoPolicy('keep')}
                        />
                        保留照片
                      </label>
                      <label className="flex items-center gap-1">
                        <input
                          type="radio"
                          name={`photos-${visit.id}`}
                          checked={photoPolicy === 'trash'}
                          onChange={() => setPhotoPolicy('trash')}
                        />
                        照片移入回收站
                      </label>
                    </div>
                    {deleteError ? (
                      <p className="mt-2 text-sm text-danger" role="alert">
                        {deleteError}
                      </p>
                    ) : null}
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        className={LINK_BUTTON}
                        disabled={busy}
                        onClick={() => void confirmDelete(visit)}
                      >
                        {busy ? '正在删除…' : '确认删除'}
                      </button>
                      <button
                        type="button"
                        className={SECONDARY}
                        disabled={busy}
                        onClick={() => setDeletingId(null)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <AlbumUploadGuard active={anyUploadBusy} />
    </div>
  );
}
