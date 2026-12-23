import {
  PHOTO_IDEMPOTENCY_KEY_HEADER,
  footprintRecordSchema,
  photoDtoSchema,
  visitDtoSchema,
} from '@mytravel/shared';
import type {
  DeletePhotoInput,
  FootprintRecordDto,
  PhotoDto,
  PhotoSort,
  ReorderPhotosInput,
  RestorePhotoInput,
  RetryPhotoInput,
  SetCoverInput,
  UpdatePhotoInput,
  VisitDto,
} from '@mytravel/shared';
import {
  ContentApiError,
  apiRequest,
  consumeData,
  emitSessionExpired,
  isRecord,
  mapErrorCode,
  parseArrayWith,
  parseWith,
} from './contentApi';
import type { ContentRequestOptions } from './contentApi';

/**
 * 媒体 API 客户端：照片列表 / 变更 / 排序 / 封面 / 私密文件，以及带进度的上传。
 *
 * 设计约束：
 * - 列表与变更复用 contentApi.apiRequest（同源 Cookie、CSRF、统一中文错误、401 会话过期）。
 * - 上传必须能报告真实字节进度并保留幂等键，因此使用 XHR 而非 fetch；同样携带 CSRF 与凭据。
 * - HTTP 明文预览下 `crypto.randomUUID` 可能不可用，UUID 由 getRandomValues 构造，绝不使用 Math.random。
 */

const API_BASE = '/api/v1';

/** 客户端辅助上限；服务端权威，超限由服务端最终裁决。 */
export const UPLOAD_MAX_BYTES = 30 * 1024 * 1024;
export const UPLOAD_MAX_FILES = 100;
export const UPLOAD_ACCEPT = 'image/jpeg,image/png,image/webp';
export const UPLOAD_ACCEPTED_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];

/** 用 Web Crypto 构造 RFC4122 v4 UUID；不依赖 secure-context 的 randomUUID。 */
export function createUuidV4(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export interface ListPhotosParams {
  readonly regionId?: string;
  readonly visitId?: string;
  readonly deleted?: boolean;
  readonly sort?: PhotoSort;
}

function buildQuery(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, value);
    }
  }
  const query = search.toString();
  return query ? `?${query}` : '';
}

/** 查询照片：可按城市 / 旅行 / 回收站过滤，manual 或 taken 排序。 */
export function listPhotos(
  params: ListPhotosParams = {},
  options: ContentRequestOptions = {},
): Promise<PhotoDto[]> {
  const query = buildQuery({
    regionId: params.regionId,
    visitId: params.visitId,
    ...(params.deleted !== undefined ? { deleted: String(params.deleted) } : {}),
    ...(params.sort !== undefined ? { sort: params.sort } : {}),
  });
  return apiRequest('GET', `/photos${query}`, options, {}, (response) =>
    consumeData(response, (data) => parseArrayWith<PhotoDto>(photoDtoSchema, data)),
  );
}

/** 单张照片（用于处理中轮询）。 */
export function getPhoto(photoId: string, options: ContentRequestOptions = {}): Promise<PhotoDto> {
  return apiRequest('GET', `/photos/${encodeURIComponent(photoId)}`, options, {}, (response) =>
    consumeData(response, (data) => parseWith<PhotoDto>(photoDtoSchema, data)),
  );
}

export function updatePhoto(
  photoId: string,
  input: UpdatePhotoInput,
  options: ContentRequestOptions = {},
): Promise<PhotoDto> {
  return apiRequest('PATCH', `/photos/${encodeURIComponent(photoId)}`, options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<PhotoDto>(photoDtoSchema, data)),
  );
}

/** 删除照片：移入回收站，不永久删除原图。 */
export function deletePhoto(
  photoId: string,
  input: DeletePhotoInput,
  options: ContentRequestOptions = {},
): Promise<PhotoDto> {
  return apiRequest('DELETE', `/photos/${encodeURIComponent(photoId)}`, options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<PhotoDto>(photoDtoSchema, data)),
  );
}

export function restorePhoto(
  photoId: string,
  input: RestorePhotoInput,
  options: ContentRequestOptions = {},
): Promise<PhotoDto> {
  return apiRequest('POST', `/photos/${encodeURIComponent(photoId)}/restore`, options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<PhotoDto>(photoDtoSchema, data)),
  );
}

/** 处理失败重试：服务端已创建照片时使用，不重复上传。 */
export function retryPhoto(
  photoId: string,
  input: RetryPhotoInput,
  options: ContentRequestOptions = {},
): Promise<PhotoDto> {
  return apiRequest('POST', `/photos/${encodeURIComponent(photoId)}/retry`, options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<PhotoDto>(photoDtoSchema, data)),
  );
}

