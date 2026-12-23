import { z } from 'zod';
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
export declare const BUSINESS_DATE_PRECISIONS: readonly ["day", "month", "year", "unknown"];
export type BusinessDatePrecision = (typeof BUSINESS_DATE_PRECISIONS)[number];
/** 年份范围：1–9999，真实公历年。 */
export declare const BUSINESS_DATE_YEAR_MIN = 1;
export declare const BUSINESS_DATE_YEAR_MAX = 9999;
/** 公历闰年判定（真实规则，含 400 年周期）。 */
export declare function isLeapYear(year: number): boolean;
/** 指定年月的真实天数。 */
export declare function daysInMonth(year: number, month: number): number;
/**
 * 业务日期：严格形状，按 precision 判定真实日历合法性。
 * 使用 union + 顶层 refine，避免 refine 破坏判别联合。
 */
export declare const businessDateSchema: z.ZodUnion<readonly [z.ZodObject<{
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
}, z.core.$strict>]>;
export type BusinessDate = z.infer<typeof businessDateSchema>;
/** 日期推导区间（仅用于排序与范围比较，不写入原始数据）。 */
export interface BusinessDateBounds {
    readonly start: number;
    readonly end: number;
}
/**
 * 推导排序/比较区间（YYYYMMDD 数值）。
 * unknown 返回 null；year 覆盖整年，month 覆盖整月，day 精确到日。
 */
