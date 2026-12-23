import { z } from 'zod';
/**
 * 五状态足迹模型：与前端地图 `apps/web/src/features/map/districtStatus.ts`
 * 的 `MAP_STATUSES` 保持一致，避免地图着色与后端存储出现两套枚举。
 */
export declare const FOOTPRINT_STATUSES: readonly ["unvisited", "passed", "visited", "short-stay", "long-stay"];
export type FootprintStatus = (typeof FOOTPRINT_STATUSES)[number];
export declare const footprintStatusSchema: z.ZodEnum<{
    passed: "passed";
    visited: "visited";
    "short-stay": "short-stay";
    "long-stay": "long-stay";
    unvisited: "unvisited";
}>;
/**
 * 状态等级：unvisited(0) < passed(1) < visited(2) < short-stay(3) < long-stay(4)。
 * effectiveStatus = max(manualStatus, 所有非删除 published Visit.visitStatus)。
 */
export declare const FOOTPRINT_STATUS_RANK: Readonly<Record<FootprintStatus, number>>;
/** 取两个状态中的较高者。 */
export declare function maxFootprintStatus(a: FootprintStatus, b: FootprintStatus): FootprintStatus;
/** 状态是否至少达到某个等级（用于“实际到访次数”等判定）。 */
export declare function footprintStatusAtLeast(status: FootprintStatus, min: FootprintStatus): boolean;
/**
 * 城市输入：服务器注册所需的 adcode、名称与可选省级名称。
 * 名称去首尾空白后必须为 1–120 字；adcode 必须为六位数字字符串。
 * 严格对象：未知字段直接拒绝。
 */
export declare const footprintCitySchema: z.ZodObject<{
    adcode: z.ZodString;
    name: z.ZodString;
    provinceName: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export type FootprintCityInput = z.infer<typeof footprintCitySchema>;
/**
 * 保存手动足迹输入。
 * - manualStatus 为五状态之一或 null（null 表示清除手动声明，同时清空手动日期）。
 * - manualDate 为可选业务日期；note 为可选备注。
 * - expectedRevision 为非负整数；新建时必须为 0，已存在时必须精确匹配当前 revision。
 * - userId 由仓库方法独立传入，不是客户端可指定的 body 字段。
 * 严格对象：未知字段直接拒绝。
 */
export declare const saveManualFootprintInputSchema: z.ZodObject<{
    city: z.ZodObject<{
        adcode: z.ZodString;
        name: z.ZodString;
        provinceName: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>;
    manualStatus: z.ZodNullable<z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
        unvisited: "unvisited";
    }>>;
    expectedRevision: z.ZodNumber;
    manualDate: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{
        precision: z.ZodLiteral<"unknown">;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"year">;
        year: z.ZodNumber;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"month">;
        year: z.ZodNumber;
        month: z.ZodNumber;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"day">;
        year: z.ZodNumber;
        month: z.ZodNumber;
        day: z.ZodNumber;
    }, z.core.$strict>]>>;
    note: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export type SaveManualFootprintInput = z.infer<typeof saveManualFootprintInputSchema>;
/** POST /cities 请求体：确保城市注册。 */
export declare const registerCityInputSchema: z.ZodObject<{
    city: z.ZodObject<{
        adcode: z.ZodString;
        name: z.ZodString;
        provinceName: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>;
}, z.core.$strict>;
export type RegisterCityInput = z.infer<typeof registerCityInputSchema>;
/** 足迹记录 DTO：供前端展示城市与来源。 */
export declare const footprintRecordSchema: z.ZodObject<{
    regionId: z.ZodString;
    name: z.ZodString;
    adcode: z.ZodString;
    provinceName: z.ZodNullable<z.ZodString>;
    manualStatus: z.ZodNullable<z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
        unvisited: "unvisited";
    }>>;
    manualDate: z.ZodNullable<z.ZodUnion<readonly [z.ZodObject<{
        precision: z.ZodLiteral<"unknown">;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"year">;
        year: z.ZodNumber;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"month">;
        year: z.ZodNumber;
        month: z.ZodNumber;
    }, z.core.$strict>, z.ZodObject<{
        precision: z.ZodLiteral<"day">;
        year: z.ZodNumber;
        month: z.ZodNumber;
        day: z.ZodNumber;
    }, z.core.$strict>]>>;
    note: z.ZodNullable<z.ZodString>;
    coverPhotoId: z.ZodNullable<z.ZodString>;
    photoCount: z.ZodOptional<z.ZodNumber>;
    effectiveStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
        unvisited: "unvisited";
    }>;
    sources: z.ZodObject<{
        manual: z.ZodBoolean;
        publishedVisitCount: z.ZodNumber;
    }, z.core.$strip>;
    revision: z.ZodNumber;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
}, z.core.$strip>;
export type FootprintRecordDto = z.infer<typeof footprintRecordSchema>;
//# sourceMappingURL=footprint.d.ts.map