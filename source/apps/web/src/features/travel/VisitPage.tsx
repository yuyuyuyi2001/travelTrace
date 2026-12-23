import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { businessDateDisplay, type TravelType, type VisitDto } from '@mytravel/shared';
import { ContentApiError, photoFileUrl } from '../../lib/contentApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { formatAppDateTime, useCities, useTravel } from './TravelProvider';
import { RichBodyView } from './RichBodyView';
import { AlbumUploadGuard, PhotoAlbum } from '../photos/PhotoAlbum';

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'inline-flex items-center rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY =
  'inline-flex items-center rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

const TRAVEL_TYPE_LABELS: Record<TravelType, string> = {
  leisure: '休闲',
  business: '商务',
  family: '家庭',
  other: '其他',
};

function statusLabel(status: VisitDto['visitStatus']): string {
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

/**
 * 旅行详情页（/visits/:id）：独立读取旅行，不依赖地图。
 * - 展示封面、日期精度、旅行类型/状态、创建与更新时间、富文本正文。
 * - 提供编辑、返回城市、在地图定位与相册入口；删除可选择保留照片或移入回收站。
 * - 草稿显示「未发布」标签；时间轴只包含已发布旅行，草稿不会混入。
 */
export function VisitPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { api, invalidateTravel } = useTravel();
  const citiesQuery = useCities();

  const visitQuery = useQuery({
    queryKey: ['visits', 'detail', id ?? ''],
    queryFn: ({ signal }) => api.readVisit(id as string, { signal }),
    enabled: Boolean(id),
  });

  const [showAlbum, setShowAlbum] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [photoPolicy, setPhotoPolicy] = useState<'keep' | 'trash'>('keep');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (!id) {
    return <p className="text-sm text-danger">缺少旅行标识。</p>;
  }

  if (visitQuery.isLoading) {
    return (
      <p className="text-sm text-ink-secondary" aria-busy="true">
        正在加载旅行…
      </p>
    );
  }

  if (visitQuery.isError || !visitQuery.data) {
    return (
      <section className={CARD} role="alert">
        <h1 className="text-lg font-medium text-danger">无法加载旅行</h1>
        <p className="mt-2 text-sm text-ink-secondary">
          {visitQuery.error instanceof ContentApiError ? visitQuery.error.message : '加载失败，请稍后重试。'}
        </p>
        <div className="mt-3 flex gap-2">
          <button type="button" className={SECONDARY} onClick={() => void visitQuery.refetch()}>
            重试
          </button>
          <Link to="/cities" className={SECONDARY}>
            返回城市列表
          </Link>
        </div>
      </section>
    );
  }

  const visit = visitQuery.data;
  const cityRecord = citiesQuery.data?.find((record) => record.regionId === visit.regionId);
  const adcode = cityRecord?.adcode ?? null;
  const isDraft = visit.lifecycle === 'draft';

  const confirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteVisit(visit.id, { expectedRevision: visit.revision, photos: photoPolicy });
      invalidateTravel('cities', 'city', 'visits', 'timeline', 'stats', 'photos');
      navigate(`/cities/${visit.regionId}`);
    } catch (error) {
      setDeleteError(
        error instanceof ContentApiError && error.code === 'REVISION_CONFLICT'
          ? '内容已在别处更新，请重新加载后再删除。'
          : error instanceof ContentApiError
            ? error.message
            : '删除失败，请重试。',
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 pb-24 md:pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">{visit.title}</h1>
            {isDraft ? (
              <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">未发布草稿</span>
            ) : null}
          </div>
          <p className="text-sm text-ink-secondary">
            {visit.regionName} · {visitDateLabel(visit)} · {TRAVEL_TYPE_LABELS[visit.travelType]} ·{' '}
            {statusLabel(visit.visitStatus)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to={`/visits/${visit.id}/edit`} className={PRIMARY}>
            编辑日记
          </Link>
          <Link to={`/cities/${visit.regionId}`} className={SECONDARY}>
            返回城市
          </Link>
          {adcode ? (
            <Link
              to={`/?adcode=${encodeURIComponent(adcode)}&name=${encodeURIComponent(visit.regionName)}`}
              className={SECONDARY}
            >
              在地图定位
            </Link>
          ) : null}
        </div>
      </div>

      {isDraft ? (
        <p className="rounded-[10px] border border-line bg-surface-muted px-3 py-2 text-sm text-ink-secondary" role="status">
          这是一条未发布草稿，不会出现在时间轴与统计中；发布后才会生效。
        </p>
      ) : null}

      <section className={CARD}>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,16rem)_1fr]">
          <div className="overflow-hidden rounded-[12px] border border-line bg-surface-muted">
            {visit.coverPhotoId ? (
              <img
                src={photoFileUrl(visit.coverPhotoId, 'thumb')}
                alt={`${visit.title}封面照片`}
                loading="lazy"
                className="aspect-[4/3] w-full object-cover"
              />
            ) : (
              <div className="flex aspect-[4/3] items-center justify-center text-sm text-ink-secondary">
                尚未设置封面照片
              </div>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-ink-secondary">开始日期</dt>
              <dd className="text-ink">{businessDateDisplay(visit.startDate)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-secondary">结束日期</dt>
              <dd className="text-ink">{businessDateDisplay(visit.endDate)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-secondary">照片</dt>
              <dd className="text-ink">{visit.photoCount} 张</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-secondary">创建时间</dt>
              <dd className="text-ink">{formatAppDateTime(visit.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-secondary">更新时间</dt>
              <dd className="text-ink">{formatAppDateTime(visit.updatedAt)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-secondary">状态</dt>
              <dd className="text-ink">{isDraft ? '未发布草稿' : '已发布'}</dd>
            </div>
          </dl>
        </div>
      </section>

      <section className={CARD} aria-labelledby="visit-body-title">
        <h2 id="visit-body-title" className="text-lg font-medium">
          日记正文
        </h2>
        <div className="mt-3">
          <RichBodyView body={visit.body} />
        </div>
      </section>

      <section className={CARD} aria-labelledby="visit-album-title">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="visit-album-title" className="text-lg font-medium">
            照片相册
          </h2>
          <button type="button" className={SECONDARY} onClick={() => setShowAlbum((value) => !value)}>
            {showAlbum ? '收起相册' : '查看相册'}
          </button>
        </div>
        {showAlbum ? (
          <div className="mt-3">
            <PhotoAlbum regionId={visit.regionId} visitId={visit.id} onBusyChange={setUploadBusy} />
          </div>
        ) : null}
      </section>

      <section className={CARD} aria-labelledby="visit-danger-title">
        <h2 id="visit-danger-title" className="text-lg font-medium">
          删除旅行
        </h2>
        <p className="mt-1 text-sm text-ink-secondary">
          删除旅行不会删除手动足迹；照片可选择保留在城市相册或移入回收站。
        </p>
        {!confirmingDelete ? (
          <button
            type="button"
            className={`mt-3 ${SECONDARY}`}
            onClick={() => {
              setConfirmingDelete(true);
              setDeleteError(null);
              setPhotoPolicy('keep');
            }}
          >
            删除这条旅行
          </button>
        ) : (
          <div className="mt-3 rounded-[10px] border border-line bg-surface-muted p-3">
            <div className="flex flex-wrap gap-3 text-sm">
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  name="visit-photos"
                  checked={photoPolicy === 'keep'}
                  onChange={() => setPhotoPolicy('keep')}
                />
                保留照片到城市
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  name="visit-photos"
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
              <button type="button" className={PRIMARY} disabled={deleting} onClick={() => void confirmDelete()}>
                {deleting ? '正在删除…' : '确认删除'}
              </button>
              <button
                type="button"
                className={SECONDARY}
                disabled={deleting}
                onClick={() => setConfirmingDelete(false)}
              >
                取消
              </button>
            </div>
          </div>
        )}
      </section>

      <AlbumUploadGuard active={uploadBusy} />
    </div>
  );
}