export declare function businessDateBounds(date: BusinessDate): BusinessDateBounds | null;
/** 业务日期的中文展示文案。 */
export declare function businessDateDisplay(date: BusinessDate): string;
/** 已知年份；unknown 返回 null（绝不回落到创建年）。 */
export declare function businessDateStartYear(date: BusinessDate): number | null;
/** 已知月份（仅 day/month 精度）；年精度与 unknown 返回 null。 */
export declare function businessDateStartMonth(date: BusinessDate): number | null;
/** 是否为已知日期（非 unknown）。 */
export declare function isKnownBusinessDate(date: BusinessDate): boolean;
export declare const RICH_BODY_MAX_TEXT_LENGTH = 100000;
export declare const RICH_BODY_MAX_DEPTH = 32;
export declare const RICH_BODY_MAX_NODES = 5000;
/** 粗体标记：目前只允许 bold。 */
export type RichTextMarks = readonly ['bold'];
export interface RichTextNode {
    readonly type: 'text';
    readonly text: string;
    readonly marks?: RichTextMarks;
}
export interface RichHardBreakNode {
    readonly type: 'hardBreak';
}
export type RichInlineNode = RichTextNode | RichHardBreakNode;
export interface RichParagraphNode {
    readonly type: 'paragraph';
    readonly content: RichInlineNode[];
}
export interface RichHeadingNode {
    readonly type: 'heading';
    readonly level: 1 | 2 | 3;
    readonly content: RichInlineNode[];
}
export interface RichListItemNode {
    readonly type: 'listItem';
    readonly content: RichBlockNode[];
}
export interface RichBulletListNode {
    readonly type: 'bulletList';
    readonly content: RichListItemNode[];
}
export interface RichOrderedListNode {
    readonly type: 'orderedList';
    readonly content: RichListItemNode[];
}
export type RichBlockNode = RichParagraphNode | RichHeadingNode | RichBulletListNode | RichOrderedListNode;
export interface RichBody {
    readonly type: 'doc';
    readonly content: RichBlockNode[];
}
/** 空正文，供前端新建旅行使用。 */
export declare function emptyRichBody(): RichBody;
export declare class RichBodyError extends Error {
    constructor(message: string);
}
/** 校验并返回规范化正文；非法时抛出 RichBodyError。 */
export declare function validateRichBody(value: unknown): RichBody;
/** Zod 校验入口：内部走白名单 + 深度/节点/长度限制。 */
export declare const richBodySchema: z.ZodCustom<RichBody, RichBody>;
/** 提取纯文本（段落/标题/列表项之间以换行分隔，hardBreak 亦为换行）。 */
export declare function richBodyToPlainText(body: RichBody): string;
export declare const VISIT_STATUSES: readonly ["passed", "visited", "short-stay", "long-stay"];
export type VisitStatus = (typeof VISIT_STATUSES)[number];
export declare const visitStatusSchema: z.ZodEnum<{
    passed: "passed";
    visited: "visited";
    "short-stay": "short-stay";
    "long-stay": "long-stay";
}>;
export declare const TRAVEL_TYPES: readonly ["leisure", "business", "family", "other"];
export type TravelType = (typeof TRAVEL_TYPES)[number];
export declare const travelTypeSchema: z.ZodEnum<{
    other: "other";
    leisure: "leisure";
    business: "business";
    family: "family";
}>;
export declare const VISIT_LIFECYCLES: readonly ["draft", "published"];
export type VisitLifecycle = (typeof VISIT_LIFECYCLES)[number];
export declare const visitLifecycleSchema: z.ZodEnum<{
    draft: "draft";
    published: "published";
}>;
export declare const VISIT_TITLE_MAX = 120;
export declare const createVisitInputSchema: z.ZodObject<{
    lifecycle: z.ZodEnum<{
        draft: "draft";
        published: "published";
    }>;
    title: z.ZodString;
    startDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    endDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    visitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
    travelType: z.ZodEnum<{
        other: "other";
        leisure: "leisure";
        business: "business";
        family: "family";
    }>;
    body: z.ZodCustom<RichBody, RichBody>;
    regionId: z.ZodString;
}, z.core.$strict>;
export type CreateVisitInput = z.infer<typeof createVisitInputSchema>;
export declare const updateVisitInputSchema: z.ZodObject<{
    lifecycle: z.ZodEnum<{
        draft: "draft";
        published: "published";
    }>;
    expectedRevision: z.ZodNumber;
    title: z.ZodString;
    startDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    endDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    visitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
    travelType: z.ZodEnum<{
        other: "other";
        leisure: "leisure";
        business: "business";
        family: "family";
    }>;
    body: z.ZodCustom<RichBody, RichBody>;
    regionId: z.ZodString;
}, z.core.$strict>;
export type UpdateVisitInput = z.infer<typeof updateVisitInputSchema>;
/** 草稿载荷：只含可编辑内容，不含城市与生命周期。 */
export declare const visitDraftPayloadSchema: z.ZodObject<{
    title: z.ZodString;
    startDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    endDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    visitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
    travelType: z.ZodEnum<{
        other: "other";
        leisure: "leisure";
        business: "business";
        family: "family";
    }>;
    body: z.ZodCustom<RichBody, RichBody>;
}, z.core.$strict>;
export type VisitDraftPayload = z.infer<typeof visitDraftPayloadSchema>;
export declare const putVisitDraftInputSchema: z.ZodObject<{
    baseRevision: z.ZodNumber;
    expectedDraftRevision: z.ZodNumber;
    payload: z.ZodObject<{
        title: z.ZodString;
        startDate: z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>;
        endDate: z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>;
        visitStatus: z.ZodEnum<{
            passed: "passed";
            visited: "visited";
            "short-stay": "short-stay";
            "long-stay": "long-stay";
        }>;
        travelType: z.ZodEnum<{
            other: "other";
            leisure: "leisure";
            business: "business";
            family: "family";
        }>;
        body: z.ZodCustom<RichBody, RichBody>;
    }, z.core.$strict>;
}, z.core.$strict>;
export type PutVisitDraftInput = z.infer<typeof putVisitDraftInputSchema>;
export declare const deleteVisitInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
    photos: z.ZodEnum<{
        trash: "trash";
        keep: "keep";
    }>;
}, z.core.$strict>;
export type DeleteVisitInput = z.infer<typeof deleteVisitInputSchema>;
export declare const restoreVisitInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
}, z.core.$strict>;
export type RestoreVisitInput = z.infer<typeof restoreVisitInputSchema>;
export declare const visitDtoSchema: z.ZodObject<{
    id: z.ZodString;
    regionId: z.ZodString;
    regionName: z.ZodString;
    title: z.ZodString;
    startDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    endDate: z.ZodUnion<readonly [z.ZodObject<{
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
    }, z.core.$strict>]>;
    visitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
    travelType: z.ZodEnum<{
        other: "other";
        leisure: "leisure";
        business: "business";
        family: "family";
    }>;
    body: z.ZodCustom<RichBody, RichBody>;
    lifecycle: z.ZodEnum<{
        draft: "draft";
        published: "published";
    }>;
    coverPhotoId: z.ZodNullable<z.ZodString>;
    photoCount: z.ZodNumber;
    deletedAt: z.ZodNullable<z.ZodNumber>;
    revision: z.ZodNumber;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
}, z.core.$strip>;
export type VisitDto = z.infer<typeof visitDtoSchema>;
export declare const visitDraftDtoSchema: z.ZodObject<{
    visitId: z.ZodString;
    baseRevision: z.ZodNumber;
    payload: z.ZodObject<{
        title: z.ZodString;
        startDate: z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>;
        endDate: z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>;
        visitStatus: z.ZodEnum<{
            passed: "passed";
            visited: "visited";
            "short-stay": "short-stay";
            "long-stay": "long-stay";
        }>;
        travelType: z.ZodEnum<{
            other: "other";
            leisure: "leisure";
            business: "business";
            family: "family";
        }>;
        body: z.ZodCustom<RichBody, RichBody>;
    }, z.core.$strict>;
    revision: z.ZodNumber;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
}, z.core.$strip>;
export type VisitDraftDto = z.infer<typeof visitDraftDtoSchema>;
/** 城市详情汇总（published 非删除旅行）。 */
export declare const regionSummarySchema: z.ZodObject<{
    publishedVisitCount: z.ZodNumber;
    actualVisitCount: z.ZodNumber;
    firstKnownDate: z.ZodNullable<z.ZodUnion<readonly [z.ZodObject<{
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
    lastKnownDate: z.ZodNullable<z.ZodUnion<readonly [z.ZodObject<{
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
    unknownDateCount: z.ZodNumber;
}, z.core.$strip>;
export type RegionSummary = z.infer<typeof regionSummarySchema>;
export declare const timelineMetaSchema: z.ZodObject<{
    nextCursor: z.ZodNullable<z.ZodString>;
    years: z.ZodArray<z.ZodNumber>;
    unknownCount: z.ZodNumber;
}, z.core.$strip>;
export type TimelineMeta = z.infer<typeof timelineMetaSchema>;
export declare const STATS_RULES_VERSION = "v1.0";
export declare const statsDtoSchema: z.ZodObject<{
    visitedCities: z.ZodNumber;
    passedCities: z.ZodNumber;
    visitedProvinces: z.ZodNumber;
    publishedVisits: z.ZodNumber;
    photoCount: z.ZodNumber;
    annual: z.ZodArray<z.ZodObject<{
        year: z.ZodNumber;
        newCities: z.ZodNumber;
        visits: z.ZodNumber;
        cumulativeCities: z.ZodNumber;
    }, z.core.$strip>>;
    monthly: z.ZodArray<z.ZodObject<{
        month: z.ZodNumber;
        visits: z.ZodNumber;
    }, z.core.$strip>>;
    cityRank: z.ZodArray<z.ZodObject<{
        regionId: z.ZodString;
        name: z.ZodString;
        visits: z.ZodNumber;
        actualVisits: z.ZodNumber;
        photoCount: z.ZodNumber;
    }, z.core.$strip>>;
    photoRank: z.ZodArray<z.ZodObject<{
        regionId: z.ZodString;
        name: z.ZodString;
        photoCount: z.ZodNumber;
    }, z.core.$strip>>;
    provinces: z.ZodArray<z.ZodObject<{
        code: z.ZodString;
        name: z.ZodString;
        visitedCities: z.ZodNumber;
        totalCities: z.ZodNumber;
        coverage: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strip>>;
    otherRegions: z.ZodArray<z.ZodObject<{
        adcode: z.ZodString;
        name: z.ZodString;
        visited: z.ZodBoolean;
    }, z.core.$strip>>;
    activeYears: z.ZodNumber;
    unknownFirstYearCities: z.ZodNumber;
    unknownStartYearVisits: z.ZodNumber;
    unknownStartMonthVisits: z.ZodNumber;
    rulesVersion: z.ZodString;
    scopeNote: z.ZodString;
    catalogVersion: z.ZodString;
    coverageAvailable: z.ZodBoolean;
    coverage: z.ZodNullable<z.ZodNumber>;
    mainlandVisitedCities: z.ZodNumber;
    otherVisitedCities: z.ZodNumber;
    unmappedVisitedCities: z.ZodNumber;
}, z.core.$strip>;
export type StatsDto = z.infer<typeof statsDtoSchema>;
export declare const SETTINGS_THEMES: readonly ["system", "light", "dark"];
export type SettingsTheme = (typeof SETTINGS_THEMES)[number];
export declare const settingsThemeSchema: z.ZodEnum<{
    system: "system";
    light: "light";
    dark: "dark";
}>;
export declare const SETTINGS_MAP_MODES: readonly ["district", "standard"];
export type SettingsMapMode = (typeof SETTINGS_MAP_MODES)[number];
export declare const settingsMapModeSchema: z.ZodEnum<{
    district: "district";
    standard: "standard";
}>;
export declare const APP_TIMEZONE = "Asia/Shanghai";
export declare const settingsDtoSchema: z.ZodObject<{
    theme: z.ZodEnum<{
        system: "system";
        light: "light";
        dark: "dark";
    }>;
    mapMode: z.ZodEnum<{
        district: "district";
        standard: "standard";
    }>;
    defaultVisitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
    timezone: z.ZodLiteral<"Asia/Shanghai">;
    revision: z.ZodNumber;
}, z.core.$strip>;
export type SettingsDto = z.infer<typeof settingsDtoSchema>;
/** 设置默认值：首次读取返回 revision 0（尚未持久化）。 */
export declare function defaultSettingsDto(): SettingsDto;
export declare const updateSettingsInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
    theme: z.ZodEnum<{
        system: "system";
        light: "light";
        dark: "dark";
    }>;
    mapMode: z.ZodEnum<{
        district: "district";
        standard: "standard";
    }>;
    defaultVisitStatus: z.ZodEnum<{
        passed: "passed";
        visited: "visited";
        "short-stay": "short-stay";
        "long-stay": "long-stay";
    }>;
}, z.core.$strict>;
export type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>;
export declare const changePasswordInputSchema: z.ZodObject<{
    currentPassword: z.ZodString;
    newPassword: z.ZodString;
}, z.core.$strict>;
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>;
//# sourceMappingURL=travel.d.ts.map