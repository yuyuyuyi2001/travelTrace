import { createReadStream, createWriteStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createBackupInputSchema,
  restoreApplyInputSchema,
  restorePreflightLocalInputSchema,
  type SessionDto,
} from '@mytravel/shared';
import { SESSION_COOKIE_NAME, constantTimeStringEqual, type AuthService } from '../auth/authService.js';
import type { AppConfig } from '../config.js';
import type { DatabaseHandle } from '../db/database.js';
import {
  BackupError,
  RESTORE_LIMITS,
  type BackupService,
} from '../services/backupService.js';
import { MaintenanceError } from '../services/maintenance.js';

/** 内容 API 统一前缀。 */
const API_PREFIX = '/api/v1';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BackupRouteErrorCode =
  | 'FORBIDDEN_ORIGIN'
  | 'INVALID_CSRF'
  | 'UNAUTHENTICATED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'BUSY'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_ARCHIVE'
  | 'MAINTENANCE'
  | 'INTERNAL_ERROR';

const ERROR_MESSAGES: Record<BackupRouteErrorCode, string> = {
  FORBIDDEN_ORIGIN: '请求来源不被接受',
  INVALID_CSRF: 'CSRF 校验失败',
  UNAUTHENTICATED: '未登录或会话已失效',
  INVALID_INPUT: '请求内容无效',
  NOT_FOUND: '资源不存在',
  BUSY: '已有备份或恢复任务正在进行',
  CONFLICT: '恢复内容与现有数据冲突',
  PAYLOAD_TOO_LARGE: '备份包超出大小限制',
  INVALID_ARCHIVE: '备份包内容无效或不受信任',
  MAINTENANCE: '系统正在维护，请稍后再试',
  INTERNAL_ERROR: '服务器内部错误',
};

const ERROR_STATUS: Record<BackupRouteErrorCode, number> = {
  FORBIDDEN_ORIGIN: 403,
  INVALID_CSRF: 403,
  UNAUTHENTICATED: 401,
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  BUSY: 409,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  INVALID_ARCHIVE: 400,
  MAINTENANCE: 503,
  INTERNAL_ERROR: 500,
};

class BackupRouteError extends Error {
  readonly code: BackupRouteErrorCode;

  constructor(code: BackupRouteErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'BackupRouteError';
    this.code = code;
  }
}

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  code: BackupRouteErrorCode,
): FastifyReply {
  reply.code(ERROR_STATUS[code]);
  return reply.send({ error: { code, message: ERROR_MESSAGES[code], requestId: request.id } });
}

function mapBackupCode(code: string): BackupRouteErrorCode {
  switch (code) {
    case 'INVALID_INPUT':
    case 'NOT_FOUND':
    case 'BUSY':
    case 'CONFLICT':
    case 'PAYLOAD_TOO_LARGE':
    case 'INVALID_ARCHIVE':
    case 'MAINTENANCE':
      return code;
    default:
      return 'INTERNAL_ERROR';
  }
}

function readIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: unknown };
  const id = params.id;
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    throw new BackupRouteError('INVALID_INPUT');
  }
  return id;
}

export interface BackupRoutesOptions {
  readonly config: AppConfig;
  readonly auth: AuthService;
  readonly database: DatabaseHandle;
  readonly backup: BackupService;
}

/**
 * 备份 / 恢复路由。
 * - 全部读登录；写请求精确 Origin + X-CSRF-Token；统一 no-store 与中文错误。
 * - 上传归档流式落盘，逐项预检；BACKUP_DIR 绝不作为静态目录暴露。
 */
