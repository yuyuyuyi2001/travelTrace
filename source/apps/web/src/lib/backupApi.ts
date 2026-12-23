import {
  backupCreateResultSchema,
  backupDtoSchema,
  restoreApplyResultSchema,
  restorePreflightDtoSchema,
} from '@mytravel/shared';
import type {
  BackupCreateResult,
  BackupDto,
  RestoreApplyInput,
  RestoreApplyResult,
  RestorePreflightDto,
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
 * 备份 / 恢复 API 客户端。
 *
 * 安全约束：
 * - 下载链接只含同源路径与任务 id，绝不携带 CSRF token 或查询秘密。
 * - 恢复预检 token 只保留在内存；apply 需显式确认口令，由调用方在界面二次确认。
 * - 上传 zip 用 XHR 报告真实字节进度；预检只验证，不直接覆盖数据。
 */

const API_BASE = '/api/v1';

export function listBackups(options: ContentRequestOptions = {}): Promise<BackupDto[]> {
  return apiRequest('GET', '/backups', options, {}, (response) =>
    consumeData(response, (data) => parseArrayWith<BackupDto>(backupDtoSchema, data)),
  );
}

export function createBackup(options: ContentRequestOptions = {}): Promise<BackupCreateResult> {
  return apiRequest('POST', '/backups', options, { body: {} }, (response) =>
    consumeData(response, (data) => parseWith<BackupCreateResult>(backupCreateResultSchema, data)),
  );
}

export function getBackup(backupId: string, options: ContentRequestOptions = {}): Promise<BackupDto> {
  return apiRequest('GET', `/backups/${encodeURIComponent(backupId)}`, options, {}, (response) =>
    consumeData(response, (data) => parseWith<BackupDto>(backupDtoSchema, data)),
  );
}

/** 私密下载地址：仅同源路径 + 任务 id，不含任何 token 或查询秘密。 */
export function backupDownloadUrl(backupId: string): string {
  return `${API_BASE}/backups/${encodeURIComponent(backupId)}/download`;
}

/* ------------------------------------------------------------------ *
 * 预检（上传 zip 带进度 / 使用已有备份）
 * ------------------------------------------------------------------ */

export interface PreflightUploadInput {
  readonly file: Blob;
  readonly filename: string;
  readonly csrfToken: string;
  readonly onProgress?: (loaded: number, total: number) => void;
  readonly signal?: AbortSignal;
}

function parsePreflightResponse(text: string): RestorePreflightDto {
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    throw new ContentApiError('INVALID_JSON');
  }
  if (!isRecord(payload) || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new ContentApiError('INVALID_SHAPE');
  }
  return parseWith<RestorePreflightDto>(restorePreflightDtoSchema, payload.data);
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

/** 上传备份 zip 做预检：只验证并返回摘要，不直接应用。 */
export function preflightUpload(input: PreflightUploadInput): Promise<RestorePreflightDto> {
  return new Promise<RestorePreflightDto>((resolve, reject) => {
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

    xhr.open('POST', `${API_BASE}/restore/preflight`, true);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.setRequestHeader('accept', 'application/json');
    xhr.setRequestHeader('x-csrf-token', input.csrfToken);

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
            resolve(parsePreflightResponse(xhr.responseText));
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

    const form = new FormData();
    form.append('file', input.file, input.filename);
    xhr.send(form);
  });
}

/** 使用已有备份做预检。 */
export function preflightLocal(
  backupId: string,
  options: ContentRequestOptions = {},
): Promise<RestorePreflightDto> {
  return apiRequest(
    'POST',
    '/restore/preflight-local',
    options,
    { body: { backupId } },
    (response) => consumeData(response, (data) => parseWith<RestorePreflightDto>(restorePreflightDtoSchema, data)),
  );
}

/** 提交恢复：返回 restart-required，服务器随后重启并应用备份。 */
export function applyRestore(
  input: RestoreApplyInput,
  options: ContentRequestOptions = {},
): Promise<RestoreApplyResult> {
  return apiRequest('POST', '/restore/apply', options, { body: input }, (response) =>
    consumeData(response, (data) => parseWith<RestoreApplyResult>(restoreApplyResultSchema, data)),
  );
}

/* ------------------------------------------------------------------ *
 * 重启等待
 * ------------------------------------------------------------------ */

export interface WaitForHealthOptions {
  readonly signal?: AbortSignal;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 等待服务重启完成：轮询存活探测，直到成功或超时。
 * 维护/重启期间网络错误视为「尚未就绪」，不当作失败。
 */
export async function waitForHealth(options: WaitForHealthOptions = {}): Promise<boolean> {
  const intervalMs = options.intervalMs ?? 2000;
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      return false;
    }
    try {
      const response = await fetch(`${API_BASE}/health/live`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: options.signal,
      });
      if (response.ok) {
        return true;
      }
    } catch {
      // 重启窗口内连接失败属正常，继续等待。
    }
    await delay(intervalMs);
  }
  return false;
}
