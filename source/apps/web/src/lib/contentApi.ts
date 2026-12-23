import {
  apiErrorSchema,
  footprintRecordSchema,
  regionSummarySchema,
  settingsDtoSchema,
  statsDtoSchema,
  timelineMetaSchema,
  visitDraftDtoSchema,
  visitDtoSchema,
  type ChangePasswordInput,
  type CreateVisitInput,
  type DeleteVisitInput,
  type FootprintCityInput,
  type FootprintRecordDto,
  type PhotoVariant,
  type PutVisitDraftInput,
  type RegionSummary,
  type RestoreVisitInput,
  type SaveManualFootprintInput,
  type SettingsDto,
  type StatsDto,
  type TimelineMeta,
  type UpdateSettingsInput,
  type UpdateVisitInput,
  type VisitDraftDto,
  type VisitDto,
} from '@mytravel/shared';

/**
 * 内容 API 客户端：所有普通业务请求都走同源 `/api/v1`。
 *
 * 设计约束：
 * - 凭据同源（credentials: same-origin），不使用 localStorage/sessionStorage 保存任何私密业务或 CSRF。
 * - 写请求携带内存中的 session.csrfToken（调用方从 TravelProvider 的 api 取得，不落盘）。
 * - 15 秒超时覆盖「发起请求 + 读取并解析响应体」的完整生命周期，外部 AbortSignal 可取消。
 * - 统一 ContentApiError：code 稳定供内部判定，message 固定中文，绝不透出内核错误或服务端原文。
 * - 收到 401 时派发应用级「会话过期」事件，由登录树顶层统一注销并清缓存。
 * - DTO 直接复用 @mytravel/shared 定义，不在这里重复声明字段类型。
 */

const API_BASE = '/api/v1';

/** 普通请求超时（毫秒），覆盖 body 消费。 */
export const CONTENT_TIMEOUT_MS = 15_000;

/** 401 时派发的应用会话过期事件名；由 TravelProvider 监听。 */
export const SESSION_EXPIRED_EVENT = 'mytravel:session-expired';

export type ContentApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN_ORIGIN'
  | 'INVALID_CSRF'
  | 'INVALID_INPUT'
  | 'INVALID_CREDENTIALS'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'CONFLICT'
  | 'BUSY'
  | 'UNSUPPORTED_MEDIA'
  | 'INVALID_ARCHIVE'
  | 'PAYLOAD_TOO_LARGE'
  | 'MAINTENANCE'
  | 'INTERNAL_ERROR'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'ABORTED'
  | 'INVALID_JSON'
  | 'INVALID_SHAPE';

const MESSAGES: Record<ContentApiErrorCode, string> = {
  UNAUTHENTICATED: '登录状态已失效，请重新登录。',
  FORBIDDEN_ORIGIN: '请求来源不被接受，请刷新页面后重试。',
  INVALID_CSRF: '安全校验未通过，请刷新页面后重试。',
  INVALID_INPUT: '提交内容不符合要求，请检查后重试。',
  INVALID_CREDENTIALS: '当前密码不正确。',
  NOT_FOUND: '未找到对应记录，可能已被删除。',
  REVISION_CONFLICT: '内容已在别处更新，请重新加载后再修改。',
  CONFLICT: '请求与现有数据冲突，请刷新后重试。',
  BUSY: '已有备份或恢复任务正在进行，请稍后再试。',
  UNSUPPORTED_MEDIA: '不支持的图片格式，请使用 JPEG、PNG 或 WebP。',
  INVALID_ARCHIVE: '备份包无效或不受信任，无法用于恢复。',
  PAYLOAD_TOO_LARGE: '内容过大，请精简后重试。',
  MAINTENANCE: '系统正在维护，请稍后再试。',
  INTERNAL_ERROR: '服务器暂时无法处理，请稍后重试。',
  TIMEOUT: '请求超时，请稍后重试。',
  NETWORK: '无法连接到服务器，请检查网络后重试。',
  ABORTED: '请求已取消。',
  INVALID_JSON: '服务器响应无法解析，请稍后重试。',
  INVALID_SHAPE: '服务器响应格式不正确，请稍后重试。',
};

const RETRYABLE: ReadonlySet<ContentApiErrorCode> = new Set([
  'TIMEOUT',
  'NETWORK',
  'MAINTENANCE',
  'INTERNAL_ERROR',
]);

/** 稳定的前端内容 API 错误；message 直接面向用户，绝不回显服务端原文。 */
export class ContentApiError extends Error {
  readonly code: ContentApiErrorCode;
  readonly retryable: boolean;

