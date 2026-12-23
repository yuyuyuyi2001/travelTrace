import { z } from 'zod';
import { passwordSchema } from './auth.js';
/**
 * 旅行 / 业务日期 / 富文本正文 的共享契约。
 * 前端与后端共用同一 Zod 定义，避免规则漂移。
 *
 * 设计约束：
 * - 业务日期不带时区，结构为 `{precision, year?, month?, day?}`；unknown 不归创建年，也不补 1 月 1 日。
 * - 富文本只接受结构化白名单 JSON（doc/paragraph/heading/bulletList/orderedList/listItem/text/hardBreak），
 *   拒绝任意 HTML 与未知字段，并对正文总长度、递归深度与节点数设上限。
 * - 所有 DTO 使用显式命名，供前端复用做本地校验与展示。
 */
/* ------------------------------------------------------------------ *
 * 业务日期
 * ------------------------------------------------------------------ */
export const BUSINESS_DATE_PRECISIONS = ['day', 'month', 'year', 'unknown'];
/** 年份范围：1–9999，真实公历年。 */
export const BUSINESS_DATE_YEAR_MIN = 1;
export const BUSINESS_DATE_YEAR_MAX = 9999;
const yearField = z
    .number()
    .int('年份必须是整数')
    .min(BUSINESS_DATE_YEAR_MIN, '年份超出范围')
    .max(BUSINESS_DATE_YEAR_MAX, '年份超出范围');
const monthField = z.number().int('月份必须是整数').min(1, '月份必须在 1-12').max(12, '月份必须在 1-12');
const dayField = z.number().int('日期必须是整数').min(1, '日期必须在 1-31').max(31, '日期必须在 1-31');
/** 公历闰年判定（真实规则，含 400 年周期）。 */
export function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}
/** 指定年月的真实天数。 */
export function daysInMonth(year, month) {
    switch (month) {
        case 2:
            return isLeapYear(year) ? 29 : 28;
        case 4:
        case 6:
        case 9:
        case 11:
            return 30;
        default:
            return 31;
    }
}
const businessDateUnknownSchema = z.strictObject({ precision: z.literal('unknown') });
const businessDateYearSchema = z.strictObject({ precision: z.literal('year'), year: yearField });
const businessDateMonthSchema = z.strictObject({
    precision: z.literal('month'),
    year: yearField,
    month: monthField,
});
const businessDateDaySchema = z.strictObject({
    precision: z.literal('day'),
    year: yearField,
    month: monthField,
    day: dayField,
});
/**
 * 业务日期：严格形状，按 precision 判定真实日历合法性。
 * 使用 union + 顶层 refine，避免 refine 破坏判别联合。
 */
export const businessDateSchema = z
    .union([
    businessDateUnknownSchema,
    businessDateYearSchema,
    businessDateMonthSchema,
    businessDateDaySchema,
])
    .superRefine((value, ctx) => {
    if (value.precision === 'day' && value.day > daysInMonth(value.year, value.month)) {
        ctx.addIssue({ code: 'custom', path: ['day'], message: '该日期在该月不存在' });
    }
});
/**
 * 推导排序/比较区间（YYYYMMDD 数值）。
 * unknown 返回 null；year 覆盖整年，month 覆盖整月，day 精确到日。
 */
export function businessDateBounds(date) {
    switch (date.precision) {
        case 'unknown':
            return null;
        case 'year':
            return { start: date.year * 10000 + 101, end: date.year * 10000 + 1231 };
        case 'month':
            return {
                start: date.year * 10000 + date.month * 100 + 1,
                end: date.year * 10000 + date.month * 100 + daysInMonth(date.year, date.month),
            };
        case 'day':
            return {
                start: date.year * 10000 + date.month * 100 + date.day,
                end: date.year * 10000 + date.month * 100 + date.day,
            };
    }
}
/** 业务日期的中文展示文案。 */
export function businessDateDisplay(date) {
    switch (date.precision) {
        case 'unknown':
            return '日期不详';
        case 'year':
            return `${date.year}年`;
        case 'month':
            return `${date.year}年${date.month}月`;
        case 'day':
            return `${date.year}年${date.month}月${date.day}日`;
    }
}
/** 已知年份；unknown 返回 null（绝不回落到创建年）。 */
export function businessDateStartYear(date) {
    return date.precision === 'unknown' ? null : date.year;
}
/** 已知月份（仅 day/month 精度）；年精度与 unknown 返回 null。 */
export function businessDateStartMonth(date) {
    return date.precision === 'day' || date.precision === 'month' ? date.month : null;
}
/** 是否为已知日期（非 unknown）。 */
export function isKnownBusinessDate(date) {
    return date.precision !== 'unknown';
}
/* ------------------------------------------------------------------ *
 * 富文本正文（结构化白名单）
 * ------------------------------------------------------------------ */
