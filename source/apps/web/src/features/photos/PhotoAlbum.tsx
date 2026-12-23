import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { PHOTO_CAPTION_MAX, type PhotoDto, type PhotoScope, type PhotoSort } from '@mytravel/shared';
import { ContentApiError, photoFileUrl } from '../../lib/contentApi';
import {
  deletePhoto,
  listPhotos,
  reorderPhotos,
  retryPhoto,
  setCityCover,
  setVisitCover,
  updatePhoto,
} from '../../lib/mediaApi';
import { useCity, useTravel } from '../travel/TravelProvider';
import { UploadQueue } from './UploadQueue';
import { Lightbox } from './Lightbox';

/**
 * 相册：按城市（regionId）或旅行（visitId）真实查询照片。
 *
 * 约束与行为：
 * - 照片来自服务端 query；排序 manual / taken，拍摄时间与创建时间区分，未记录拍摄时间另列。
 * - 固定比例 grid + lazy thumb；ready 可灯箱、处理中/失败状态真实，失败可重试。
 * - 支持说明编辑、设封面（城市/旅行 scope + 当前 revision）、前后移动（键盘/手机按钮）。
 * - 重排提交完整 ready 列表，不含未 ready / 已删除照片；删除移入回收站，不永久删除。
 * - 本组件绝不注册 useBlocker；上传忙碌经 onBusyChange 交由页面级单一 AlbumUploadGuard 处理。
 */

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const TINY =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-xs text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY =
  'rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

/** 每页最多卡片数；分页仅用于限制 DOM 与图片请求，元数据仍按完整相册查询。 */
const PAGE_SIZE = 48;

export interface PhotoAlbumProps {
  readonly regionId: string;
  readonly visitId?: string;
  /** 上传/处理忙碌状态回调，供页面级导航保护使用。 */
  readonly onBusyChange?: (busy: boolean) => void;
  /** 照片集合变化后回调（供上层刷新计数等）。 */
  readonly onChanged?: () => void;
}

function errorText(error: unknown): string {
  return error instanceof ContentApiError ? error.message : '操作失败，请重试。';
}