  constructor(code: ContentApiErrorCode, retryable = RETRYABLE.has(code)) {
    super(MESSAGES[code]);
    this.name = 'ContentApiError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface ContentRequestOptions {
  /** 外部取消信号（组件卸载或发起新请求时使用）。 */
  readonly signal?: AbortSignal;
  /** 写请求携带的内存 CSRF token；读请求省略。 */
  readonly csrfToken?: string;
  /** 内部有界超时；测试可注入较短值，不向用户暴露。 */
  readonly timeoutMs?: number;
}

/** 城市详情组合：全部字段来自 shared DTO，不新增字段类型。 */
export interface CityDetail {
  readonly footprint: FootprintRecordDto;
  readonly visits: readonly VisitDto[];
  readonly summary: RegionSummary;
  readonly photoCount: number;
}

export interface TimelinePage {
  readonly data: readonly VisitDto[];
  readonly meta: TimelineMeta;
}

export interface ListVisitsParams {
  readonly regionId?: string;
  readonly lifecycle?: 'draft' | 'published' | 'all';
  readonly deleted?: boolean;
}

export interface ReadTimelineParams {
  readonly year?: number;
  readonly month?: number;
  readonly regionId?: string;
  readonly unknown?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ReadStatsParams {
  readonly year?: number;
  readonly month?: number;
  readonly unknown?: boolean;
}

/** 最小安全解析器结构：直接复用 shared 的 Zod schema，不引入第二套类型。 */
interface SafeParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseWith<T>(schema: SafeParser<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ContentApiError('INVALID_SHAPE');
  }
  return result.data;
}

function parseArrayWith<T>(schema: SafeParser<T>, value: unknown): T[] {
  if (!Array.isArray(value)) {
    throw new ContentApiError('INVALID_SHAPE');
  }
  return value.map((item) => parseWith(schema, item));
}

/** 读取 `{ data }` 包装；缺失即视为坏形态。 */
function readDataEnvelope(payload: unknown): { data: unknown; meta: unknown } {
  if (!isRecord(payload) || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new ContentApiError('INVALID_SHAPE');
  }
  return { data: payload.data, meta: payload.meta };
}

/** 会话过期时派发全局事件；同一时刻多次 401 由监听方去重处理。 */
function emitSessionExpired(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  }
}

/** 只读取稳定错误 code，忽略服务端 message，避免回显内部细节。 */
async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const payload: unknown = await response.json();
    const parsed = apiErrorSchema.safeParse(payload);
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

function mapErrorCode(code: string | null, status: number): ContentApiErrorCode {
  switch (code) {
    case 'UNAUTHENTICATED':
    case 'FORBIDDEN_ORIGIN':
    case 'INVALID_CSRF':
    case 'INVALID_INPUT':
    case 'INVALID_CREDENTIALS':
    case 'NOT_FOUND':
    case 'REVISION_CONFLICT':
    case 'CONFLICT':
    case 'BUSY':
    case 'UNSUPPORTED_MEDIA':
    case 'INVALID_ARCHIVE':
    case 'PAYLOAD_TOO_LARGE':
    case 'MAINTENANCE':
      return code;
    default:
      if (status === 401) {
        return 'UNAUTHENTICATED';
      }
      if (status === 403) {
        return 'FORBIDDEN_ORIGIN';
      }
      if (status === 404) {
        return 'NOT_FOUND';
      }
      if (status === 409) {
        return 'REVISION_CONFLICT';
      }
      if (status === 413) {
        return 'PAYLOAD_TOO_LARGE';
      }
      if (status === 415) {
        return 'UNSUPPORTED_MEDIA';
      }
      if (status === 503) {
        return 'MAINTENANCE';
      }
      return 'INTERNAL_ERROR';
  }
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) {
      continue;
    }
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
}

/**
 * 统一请求执行：
 * - 合并「内部超时」与「外部取消」到一个 AbortController，并在同一 try 内消费响应体，
 *   因此 header 与 body 的完整生命周期都受超时/取消控制。
 * - 非 2xx 先读取稳定 code 映射中文错误；401 额外派发会话过期事件。
 */