export const RICH_BODY_MAX_TEXT_LENGTH = 100_000;
export const RICH_BODY_MAX_DEPTH = 32;
export const RICH_BODY_MAX_NODES = 5_000;
/** 空正文，供前端新建旅行使用。 */
export function emptyRichBody() {
    return { type: 'doc', content: [] };
}
export class RichBodyError extends Error {
    constructor(message) {
        super(message);
        this.name = 'RichBodyError';
    }
}
function expectObject(value, label) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new RichBodyError(`${label}必须是对象`);
    }
    return value;
}
function rejectUnknownKeys(obj, allowed, label) {
    for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) {
            throw new RichBodyError(`${label}含不允许的字段`);
        }
    }
}
function expectArray(value, label) {
    if (!Array.isArray(value)) {
        throw new RichBodyError(`${label}必须是数组`);
    }
    return value;
}
function countNode(state) {
    state.nodes += 1;
    if (state.nodes > RICH_BODY_MAX_NODES) {
        throw new RichBodyError('正文节点数超出限制');
    }
}
function ensureDepth(depth) {
    if (depth > RICH_BODY_MAX_DEPTH) {
        throw new RichBodyError('正文嵌套层级过深');
    }
}
function validateInlineNode(value, depth, state) {
    ensureDepth(depth);
    const obj = expectObject(value, '行内节点');
    const type = obj.type;
    if (type === 'hardBreak') {
        rejectUnknownKeys(obj, ['type'], 'hardBreak');
        countNode(state);
        return { type: 'hardBreak' };
    }
    if (type === 'text') {
        rejectUnknownKeys(obj, ['type', 'text', 'marks'], 'text');
        countNode(state);
        const text = obj.text;
        if (typeof text !== 'string' || text.length === 0) {
            throw new RichBodyError('text 必须是非空字符串');
        }
        state.textLength += text.length;
        if (state.textLength > RICH_BODY_MAX_TEXT_LENGTH) {
            throw new RichBodyError('正文长度超出限制');
        }
        if (obj.marks === undefined) {
            return { type: 'text', text };
        }
        if (!Array.isArray(obj.marks) || obj.marks.length !== 1 || obj.marks[0] !== 'bold') {
            throw new RichBodyError('text 标记只支持 bold');
        }
        return { type: 'text', text, marks: ['bold'] };
    }
    throw new RichBodyError('未知的行内节点类型');
}
function validateListItemNode(value, depth, state) {
    ensureDepth(depth);
    const obj = expectObject(value, 'listItem');
    if (obj.type !== 'listItem') {
        throw new RichBodyError('listItem 类型无效');
    }
    rejectUnknownKeys(obj, ['type', 'content'], 'listItem');
    countNode(state);
    const content = expectArray(obj.content, 'listItem.content').map((child) => validateBlockNode(child, depth + 1, state));
    return { type: 'listItem', content };
}
function validateBlockNode(value, depth, state) {
    ensureDepth(depth);
    const obj = expectObject(value, '块节点');
    const type = obj.type;
    switch (type) {
        case 'paragraph': {
            rejectUnknownKeys(obj, ['type', 'content'], 'paragraph');
            countNode(state);
            const content = expectArray(obj.content, 'paragraph.content').map((child) => validateInlineNode(child, depth + 1, state));
            return { type: 'paragraph', content };
        }
        case 'heading': {
            rejectUnknownKeys(obj, ['type', 'level', 'content'], 'heading');
            countNode(state);
            const level = obj.level;
            if (level !== 1 && level !== 2 && level !== 3) {
                throw new RichBodyError('heading 级别只支持 1-3');
            }
            const content = expectArray(obj.content, 'heading.content').map((child) => validateInlineNode(child, depth + 1, state));
            return { type: 'heading', level, content };
        }
        case 'bulletList':
        case 'orderedList': {
            rejectUnknownKeys(obj, ['type', 'content'], type);
            countNode(state);
            const content = expectArray(obj.content, `${type}.content`).map((child) => validateListItemNode(child, depth + 1, state));
            return { type, content };
        }
        default:
            throw new RichBodyError('未知的块节点类型');
    }
}
/** 校验并返回规范化正文；非法时抛出 RichBodyError。 */
export function validateRichBody(value) {
    const state = { nodes: 0, textLength: 0 };
    const obj = expectObject(value, '正文');
    rejectUnknownKeys(obj, ['type', 'content'], 'doc');
    if (obj.type !== 'doc') {
        throw new RichBodyError('正文根节点必须是 doc');
    }
    countNode(state);
    const content = expectArray(obj.content, 'doc.content').map((child) => validateBlockNode(child, 2, state));
    return { type: 'doc', content };
}
/** Zod 校验入口：内部走白名单 + 深度/节点/长度限制。 */
export const richBodySchema = z.custom((value) => {
    try {
        validateRichBody(value);
        return true;
    }
    catch {
        return false;
    }
});
/** 提取纯文本（段落/标题/列表项之间以换行分隔，hardBreak 亦为换行）。 */
export function richBodyToPlainText(body) {
    const inlineToText = (nodes) => nodes.map((node) => (node.type === 'text' ? node.text : '\n')).join('');
    const blockToText = (node) => {
        switch (node.type) {
            case 'paragraph':
            case 'heading':
                return inlineToText(node.content);
            case 'bulletList':
            case 'orderedList':
                return node.content.map((item) => item.content.map(blockToText).join('\n')).join('\n');
        }
    };
    return body.content.map(blockToText).join('\n');
}
/* ------------------------------------------------------------------ *
 * 旅行 / 草稿
 * ------------------------------------------------------------------ */
