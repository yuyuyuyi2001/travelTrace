import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import type { PhotoDto } from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import {
  UPLOAD_ACCEPT,
  UPLOAD_ACCEPTED_TYPES,
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_FILES,
  createUuidV4,
  getPhoto,
  retryPhoto,
  uploadPhoto,
} from '../../lib/mediaApi';

/**
 * 上传队列：单张 / 批量 / 拖拽，最多 2 个并行 XHR。
 *
 * 关键行为：
 * - 上传阶段报告真实字节进度；100% 只代表传输完成，随后必须轮询服务端直到 ready/failed。
 * - 每个条目独立成功 / 失败 / 重试 / 取消；服务端已创建照片后用 /:id/retry，不重复上传。
 * - 网络中断重试保留同一幂等键；取消只中止 XHR，不删除服务端已接收的原图。
 * - 本组件绝不注册 useBlocker；忙碌状态经 onBusyChange 交由页面级单一保护处理。
 */

type ItemStatus = 'queued' | 'uploading' | 'processing' | 'ready' | 'failed' | 'canceled';

interface QueueItem {
  readonly id: string;
  readonly file: File;
  readonly idempotencyKey: string;
  readonly status: ItemStatus;
  readonly loaded: number;
  readonly total: number;
  readonly photoId: string | null;
  readonly photoStatus: PhotoDto['status'] | null;
  readonly revision: number | null;
  readonly message: string | null;
}

export interface UploadQueueProps {
  readonly regionId: string;
  readonly visitId?: string;
  readonly csrfToken: string;
  /** 真实忙碌状态（有排队/上传中/处理中条目）。 */
  readonly onBusyChange?: (busy: boolean) => void;
  /** 照片集合可能变化（上传完成或取消）时回调，供相册重新查询。 */
  readonly onChanged?: () => void;
  readonly disabled?: boolean;
}

const CONCURRENCY = 2;
const POLL_INTERVAL_MS = 1500;
const POLL_MAX_ATTEMPTS = 80;

const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const TINY =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-xs text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

function errorMessage(error: unknown): string {
  return error instanceof ContentApiError ? error.message : '操作失败，请重试。';
}

function isAccepted(file: File): boolean {
  if (UPLOAD_ACCEPTED_TYPES.includes(file.type)) {
    return true;
  }
  // 少数来源不填 MIME；退回扩展名判断，最终仍由服务端真实魔数裁决。
  return /\.(jpe?g|png|webp)$/i.test(file.name);
}

function percent(item: QueueItem): number {
  if (item.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((item.loaded / item.total) * 100));
}