/** 整批重排：ids 必须是该范围内全部 ready 且未删除照片。 */
export function reorderPhotos(
  input: ReorderPhotosInput,
  options: ContentRequestOptions = {},
): Promise<PhotoDto[]> {
  return apiRequest('POST', '/photos/reorder', options, { body: input }, (response) =>
    consumeData(response, (data) => parseArrayWith<PhotoDto>(photoDtoSchema, data)),
  );
}

/** 设置城市封面；expectedRevision 为当前足迹 revision。 */
export function setCityCover(
  regionId: string,
  input: SetCoverInput,
  options: ContentRequestOptions = {},
): Promise<FootprintRecordDto> {
  return apiRequest(
    'POST',
    `/cities/${encodeURIComponent(regionId)}/cover`,
    options,
    { body: input },
    (response) => consumeData(response, (data) => parseWith<FootprintRecordDto>(footprintRecordSchema, data)),
  );
}

/** 设置旅行封面；expectedRevision 为当前旅行 revision。 */
export function setVisitCover(
  visitId: string,
  input: SetCoverInput,
  options: ContentRequestOptions = {},
): Promise<VisitDto> {
  return apiRequest(
    'POST',
    `/visits/${encodeURIComponent(visitId)}/cover`,
    options,
    { body: input },
    (response) => consumeData(response, (data) => parseWith<VisitDto>(visitDtoSchema, data)),
  );
}

/* ------------------------------------------------------------------ *
 * 上传（XHR：真实进度 + 幂等键 + CSRF）
 * ------------------------------------------------------------------ */

export interface UploadPhotoInput {
  readonly regionId: string;
  readonly visitId?: string;
  readonly file: Blob;
  readonly filename: string;
  /** 幂等键：同一文件重试必须复用同一 key，避免重复创建。 */
  readonly idempotencyKey: string;
  readonly csrfToken: string;
  readonly onProgress?: (loaded: number, total: number) => void;
  readonly signal?: AbortSignal;
}

function readErrorCodeFromText(text: string): string | null {
  try {
    const payload: unknown = JSON.parse(text) as unknown;
    if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === 'string') {
      return payload.error.code;
    }
    return null;
  } catch {
    return null;
  }
}

function parseUploadResponse(text: string): PhotoDto {
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    throw new ContentApiError('INVALID_JSON');
  }
  if (!isRecord(payload) || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new ContentApiError('INVALID_SHAPE');
  }
  return parseWith<PhotoDto>(photoDtoSchema, payload.data);
}

/**
 * 上传单张照片（multipart，同源凭据 + CSRF + 幂等键）。
 * - 服务端返回 202 与 processing 状态照片；调用方必须继续轮询到 ready/failed。
 * - 上传阶段失败（含网络中断）不改变幂等键，重试时服务端可去重。
 */
export function uploadPhoto(input: UploadPhotoInput): Promise<PhotoDto> {
  return new Promise<PhotoDto>((resolve, reject) => {
    const query = buildQuery({
      regionId: input.regionId,
      ...(input.visitId !== undefined ? { visitId: input.visitId } : {}),
    });
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      run();
    };
    const cleanup = () => input.signal?.removeEventListener('abort', onAbort);

    function onAbort() {
      xhr.abort();
    }

    if (input.signal?.aborted) {
      reject(new ContentApiError('ABORTED'));
      return;
    }
    input.signal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('POST', `${API_BASE}/photos${query}`, true);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.setRequestHeader('accept', 'application/json');
    xhr.setRequestHeader('x-csrf-token', input.csrfToken);
    xhr.setRequestHeader(PHOTO_IDEMPOTENCY_KEY_HEADER, input.idempotencyKey);

    xhr.upload.onprogress = (event) => {
      if (input.onProgress && event.lengthComputable) {
        input.onProgress(event.loaded, event.total);
      }
    };
    xhr.onload = () => {
      cleanup();
      finish(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(parseUploadResponse(xhr.responseText));
          } catch (error) {
            reject(error instanceof ContentApiError ? error : new ContentApiError('INVALID_SHAPE'));
          }
          return;
        }
        const code = readErrorCodeFromText(xhr.responseText);
        if (xhr.status === 401) {
          emitSessionExpired();
        }
        reject(new ContentApiError(mapErrorCode(code, xhr.status)));
      });
    };
    xhr.onerror = () => {
      cleanup();
      finish(() => reject(new ContentApiError('NETWORK')));
    };
    xhr.onabort = () => {
      cleanup();
      finish(() => reject(new ContentApiError('ABORTED')));
    };
    xhr.ontimeout = () => {
      cleanup();
      finish(() => reject(new ContentApiError('TIMEOUT')));
    };

    const form = new FormData();
    form.append('file', input.file, input.filename);
    xhr.send(form);
  });
}