export const VISIT_STATUSES = ['passed', 'visited', 'short-stay', 'long-stay'];
export const visitStatusSchema = z.enum(VISIT_STATUSES);
export const TRAVEL_TYPES = ['leisure', 'business', 'family', 'other'];
export const travelTypeSchema = z.enum(TRAVEL_TYPES);
export const VISIT_LIFECYCLES = ['draft', 'published'];
export const visitLifecycleSchema = z.enum(VISIT_LIFECYCLES);
export const VISIT_TITLE_MAX = 120;
const uuidSchema = z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '必须是 UUID');
const expectedRevisionField = z.number().int().min(0, 'expectedRevision 必须是非负整数');
const titleSchema = z.string().trim().min(1, '标题不能为空').max(VISIT_TITLE_MAX, '标题最多 120 字');
/** 创建/编辑旅行的可编辑内容字段（不含 regionId、lifecycle）。 */
const visitContentShape = {
    title: titleSchema,
    startDate: businessDateSchema,
    endDate: businessDateSchema,
    visitStatus: visitStatusSchema,
    travelType: travelTypeSchema,
    body: richBodySchema,
};
/** 结束日期已知时必须提供已知开始日期；已知范围不得倒置。 */
function refineVisitDates(value, ctx) {
    const { startDate, endDate } = value;
    if (endDate.precision !== 'unknown' && startDate.precision === 'unknown') {
        ctx.addIssue({
            code: 'custom',
            path: ['endDate'],
            message: '开始日期不详时结束日期不能已知',
        });
        return;
    }
    const startBounds = businessDateBounds(startDate);
    const endBounds = businessDateBounds(endDate);
    if (startBounds && endBounds && endBounds.end < startBounds.start) {
        ctx.addIssue({ code: 'custom', path: ['endDate'], message: '结束日期不能早于开始日期' });
    }
}
export const createVisitInputSchema = z
    .strictObject({
    regionId: uuidSchema,
    ...visitContentShape,
    lifecycle: visitLifecycleSchema,
})
    .superRefine(refineVisitDates);
