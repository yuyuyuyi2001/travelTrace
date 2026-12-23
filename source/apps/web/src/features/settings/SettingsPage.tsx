import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  APP_TIMEZONE,
  CATALOG_META,
  RESTORE_CONFIRMATION_PHRASE,
  SETTINGS_MAP_MODES,
  SETTINGS_THEMES,
  VISIT_STATUSES,
  passwordSchema,
  type BackupDto,
  type PhotoDto,
  type RestorePreflightDto,
  type SettingsMapMode,
  type SettingsTheme,
  type VisitDto,
  type VisitStatus,
} from '@mytravel/shared';
import { ContentApiError, SESSION_EXPIRED_EVENT } from '../../lib/contentApi';
import { fetchRuntimeConfig } from '../../lib/api';
import { readSession } from '../../lib/authApi';
import {
  applyRestore,
  backupDownloadUrl,
  createBackup,
  listBackups,
  preflightLocal,
  preflightUpload,
  waitForHealth,
} from '../../lib/backupApi';
import { listPhotos, restorePhoto } from '../../lib/mediaApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { formatAppDateTime, useSettings, useTravel } from '../travel/TravelProvider';

/**
 * 设置页（/settings）：外观与地图、账户、回收站、备份与恢复、目录信息。
 *
 * 约束：
 * - 主题随设置真实应用到 <html data-theme>；地图模式保存后在地图打开时生效。
 * - 不显示真实地图密钥，只显示是否已配置与高德控制台入口。
 * - 修改密码成功后服务端撤销全部会话，清私密缓存并回到登录界面；密码不落任何存储。
 * - 恢复确认摘要明确「恢复后使用备份时的账号密码重新登录」；预检不直接 apply。
 */

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY =
  'rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

const THEME_LABELS: Record<SettingsTheme, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

const MAP_MODE_LABELS: Record<SettingsMapMode, string> = {
  district: '行政区模式',
  standard: '标准地图',
};

function visitStatusLabel(status: VisitStatus): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return '—';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function errorText(error: unknown): string {
  return error instanceof ContentApiError ? error.message : '操作失败，请重试。';
}

/* ------------------------------------------------------------------ *
 * 外观与地图
 * ------------------------------------------------------------------ */

