import { argon2id, hash as argon2Hash, verify as argon2Verify } from 'argon2';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { APP_TIMEZONE, CATALOG_META, CATALOG_PROVINCES, changePasswordInputSchema, createVisitInputSchema, defaultSettingsDto, deleteVisitInputSchema, listCatalogCities, putVisitDraftInputSchema, registerCityInputSchema, restoreVisitInputSchema, saveManualFootprintInputSchema, searchCatalogCities, setCoverInputSchema, updateSettingsInputSchema, updateVisitInputSchema, } from '@mytravel/shared';
import { SESSION_COOKIE_NAME, constantTimeStringEqual, } from '../auth/authService.js';
import { appSettings, sessions, users } from '../db/schema.js';
import { createFootprintRepository, FootprintError } from '../repositories/footprintRepository.js';
import { createTravelRepository, TravelError } from '../repositories/travelRepository.js';
import { MediaError } from '../services/mediaService.js';
import { MaintenanceError } from '../services/maintenance.js';
import { StatisticsError, computeStats, computeTimeline } from '../services/statistics.js';
/** 内容 API 统一前缀。 */
const API_PREFIX = '/api/v1';
/** 普通 JSON 请求体上限（200 KiB）。 */
const JSON_BODY_LIMIT_BYTES = 200 * 1024;
/** 与 authService 相同的 Argon2id 参数（OWASP 基线）。 */
const ARGON2_OPTIONS = {
    type: argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_MESSAGES = {
    FORBIDDEN_ORIGIN: '请求来源不被接受',
    INVALID_CSRF: 'CSRF 校验失败',
    UNAUTHENTICATED: '未登录或会话已失效',
    INVALID_INPUT: '请求内容无效',
    INVALID_CREDENTIALS: '当前密码不正确',
    NOT_FOUND: '资源不存在',
    REVISION_CONFLICT: '数据版本冲突，请重新读取后再修改',
    PAYLOAD_TOO_LARGE: '请求内容过大',
    MAINTENANCE: '系统正在维护，请稍后再试',
    INTERNAL_ERROR: '服务器内部错误',
};
const ERROR_STATUS = {
    FORBIDDEN_ORIGIN: 403,
    INVALID_CSRF: 403,
    UNAUTHENTICATED: 401,
    INVALID_INPUT: 400,
    INVALID_CREDENTIALS: 400,
    NOT_FOUND: 404,
    REVISION_CONFLICT: 409,
    PAYLOAD_TOO_LARGE: 413,
    MAINTENANCE: 503,
    INTERNAL_ERROR: 500,
};
class ContentError extends Error {
    code;
    constructor(code) {
        super(ERROR_MESSAGES[code]);
        this.name = 'ContentError';
        this.code = code;
    }
}
function sendError(reply, request, code) {
    reply.code(ERROR_STATUS[code]);
    return reply.send({
        error: { code, message: ERROR_MESSAGES[code], requestId: request.id },
    });
}
function mapDomainCode(code) {
    switch (code) {
        case 'INVALID_INPUT':
        case 'NOT_FOUND':
        case 'REVISION_CONFLICT':
        case 'PAYLOAD_TOO_LARGE':
        case 'MAINTENANCE':
            return code;
        default:
            return 'INTERNAL_ERROR';
    }
}
function parseBody(schema, body) {
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ContentError('INVALID_INPUT');
    }
    return result.data;
}
function parseQuery(schema, query) {
    const result = schema.safeParse(query);
    if (!result.success) {
        throw new ContentError('INVALID_INPUT');
    }
    return result.data;
}
function readIdParam(request) {
    const params = request.params;
    const id = params.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
        throw new ContentError('INVALID_INPUT');
    }
    return id;
}
const uuidQuery = z.string().regex(UUID_PATTERN, '参数格式无效');
const listVisitsQuerySchema = z.strictObject({
    regionId: uuidQuery.optional(),
    lifecycle: z.enum(['draft', 'published', 'all']).optional(),
    deleted: z.enum(['true', 'false']).optional(),
});
const timelineQuerySchema = z.strictObject({
    year: z.coerce.number().int().min(1).max(9999).optional(),
    month: z.coerce.number().int().min(1).max(12).optional(),
    regionId: uuidQuery.optional(),
    /** 日期待补充筛选：true 只看 unknown，false 只看有日期的。 */
    unknown: z.enum(['true', 'false']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
});
const statsQuerySchema = z.strictObject({
    year: z.coerce.number().int().min(1).max(9999).optional(),
    /** 独立月份筛选：无 year 时也生效，不含仅 year 精度项。 */
    month: z.coerce.number().int().min(1).max(12).optional(),
    /** 仅统计开始日期 unknown 的旅行；绝不用 createdAt 推断。 */
    unknown: z.enum(['true', 'false']).optional(),
});
/** GET /regions：目录搜索与空查询分页。 */
const regionsQuerySchema = z.strictObject({
    q: z.string().max(120).optional(),
    provinceCode: z
        .string()
        .regex(/^\d{2}$/, 'provinceCode 必须是两位省级代码')
        .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
});
/**
 * 内容路由：城市 / 足迹 / 旅行 / 草稿 / 时间轴 / 统计 / 设置 / 账户。
 * - 同源 `/api/v1`，全部请求要求 Cookie 会话；userId 只来自 Session。
 * - 写请求必须精确 Origin + X-CSRF-Token。
 * - 统一中文错误 `{error:{code,message,requestId}}` 与 no-store，不泄露数据库错误。
 */
export function registerContentRoutes(app, options) {
    const { config, auth, database, media, maintenance } = options;
    const footprintRepo = createFootprintRepository(database);
    const travelRepo = createTravelRepository(database);
    function requireWrite(request) {
        const session = request.authSession;
        if (!session) {
            throw new ContentError('UNAUTHENTICATED');
        }
        if (request.headers.origin !== config.PUBLIC_ORIGIN) {
            throw new ContentError('FORBIDDEN_ORIGIN');
        }
        const provided = request.headers['x-csrf-token'];
        if (typeof provided !== 'string' || !constantTimeStringEqual(provided, session.csrfToken)) {
            throw new ContentError('INVALID_CSRF');
        }
        // 备份 / 恢复期间新业务写返回 503。
        if (maintenance.isActive()) {
            throw new ContentError('MAINTENANCE');
        }
        return session;
    }
    function currentUserId(request) {
        const session = request.authSession;
        if (!session) {
            throw new ContentError('UNAUTHENTICATED');
        }
        return session.user.id;
    }
    function readSettings(userId) {
        const row = database.db
            .select({
            theme: appSettings.theme,
            mapMode: appSettings.mapMode,
            defaultVisitStatus: appSettings.defaultVisitStatus,
            revision: appSettings.revision,
        })
            .from(appSettings)
            .where(eq(appSettings.userId, userId))
            .get();
        if (!row) {
            return defaultSettingsDto();
        }
        return {
            theme: row.theme,
            mapMode: row.mapMode,
            defaultVisitStatus: row.defaultVisitStatus,
            timezone: APP_TIMEZONE,
            revision: row.revision,
        };
    }
    function writeSettings(userId, input) {
        const existing = database.db
            .select({ revision: appSettings.revision })
            .from(appSettings)
            .where(eq(appSettings.userId, userId))
            .get();
        const currentRevision = existing?.revision ?? 0;
        if (input.expectedRevision !== currentRevision) {
            throw new ContentError('REVISION_CONFLICT');
        }
        const now = Date.now();
        if (existing) {
            database.db
                .update(appSettings)
                .set({
                theme: input.theme,
                mapMode: input.mapMode,
                defaultVisitStatus: input.defaultVisitStatus,
                timezone: APP_TIMEZONE,
                revision: currentRevision + 1,
                updatedAt: now,
            })
                .where(eq(appSettings.userId, userId))
                .run();
        }
        else {
            database.db
                .insert(appSettings)
                .values({
                userId,
                theme: input.theme,
                mapMode: input.mapMode,
                defaultVisitStatus: input.defaultVisitStatus,
                timezone: APP_TIMEZONE,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            })
                .run();
        }
        return readSettings(userId);
    }
    async function changePassword(userId, currentPassword, newPassword) {
        const user = database.db
            .select({ id: users.id, passwordHash: users.passwordHash })
            .from(users)
            .where(eq(users.id, userId))
            .get();
        if (!user) {
            throw new ContentError('UNAUTHENTICATED');
        }
        let valid;
        try {
            valid = await argon2Verify(user.passwordHash, currentPassword);
        }
        catch {
            valid = false;
        }
        if (!valid) {
            throw new ContentError('INVALID_CREDENTIALS');
        }
        const passwordHash = await argon2Hash(newPassword, ARGON2_OPTIONS);
        const now = Date.now();
        database.db
            .update(users)
            .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
            .where(eq(users.id, userId))
            .run();
        // 修改密码后撤销全部会话（含当前会话）。
        database.db.delete(sessions).where(eq(sessions.userId, userId)).run();
    }
    app.register(async (instance) => {
        instance.decorateRequest('authSession', null);
        instance.addHook('onSend', async (_request, reply) => {
            reply.header('cache-control', 'no-store');
        });
        instance.addHook('preHandler', async (request) => {
            const raw = request.cookies[SESSION_COOKIE_NAME];
            const session = auth.readSession(raw);
            if (!session) {
                throw new ContentError('UNAUTHENTICATED');
            }
            request.authSession = session;
        });
        instance.setErrorHandler((error, request, reply) => {
            if (error instanceof ContentError) {
                return sendError(reply, request, error.code);
            }
            if (error instanceof FootprintError ||
                error instanceof TravelError ||
                error instanceof StatisticsError ||
                error instanceof MediaError) {
                return sendError(reply, request, mapDomainCode(error.code));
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
        // --- 城市 / 足迹 ---
        instance.get(`${API_PREFIX}/cities`, async (request) => {
            const userId = currentUserId(request);
            const counts = media.photoCountsByRegion(userId);
            return {
                data: footprintRepo
                    .listFootprints(userId)
                    .map((record) => ({ ...record, photoCount: counts.get(record.regionId) ?? 0 })),
            };
        });
        instance.post(`${API_PREFIX}/cities`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const input = parseBody(registerCityInputSchema, request.body);
            return { data: footprintRepo.ensureRegion(userId, input.city) };
        });
        instance.get(`${API_PREFIX}/cities/:id`, async (request) => {
            const userId = currentUserId(request);
            const regionId = readIdParam(request);
            const footprint = footprintRepo.getFootprint(userId, regionId);
            if (!footprint) {
                throw new ContentError('NOT_FOUND');
            }
            const visits = travelRepo.listVisits(userId, {
                regionId,
                lifecycle: 'published',
                deleted: false,
            });
            const summary = travelRepo.getRegionSummary(userId, regionId);
            const photoCount = media.countPhotosForRegion(userId, regionId);
            return {
                data: {
                    footprint: { ...footprint, photoCount },
                    visits,
                    summary,
                    photoCount,
                },
            };
        });
        instance.post(`${API_PREFIX}/cities/:id/cover`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const regionId = readIdParam(request);
            const input = parseBody(setCoverInputSchema, request.body);
            media.setCityCover(userId, regionId, input);
            const footprint = footprintRepo.getFootprint(userId, regionId);
            if (!footprint) {
                throw new ContentError('NOT_FOUND');
            }
            return {
                data: {
                    ...footprint,
                    photoCount: media.countPhotosForRegion(userId, regionId),
                },
            };
        });
        instance.post(`${API_PREFIX}/footprints`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const input = parseBody(saveManualFootprintInputSchema, request.body);
            return { data: footprintRepo.saveManualFootprint(userId, input) };
        });
        instance.get(`${API_PREFIX}/footprints`, async (request) => {
            const userId = currentUserId(request);
            return { data: footprintRepo.listFootprints(userId) };
        });
        // --- 旅行 / 草稿 ---
        instance.get(`${API_PREFIX}/visits`, async (request) => {
            const userId = currentUserId(request);
            const query = parseQuery(listVisitsQuerySchema, request.query);
            return {
                data: travelRepo.listVisits(userId, {
                    ...(query.regionId !== undefined ? { regionId: query.regionId } : {}),
                    lifecycle: query.lifecycle ?? 'all',
                    deleted: query.deleted === 'true',
                }),
            };
        });
        instance.post(`${API_PREFIX}/visits`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const input = parseBody(createVisitInputSchema, request.body);
            return { data: travelRepo.createVisit(userId, input) };
        });
        instance.get(`${API_PREFIX}/visits/:id`, async (request) => {
            const userId = currentUserId(request);
            const visitId = readIdParam(request);
            const visit = travelRepo.getVisit(userId, visitId);
            if (!visit) {
                throw new ContentError('NOT_FOUND');
            }
            return { data: visit };
        });
        instance.patch(`${API_PREFIX}/visits/:id`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const visitId = readIdParam(request);
            const input = parseBody(updateVisitInputSchema, request.body);
            return { data: travelRepo.updateVisit(userId, visitId, input) };
        });
        instance.put(`${API_PREFIX}/visits/:id/draft`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const visitId = readIdParam(request);
            const input = parseBody(putVisitDraftInputSchema, request.body);
            return { data: travelRepo.putDraft(userId, visitId, input) };
        });
        instance.get(`${API_PREFIX}/visits/:id/draft`, async (request) => {
            const userId = currentUserId(request);
            const visitId = readIdParam(request);
            return { data: travelRepo.getDraft(userId, visitId) };
        });
        instance.delete(`${API_PREFIX}/visits/:id`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const visitId = readIdParam(request);
            const input = parseBody(deleteVisitInputSchema, request.body);
            return { data: travelRepo.deleteVisit(userId, visitId, input) };
        });
        instance.post(`${API_PREFIX}/visits/:id/restore`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const visitId = readIdParam(request);
            const input = parseBody(restoreVisitInputSchema, request.body);
            return { data: travelRepo.restoreVisit(userId, visitId, input) };
        });
        instance.post(`${API_PREFIX}/visits/:id/cover`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const visitId = readIdParam(request);
            const input = parseBody(setCoverInputSchema, request.body);
            media.setVisitCover(userId, visitId, input);
            const visit = travelRepo.getVisit(userId, visitId);
            if (!visit) {
                throw new ContentError('NOT_FOUND');
            }
            return { data: visit };
        });
        // --- 城市目录 ---
        // 只读目录：绝不把 catalog 注册成用户足迹。
        instance.get(`${API_PREFIX}/regions`, async (request) => {
            const query = parseQuery(regionsQuerySchema, request.query);
            const trimmed = query.q?.trim() ?? '';
            const data = trimmed.length > 0
                ? searchCatalogCities(trimmed, query.provinceCode)
                : listCatalogCities({
                    ...(query.provinceCode !== undefined ? { provinceCode: query.provinceCode } : {}),
                    limit: query.limit,
                    offset: query.offset,
                });
            return { data, meta: CATALOG_META };
        });
        instance.get(`${API_PREFIX}/regions/catalog`, async () => ({
            data: CATALOG_PROVINCES,
            meta: CATALOG_META,
        }));
        // --- 时间轴 / 统计 ---
        instance.get(`${API_PREFIX}/timeline`, async (request) => {
            const userId = currentUserId(request);
            const query = parseQuery(timelineQuerySchema, request.query);
            const result = computeTimeline(database, userId, {
                ...(query.year !== undefined ? { year: query.year } : {}),
                ...(query.month !== undefined ? { month: query.month } : {}),
                ...(query.regionId !== undefined ? { regionId: query.regionId } : {}),
                ...(query.unknown !== undefined ? { unknown: query.unknown === 'true' } : {}),
                ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
                limit: query.limit,
            });
            return { data: result.data, meta: result.meta };
        });
        instance.get(`${API_PREFIX}/stats`, async (request) => {
            const userId = currentUserId(request);
            const query = parseQuery(statsQuerySchema, request.query);
            return {
                data: computeStats(database, userId, {
                    ...(query.year !== undefined ? { year: query.year } : {}),
                    ...(query.month !== undefined ? { month: query.month } : {}),
                    ...(query.unknown !== undefined ? { unknown: query.unknown === 'true' } : {}),
                }),
            };
        });
        // --- 设置 ---
        instance.get(`${API_PREFIX}/settings`, async (request) => {
            const userId = currentUserId(request);
            return { data: readSettings(userId) };
        });
        instance.patch(`${API_PREFIX}/settings`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request) => {
            const userId = requireWrite(request).user.id;
            const input = parseBody(updateSettingsInputSchema, request.body);
            return { data: writeSettings(userId, input) };
        });
        // --- 账户 ---
        instance.post(`${API_PREFIX}/account/password`, { bodyLimit: JSON_BODY_LIMIT_BYTES }, async (request, reply) => {
            const userId = requireWrite(request).user.id;
            const input = parseBody(changePasswordInputSchema, request.body);
            await changePassword(userId, input.currentPassword, input.newPassword);
            reply.code(204);
            return reply.send();
        });
    });
}
//# sourceMappingURL=content.js.map