export const updateVisitInputSchema = z
    .strictObject({
    regionId: uuidSchema,
    ...visitContentShape,
    lifecycle: visitLifecycleSchema,
    expectedRevision: expectedRevisionField,
})
    .superRefine(refineVisitDates);
/** 草稿载荷：只含可编辑内容，不含城市与生命周期。 */
export const visitDraftPayloadSchema = z
    .strictObject({ ...visitContentShape })
    .superRefine(refineVisitDates);
export const putVisitDraftInputSchema = z.strictObject({
    baseRevision: z.number().int().min(1, 'baseRevision 必须为正整数'),
    /**
     * 客户端持有的草稿版本，用于多设备并发保存的乐观锁。
     * - 当前无草稿时传 0；
     * - 已有草稿时传最近一次 readDraft 返回的 `VisitDraftDto.revision`。
     * 服务端要求与当前草稿版本严格一致，否则返回 409 REVISION_CONFLICT，绝不覆盖他人草稿。
     * 前端需先 readDraft 并据此串行 autoSave。
     */
    expectedDraftRevision: z
        .number()
        .int('expectedDraftRevision 必须是整数')
        .min(0, 'expectedDraftRevision 必须是非负整数'),
    payload: visitDraftPayloadSchema,
});
export const deleteVisitInputSchema = z.strictObject({
    expectedRevision: expectedRevisionField,
    photos: z.enum(['trash', 'keep']),
});
export const restoreVisitInputSchema = z.strictObject({
    expectedRevision: expectedRevisionField,
});
export const visitDtoSchema = z.object({
    id: z.string().min(1),
    regionId: z.string().min(1),
    regionName: z.string(),
    title: z.string(),
    startDate: businessDateSchema,
    endDate: businessDateSchema,
    visitStatus: visitStatusSchema,
    travelType: travelTypeSchema,
    body: richBodySchema,
    lifecycle: visitLifecycleSchema,
    /** 该旅行封面照片；只允许同用户同旅行的 ready 照片。 */
    coverPhotoId: z.string().nullable(),
    /** 真实统计：该旅行关联的 ready 且未删除照片数。 */
    photoCount: z.number().int().min(0),
    deletedAt: z.number().int().nullable(),
    revision: z.number().int().min(1),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});
export const visitDraftDtoSchema = z.object({
    visitId: z.string().min(1),
    baseRevision: z.number().int().min(1),
    payload: visitDraftPayloadSchema,
    revision: z.number().int().min(1),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});
/** 城市详情汇总（published 非删除旅行）。 */
export const regionSummarySchema = z.object({
    publishedVisitCount: z.number().int().min(0),
    actualVisitCount: z.number().int().min(0),
    firstKnownDate: businessDateSchema.nullable(),
    lastKnownDate: businessDateSchema.nullable(),
    unknownDateCount: z.number().int().min(0),
});
/* ------------------------------------------------------------------ *
 * 时间轴
 * ------------------------------------------------------------------ */
export const timelineMetaSchema = z.object({
    nextCursor: z.string().nullable(),
    years: z.array(z.number().int()),
    unknownCount: z.number().int().min(0),
});
/* ------------------------------------------------------------------ *
 * 统计
 * ------------------------------------------------------------------ */
