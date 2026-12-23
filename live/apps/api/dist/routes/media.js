import { createReadStream } from 'node:fs';
import multipart from '@fastify/multipart';
import { PHOTO_IDEMPOTENCY_KEY_HEADER, listPhotosQuerySchema, photoVariantSchema, uploadPhotoQuerySchema, } from '@mytravel/shared';
import { constantTimeStringEqual, SESSION_COOKIE_NAME } from '../auth/authService.js';
import { MediaError } from '../services/mediaService.js';
import { MaintenanceError } from '../services/maintenance.js';
/** 内容 API 统一前缀。 */
const API_PREFIX = '/api/v1';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 原始文件名只作元数据展示，限制长度，绝不参与路径拼接。 */
const FILENAME_MAX = 255;
const ERROR_MESSAGES = {
    FORBIDDEN_ORIGIN: '请求来源不被接受',
    INVALID_CSRF: 'CSRF 校验失败',
    UNAUTHENTICATED: '未登录或会话已失效',
    INVALID_INPUT: '请求内容无效',
    NOT_FOUND: '资源不存在',
    REVISION_CONFLICT: '数据版本冲突，请重新读取后再修改',
    CONFLICT: '幂等键冲突',
    UNSUPPORTED_MEDIA: '不支持的图片格式',
    PAYLOAD_TOO_LARGE: '请求内容过大',
    MAINTENANCE: '系统正在维护，请稍后再试',
    STORAGE_CONFIGURATION: '原图存储配置不匹配',
    INTERNAL_ERROR: '服务器内部错误',
};
const ERROR_STATUS = {
    FORBIDDEN_ORIGIN: 403,
    INVALID_CSRF: 403,
    UNAUTHENTICATED: 401,
    INVALID_INPUT: 400,
    NOT_FOUND: 404,
    REVISION_CONFLICT: 409,
    CONFLICT: 409,
    UNSUPPORTED_MEDIA: 415,
    PAYLOAD_TOO_LARGE: 413,
    MAINTENANCE: 503,
    STORAGE_CONFIGURATION: 500,
    INTERNAL_ERROR: 500,
};
class MediaRouteError extends Error {
    code;
    constructor(code) {
        super(ERROR_MESSAGES[code]);
        this.name = 'MediaRouteError';
        this.code = code;
    }
}
function sendError(reply, request, code) {
    reply.code(ERROR_STATUS[code]);
    return reply.send({
        error: { code, message: ERROR_MESSAGES[code], requestId: request.id },
    });
}
function mapMediaCode(code) {
    switch (code) {
        case 'INVALID_INPUT':
        case 'NOT_FOUND':
        case 'REVISION_CONFLICT':
        case 'CONFLICT':
        case 'UNSUPPORTED_MEDIA':
        case 'PAYLOAD_TOO_LARGE':
        case 'MAINTENANCE':
        case 'STORAGE_CONFIGURATION':
            return code;
        default:
            return 'INTERNAL_ERROR';
    }
}
function readIdParam(request) {
    const params = request.params;
    const id = params.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
        throw new MediaRouteError('INVALID_INPUT');
    }
    return id;
}
/**
 * 媒体路由：照片上传 / 列表 / 变更 / 排序 / 私密文件访问。
 * - 全部要求 Cookie 会话；写请求精确 Origin + X-CSRF-Token；维护期间写 503。
 * - multipart 在消费文件前完成 Origin/CSRF 校验。
 * - 文件访问只由 UUID 查 DB，路径必须落在媒体根内，原图显式 attachment。
 */
