import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  TRAVEL_TYPES,
  VISIT_STATUSES,
  businessDateBounds,
  businessDateDisplay,
  emptyRichBody,
  richBodyToPlainText,
  searchCatalogCities,
  type BusinessDate,
  type CatalogCity,
  type RichBody,
  type TravelType,
  type VisitDto,
  type VisitStatus,
} from '@mytravel/shared';
import { ContentApiError } from '../../lib/contentApi';
import { STATUS_TOKENS, type MapStatus } from '../map/districtStatus';
import { useCities, useSettings, useTravel } from './TravelProvider';
import { DateFields } from './DateFields';
import { RichTextEditor } from './RichTextEditor';
import { PhotoAlbum } from '../photos/PhotoAlbum';

/* ------------------------------------------------------------------ *
 * 本地表单模型
 * ------------------------------------------------------------------ */

interface FormState {
  readonly title: string;
  readonly startDate: BusinessDate;
  readonly endDate: BusinessDate;
  readonly visitStatus: VisitStatus;
  readonly travelType: TravelType;
  readonly body: RichBody;
}

interface CityState {
  readonly regionId: string | null;
  readonly adcode: string | null;
  readonly name: string;
  readonly provinceName: string | null;
}

type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict';

const TRAVEL_TYPE_LABELS: Record<TravelType, string> = {
  leisure: '休闲',
  business: '商务',
  family: '家庭',
  other: '其他',
};

const CARD = 'rounded-[14px] border border-line bg-surface p-4';
const FIELD =
  'rounded-[8px] border border-line bg-surface px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const SECONDARY =
  'rounded-[10px] border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY =
  'rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';

function statusLabel(status: VisitStatus): string {
  return STATUS_TOKENS[status as MapStatus].label;
}

/** 与 shared refineVisitDates 一致：结束已知要求开始已知，且范围不倒置。 */
function dateRangeValid(start: BusinessDate, end: BusinessDate): boolean {
  const startBounds = businessDateBounds(start);
  const endBounds = businessDateBounds(end);
  if (endBounds !== null && startBounds === null) {
    return false;
  }
  if (startBounds && endBounds && endBounds.end < startBounds.start) {
    return false;
  }
  return true;
}

function dateRangeDisplay(start: BusinessDate, end: BusinessDate): string {
  const startLabel = businessDateDisplay(start);
  if (end.precision === 'unknown') {
    return startLabel;
  }
  const endLabel = businessDateDisplay(end);
  return endLabel === startLabel ? startLabel : `${startLabel} – ${endLabel}`;
}

function toPayload(form: FormState) {
  return {
    title: form.title.trim(),
    startDate: form.startDate,
    endDate: form.endDate,
    visitStatus: form.visitStatus,
    travelType: form.travelType,
    body: form.body,
  };
}

function payloadSignature(form: FormState): string {
  return JSON.stringify(toPayload(form));
}

/**
 * 旅行编辑器：/visits/new?regionId=|?adcode= 与 /visits/:id/edit。
 *
 * 关键行为：
 * - 首次「有效编辑」（标题非空、日期合法、已选城市）才创建草稿旅行，随后 replace 到 /visits/:id/edit；
 *   不因打开页面就创建空旅行。
 * - 自动保存：输入停止 1000ms 后串行保存，不并发覆盖。
 *   - 未发布草稿旅行：PATCH /visits/:id（lifecycle draft），返回后更新 revision；
 *   - 已发布旅行：PUT /visits/:id/draft（只内容，不改 published/lifecycle），返回后更新草稿 revision。
 * - 409 立即停止自动写入，绝不静默覆盖他人或强行 reload 覆盖用户正在写的文字。
 * - 发布前等待进行中的保存结束，用最新表单内容 PATCH lifecycle=published + expectedRevision。
 * - 未保存内容用 DataRouter 的 useBlocker + beforeunload 提示；自有 replace 不触发循环提示。
 */