export function UploadQueue({
  regionId,
  visitId,
  csrfToken,
  onBusyChange,
  onChanged,
  disabled = false,
}: UploadQueueProps) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [rejected, setRejected] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const itemsRef = useRef<QueueItem[]>([]);
  const abortRef = useRef(new Map<string, AbortController>());
  const pollTokensRef = useRef(new Map<string, { cancelled: boolean }>());
  const runningRef = useRef(0);
  const pumpRef = useRef<() => void>(() => {});

  const onChangedRef = useRef(onChanged);
  const onBusyChangeRef = useRef(onBusyChange);
  useEffect(() => {
    onChangedRef.current = onChanged;
    onBusyChangeRef.current = onBusyChange;
  }, [onChanged, onBusyChange]);

  const commit = useCallback((next: QueueItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const patchItem = useCallback(
    (id: string, patch: Partial<QueueItem>) => {
      commit(itemsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    },
    [commit],
  );

  const busy = useMemo(
    () => items.some((item) => item.status === 'queued' || item.status === 'uploading' || item.status === 'processing'),
    [items],
  );

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  useEffect(() => {
    return () => {
      // 卸载：中止 XHR 与轮询，但绝不删除服务端已接收的原图。
      for (const controller of abortRef.current.values()) {
        controller.abort();
      }
      abortRef.current.clear();
      for (const token of pollTokensRef.current.values()) {
        token.cancelled = true;
      }
      pollTokensRef.current.clear();
      onBusyChangeRef.current?.(false);
    };
  }, []);

  const startPolling = useCallback(
    (id: string, photoId: string) => {
      const token = { cancelled: false };
      pollTokensRef.current.set(id, token);
      const tick = async (attempt: number) => {
        if (token.cancelled) {
          return;
        }
        if (attempt > POLL_MAX_ATTEMPTS) {
          patchItem(id, { status: 'failed', message: '处理超时，请稍后重试或刷新查看。' });
          return;
        }
        try {
          const photo = await getPhoto(photoId);
          if (token.cancelled) {
            return;
          }
          if (photo.status === 'ready') {
            patchItem(id, { status: 'ready', photoStatus: 'ready', revision: photo.revision, message: null });
            onChangedRef.current?.();
            return;
          }
          if (photo.status === 'failed') {
            patchItem(id, {
              status: 'failed',
              photoStatus: 'failed',
              revision: photo.revision,
              message: '服务器处理失败，可重试。',
            });
            return;
          }
          patchItem(id, { photoStatus: 'processing', revision: photo.revision });
          window.setTimeout(() => void tick(attempt + 1), POLL_INTERVAL_MS);
        } catch (error) {
          if (token.cancelled) {
            return;
          }
          if (error instanceof ContentApiError && error.code === 'NOT_FOUND') {
            patchItem(id, { status: 'failed', message: '照片已不存在。' });
            return;
          }
          window.setTimeout(() => void tick(attempt + 1), POLL_INTERVAL_MS + 500);
        }
      };
      void tick(0);
    },
    [patchItem],
  );

  const runItem = useCallback(
    async (item: QueueItem) => {
      const controller = new AbortController();
      abortRef.current.set(item.id, controller);
      patchItem(item.id, { status: 'uploading', message: null, loaded: 0, total: item.file.size });

      try {
        const photo = await uploadPhoto({
          regionId,
          ...(visitId !== undefined ? { visitId } : {}),
          file: item.file,
          filename: item.file.name,
          idempotencyKey: item.idempotencyKey,
          csrfToken,
          signal: controller.signal,
          onProgress: (loaded, total) => patchItem(item.id, { loaded, total }),
        });
        abortRef.current.delete(item.id);
        patchItem(item.id, {
          photoId: photo.id,
          photoStatus: photo.status,
          revision: photo.revision,
          loaded: item.file.size,
          total: item.file.size,
        });
        if (photo.status === 'ready') {
          patchItem(item.id, { status: 'ready' });
          onChangedRef.current?.();
        } else {
          patchItem(item.id, { status: 'processing' });
          startPolling(item.id, photo.id);
        }
      } catch (error) {
        abortRef.current.delete(item.id);
        if (error instanceof ContentApiError && error.code === 'ABORTED') {
          patchItem(item.id, { status: 'canceled', message: '已取消上传（服务端已接收的原图仍保留）。' });
          onChangedRef.current?.();
        } else {
          patchItem(item.id, { status: 'failed', message: errorMessage(error) });
        }
      } finally {
        runningRef.current = Math.max(0, runningRef.current - 1);
        pumpRef.current();
      }
    },
    [csrfToken, patchItem, regionId, startPolling, visitId],
  );

  const pump = useCallback(() => {
    const slots = CONCURRENCY - runningRef.current;
    if (slots <= 0) {
      return;
    }
    const queued = itemsRef.current.filter((item) => item.status === 'queued').slice(0, slots);
    if (queued.length === 0) {
      return;
    }
    // 同步占位为 uploading，避免同一批被重复启动。
    const ids = new Set(queued.map((item) => item.id));
    commit(itemsRef.current.map((item) => (ids.has(item.id) ? { ...item, status: 'uploading' } : item)));
    for (const item of queued) {
      runningRef.current += 1;
      void runItem({ ...item, status: 'uploading' });
    }
  }, [commit, runItem]);

  pumpRef.current = pump;

  const enqueue = useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      const accepted: File[] = [];
      const problems: string[] = [];
      for (const file of files) {
        if (!isAccepted(file)) {
          problems.push(`${file.name}：仅支持 JPEG / PNG / WebP。`);
          continue;
        }
        if (file.size > UPLOAD_MAX_BYTES) {
          problems.push(`${file.name}：超过 30 MiB 上限。`);
          continue;
        }
        accepted.push(file);
      }
      let overflow = 0;
      if (accepted.length > UPLOAD_MAX_FILES) {
        overflow = accepted.length - UPLOAD_MAX_FILES;
        accepted.length = UPLOAD_MAX_FILES;
      }
      if (overflow > 0) {
        problems.push(`单次最多 ${UPLOAD_MAX_FILES} 张，已忽略多余 ${overflow} 张。`);
      }
      setRejected(problems);
      if (accepted.length === 0) {
        return;
      }
      const additions: QueueItem[] = accepted.map((file) => ({
        id: createUuidV4(),
        file,
        idempotencyKey: createUuidV4(),
        status: 'queued',
        loaded: 0,
        total: file.size,
        photoId: null,
        photoStatus: null,
        revision: null,
        message: null,
      }));
      commit([...itemsRef.current, ...additions]);
      pump();
    },
    [commit, pump],
  );

  const onInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0) {
      enqueue(event.target.files);
    }
    event.target.value = '';
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    if (event.dataTransfer.files.length > 0) {
      enqueue(event.dataTransfer.files);
    }
  };

  const cancelItem = (id: string) => {
    abortRef.current.get(id)?.abort();
    const token = pollTokensRef.current.get(id);
    if (token) {
      token.cancelled = true;
    }
    patchItem(id, { status: 'canceled', message: '已取消（服务端已接收的原图仍保留）。' });
  };

  const retryItem = (item: QueueItem) => {
    if (item.photoId && item.photoStatus === 'failed') {
      patchItem(item.id, { status: 'processing', message: null });
      void retryPhoto(item.photoId, { expectedRevision: item.revision ?? 0 })
        .then((photo) => {
          patchItem(item.id, { revision: photo.revision, photoStatus: photo.status });
          if (photo.status === 'ready') {
            patchItem(item.id, { status: 'ready' });
            onChangedRef.current?.();
          } else {
            startPolling(item.id, photo.id);
          }
        })
        .catch((error) => patchItem(item.id, { status: 'failed', message: errorMessage(error) }));
      return;
    }
    // 上传阶段失败：复用同一幂等键重传，服务端可去重。
    patchItem(item.id, { status: 'queued', loaded: 0, message: null, photoId: null, photoStatus: null });
    pump();
  };

  const dismissFinished = () => {
    commit(itemsRef.current.filter((item) => item.status !== 'ready' && item.status !== 'canceled'));
  };

  const statusLabel = (item: QueueItem): string => {
    switch (item.status) {
      case 'queued':
        return '等待上传';
      case 'uploading':
        return `上传中 ${percent(item)}%`;
      case 'processing':
        return '服务器处理中…';
      case 'ready':
        return '已保存';
      case 'failed':
        return '失败';
      case 'canceled':
        return '已取消';
    }
  };

  const hasFinished = items.some((item) => item.status === 'ready' || item.status === 'canceled');

  return (
    <div className="flex flex-col gap-2">
      <div
        onDragOver={(event) => event.preventDefault()}
        onDrop={onDrop}
        className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-line bg-surface-muted px-3 py-4 text-center"
      >
        <p className="text-sm text-ink-secondary">拖拽照片到此处，或选择文件上传（JPEG / PNG / WebP，单张 ≤ 30 MiB）。</p>
        <button type="button" className={SECONDARY} disabled={disabled} onClick={() => inputRef.current?.click()}>
          选择照片
        </button>
        <input
          ref={inputRef}
          type="file"
          accept={UPLOAD_ACCEPT}
          multiple
          className="hidden"
          onChange={onInputChange}
        />
      </div>

      {rejected.length > 0 ? (
        <ul className="flex flex-col gap-1 text-xs text-danger" role="alert">
          {rejected.map((message, index) => (
            <li key={index}>{message}</li>
          ))}
        </ul>
      ) : null}

      {items.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">上传队列</h3>
            {hasFinished ? (
              <button type="button" className={TINY} onClick={dismissFinished}>
                清除已完成
              </button>
            ) : null}
          </div>
          <ul className="flex flex-col gap-2">
            {items.map((item) => (
              <li key={item.id} className="rounded-[10px] border border-line bg-surface p-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate text-sm text-ink" title={item.file.name}>
                    {item.file.name}
                  </span>
                  <span
                    className={`text-xs ${item.status === 'failed' ? 'text-danger' : 'text-ink-secondary'}`}
                    role={item.status === 'failed' ? 'alert' : 'status'}
                  >
                    {statusLabel(item)}
                  </span>
                </div>
                {item.status === 'uploading' ? (
                  <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-surface-muted" aria-hidden="true">
                    <div className="h-2 rounded-full bg-accent" style={{ width: `${percent(item)}%` }} />
                  </div>
                ) : null}
                {item.message ? <p className="mt-1 text-xs text-ink-secondary">{item.message}</p> : null}
                <div className="mt-1 flex flex-wrap gap-2">
                  {item.status === 'uploading' || item.status === 'processing' || item.status === 'queued' ? (
                    <button type="button" className={TINY} onClick={() => cancelItem(item.id)}>
                      取消
                    </button>
                  ) : null}
                  {item.status === 'failed' ? (
                    <button type="button" className={TINY} onClick={() => retryItem(item)}>
                      重试
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