function AppearanceSection() {
  const { api, invalidateTravel } = useTravel();
  const settingsQuery = useSettings();
  const [theme, setTheme] = useState<SettingsTheme>('system');
  const [mapMode, setMapMode] = useState<SettingsMapMode>('district');
  const [defaultVisitStatus, setDefaultVisitStatus] = useState<VisitStatus>('visited');
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error' | 'conflict'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  const settings = settingsQuery.data;
  useEffect(() => {
    if (!settings) {
      return;
    }
    setTheme(settings.theme);
    setMapMode(settings.mapMode);
    setDefaultVisitStatus(settings.defaultVisitStatus);
  }, [settings]);

  const runtimeQuery = useQuery({
    queryKey: ['runtime-config'],
    queryFn: ({ signal }) => fetchRuntimeConfig({ signal }),
  });

  const save = async () => {
    if (!settings) {
      return;
    }
    setStatus('saving');
    setMessage(null);
    try {
      await api.saveSettings({
        expectedRevision: settings.revision,
        theme,
        mapMode,
        defaultVisitStatus,
      });
      invalidateTravel('settings');
      setStatus('saved');
      setMessage('设置已保存，主题已应用。');
    } catch (error) {
      if (error instanceof ContentApiError && error.code === 'REVISION_CONFLICT') {
        setStatus('conflict');
        setMessage('设置已在别处更新，请重新加载后再修改。');
      } else {
        setStatus('error');
        setMessage(errorText(error));
      }
    }
  };

  return (
    <section className={CARD} aria-labelledby="settings-appearance">
      <h2 id="settings-appearance" className="text-lg font-medium">
        外观与地图
      </h2>
      {settingsQuery.isLoading ? (
        <p className="mt-2 text-sm text-ink-secondary" aria-busy="true">
          正在加载设置…
        </p>
      ) : settingsQuery.isError ? (
        <div className="mt-2" role="alert">
          <p className="text-sm text-danger">
            {settingsQuery.error instanceof ContentApiError ? settingsQuery.error.message : '加载设置失败。'}
          </p>
          <button type="button" className={`mt-2 ${SECONDARY}`} onClick={() => void settingsQuery.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">主题</span>
            <select className={FIELD} value={theme} onChange={(event) => setTheme(event.target.value as SettingsTheme)}>
              {SETTINGS_THEMES.map((value) => (
                <option key={value} value={value}>
                  {THEME_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">地图模式</span>
            <select className={FIELD} value={mapMode} onChange={(event) => setMapMode(event.target.value as SettingsMapMode)}>
              {SETTINGS_MAP_MODES.map((value) => (
                <option key={value} value={value}>
                  {MAP_MODE_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">默认访问状态</span>
            <select
              className={FIELD}
              value={defaultVisitStatus}
              onChange={(event) => setDefaultVisitStatus(event.target.value as VisitStatus)}
            >
              {VISIT_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {visitStatusLabel(value)}
                </option>
              ))}
            </select>
          </label>
          <div>
            <button type="button" className={PRIMARY} disabled={status === 'saving'} onClick={() => void save()}>
              {status === 'saving' ? '正在保存…' : '保存设置'}
            </button>
          </div>
          {message ? (
            <p
              className={`text-sm ${status === 'error' || status === 'conflict' ? 'text-danger' : 'text-ink-secondary'}`}
              role={status === 'error' || status === 'conflict' ? 'alert' : 'status'}
            >
              {message}
            </p>
          ) : null}
        </div>
      )}

      <div className="mt-4 rounded-[10px] border border-line bg-surface-muted p-3 text-sm">
        <h3 className="font-medium">地图配置状态</h3>
        {runtimeQuery.isLoading ? (
          <p className="mt-1 text-ink-secondary" aria-busy="true">
            正在检查…
          </p>
        ) : runtimeQuery.isError || !runtimeQuery.data ? (
          <p className="mt-1 text-ink-secondary">无法读取地图配置状态，请稍后重试。</p>
        ) : (
          <ul className="mt-1 flex flex-col gap-1 text-ink-secondary">
            <li>
              地图服务：{runtimeQuery.data.configured ? '配置已就绪' : '尚未配置，不可用'}
            </li>
            <li>
              安全密钥：{runtimeQuery.data.securityJscodeConfigured ? '已在服务端配置' : '未配置'}
            </li>
          </ul>
        )}
        <a
          className="mt-2 inline-block text-accent underline"
          href="https://console.amap.com/"
          target="_blank"
          rel="noreferrer"
        >
          前往高德开放平台控制台
        </a>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 账户
 * ------------------------------------------------------------------ */

function AccountSection() {
  const { api, session } = useTravel();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setError(null);
    setNotice(null);
    const parsed = passwordSchema.safeParse(newPassword);
    if (!parsed.success) {
      setError('新密码需为 12–128 个字符。');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setSubmitting(true);
    try {
      await api.changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice('密码已修改，请使用新密码重新登录。');
      // 服务端已撤销全部会话：清私密缓存并回到登录界面。
      timerRef.current = window.setTimeout(() => {
        window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
      }, 1200);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className={CARD} aria-labelledby="settings-account">
      <h2 id="settings-account" className="text-lg font-medium">
        账户
      </h2>
      <p className="mt-2 text-sm text-ink-secondary">用户名：{session.user.username}</p>
      <form className="mt-3 flex flex-col gap-3" onSubmit={onSubmit} noValidate>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">当前密码</span>
          <input
            type="password"
            autoComplete="current-password"
            className={FIELD}
            value={currentPassword}
            disabled={submitting}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            className={FIELD}
            value={newPassword}
            disabled={submitting}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">确认新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            className={FIELD}
            value={confirmPassword}
            disabled={submitting}
            onChange={(event) => setConfirmPassword(event.target.value)}
          />
        </label>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-ink-secondary">
            {notice}
          </p>
        ) : null}
        <div>
          <button type="submit" className={PRIMARY} disabled={submitting}>
            {submitting ? '正在修改…' : '修改密码'}
          </button>
        </div>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 回收站
 * ------------------------------------------------------------------ */

function TrashSection() {
  const { api, invalidateTravel } = useTravel();
  const csrfToken = api.csrfToken;
  const visitsQuery = useQuery({
    queryKey: ['visits', 'trash'],
    queryFn: ({ signal }) => api.listVisits({ deleted: true, lifecycle: 'all' }, { signal }),
  });
  const photosQuery = useQuery({
    queryKey: ['photos', 'trash'],
    queryFn: ({ signal }) => listPhotos({ deleted: true }, { signal }),
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const restoreVisitItem = async (visit: VisitDto) => {
    setBusyId(visit.id);
    setError(null);
    try {
      await api.restoreVisit(visit.id, { expectedRevision: visit.revision });
      invalidateTravel('visits', 'city', 'cities', 'timeline', 'stats', 'photos');
      await Promise.all([visitsQuery.refetch(), photosQuery.refetch()]);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusyId(null);
    }
  };

  const restorePhotoItem = async (photo: PhotoDto) => {
    setBusyId(photo.id);
    setError(null);
    try {
      await restorePhoto(photo.id, { expectedRevision: photo.revision }, { csrfToken });
      invalidateTravel('photos', 'city', 'cities', 'visits', 'stats');
      await Promise.all([visitsQuery.refetch(), photosQuery.refetch()]);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusyId(null);
    }
  };

  const visits = visitsQuery.data ?? [];
  const photos = photosQuery.data ?? [];

  return (
    <section className={CARD} aria-labelledby="settings-trash">
      <h2 id="settings-trash" className="text-lg font-medium">
        回收站
      </h2>
      <p className="mt-1 text-sm text-ink-secondary">
        删除的旅行与照片会保留在这里，原图仍保留在服务器，可随时恢复；此处不提供永久清理。
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <h3 className="mt-3 text-sm font-medium">已删除的旅行（{visits.length}）</h3>
      {visitsQuery.isLoading ? (
        <p className="mt-1 text-sm text-ink-secondary" aria-busy="true">
          正在加载…
        </p>
      ) : visits.length === 0 ? (
        <p className="mt-1 text-sm text-ink-secondary">没有已删除的旅行。</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {visits.map((visit) => (
            <li key={visit.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line bg-surface-muted p-2">
              <span className="text-sm text-ink">
                {visit.title} · {visit.regionName}
                {visit.deletedAt ? ` · 删除于 ${formatAppDateTime(visit.deletedAt)}` : ''}
              </span>
              <button
                type="button"
                className={SECONDARY}
                disabled={busyId === visit.id}
                onClick={() => void restoreVisitItem(visit)}
              >
                恢复
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3 className="mt-4 text-sm font-medium">已删除的照片（{photos.length}）</h3>
      {photosQuery.isLoading ? (
        <p className="mt-1 text-sm text-ink-secondary" aria-busy="true">
          正在加载…
        </p>
      ) : photos.length === 0 ? (
        <p className="mt-1 text-sm text-ink-secondary">没有已删除的照片。</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {photos.map((photo) => (
            <li key={photo.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line bg-surface-muted p-2">
              <span className="text-sm text-ink">
                {photo.originalFilename || photo.id}
                {photo.deletedAt ? ` · 删除于 ${formatAppDateTime(photo.deletedAt)}` : ''}
              </span>
              <button
                type="button"
                className={SECONDARY}
                disabled={busyId === photo.id}
                onClick={() => void restorePhotoItem(photo)}
              >
                恢复
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 备份
 * ------------------------------------------------------------------ */

function BackupSection() {
  const { api } = useTravel();
  const csrfToken = api.csrfToken;
  const backupsQuery = useQuery({
    queryKey: ['backups'],
    queryFn: ({ signal }) => listBackups({ signal }),
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.status === 'queued' || item.status === 'running') ? 2000 : false,
  });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      await createBackup({ csrfToken });
      await backupsQuery.refetch();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setCreating(false);
    }
  };

  const backups = backupsQuery.data ?? [];

  return (
    <section className={CARD} aria-labelledby="settings-backup">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="settings-backup" className="text-lg font-medium">
          备份
        </h2>
        <button type="button" className={PRIMARY} disabled={creating} onClick={() => void create()}>
          {creating ? '正在创建…' : '生成备份'}
        </button>
      </div>
      <p className="mt-1 text-sm text-ink-secondary">
        备份包含数据库、原图与地区目录快照；下载链接为私密同源地址，不携带任何令牌。
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {backupsQuery.isLoading ? (
        <p className="mt-2 text-sm text-ink-secondary" aria-busy="true">
          正在加载备份列表…
        </p>
      ) : backups.length === 0 ? (
        <p className="mt-2 text-sm text-ink-secondary">还没有备份。</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {backups.map((backup) => (
            <li key={backup.id} className="rounded-[10px] border border-line bg-surface-muted p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-ink">
                  {formatAppDateTime(backup.createdAt)} · {backupStatusLabel(backup)}
                </span>
                {backup.status === 'ready' ? (
                  <a className={SECONDARY} href={backupDownloadUrl(backup.id)}>
                    下载
                  </a>
                ) : null}
              </div>
              <p className="mt-1 text-xs text-ink-secondary">
                大小：{formatBytes(backup.byteSize)} · 原图：{backup.recordCounts?.photos ?? 0} 张 · 文件：
                {backup.fileCount ?? '—'}
                {backup.errorCode ? ` · 错误：${backup.errorCode}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function backupStatusLabel(backup: BackupDto): string {
  switch (backup.status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '生成中';
    case 'ready':
      return '已完成';
    case 'failed':
      return '失败';
  }
}

/* ------------------------------------------------------------------ *
 * 恢复
 * ------------------------------------------------------------------ */

type RestorePhase = 'idle' | 'restarting' | 'done';

function RestoreSection() {
  const { api, invalidateTravel } = useTravel();
  const csrfToken = api.csrfToken;
  const backupsQuery = useQuery({
    queryKey: ['backups'],
    queryFn: ({ signal }) => listBackups({ signal }),
  });

  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [preflight, setPreflight] = useState<RestorePreflightDto | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [localBackupId, setLocalBackupId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [phase, setPhase] = useState<RestorePhase>('idle');
  const [restartMessage, setRestartMessage] = useState<string | null>(null);

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0] ?? null;
    setFile(selected);
    setPreflight(null);
    setPreflightError(null);
    setConfirmed(false);
    setConfirmText('');
  };

  const runUploadPreflight = async () => {
    if (!file) {
      return;
    }
    setUploading(true);
    setUploadPercent(0);
    setPreflightError(null);
    try {
      const result = await preflightUpload({
        file,
        filename: file.name,
        csrfToken,
        onProgress: (loaded, total) => {
          if (total > 0) {
            setUploadPercent(Math.min(100, Math.round((loaded / total) * 100)));
          }
        },
      });
      setPreflight(result);
    } catch (error) {
      setPreflightError(errorText(error));
    } finally {
      setUploading(false);
    }
  };

  const runLocalPreflight = async () => {
    if (!localBackupId) {
      return;
    }
    setPreflightError(null);
    try {
      const result = await preflightLocal(localBackupId, { csrfToken });
      setPreflight(result);
    } catch (error) {
      setPreflightError(errorText(error));
    }
  };

  const submitRestore = async () => {
    if (!preflight) {
      return;
    }
    setApplying(true);
    setApplyError(null);
    try {
      await applyRestore(
        {
          preflightId: preflight.id,
          token: preflight.token,
          confirmation: RESTORE_CONFIRMATION_PHRASE,
        },
        { csrfToken },
      );
      setPhase('restarting');
      setRestartMessage('已提交恢复，服务器正在重启并应用备份，请稍候…');
      const healthy = await waitForHealth();
      if (!healthy) {
        setPhase('idle');
        setRestartMessage(null);
        setApplyError('等待服务器重启超时。恢复可能仍在进行，请稍后刷新页面确认；如仍不可用可重试。');
        return;
      }
      // 恢复后的数据库包含备份时的账户；当前会话通常已失效，回到登录界面。
      let sessionValid = false;
      try {
        sessionValid = (await readSession()) !== null;
      } catch {
        sessionValid = false;
      }
      if (!sessionValid) {
        setPhase('done');
        setRestartMessage('恢复已应用。请使用备份时的账号密码重新登录。');
        window.setTimeout(() => window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT)), 2500);
      } else {
        invalidateTravel();
        setPhase('done');
        setRestartMessage('恢复已应用，服务器已重启。');
      }
    } catch (error) {
      setApplyError(errorText(error));
    } finally {
      setApplying(false);
    }
  };

  const readyBackups = (backupsQuery.data ?? []).filter((backup) => backup.status === 'ready');
  const delta = useMemo(() => {
    if (!preflight) {
      return null;
    }
    return {
      regions: preflight.counts.regions - preflight.currentCounts.regions,
      visits: preflight.counts.visits - preflight.currentCounts.visits,
      photos: preflight.counts.photos - preflight.currentCounts.photos,
    };
  }, [preflight]);

  const confirmEnabled =
    confirmed && confirmText.trim() === RESTORE_CONFIRMATION_PHRASE && preflight !== null && !applying;

  return (
    <section className={CARD} aria-labelledby="settings-restore">
      <h2 id="settings-restore" className="text-lg font-medium">
        恢复
      </h2>
      <p className="mt-1 text-sm text-ink-secondary">
        先做预检验证备份包，再显式确认后提交恢复。恢复会替换当前数据库，并会保留可回退材料。
      </p>

      <div className="mt-3 flex flex-col gap-2">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">上传备份 ZIP 预检</span>
          <input type="file" accept=".zip,application/zip" className={FIELD} disabled={uploading} onChange={onFileChange} />
        </label>
        {uploading ? (
          <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted" aria-hidden="true">
            <div className="h-2 rounded-full bg-accent" style={{ width: `${uploadPercent}%` }} />
          </div>
        ) : null}
        <div>
          <button
            type="button"
            className={SECONDARY}
            disabled={!file || uploading}
            onClick={() => void runUploadPreflight()}
          >
            {uploading ? `上传中 ${uploadPercent}%` : '上传并预检'}
          </button>
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">或使用已有备份预检</span>
          <select className={FIELD} value={localBackupId} onChange={(event) => setLocalBackupId(event.target.value)}>
            <option value="">选择一个已完成备份</option>
            {readyBackups.map((backup) => (
              <option key={backup.id} value={backup.id}>
                {formatAppDateTime(backup.createdAt)} · {formatBytes(backup.byteSize)}
              </option>
            ))}
          </select>
        </label>
        <div>
          <button type="button" className={SECONDARY} disabled={!localBackupId} onClick={() => void runLocalPreflight()}>
            预检该备份
          </button>
        </div>
      </div>

      {preflightError ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {preflightError}
        </p>
      ) : null}

      {preflight ? (
        <div className="mt-3 rounded-[10px] border border-line bg-surface-muted p-3 text-sm">
          <h3 className="font-medium">预检结果</h3>
          <ul className="mt-1 flex flex-col gap-1 text-ink-secondary">
            <li>
              原图：{preflight.counts.photos} 张（当前 {preflight.currentCounts.photos}，差异 {delta?.photos ?? 0}）
            </li>
            <li>
              旅行：{preflight.counts.visits} 条（当前 {preflight.currentCounts.visits}，差异 {delta?.visits ?? 0}）
            </li>
            <li>
              城市：{preflight.counts.regions} 个（当前 {preflight.currentCounts.regions}，差异 {delta?.regions ?? 0}）
            </li>
            <li>
              体积：压缩 {formatBytes(preflight.bytes.compressed)} · 解包 {formatBytes(preflight.bytes.unpacked)} · 文件{' '}
              {preflight.bytes.files}
            </li>
            <li>有效期至：{formatAppDateTime(preflight.expiresAt)}（过期需重新预检）</li>
          </ul>
          {preflight.warnings.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-1 text-xs text-danger" role="alert">
              {preflight.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          ) : null}

          <p className="mt-3 text-sm text-ink">
            确认恢复会替换当前数据；<strong>恢复后请使用备份时的账号密码重新登录</strong>，当前密码与登录状态可能不再有效。
          </p>
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={applying}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            我已了解恢复会替换当前数据
          </label>
          <label className="mt-2 flex flex-col gap-1 text-sm">
            <span>请输入「{RESTORE_CONFIRMATION_PHRASE}」以确认</span>
            <input
              type="text"
              className={FIELD}
              value={confirmText}
              disabled={applying}
              onChange={(event) => setConfirmText(event.target.value)}
            />
          </label>
          <div className="mt-3">
            <button type="button" className={PRIMARY} disabled={!confirmEnabled} onClick={() => void submitRestore()}>
              {applying ? '正在提交…' : '提交恢复'}
            </button>
          </div>
        </div>
      ) : null}

      {applyError ? (
        <div className="mt-2" role="alert">
          <p className="text-sm text-danger">{applyError}</p>
          <p className="mt-1 text-xs text-ink-secondary">
            若服务器正在重启，请稍后刷新页面；如恢复未生效，可重新预检并再次提交。
          </p>
        </div>
      ) : null}

      {restartMessage ? (
        <p className="mt-2 text-sm text-ink-secondary" role="status">
          {restartMessage}
        </p>
      ) : null}
      {phase === 'done' ? (
        <button
          type="button"
          className={`mt-2 ${SECONDARY}`}
          onClick={() => window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))}
        >
          返回登录
        </button>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 目录与时区
 * ------------------------------------------------------------------ */

function InfoSection() {
  return (
    <section className={CARD} aria-labelledby="settings-info">
      <h2 id="settings-info" className="text-lg font-medium">
        目录与时区
      </h2>
      <ul className="mt-2 flex flex-col gap-1 text-sm text-ink-secondary">
        <li>
          地区目录：{CATALOG_META.totalCities} 个大陆城市记录单元（版本 {CATALOG_META.version}）
        </li>
        <li>
          来源：{CATALOG_META.sourceVersion} · {CATALOG_META.license}
        </li>
        <li>时区：{APP_TIMEZONE}</li>
        <li>存储容量：服务器未提供查询接口，此处不显示估算值。</li>
      </ul>
    </section>
  );
}

export function SettingsPage() {
  return (
    <div className="flex flex-col gap-4 pb-24 md:pb-4">
      <h1 className="text-xl font-semibold tracking-tight">设置</h1>
      <AppearanceSection />
      <AccountSection />
      <TrashSection />
      <BackupSection />
      <RestoreSection />
      <InfoSection />
    </div>
  );
}