async function request<T>(
  method: string,
  path: string,
  options: ContentRequestOptions,
  init: { body?: unknown; headers?: Record<string, string> },
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? CONTENT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const external = options.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) {
      controller.abort(external.reason);
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (options.csrfToken) {
    headers['x-csrf-token'] = options.csrfToken;
  }

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

    if (!response.ok) {
      const code = mapErrorCode(await readErrorCode(response), response.status);
      if (response.status === 401) {
        emitSessionExpired();
      }
      throw new ContentApiError(code);
    }

    return await consume(response);
  } catch (error) {
    if (external?.aborted) {
      throw new ContentApiError('ABORTED');
    }
    if (controller.signal.aborted) {
      throw new ContentApiError('TIMEOUT');
    }
    if (error instanceof ContentApiError) {
      throw error;
    }
    throw new ContentApiError('NETWORK');
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ContentApiError('INVALID_JSON');
  }
}

async function consumeData<T>(
  response: Response,
  parse: (data: unknown, meta: unknown) => T,
): Promise<T> {
  const payload = await readJson(response);
  const envelope = readDataEnvelope(payload);
  return parse(envelope.data, envelope.meta);
}

function parseVisit(value: unknown): VisitDto {
  return parseWith<VisitDto>(visitDtoSchema, value);
}

/* ------------------------------------------------------------------ *
 * 城市 / 足迹
 * ------------------------------------------------------------------ */

/** 列出用户已保存的城市足迹（含真实照片数）。 */
export function listCities(options: ContentRequestOptions = {}): Promise<FootprintRecordDto[]> {
  return request('GET', '/cities', options, {}, (response) =>
    consumeData(response, (data) => parseArrayWith<FootprintRecordDto>(footprintRecordSchema, data)),
  );
}

/** 确保城市已注册（幂等），返回该城市足迹记录。 */
export function ensureCity(
  city: FootprintCityInput,
  options: ContentRequestOptions = {},
): Promise<FootprintRecordDto> {
  return request('POST', '/cities', options, { body: { city } }, (response) =>
    consumeData(response, (data) => parseWith<FootprintRecordDto>(footprintRecordSchema, data)),
  );
}

/**
 * 读取城市详情：足迹、独立城市摘要、照片数。
 * 注意：`visits` 只含已发布旅行；草稿需另用 listVisits(regionId, lifecycle:'all')。
 */
export function readCity(
  regionId: string,
  options: ContentRequestOptions = {},
): Promise<CityDetail> {
  return request('GET', `/cities/${encodeURIComponent(regionId)}`, options, {}, (response) =>
    consumeData(response, (data) => {
      if (!isRecord(data)) {
        throw new ContentApiError('INVALID_SHAPE');
      }
      return {
        footprint: parseWith<FootprintRecordDto>(footprintRecordSchema, data.footprint),
        visits: parseArrayWith<VisitDto>(visitDtoSchema, data.visits),
        summary: parseWith<RegionSummary>(regionSummarySchema, data.summary),
        photoCount: typeof data.photoCount === 'number' ? data.photoCount : 0,
      } satisfies CityDetail;
    }),
  );
}

/** 保存手动足迹（含清除手动：manualStatus=null）。 */
export function saveFootprint(
  input: SaveManualFootprintInput,
  options: ContentRequestOptions = {},
): Promise<FootprintRecordDto> {
  return request('POST', '/footprints', options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<FootprintRecordDto>(footprintRecordSchema, data)),
  );
}

/* ------------------------------------------------------------------ *
 * 旅行 / 草稿
 * ------------------------------------------------------------------ */

/** 列出旅行；lifecycle:'all' 可同时取得 draft 与 published（不含已删除）。 */
export function listVisits(
  params: ListVisitsParams = {},
  options: ContentRequestOptions = {},
): Promise<VisitDto[]> {
  const query = buildQuery({
    regionId: params.regionId,
    lifecycle: params.lifecycle,
    ...(params.deleted !== undefined ? { deleted: String(params.deleted) } : {}),
  });
  return request('GET', `/visits${query}`, options, {}, (response) =>
    consumeData(response, (data) => parseArrayWith<VisitDto>(visitDtoSchema, data)),
  );
}

export function createVisit(
  input: CreateVisitInput,
  options: ContentRequestOptions = {},
): Promise<VisitDto> {
  return request('POST', '/visits', options, { body: input }, (response) =>
    consumeData(response, parseVisit),
  );
}

export function readVisit(visitId: string, options: ContentRequestOptions = {}): Promise<VisitDto> {
  return request('GET', `/visits/${encodeURIComponent(visitId)}`, options, {}, (response) =>
    consumeData(response, parseVisit),
  );
}

export function updateVisit(
  visitId: string,
  input: UpdateVisitInput,
  options: ContentRequestOptions = {},
): Promise<VisitDto> {
  return request('PATCH', `/visits/${encodeURIComponent(visitId)}`, options, { body: input }, (response) =>
    consumeData(response, parseVisit),
  );
}