export function registerMediaRoutes(app, options) {
    const { config, auth, media, maintenance } = options;
    app.register(multipart, {
        limits: {
            fileSize: config.PHOTO_MAX_BYTES,
            files: 1,
            fields: 4,
        },
    });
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
                throw new MediaRouteError('UNAUTHENTICATED');
            }
            request.authSession = session;
        });
        instance.setErrorHandler((error, request, reply) => {
            if (error instanceof MediaRouteError) {
                return sendError(reply, request, error.code);
            }
            if (error instanceof MediaError) {
                return sendError(reply, request, mapMediaCode(error.code));
            }
            if (error instanceof MaintenanceError) {
                return sendError(reply, request, 'MAINTENANCE');
            }
            const status = typeof error === 'object' &&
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
        function currentSession(request) {
            const session = request.authSession;
            if (!session) {
                throw new MediaRouteError('UNAUTHENTICATED');
            }
            return session;
        }
        function requireWrite(request) {
            const session = currentSession(request);
            if (request.headers.origin !== config.PUBLIC_ORIGIN) {
                throw new MediaRouteError('FORBIDDEN_ORIGIN');
            }
            const provided = request.headers['x-csrf-token'];
            if (typeof provided !== 'string' || !constantTimeStringEqual(provided, session.csrfToken)) {
                throw new MediaRouteError('INVALID_CSRF');
            }
            if (maintenance.isActive()) {
                throw new MediaRouteError('MAINTENANCE');
            }
            return session;
        }
        // --- 列表 ---
        instance.get(`${API_PREFIX}/photos`, async (request) => {
            const userId = currentSession(request).user.id;
            const parsed = listPhotosQuerySchema.safeParse(request.query);
            if (!parsed.success) {
                throw new MediaRouteError('INVALID_INPUT');
            }
            const query = parsed.data;
            return {
                data: media.listPhotos(userId, {
                    ...(query.regionId !== undefined ? { regionId: query.regionId } : {}),
                    ...(query.visitId !== undefined ? { visitId: query.visitId } : {}),
                    deleted: query.deleted === 'true',
                    ...(query.sort !== undefined ? { sort: query.sort } : {}),
                }),
            };
        });
        // --- 上传 ---
        instance.post(`${API_PREFIX}/photos`, async (request, reply) => {
            const userId = requireWrite(request).user.id;
            const parsed = uploadPhotoQuerySchema.safeParse(request.query);
            if (!parsed.success) {
                throw new MediaRouteError('INVALID_INPUT');
            }
            if (!request.isMultipart()) {
                throw new MediaRouteError('INVALID_INPUT');
            }
            const idempotencyKey = request.headers[PHOTO_IDEMPOTENCY_KEY_HEADER];
            if (typeof idempotencyKey !== 'string' || !UUID_PATTERN.test(idempotencyKey)) {
                throw new MediaRouteError('INVALID_INPUT');
            }
            const file = await request.file();
            if (!file) {
                throw new MediaRouteError('INVALID_INPUT');
            }
            let buffer;
            try {
                buffer = await file.toBuffer();
            }
            catch {
                throw new MediaRouteError('PAYLOAD_TOO_LARGE');
            }
            if (file.file.truncated) {
                throw new MediaRouteError('PAYLOAD_TOO_LARGE');
            }
            const result = await media.uploadPhoto(userId, {
                regionId: parsed.data.regionId,
                ...(parsed.data.visitId !== undefined ? { visitId: parsed.data.visitId } : {}),
                idempotencyKey,
                filename: (file.filename ?? '').slice(0, FILENAME_MAX),
                buffer,
            });
            reply.code(202);
            return reply.send({ data: result.photo });
        });
        // --- 排序（静态段，优先于 :id） ---
        instance.post(`${API_PREFIX}/photos/reorder`, { bodyLimit: 256 * 1024 }, async (request) => {
            const userId = requireWrite(request).user.id;
            return { data: media.reorderPhotos(userId, request.body) };
        });
        // --- 单张 ---
        instance.get(`${API_PREFIX}/photos/:id`, async (request) => {
            const userId = currentSession(request).user.id;
            const photoId = readIdParam(request);
            const photo = media.getPhoto(userId, photoId);
            if (!photo) {
                throw new MediaRouteError('NOT_FOUND');
            }
            return { data: photo };
        });
        instance.post(`${API_PREFIX}/photos/:id/retry`, { bodyLimit: 16 * 1024 }, async (request) => {
            const userId = requireWrite(request).user.id;
            const photoId = readIdParam(request);
            return { data: await media.retryPhoto(userId, photoId, request.body) };
        });
        instance.patch(`${API_PREFIX}/photos/:id`, { bodyLimit: 64 * 1024 }, async (request) => {
            const userId = requireWrite(request).user.id;
            const photoId = readIdParam(request);
            return { data: media.updatePhoto(userId, photoId, request.body) };
        });
        instance.delete(`${API_PREFIX}/photos/:id`, { bodyLimit: 16 * 1024 }, async (request) => {
            const userId = requireWrite(request).user.id;
            const photoId = readIdParam(request);
            return { data: media.deletePhoto(userId, photoId, request.body) };
        });
        instance.post(`${API_PREFIX}/photos/:id/restore`, { bodyLimit: 16 * 1024 }, async (request) => {
            const userId = requireWrite(request).user.id;
            const photoId = readIdParam(request);
            return { data: media.restorePhoto(userId, photoId, request.body) };
        });
        // --- 文件访问（原图 / 缩略图 / 展示图） ---
        instance.get(`${API_PREFIX}/photos/:id/file/:variant`, async (request, reply) => {
            const userId = currentSession(request).user.id;
            const photoId = readIdParam(request);
            const params = request.params;
            const variantParsed = photoVariantSchema.safeParse(params.variant);
            if (!variantParsed.success) {
                throw new MediaRouteError('NOT_FOUND');
            }
            if (variantParsed.data === 'original') {
                const original = await media.resolveOriginal(userId, photoId);
                if (!original) {
                    throw new MediaRouteError('NOT_FOUND');
                }
                reply.header('content-type', original.contentType);
                reply.header('x-content-type-options', 'nosniff');
                reply.header('content-disposition', `attachment; filename="${original.filename}"`);
                if (original.kind === 'redirect') {
                    reply.header('cache-control', 'private, no-store');
                    reply.code(302).header('location', original.url);
                    return reply.send();
                }
                reply.header('cache-control', 'private, max-age=60');
                return reply.send(createReadStream(original.absolutePath));
            }
            const file = media.resolveVariant(userId, photoId, variantParsed.data);
            if (!file) {
                throw new MediaRouteError('NOT_FOUND');
            }
            reply.header('content-type', file.contentType);
            reply.header('x-content-type-options', 'nosniff');
            reply.header('cache-control', 'private, max-age=60');
            if (file.attachment) {
                // 固定安全文件名，不回显用户原始文件名或路径。
                reply.header('content-disposition', `attachment; filename="${file.filename}"`);
            }
            else {
                reply.header('content-disposition', `inline; filename="${file.filename}"`);
            }
            return reply.send(createReadStream(file.absolutePath));
        });
    });
}
//# sourceMappingURL=media.js.map