export const STATS_RULES_VERSION = 'v1.0';
export const statsDtoSchema = z.object({
    visitedCities: z.number().int().min(0),
    passedCities: z.number().int().min(0),
    visitedProvinces: z.number().int().min(0),
    publishedVisits: z.number().int().min(0),
    photoCount: z.number().int().min(0),
    annual: z.array(z.object({
        year: z.number().int(),
        newCities: z.number().int().min(0),
        visits: z.number().int().min(0),
        cumulativeCities: z.number().int().min(0),
    })),
    monthly: z.array(z.object({ month: z.number().int().min(1).max(12), visits: z.number().int().min(0) })),
    cityRank: z.array(z.object({
        regionId: z.string(),
        name: z.string(),
        visits: z.number().int().min(0),
        actualVisits: z.number().int().min(0),
        photoCount: z.number().int().min(0),
    })),
    /** 按真实照片数排序（ready 且未删除，排除 linked draft/deletedVisit 照片）。 */
    photoRank: z.array(z.object({
        regionId: z.string(),
        name: z.string(),
        photoCount: z.number().int().min(0),
    })),
    /**
     * 大陆 31 省全列表：每省 totalCities 为目录分母、visitedCities 为当前累计到访分子、
     * coverage 为 0..1 比例（无分母时为 null）。港澳台不混入此列表，见 otherRegions。
     */
    provinces: z.array(z.object({
        code: z.string(),
        name: z.string(),
        visitedCities: z.number().int().min(0),
        totalCities: z.number().int().min(0),
        coverage: z.number().min(0).max(1).nullable(),
    })),
    /** 港澳台整体记忆单元：不计入大陆 31 省与覆盖率分母。 */
    otherRegions: z.array(z.object({
        adcode: z.string(),
        name: z.string(),
        visited: z.boolean(),
    })),
    activeYears: z.number().int().min(0),
    unknownFirstYearCities: z.number().int().min(0),
    unknownStartYearVisits: z.number().int().min(0),
    unknownStartMonthVisits: z.number().int().min(0),
    rulesVersion: z.string(),
    /**
     * 覆盖率与城市卡为“当前累计”口径；年度旅行/照片为筛选年口径。
     * scopeNote 说明该差异，供前端展示。
     */
    scopeNote: z.string(),
    catalogVersion: z.string(),
    coverageAvailable: z.boolean(),
    /** 大陆到访去重城市数 / 目录分母（369）；无分母时为 null。 */
    coverage: z.number().min(0).max(1).nullable(),
    /** 命中大陆目录的到访去重城市数（覆盖率分子）。 */
    mainlandVisitedCities: z.number().int().min(0),
    /** 命中港澳台附项的到访去重城市数（不计入分母）。 */
    otherVisitedCities: z.number().int().min(0),
    /** 未命中目录的自定义/历史 adcode 去重城市数（不计入分母）。 */
    unmappedVisitedCities: z.number().int().min(0),
});
/* ------------------------------------------------------------------ *
 * 设置
 * ------------------------------------------------------------------ */
export const SETTINGS_THEMES = ['system', 'light', 'dark'];
export const settingsThemeSchema = z.enum(SETTINGS_THEMES);
export const SETTINGS_MAP_MODES = ['district', 'standard'];
export const settingsMapModeSchema = z.enum(SETTINGS_MAP_MODES);
export const APP_TIMEZONE = 'Asia/Shanghai';
export const settingsDtoSchema = z.object({
    theme: settingsThemeSchema,
    mapMode: settingsMapModeSchema,
    defaultVisitStatus: visitStatusSchema,
    timezone: z.literal(APP_TIMEZONE),
    revision: z.number().int().min(0),
});
/** 设置默认值：首次读取返回 revision 0（尚未持久化）。 */
export function defaultSettingsDto() {
    return {
        theme: 'system',
        mapMode: 'district',
        defaultVisitStatus: 'visited',
        timezone: APP_TIMEZONE,
        revision: 0,
    };
}
export const updateSettingsInputSchema = z.strictObject({
    expectedRevision: z.number().int().min(0, 'expectedRevision 必须是非负整数'),
    theme: settingsThemeSchema,
    mapMode: settingsMapModeSchema,
    defaultVisitStatus: visitStatusSchema,
});
/* ------------------------------------------------------------------ *
 * 账户
 * ------------------------------------------------------------------ */
export const changePasswordInputSchema = z.strictObject({
    currentPassword: z.string().min(1, '请输入当前密码').max(128, '当前密码长度无效'),
    newPassword: passwordSchema,
});
//# sourceMappingURL=travel.js.map