/** 读取草稿；无草稿时服务端返回 data:null。 */
export function readVisitDraft(
  visitId: string,
  options: ContentRequestOptions = {},
): Promise<VisitDraftDto | null> {
  return request('GET', `/visits/${encodeURIComponent(visitId)}/draft`, options, {}, (response) =>
    consumeData(response, (data) => (data === null ? null : parseWith<VisitDraftDto>(visitDraftDtoSchema, data))),
  );
}

export function saveVisitDraft(
  visitId: string,
  input: PutVisitDraftInput,
  options: ContentRequestOptions = {},
): Promise<VisitDraftDto> {
  return request('PUT', `/visits/${encodeURIComponent(visitId)}/draft`, options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<VisitDraftDto>(visitDraftDtoSchema, data)),
  );
}

export function deleteVisit(
  visitId: string,
  input: DeleteVisitInput,
  options: ContentRequestOptions = {},
): Promise<VisitDto> {
  return request('DELETE', `/visits/${encodeURIComponent(visitId)}`, options, { body: input }, (response) =>
    consumeData(response, parseVisit),
  );
}

export function restoreVisit(
  visitId: string,
  input: RestoreVisitInput,
  options: ContentRequestOptions = {},
): Promise<VisitDto> {
  return request('POST', `/visits/${encodeURIComponent(visitId)}/restore`, options, { body: input }, (response) =>
    consumeData(response, parseVisit),
  );
}

/* ------------------------------------------------------------------ *
 * 时间轴 / 统计 / 设置 / 账户
 * ------------------------------------------------------------------ */

export function readTimeline(
  params: ReadTimelineParams = {},
  options: ContentRequestOptions = {},
): Promise<TimelinePage> {
  const query = buildQuery({
    year: params.year,
    month: params.month,
    regionId: params.regionId,
    ...(params.unknown !== undefined ? { unknown: String(params.unknown) } : {}),
    cursor: params.cursor,
    limit: params.limit,
  });
  return request('GET', `/timeline${query}`, options, {}, (response) =>
    consumeData(response, (data, meta) => ({
      data: parseArrayWith<VisitDto>(visitDtoSchema, data),
      meta: parseWith<TimelineMeta>(timelineMetaSchema, meta),
    })),
  );
}

export function readStats(
  params: ReadStatsParams = {},
  options: ContentRequestOptions = {},
): Promise<StatsDto> {
  const query = buildQuery({
    year: params.year,
    month: params.month,
    ...(params.unknown !== undefined ? { unknown: String(params.unknown) } : {}),
  });
  return request('GET', `/stats${query}`, options, {}, (response) =>
    consumeData(response, (data) => parseWith<StatsDto>(statsDtoSchema, data)),
  );
}

export function readSettings(options: ContentRequestOptions = {}): Promise<SettingsDto> {
  return request('GET', '/settings', options, {}, (response) =>
    consumeData(response, (data) => parseWith<SettingsDto>(settingsDtoSchema, data)),
  );
}

export function saveSettings(
  input: UpdateSettingsInput,
  options: ContentRequestOptions = {},
): Promise<SettingsDto> {
  return request('PATCH', '/settings', options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<SettingsDto>(settingsDtoSchema, data)),
  );
}

/** 修改密码成功后服务端撤销全部会话，调用方需回到登录界面。 */
export function changePassword(
  input: ChangePasswordInput,
  options: ContentRequestOptions = {},
): Promise<void> {
  return request('POST', '/account/password', options, { body: input }, async () => undefined);
}

/* ------------------------------------------------------------------ *
 * 媒体文件 URL（供 <img> 使用，同源随 Cookie 鉴权）
 * ------------------------------------------------------------------ */

/**
 * 私密照片文件地址：variant 为 original / thumb / display。
 * 只构造 URL，不发起请求；鉴权由同源会话 Cookie 完成。
 */
export function photoFileUrl(photoId: string, variant: PhotoVariant = 'thumb'): string {
  return `${API_BASE}/photos/${encodeURIComponent(photoId)}/file/${variant}`;
}

/* ------------------------------------------------------------------ *
 * 供媒体 / 备份客户端复用的底层能力
 * ------------------------------------------------------------------ */

/**
 * 通用 JSON 请求（与业务方法共用同一超时、CSRF、401 与错误映射逻辑）。
 * 媒体与备份客户端只复用这一入口，不重复实现鉴权与错误处理。
 */
export { request as apiRequest };
export { mapErrorCode };
export { emitSessionExpired };
export { consumeData, parseWith, parseArrayWith, readDataEnvelope, isRecord };