export function registerBackupRoutes(app: FastifyInstance, options: BackupRoutesOptions): void {
  const { config, auth, backup } = options;

  app.register(async (instance) => {
    instance.decorateRequest('authSession', null);

    instance.addHook('onSend', async (_request, reply) => {
      if (!reply.hasHeader('cache-control')) {
        reply.header('cache-control', 'no-store');
      }
    });

    instance.addHook('preHandler', async (request) => {
      const raw = request.cookies[SESSION_COOKIE_NAME];
      const session = auth.readSession(raw);
      if (!session) {
        throw new BackupRouteError('UNAUTHENTICATED');
      }
      request.authSession = session;
    });

    instance.setErrorHandler((error, request, reply) => {
      if (error instanceof BackupRouteError) {
        return sendError(reply, request, error.code);
      }
      if (error instanceof BackupError) {
        return sendError(reply, request, mapBackupCode(error.code));
      }
      if (error instanceof MaintenanceError) {
        return sendError(reply, request, 'MAINTENANCE');
      }
      const status =
        typeof error === 'object' &&
        error !== null &&
        'statusCode' in error &&
        typeof error.statusCode === 'number'
          ? error.statusCode
          : 500;
      if (status === 413) {
        return sendError(reply, request, 'PAYLOAD_TOO_LARGE');
      }
      if (status === 400 || status === 415) {
        return sendError(reply, request, 'INVALID_INPUT');
      }
      return sendError(reply, request, 'INTERNAL_ERROR');
    });

    function currentSession(request: FastifyRequest): SessionDto {
      const session = request.authSession;
      if (!session) {
        throw new BackupRouteError('UNAUTHENTICATED');
      }
      return session;
    }

    function requireWrite(request: FastifyRequest): SessionDto {
      const session = currentSession(request);
      if (request.headers.origin !== config.PUBLIC_ORIGIN) {
        throw new BackupRouteError('FORBIDDEN_ORIGIN');
      }
      const provided = request.headers['x-csrf-token'];
      if (typeof provided !== 'string' || !constantTimeStringEqual(provided, session.csrfToken)) {
        throw new BackupRouteError('INVALID_CSRF');
      }
      return session;
    }

    // --- 列表 ---
    instance.get(`${API_PREFIX}/backups`, async () => ({ data: backup.listBackups() }));

    // --- 创建 ---
    instance.post(`${API_PREFIX}/backups`, async (request, reply) => {
      requireWrite(request);
      if (!createBackupInputSchema.safeParse(request.body ?? {}).success) {
        throw new BackupRouteError('INVALID_INPUT');
      }
      const result = await backup.createBackup();
      reply.code(202);
      return reply.send({ data: result });
    });

    // --- 单个任务 ---
    instance.get(`${API_PREFIX}/backups/:id`, async (request) => {
      const record = backup.getBackup(readIdParam(request));
      if (!record) {
        throw new BackupRouteError('NOT_FOUND');
      }
      return { data: record };
    });

    // --- 下载 ---
    instance.get(`${API_PREFIX}/backups/:id/download`, async (request, reply) => {
      const target = backup.resolveDownload(readIdParam(request));
      if (!target) {
        throw new BackupRouteError('NOT_FOUND');
      }
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', `attachment; filename="${target.filename}"`);
      return reply.send(createReadStream(target.absolutePath));
    });

    // --- 预检（上传归档）---
    instance.post(`${API_PREFIX}/restore/preflight`, async (request) => {
      requireWrite(request);
      if (!request.isMultipart()) {
        throw new BackupRouteError('INVALID_INPUT');
      }
      let file;
      try {
        file = await request.file({
          limits: { fileSize: RESTORE_LIMITS.compressedMaxBytes, files: 1, fields: 0 },
        });
      } catch {
        throw new BackupRouteError('PAYLOAD_TOO_LARGE');
      }
      if (!file) {
        throw new BackupRouteError('INVALID_INPUT');
      }

      const tmpPath = backup.newUploadPath();
      try {
        await pipeline(file.file, createWriteStream(tmpPath, { flags: 'wx' }));
      } catch {
        await unlink(tmpPath).catch(() => undefined);
        throw new BackupRouteError('PAYLOAD_TOO_LARGE');
      }
      if (file.file.truncated) {
        await unlink(tmpPath).catch(() => undefined);
        throw new BackupRouteError('PAYLOAD_TOO_LARGE');
      }

      const size = (await stat(tmpPath)).size;
      if (size > RESTORE_LIMITS.compressedMaxBytes) {
        await unlink(tmpPath).catch(() => undefined);
        throw new BackupRouteError('PAYLOAD_TOO_LARGE');
      }

      return { data: await backup.preflightFromArchiveFile(tmpPath, size) };
    });

    // --- 预检（已有备份）---
    instance.post(`${API_PREFIX}/restore/preflight-local`, async (request) => {
      requireWrite(request);
      const parsed = restorePreflightLocalInputSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BackupRouteError('INVALID_INPUT');
      }
      return { data: await backup.preflightFromBackup(parsed.data.backupId) };
    });

    // --- 应用恢复 ---
    instance.post(`${API_PREFIX}/restore/apply`, async (request, reply) => {
      requireWrite(request);
      const parsed = restoreApplyInputSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BackupRouteError('INVALID_INPUT');
      }
      const result = await backup.applyRestore(parsed.data);
      reply.code(202);
      await reply.send({ data: result });
      // 响应已发出后再触发重启流程（测试环境无回调则不退出）。
      backup.notifyRestoreApplied();
    });
  });
}