export function VisitEditor() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { api, invalidateTravel } = useTravel();
  const citiesQuery = useCities();
  const settingsQuery = useSettings();

  const cities = citiesQuery.data ?? [];

  // 仅用于新建页的初始城市（来自查询参数）。
  const initialCityRef = useRef<CityState | null | undefined>(undefined);
  if (initialCityRef.current === undefined) {
    const queryRegionId = searchParams.get('regionId');
    const queryAdcode = searchParams.get('adcode');
    const queryName = searchParams.get('name');
    const queryProvince = searchParams.get('province');
    initialCityRef.current =
      queryRegionId || queryAdcode
        ? {
            regionId: queryRegionId,
            adcode: queryAdcode,
            name: queryName ?? '',
            provinceName: queryProvince,
          }
        : null;
  }

  const [reloadToken, setReloadToken] = useState(0);
  const [loading, setLoading] = useState(Boolean(id));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadedFromDraft, setLoadedFromDraft] = useState(false);

  const [form, setForm] = useState<FormState>(() => ({
    title: '',
    startDate: { precision: 'unknown' },
    endDate: { precision: 'unknown' },
    visitStatus: settingsQuery.data?.defaultVisitStatus ?? 'visited',
    travelType: 'leisure',
    body: emptyRichBody(),
  }));
  const formRef = useRef(form);
  const [city, setCity] = useState<CityState | null>(() => (id ? null : (initialCityRef.current ?? null)));
  const cityRef = useRef(city);

  const [visit, setVisit] = useState<VisitDto | null>(null);
  const visitRef = useRef<VisitDto | null>(null);
  const baseRevisionRef = useRef(0);
  const draftRevisionRef = useRef(0);
  const savedContentRef = useRef(payloadSignature(form));

  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // 相册上传忙碌：合并进本编辑器唯一的导航阻断器，不额外注册第二个 useBlocker。
  const [uploadBusy, setUploadBusy] = useState(false);
  const uploadBusyRef = useRef(false);

  const [cityQuery, setCityQuery] = useState('');
  const [showCitySearch, setShowCitySearch] = useState(false);

  const conflictRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const statusTouchedRef = useRef(false);
  const unmountedRef = useRef(false);
  const allowNavRef = useRef(false);
  // 串行自动保存：saveLoopRef 表示当前保存循环（含排队中的最新版本），可被 await。
  const saveLoopRef = useRef<Promise<void> | null>(null);
  const saveRequestedRef = useRef(false);
  // 发布在途：阻止并发自动保存与重复发布。
  const publishInFlightRef = useRef(false);
  // 编辑会话代次：切换 id / 显式重载时递增，令迟到响应不再写状态或导航。
  const epochRef = useRef(0);
  // 自有 new→edit 跳转目标 id：该 id 的加载不覆盖本地最新表单与城市。
  const selfEditIdRef = useRef<string | null>(null);

  const applyForm = useCallback((next: FormState) => {
    formRef.current = next;
    setForm(next);
  }, []);
  const applyCity = useCallback((next: CityState | null) => {
    cityRef.current = next;
    setCity(next);
  }, []);

  const resolveRegionId = useCallback(
    async (target: CityState): Promise<string> => {
      if (target.regionId) {
        return target.regionId;
      }
      if (!target.adcode) {
        throw new Error('城市信息不完整');
      }
      const record = await api.ensureCity({
        adcode: target.adcode,
        name: target.name,
        ...(target.provinceName ? { provinceName: target.provinceName } : {}),
      });
      // 仅当用户未在等待期间更换城市时才回填 regionId，绝不覆盖用户新选择的城市。
      if (cityRef.current === target) {
        applyCity({ ...target, regionId: record.regionId });
      }
      invalidateTravel('cities');
      return record.regionId;
    },
    [api, applyCity, invalidateTravel],
  );

  // 单次保存：读取当前最新快照并串行提交；迟到响应受 epoch/卸载保护。
  const performSaveOnce = useCallback(async (): Promise<void> => {
    if (conflictRef.current) {
      return;
    }
    const snapshot = formRef.current;
    const citySnapshot = cityRef.current;
    if (!snapshot.title.trim() || !dateRangeValid(snapshot.startDate, snapshot.endDate) || !citySnapshot) {
      setSaveStatus((prev) => (prev === 'conflict' ? prev : 'pending'));
      return;
    }
    const epoch = epochRef.current;
    const snapshotSig = payloadSignature(snapshot);
    setSaveStatus('saving');
    setSaveError(null);
    try {
      const regionId = await resolveRegionId(citySnapshot);
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      const current = visitRef.current;
      if (!current) {
        setCreating(true);
        const created = await api.createVisit({ regionId, ...toPayload(snapshot), lifecycle: 'draft' });
        if (epoch !== epochRef.current || unmountedRef.current) {
          return;
        }
        visitRef.current = created;
        baseRevisionRef.current = created.revision;
        savedContentRef.current = snapshotSig;
        setVisit(created);
        setLoadedFromDraft(false);
        allowNavRef.current = true;
        // 自有 new→edit：同一草稿、同一最新表单，加载 effect 不再用服务器快照覆盖。
        selfEditIdRef.current = created.id;
        navigate(`/visits/${created.id}/edit`, { replace: true });
      } else if (current.lifecycle === 'draft') {
        const updated = await api.updateVisit(current.id, {
          regionId,
          ...toPayload(snapshot),
          lifecycle: 'draft',
          expectedRevision: baseRevisionRef.current,
        });
        if (epoch !== epochRef.current || unmountedRef.current) {
          return;
        }
        visitRef.current = updated;
        baseRevisionRef.current = updated.revision;
        savedContentRef.current = snapshotSig;
        setVisit(updated);
      } else {
        const draft = await api.saveVisitDraft(current.id, {
          baseRevision: baseRevisionRef.current,
          expectedDraftRevision: draftRevisionRef.current,
          payload: toPayload(snapshot),
        });
        if (epoch !== epochRef.current || unmountedRef.current) {
          return;
        }
        draftRevisionRef.current = draft.revision;
        savedContentRef.current = snapshotSig;
      }
      // 仅当当前内容确实等于已保存内容时才显示「已保存」，否则保持待保存（排队中）。
      const upToDate = payloadSignature(formRef.current) === snapshotSig;
      setSaveStatus((prev) => {
        if (prev === 'conflict') {
          return prev;
        }
        return upToDate ? 'saved' : 'pending';
      });
      setSaveError(null);
    } catch (error) {
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      if (error instanceof ContentApiError && error.code === 'REVISION_CONFLICT') {
        conflictRef.current = true;
        setSaveStatus('conflict');
        setSaveError('草稿已在其他设备更新，自动保存已停止。可复制文字或重新载入后再继续。');
      } else {
        setSaveStatus('error');
        setSaveError(error instanceof ContentApiError ? error.message : '保存失败，请重试。');
      }
    } finally {
      setCreating(false);
    }
  }, [api, navigate, resolveRegionId]);

  // 串行保存循环：保存期间的新编辑置位 saveRequested，循环结束后再保存最新版，绝不并发覆盖。
  const runSaveLoop = useCallback(async (): Promise<void> => {
    try {
      while (saveRequestedRef.current && !conflictRef.current && !publishInFlightRef.current) {
        saveRequestedRef.current = false;
        await performSaveOnce();
      }
    } finally {
      saveLoopRef.current = null;
    }
  }, [performSaveOnce]);

  /** 请求一次串行保存；返回的 promise 在「在途 + 排队」全部完成后 resolve。 */
  const requestSave = useCallback((): Promise<void> => {
    if (conflictRef.current || publishInFlightRef.current) {
      return saveLoopRef.current ?? Promise.resolve();
    }
    saveRequestedRef.current = true;
    let loop = saveLoopRef.current;
    if (!loop) {
      loop = runSaveLoop();
      saveLoopRef.current = loop;
    }
    return loop;
  }, [runSaveLoop]);

  const scheduleSave = useCallback(() => {
    if (conflictRef.current) {
      return;
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void requestSave();
    }, 1000);
    // 任何新编辑都视为待保存，即便上一次已显示「已保存」。
    setSaveStatus((prev) => (prev === 'conflict' ? prev : 'pending'));
  }, [requestSave]);

  const updateForm = useCallback(
    (patch: Partial<FormState>) => {
      applyForm({ ...formRef.current, ...patch });
      scheduleSave();
    },
    [applyForm, scheduleSave],
  );

  // 加载既有旅行 + 服务器草稿。
  useEffect(() => {
    if (!id) {
      setLoading(false);
      return;
    }
    if (selfEditIdRef.current === id && visitRef.current?.id === id) {
      // 自有 new→edit：沿用同一草稿与最新本地表单，不用服务器快照覆盖。
      setLoading(false);
      return;
    }
    selfEditIdRef.current = null;
    const epoch = (epochRef.current += 1);
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setNotFound(false);
    void (async () => {
      try {
        const loadedVisit = await api.readVisit(id, { signal: controller.signal });
        const draft = await api.readVisitDraft(id, { signal: controller.signal });
        if (cancelled || epoch !== epochRef.current) {
          return;
        }
        visitRef.current = loadedVisit;
        baseRevisionRef.current = loadedVisit.revision;
        draftRevisionRef.current = draft?.revision ?? 0;
        const source = draft
          ? draft.payload
          : {
              title: loadedVisit.title,
              startDate: loadedVisit.startDate,
              endDate: loadedVisit.endDate,
              visitStatus: loadedVisit.visitStatus,
              travelType: loadedVisit.travelType,
              body: loadedVisit.body,
            };
        const nextForm: FormState = {
          title: source.title,
          startDate: source.startDate,
          endDate: source.endDate,
          visitStatus: source.visitStatus,
          travelType: source.travelType,
          body: source.body,
        };
        applyForm(nextForm);
        savedContentRef.current = payloadSignature(nextForm);
        setVisit(loadedVisit);
        setLoadedFromDraft(Boolean(draft));
        applyCity({ regionId: loadedVisit.regionId, adcode: null, name: loadedVisit.regionName, provinceName: null });
        conflictRef.current = false;
        setSaveStatus('idle');
        setSaveError(null);
        setLoading(false);
      } catch (error) {
        if (cancelled || epoch !== epochRef.current) {
          return;
        }
        if (error instanceof ContentApiError && error.code === 'NOT_FOUND') {
          setNotFound(true);
        } else {
          setLoadError(error instanceof ContentApiError ? error.message : '加载失败，请重试。');
        }
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [id, api, reloadToken, applyForm, applyCity]);

  // 设置默认状态（用户未手动改过、且是新建时）。
  useEffect(() => {
    if (visitRef.current || statusTouchedRef.current) {
      return;
    }
    const fallback = settingsQuery.data?.defaultVisitStatus;
    if (!fallback || formRef.current.visitStatus === fallback) {
      return;
    }
    applyForm({ ...formRef.current, visitStatus: fallback });
  }, [settingsQuery.data?.defaultVisitStatus, applyForm]);

  // 卸载清理：取消计时器，阻止迟到响应写回。
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  const reloadFromServer = useCallback(() => {
    conflictRef.current = false;
    // 显式重载必须真正读取服务器，即使当前是自有 new→edit 的同一 id。
    selfEditIdRef.current = null;
    setSaveError(null);
    setPublishError(null);
    setCopyNotice(null);
    setReloadToken((token) => token + 1);
  }, []);

  const contentDirty = payloadSignature(form) !== savedContentRef.current;

  const canSave = form.title.trim().length > 0 && dateRangeValid(form.startDate, form.endDate) && city !== null;

  const cityAdcode =
    city?.adcode ?? cities.find((record) => record.regionId === city?.regionId)?.adcode ?? null;
  const cityProvince =
    city?.provinceName ?? cities.find((record) => record.regionId === city?.regionId)?.provinceName ?? null;
  const cityName =
    city?.name || cities.find((record) => record.regionId === city?.regionId)?.name || '';
  const cityDirty = visit !== null && city !== null && (city.regionId ? city.regionId !== visit.regionId : true);

  // 需要提示的未保存修改：正文内容未进服务器草稿，或已发布旅行的城市变更尚未发布。
  const dirty = contentDirty || cityDirty;
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    uploadBusyRef.current = uploadBusy;
  }, [uploadBusy]);

  const cityResults = useMemo(() => searchCatalogCities(cityQuery), [cityQuery]);

  const onSelectCity = (selected: CatalogCity) => {
    applyCity({
      regionId: null,
      adcode: selected.adcode,
      name: selected.name,
      provinceName: selected.provinceName,
    });
    setCityQuery('');
    setShowCitySearch(false);
    scheduleSave();
  };

  // 导航保护：未保存内容或正在上传时阻止路由切换；自有 replace 用 allowNavRef 放行。
  const blocker = useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }) => {
        if (
          allowNavRef.current ||
          (!dirtyRef.current && !uploadBusyRef.current && !publishInFlightRef.current)
        ) {
          return false;
        }
        return (
          currentLocation.pathname + currentLocation.search !==
          nextLocation.pathname + nextLocation.search
        );
      },
      [],
    ),
  );

  useEffect(() => {
    allowNavRef.current = false;
  }, [location.key]);

  useEffect(() => {
    if (!dirty && !uploadBusy && !publishing) {
      return;
    }
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty, uploadBusy, publishing]);

  const copyText = useCallback(async () => {
    const text = richBodyToPlainText(formRef.current.body);
    try {
      await navigator.clipboard.writeText(text);
      setCopyNotice('已复制正文文字。');
    } catch {
      setCopyNotice('无法访问剪贴板，请手动选择正文复制。');
    }
  }, []);

  const publish = useCallback(async () => {
    if (publishInFlightRef.current) {
      return;
    }
    // 冲突未解决前绝不写入，也不放行「无修改返回」，避免覆盖对方草稿。
    if (conflictRef.current) {
      setPublishError('内容存在冲突，请复制正文或重新载入后再发布。');
      return;
    }
    if (uploadBusyRef.current) {
      setPublishError('照片仍在上传，请等待上传完成后再发布。');
      return;
    }
    // 取消尚未触发的自动保存计时器，避免与发布并发。
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    publishInFlightRef.current = true;
    setPublishing(true);
    setPublishError(null);
    const epoch = epochRef.current;
    try {
      // 等待在途串行保存（含排队的最新版本）真正结束，取得同一 id 与最新 revision。
      const inFlight = saveLoopRef.current;
      if (inFlight) {
        await inFlight;
      }
      if (conflictRef.current) {
        setPublishError('内容存在冲突，请复制正文或重新载入后再发布。');
        return;
      }
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      const snapshot = formRef.current;
      const citySnapshot = cityRef.current;
      if (!snapshot.title.trim()) {
        setPublishError('请先填写标题。');
        return;
      }
      if (!citySnapshot) {
        setPublishError('请先选择城市。');
        return;
      }
      if (!dateRangeValid(snapshot.startDate, snapshot.endDate)) {
        setPublishError('开始/结束日期不合法，请检查后再发布。');
        return;
      }
      // 始终按当前草稿提交完整 payload 与 expectedRevision。
      // 已发布旅行的正文只存于独立 draft，savedContentRef 命中只代表草稿已保存，
      // 并不代表已发布正文相同，不能据此跳过真正的发布 PATCH。
      const regionId = await resolveRegionId(citySnapshot);
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      // 保存后再次读取最新归属，确保用同一 id 与最新 revision 提交一次完整内容。
      const latest = visitRef.current;
      const payload = toPayload(snapshot);
      const target = latest
        ? await api.updateVisit(latest.id, {
            regionId,
            ...payload,
            lifecycle: 'published',
            expectedRevision: baseRevisionRef.current,
          })
        : await api.createVisit({ regionId, ...payload, lifecycle: 'published' });
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      conflictRef.current = false;
      savedContentRef.current = payloadSignature(snapshot);
      invalidateTravel('cities', 'city', 'visits', 'timeline', 'stats', 'photos');
      allowNavRef.current = true;
      navigate(`/visits/${target.id}`, { replace: true });
    } catch (error) {
      if (epoch !== epochRef.current || unmountedRef.current) {
        return;
      }
      if (error instanceof ContentApiError && error.code === 'REVISION_CONFLICT') {
        conflictRef.current = true;
        setPublishError('内容已在别处更新，请重新载入后再发布。');
      } else {
        setPublishError(error instanceof ContentApiError ? error.message : '发布失败，请重试。');
      }
    } finally {
      publishInFlightRef.current = false;
      setPublishing(false);
    }
  }, [api, invalidateTravel, navigate, resolveRegionId]);

  if (loading) {
    return (
      <p className="text-sm text-ink-secondary" aria-busy="true">
        正在加载旅行…
      </p>
    );
  }

  if (notFound) {
    return (
      <section className={CARD} role="alert">
        <h1 className="text-lg font-medium">未找到这条旅行</h1>
        <p className="mt-2 text-sm text-ink-secondary">它可能已被删除。</p>
        <Link to="/cities" className={`mt-3 inline-block ${SECONDARY}`}>
          返回城市列表
        </Link>
      </section>
    );
  }

  if (loadError) {
    return (
      <section className={CARD} role="alert">
        <h1 className="text-lg font-medium text-danger">无法加载旅行</h1>
        <p className="mt-2 text-sm text-ink-secondary">{loadError}</p>
        <button type="button" className={`mt-3 ${SECONDARY}`} onClick={reloadFromServer}>
          重试
        </button>
      </section>
    );
  }

  const statusText = (() => {
    switch (saveStatus) {
      case 'pending':
        return '有未保存的修改…';
      case 'saving':
        return '正在保存…';
      case 'saved':
        return cityDirty ? '已保存内容草稿（城市变更将在发布时保存）' : '已保存';
      case 'error':
        return '保存失败';
      case 'conflict':
        return '保存冲突';
      default:
        return '尚未保存';
    }
  })();

  const busy = publishing || creating;

  return (
    <div className="flex flex-col gap-4 pb-24 md:pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {id ? '编辑日记' : '新建旅行'}
          </h1>
          <p className="text-sm text-ink-secondary">
            {visit
              ? visit.lifecycle === 'draft'
                ? '未发布草稿 · 发布后进入时间轴与统计'
                : '已发布 · 修改保存为草稿，发布后生效'
              : '填写标题与城市后自动创建草稿'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={PRIMARY}
            disabled={busy || !canSave || saveStatus === 'conflict'}
            onClick={() => void publish()}
          >
            {publishing ? '正在发布…' : '发布'}
          </button>
        </div>
      </div>

      {loadedFromDraft ? (
        <p className="rounded-[10px] border border-line bg-accent-soft px-3 py-2 text-sm text-accent" role="status">
          已从服务器草稿恢复未发布的修改。
        </p>
      ) : null}

      <section className={CARD} aria-labelledby="visit-basic-title">
        <h2 id="visit-basic-title" className="text-lg font-medium">
          基本信息
        </h2>

        <div className="mt-3 flex flex-col gap-4">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">标题</span>
            <input
              type="text"
              className={FIELD}
              value={form.title}
              maxLength={120}
              disabled={busy}
              placeholder="例如：杭州三日"
              onChange={(event) => updateForm({ title: event.target.value })}
            />
          </label>

          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">城市</span>
            {city ? (
              <div className="flex flex-wrap items-center gap-2 text-sm text-ink">
                <span className="rounded-full bg-surface-muted px-2 py-0.5">
                  {cityName || '已选城市'}
                  {cityProvince ? ` · ${cityProvince}` : ''}
                  {cityAdcode ? ` · ${cityAdcode}` : ''}
                </span>
                <button
                  type="button"
                  className={SECONDARY}
                  disabled={busy}
                  onClick={() => setShowCitySearch((value) => !value)}
                >
                  {showCitySearch ? '收起搜索' : '更换城市'}
                </button>
              </div>
            ) : (
              <p className="text-sm text-ink-secondary">尚未选择城市，请搜索目录中的城市。</p>
            )}

            {showCitySearch || !city ? (
              <div className="flex flex-col gap-2">
                <input
                  type="search"
                  className={FIELD}
                  value={cityQuery}
                  placeholder="搜索城市名称、别名或编码"
                  aria-label="搜索城市"
                  disabled={busy}
                  onChange={(event) => setCityQuery(event.target.value)}
                />
                {cityQuery.trim().length === 0 ? (
                  <p className="text-xs text-ink-secondary">输入关键词后显示匹配的城市。</p>
                ) : cityResults.length === 0 ? (
                  <p className="text-xs text-ink-secondary" role="status">
                    未找到匹配的城市。
                  </p>
                ) : (
                  <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                    {cityResults.map((result) => (
                      <li key={result.adcode}>
                        <button
                          type="button"
                          className="w-full rounded-[8px] px-2 py-1 text-left text-sm text-ink hover:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                          disabled={busy}
                          onClick={() => onSelectCity(result)}
                        >
                          {result.name}
                          <span className="ml-1 text-xs text-ink-secondary">
                            （{result.adcode} · {result.provinceName}
                            {result.scope === 'other' ? ' · 另列记忆' : ''}）
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}

            {cityDirty && visit?.lifecycle === 'published' ? (
              <p className="text-xs text-ink-secondary">
                城市变更将在发布时保存，该旅行的照片会一并移动到新城市。
              </p>
            ) : null}
          </div>

          <DateFields
            label="开始日期"
            value={form.startDate}
            disabled={busy}
            onChange={(value) => updateForm({ startDate: value })}
          />
          <DateFields
            label="结束日期"
            value={form.endDate}
            disabled={busy}
            onChange={(value) => updateForm({ endDate: value })}
          />
          <p className="text-xs text-ink-secondary">当前日期范围：{dateRangeDisplay(form.startDate, form.endDate)}</p>

          <div className="flex flex-wrap gap-4">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">访问状态</span>
              <select
                className={FIELD}
                value={form.visitStatus}
                disabled={busy}
                onChange={(event) => {
                  statusTouchedRef.current = true;
                  updateForm({ visitStatus: event.target.value as VisitStatus });
                }}
              >
                {VISIT_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">旅行类型</span>
              <select
                className={FIELD}
                value={form.travelType}
                disabled={busy}
                onChange={(event) => updateForm({ travelType: event.target.value as TravelType })}
              >
                {TRAVEL_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {TRAVEL_TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </section>

      <section className={CARD} aria-labelledby="visit-body-title">
        <h2 id="visit-body-title" className="text-lg font-medium">
          日记正文
        </h2>
        <div className="mt-3">
          <RichTextEditor
            value={form.body}
            disabled={busy}
            onChange={(body: RichBody) => updateForm({ body })}
          />
        </div>
      </section>

      {visit ? (
        <section className={CARD} aria-labelledby="visit-album-edit-title">
          <h2 id="visit-album-edit-title" className="text-lg font-medium">
            照片
          </h2>
          <p className="mt-1 text-xs text-ink-secondary">
            新旅行会先建立草稿，再上传照片；上传后先显示处理中，服务器处理完成才可查看。
          </p>
          <div className="mt-3">
            <PhotoAlbum regionId={visit.regionId} visitId={visit.id} onBusyChange={setUploadBusy} />
          </div>
        </section>
      ) : null}

      <section className={CARD} aria-live="polite">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p
            className={`text-sm ${saveStatus === 'error' || saveStatus === 'conflict' ? 'text-danger' : 'text-ink-secondary'}`}
            role={saveStatus === 'error' || saveStatus === 'conflict' ? 'alert' : 'status'}
          >
            {statusText}
            {saveError ? ` · ${saveError}` : ''}
          </p>
          <div className="flex flex-wrap gap-2">
            {saveStatus === 'error' ? (
              <button
                type="button"
                className={SECONDARY}
                onClick={() => {
                  if (saveTimerRef.current !== null) {
                    window.clearTimeout(saveTimerRef.current);
                    saveTimerRef.current = null;
                  }
                  void requestSave();
                }}
              >
                重试保存
              </button>
            ) : null}
            {saveStatus === 'conflict' || saveStatus === 'error' ? (
              <>
                <button type="button" className={SECONDARY} onClick={() => void copyText()}>
                  复制正文
                </button>
                {id ? (
                  <button type="button" className={SECONDARY} onClick={reloadFromServer}>
                    重新载入
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
        {copyNotice ? (
          <p className="mt-2 text-xs text-ink-secondary" role="status">
            {copyNotice}
          </p>
        ) : null}
        {publishError ? (
          <p className="mt-2 text-sm text-danger" role="alert">
            {publishError}
          </p>
        ) : null}
        {!canSave && !visit ? (
          <p className="mt-2 text-xs text-ink-secondary">填写标题并选择城市后会自动保存草稿。</p>
        ) : null}
      </section>

      {blocker.state === 'blocked' ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="离开确认"
        >
          <div className="w-full max-w-sm rounded-[14px] border border-line bg-surface p-4">
            <h2 className="text-base font-medium text-ink">还有未保存的修改或正在上传的照片</h2>
            <p className="mt-2 text-sm text-ink-secondary">
              确定离开当前编辑页吗？未保存的修改会丢失，进行中的上传会被取消（服务端已接收的原图仍保留）。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className={SECONDARY} onClick={() => blocker.reset()}>
                继续编辑
              </button>
              <button type="button" className={PRIMARY} onClick={() => blocker.proceed()}>
                离开
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
