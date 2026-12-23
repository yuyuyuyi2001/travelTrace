import { useCallback, useEffect, useRef, useState, type TouchEvent } from 'react';
import type { PhotoDto } from '@mytravel/shared';
import { photoFileUrl } from '../../lib/contentApi';
import { formatAppDateTime } from '../travel/TravelProvider';

/**
 * 全屏灯箱：查看单张原图/展示图。
 *
 * 无障碍与交互：
 * - role=dialog + aria-modal；打开时焦点进入关闭按钮，关闭后恢复到原焦点。
 * - Esc 关闭，← → 切换，触控左右滑动切换，可放大/还原。
 * - 背景锁定滚动；缩放不隐藏退出按钮（固定在视口顶部）。
 * - 只展示拍摄时间（墙钟）与说明；不显示 GPS 坐标或其它 EXIF 细节。
 */

export interface LightboxProps {
  readonly photos: readonly PhotoDto[];
  readonly index: number;
  readonly onClose: () => void;
  readonly onIndexChange: (index: number) => void;
}

const CONTROL =
  'rounded-[8px] border border-white/40 bg-black/40 px-3 py-1.5 text-sm text-white hover:bg-black/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-50';

/** 拍摄时间墙钟展示：把 YYYY-MM-DDTHH:mm:ss 显示为 YYYY-MM-DD HH:mm:ss。 */
function takenDisplay(takenLocal: string | null): string {
  if (!takenLocal) {
    return '未记录拍摄时间';
  }
  return takenLocal.replace('T', ' ');
}

export function Lightbox({ photos, index, onClose, onIndexChange }: LightboxProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const [zoomed, setZoomed] = useState(false);

  const photo: PhotoDto | undefined = photos[index];
  const count = photos.length;

  const goPrev = useCallback(() => {
    if (count > 0) {
      onIndexChange((index - 1 + count) % count);
    }
  }, [count, index, onIndexChange]);
  const goNext = useCallback(() => {
    if (count > 0) {
      onIndexChange((index + 1) % count);
    }
  }, [count, index, onIndexChange]);

  // 焦点进入与恢复。
  useEffect(() => {
    restoreFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;
    closeRef.current?.focus();
    return () => {
      restoreFocusRef.current?.focus?.();
    };
  }, []);

  // 背景滚动锁定。
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  // 键盘：Esc 关闭，← → 切换。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [goNext, goPrev, onClose]);

  // 切换照片时还原缩放。
  useEffect(() => {
    setZoomed(false);
  }, [index]);

  if (!photo) {
    return null;
  }

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    touchStartXRef.current = event.touches[0]?.clientX ?? null;
  };
  const onTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchStartXRef.current;
    touchStartXRef.current = null;
    if (start === null) {
      return;
    }
    const end = event.changedTouches[0]?.clientX ?? start;
    const delta = end - start;
    if (Math.abs(delta) < 40) {
      return;
    }
    if (delta > 0) {
      goPrev();
    } else {
      goNext();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-black/90 text-white"
      role="dialog"
      aria-modal="true"
      aria-label="照片查看"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <div className="flex items-center justify-between gap-2 p-3">
        <div className="min-w-0 flex-1 text-xs text-white/80">
          <p className="truncate">{takenDisplay(photo.takenLocal)}</p>
          <p className="truncate">上传时间：{formatAppDateTime(photo.createdAt)}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {count > 1 ? (
            <span className="text-xs text-white/70">
              {index + 1} / {count}
            </span>
          ) : null}
          <button
            type="button"
            className={CONTROL}
            onClick={() => setZoomed((value) => !value)}
            aria-pressed={zoomed}
          >
            {zoomed ? '还原' : '放大'}
          </button>
          <a
            className={CONTROL}
            href={photoFileUrl(photo.id, 'original')}
            download={photo.originalFilename || `${photo.id}`}
          >
            下载原图
          </a>
          <button ref={closeRef} type="button" className={CONTROL} onClick={onClose} aria-label="关闭">
            关闭
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-3 pb-3">
        <img
          src={photoFileUrl(photo.id, 'display')}
          alt={photo.caption ?? photo.originalFilename ?? '照片'}
          className={`max-h-full max-w-full object-contain transition-transform ${zoomed ? 'scale-150 cursor-zoom-out' : 'cursor-zoom-in'}`}
          onClick={() => setZoomed((value) => !value)}
        />
      </div>

      {count > 1 ? (
        <div className="flex items-center justify-center gap-3 pb-4">
          <button type="button" className={CONTROL} onClick={goPrev}>
            上一张
          </button>
          <button type="button" className={CONTROL} onClick={goNext}>
            下一张
          </button>
        </div>
      ) : null}

      {photo.caption ? (
        <p className="mx-auto max-w-2xl px-4 pb-4 text-center text-sm text-white/90">{photo.caption}</p>
      ) : null}
    </div>
  );
}