export function PhotoAlbum({ regionId, visitId, onBusyChange, onChanged }: PhotoAlbumProps) {
  const { api, invalidateTravel } = useTravel();
  const csrfToken = api.csrfToken;

  const scope: PhotoScope = visitId ? 'visit' : 'city';
  const scopeId = visitId ?? regionId;

  const [sort, setSort] = useState<PhotoSort>('manual');
  const [page, setPage] = useState(0);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState('');
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const photosQuery = useQuery({
    queryKey: ['photos', regionId, visitId ?? null, sort],
    queryFn: ({ signal }) => listPhotos({ regionId, ...(visitId !== undefined ? { visitId } : {}), sort }, { signal }),
    refetchInterval: (query) =>
      query.state.data?.some((photo) => photo.status === 'processing') ? 2000 : false,
  });

  // 设封面需要当前 footprint / visit 的 revision。
  const cityQuery = useCity(visitId ? undefined : regionId);
  const visitQuery = useQuery({
    queryKey: ['visits', 'detail', visitId ?? ''],
    queryFn: ({ signal }) => api.readVisit(visitId as string, { signal }),
    enabled: Boolean(visitId),
  });
  const ownerRevision = visitId ? visitQuery.data?.revision : cityQuery.data?.footprint.revision;
  const currentCoverId = visitId
    ? (visitQuery.data?.coverPhotoId ?? null)
    : (cityQuery.data?.footprint.coverPhotoId ?? null);

  const photos = photosQuery.data ?? [];
  const readyPhotos = useMemo(() => photos.filter((photo) => photo.status === 'ready'), [photos]);
  const knownTaken = useMemo(() => photos.filter((photo) => photo.takenLocal !== null), [photos]);
  const unknownTaken = useMemo(() => photos.filter((photo) => photo.takenLocal === null), [photos]);

  // 灯箱顺序：manual 按服务端顺序；taken 先有拍摄时间，再未记录拍摄时间。
  const displayOrder = useMemo(
    () => (sort === 'taken' ? [...knownTaken, ...unknownTaken] : photos),
    [sort, knownTaken, unknownTaken, photos],
  );
  const indexOf = useMemo(() => {
    const map = new Map<string, number>();
    displayOrder.forEach((photo, index) => map.set(photo.id, index));
    return map;
  }, [displayOrder]);

  // 分页：先确定完整 displayOrder，再对当前页切片；每页最多 PAGE_SIZE 张。
  const totalPages = Math.max(1, Math.ceil(displayOrder.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageStart = safePage * PAGE_SIZE;
  const pagePhotos = useMemo(
    () => displayOrder.slice(pageStart, pageStart + PAGE_SIZE),
    [displayOrder, pageStart],
  );
  // 拍摄时间排序下，本页两组（有/无拍摄时间）之和不超过 PAGE_SIZE。
  const pageKnown = useMemo(() => pagePhotos.filter((photo) => photo.takenLocal !== null), [pagePhotos]);
  const pageUnknown = useMemo(() => pagePhotos.filter((photo) => photo.takenLocal === null), [pagePhotos]);

  // 更改排序或城市/旅行 scope 时回第一页。
  useEffect(() => {
    setPage(0);
  }, [scopeId, sort]);
  // 删除后若最后一页变空，自动夹到有效页。
  useEffect(() => {
    setPage((value) => (value > totalPages - 1 ? totalPages - 1 : value));
  }, [totalPages]);

  const refetchAll = useCallback(async () => {
    await photosQuery.refetch();
    invalidateTravel('photos', 'city', 'cities', 'visits', 'stats');
    onChanged?.();
  }, [photosQuery, invalidateTravel, onChanged]);

  const move = async (photo: PhotoDto, direction: 'up' | 'down') => {
    const ids = readyPhotos.map((entry) => entry.id);
    const from = ids.indexOf(photo.id);
    if (from < 0) {
      return;
    }
    const to = direction === 'up' ? from - 1 : from + 1;
    if (to < 0 || to >= ids.length) {
      return;
    }
    const next = [...ids];
    [next[from], next[to]] = [next[to], next[from]];
    setBusyAction(true);
    setActionError(null);
    try {
      await reorderPhotos({ scope, scopeId, ids: next }, { csrfToken });
      await photosQuery.refetch();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(false);
    }
  };

  const saveCaption = async (photo: PhotoDto) => {
    setBusyAction(true);
    setActionError(null);
    try {
      const caption = captionDraft.trim();
      await updatePhoto(
        photo.id,
        { expectedRevision: photo.revision, caption: caption.length > 0 ? caption : null },
        { csrfToken },
      );
      setEditingId(null);
      setNotice('已保存照片说明。');
      await photosQuery.refetch();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(false);
    }
  };

  const makeCover = async (photo: PhotoDto) => {
    if (ownerRevision === undefined) {
      setActionError('无法读取当前版本，请稍后重试。');
      return;
    }
    setBusyAction(true);
    setActionError(null);
    try {
      if (visitId) {
        await setVisitCover(visitId, { photoId: photo.id, expectedRevision: ownerRevision }, { csrfToken });
      } else {
        await setCityCover(regionId, { photoId: photo.id, expectedRevision: ownerRevision }, { csrfToken });
      }
      setNotice('已更新封面。');
      invalidateTravel('city', 'cities', 'visits', 'photos');
      await Promise.all([photosQuery.refetch(), visitId ? visitQuery.refetch() : cityQuery.refetch()]);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(false);
    }
  };

  const remove = async (photo: PhotoDto) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await deletePhoto(photo.id, { expectedRevision: photo.revision }, { csrfToken });
      setConfirmingDeleteId(null);
      setNotice('照片已移入回收站（原图仍保留，可在设置中恢复）。');
      await refetchAll();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(false);
    }
  };

  const retry = async (photo: PhotoDto) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await retryPhoto(photo.id, { expectedRevision: photo.revision }, { csrfToken });
      await photosQuery.refetch();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(false);
    }
  };

  const renderTile = (photo: PhotoDto) => {
    const isCover = currentCoverId === photo.id;
    const ready = photo.status === 'ready';
    return (
      <li key={photo.id} className="flex flex-col gap-1">
        <div className="relative aspect-square overflow-hidden rounded-[10px] border border-line bg-surface-muted">
          {ready ? (
            <button
              type="button"
              className="block h-full w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              onClick={() => setLightboxIndex(indexOf.get(photo.id) ?? 0)}
              aria-label="查看照片"
            >
              <img
                src={photoFileUrl(photo.id, 'thumb')}
                alt={photo.caption ?? photo.originalFilename}
                loading="lazy"
                className="h-full w-full object-cover"
              />
            </button>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 p-2 text-center">
              {photo.status === 'processing' ? (
                <span className="text-xs text-ink-secondary" aria-busy="true">
                  处理中…
                </span>
              ) : (
                <>
                  <span className="text-xs text-danger">处理失败</span>
                  <button type="button" className={TINY} disabled={busyAction} onClick={() => void retry(photo)}>
                    重试
                  </button>
                </>
              )}
            </div>
          )}
          {isCover ? (
            <span className="absolute left-1 top-1 rounded-full bg-accent px-2 py-0.5 text-[10px] text-white">
              封面
            </span>
          ) : null}
        </div>

        <p className="truncate text-[11px] text-ink-secondary">
          {photo.takenLocal ? `拍摄 ${photo.takenLocal.replace('T', ' ')}` : '拍摄时间未知'}
        </p>

        <div className="flex flex-wrap gap-1">
          <button
            type="button"
            className={TINY}
            disabled={busyAction || !ready}
            onClick={() => {
              setEditingId(photo.id);
              setCaptionDraft(photo.caption ?? '');
              setActionError(null);
            }}
          >
            说明
          </button>
          <button
            type="button"
            className={TINY}
            disabled={busyAction || !ready || isCover}
            onClick={() => void makeCover(photo)}
          >
            设为封面
          </button>
          {sort === 'manual' ? (
            <>
              <button
                type="button"
                className={TINY}
                disabled={busyAction || !ready}
                onClick={() => void move(photo, 'up')}
                aria-label="前移"
              >
                前移
              </button>
              <button
                type="button"
                className={TINY}
                disabled={busyAction || !ready}
                onClick={() => void move(photo, 'down')}
                aria-label="后移"
              >
                后移
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={TINY}
            disabled={busyAction}
            onClick={() => {
              setConfirmingDeleteId(photo.id);
              setActionError(null);
            }}
          >
            删除
          </button>
        </div>

        {editingId === photo.id ? (
          <div className="flex flex-col gap-1 rounded-[8px] border border-line bg-surface p-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium">照片说明</span>
              <textarea
                className="min-h-[64px] rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                value={captionDraft}
                maxLength={PHOTO_CAPTION_MAX}
                onChange={(event) => setCaptionDraft(event.target.value)}
              />
            </label>
            <div className="flex gap-1">
              <button type="button" className={PRIMARY} disabled={busyAction} onClick={() => void saveCaption(photo)}>
                保存
              </button>
              <button type="button" className={TINY} disabled={busyAction} onClick={() => setEditingId(null)}>
                取消
              </button>
            </div>
          </div>
        ) : null}

        {confirmingDeleteId === photo.id ? (
          <div className="rounded-[8px] border border-line bg-surface p-2" role="group" aria-label="删除确认">
            <p className="text-xs text-ink">删除后移入回收站，不会永久删除原图。</p>
            <div className="mt-1 flex gap-1">
              <button type="button" className={PRIMARY} disabled={busyAction} onClick={() => void remove(photo)}>
                移入回收站
              </button>
              <button type="button" className={TINY} disabled={busyAction} onClick={() => setConfirmingDeleteId(null)}>
                取消
              </button>
            </div>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <UploadQueue
        regionId={regionId}
        {...(visitId !== undefined ? { visitId } : {})}
        csrfToken={csrfToken}
        {...(onBusyChange ? { onBusyChange } : {})}
        onChanged={() => void refetchAll()}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {visitId ? '旅行照片' : '城市照片'}（{photos.length}）
        </h3>
        <label className="flex items-center gap-1 text-sm">
          <span className="text-ink-secondary">排序</span>
          <select
            className="rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            value={sort}
            onChange={(event) => setSort(event.target.value as PhotoSort)}
          >
            <option value="manual">手动顺序</option>
            <option value="taken">拍摄时间</option>
          </select>
        </label>
      </div>

      {actionError ? (
        <p role="alert" className="text-sm text-danger">
          {actionError}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-ink-secondary">
          {notice}
        </p>
      ) : null}

      {photosQuery.isLoading ? (
        <p className="text-sm text-ink-secondary" aria-busy="true">
          正在加载照片…
        </p>
      ) : null}

      {photosQuery.isError ? (
        <div role="alert">
          <p className="text-sm text-danger">
            {photosQuery.error instanceof ContentApiError ? photosQuery.error.message : '加载照片失败，请重试。'}
          </p>
          <button type="button" className={`mt-2 ${SECONDARY}`} onClick={() => void photosQuery.refetch()}>
            重试
          </button>
        </div>
      ) : null}

      {!photosQuery.isLoading && !photosQuery.isError && photos.length === 0 ? (
        <p className="text-sm text-ink-secondary">还没有照片，使用上方按钮上传。</p>
      ) : null}

      {displayOrder.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <p className="text-ink-secondary">
            共 {displayOrder.length} 张照片，当前第 {safePage + 1} / {totalPages} 页
          </p>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className={TINY}
              disabled={busyAction || safePage <= 0}
              onClick={() => setPage((value) => Math.max(0, value - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className={TINY}
              disabled={busyAction || safePage >= totalPages - 1}
              onClick={() => setPage((value) => Math.min(totalPages - 1, value + 1))}
            >
              下一页
            </button>
          </div>
        </div>
      ) : null}

      {sort === 'taken' ? (
        <>
          {pageKnown.length > 0 ? (
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">{pageKnown.map(renderTile)}</ul>
          ) : null}
          {pageUnknown.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h4 className="text-xs font-medium text-ink-secondary">未记录拍摄时间（按上传时间）</h4>
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">{pageUnknown.map(renderTile)}</ul>
            </div>
          ) : null}
        </>
      ) : (
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">{pagePhotos.map(renderTile)}</ul>
      )}

      {lightboxIndex !== null ? (
        <Lightbox
          photos={displayOrder}
          index={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onIndexChange={setLightboxIndex}
        />
      ) : null}
    </div>
  );
}

/**
 * 页面级上传导航保护：无编辑器时由页面渲染唯一的此组件。
 * 同一时间只注册一个 useBlocker（React Router 限制），因此编辑器中不得再渲染它，
 * 由编辑器把自己的阻断器与上传 busy 合并。
 */
export function AlbumUploadGuard({ active }: { readonly active: boolean }) {
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  const blocker = useBlocker(
    useCallback(() => activeRef.current, []),
  );

  useEffect(() => {
    if (!active) {
      return;
    }
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [active]);

  if (blocker.state !== 'blocked') {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="离开确认"
    >
      <div className={CARD}>
        <h2 className="text-base font-medium text-ink">还有照片正在上传</h2>
        <p className="mt-2 text-sm text-ink-secondary">
          离开将取消进行中的上传；服务端已接收的原图仍会保留。
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={SECONDARY} onClick={() => blocker.reset()}>
            继续上传
          </button>
          <button type="button" className={PRIMARY} onClick={() => blocker.proceed()}>
            离开
          </button>
        </div>
      </div>
    </div>
  );
}
