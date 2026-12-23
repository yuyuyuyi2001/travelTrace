import { z } from 'zod';
import { businessDateSchema } from './travel.js';

/**
 * 五状态足迹模型：与前端地图 `apps/web/src/features/map/districtStatus.ts`
 * 的 `MAP_STATUSES` 保持一致，避免地图着色与后端存储出现两套枚举。
 */
export const FOOTPRINT_STATUSES = [
  'unvisited',
  'passed',
  'visited',
  'short-stay',
  'long-stay',
] as const;

export type FootprintStatus = (typeof FOOTPRINT_STATUSES)[number];

export const footprintStatusSchema = z.enum(FOOTPRINT_STATUSES);

/**
 * 状态等级：unvisited(0) < passed(1) < visited(2) < short-stay(3) < long-stay(4)。
 * effectiveStatus = max(manualStatus, 所有非删除 published Visit.visitStatus)。
 */
export const FOOTPRINT_STATUS_RANK: Readonly<Record<FootprintStatus, number>> = {
  unvisited: 0,
  passed: 1,
  visited: 2,
  'short-stay': 3,
  'long-stay': 4,
};

/** 取两个状态中的较高者。 */
export function maxFootprintStatus(a: FootprintStatus, b: FootprintStatus): FootprintStatus {
  return FOOTPRINT_STATUS_RANK[a] >= FOOTPRINT_STATUS_RANK[b] ? a : b;
}

/** 状态是否至少达到某个等级（用于“实际到访次数”等判定）。 */
export function footprintStatusAtLeast(status: FootprintStatus, min: FootprintStatus): boolean {
  return FOOTPRINT_STATUS_RANK[status] >= FOOTPRINT_STATUS_RANK[min];
}

/** 六位数字字符串，不做截断或补零推断。 */
const ADCODE_PATTERN = /^\d{6}$/;

/**
 * 城市输入：服务器注册所需的 adcode、名称与可选省级名称。
 * 名称去首尾空白后必须为 1–120 字；adcode 必须为六位数字字符串。
 * 严格对象：未知字段直接拒绝。
 */
export const footprintCitySchema = z.strictObject({
  adcode: z.string().regex(ADCODE_PATTERN, 'adcode 必须是六位数字字符串'),
  name: z.string().trim().min(1, '城市名称去空白后不能为空').max(120, '城市名称最多 120 字'),
  provinceName: z.string().trim().min(1, '省级名称去空白后不能为空').max(120, '省级名称最多 120 字').optional(),
});

export type FootprintCityInput = z.infer<typeof footprintCitySchema>;

/**
 * 保存手动足迹输入。
 * - manualStatus 为五状态之一或 null（null 表示清除手动声明，同时清空手动日期）。
 * - manualDate 为可选业务日期；note 为可选备注。
 * - expectedRevision 为非负整数；新建时必须为 0，已存在时必须精确匹配当前 revision。
 * - userId 由仓库方法独立传入，不是客户端可指定的 body 字段。
 * 严格对象：未知字段直接拒绝。
 */
export const saveManualFootprintInputSchema = z.strictObject({
  city: footprintCitySchema,
  manualStatus: footprintStatusSchema.nullable(),
  expectedRevision: z.number().int().min(0, 'expectedRevision 必须是非负整数'),
  manualDate: businessDateSchema.optional(),
  note: z.string().trim().max(2000, '备注最多 2000 字').optional(),
});

export type SaveManualFootprintInput = z.infer<typeof saveManualFootprintInputSchema>;

/** POST /cities 请求体：确保城市注册。 */
export const registerCityInputSchema = z.strictObject({
  city: footprintCitySchema,
});

export type RegisterCityInput = z.infer<typeof registerCityInputSchema>;

/** 足迹记录 DTO：供前端展示城市与来源。 */
export const footprintRecordSchema = z.object({
  regionId: z.string().min(1),
  name: z.string(),
  adcode: z.string(),
  provinceName: z.string().nullable(),
  manualStatus: footprintStatusSchema.nullable(),
  manualDate: businessDateSchema.nullable(),
  note: z.string().nullable(),
  coverPhotoId: z.string().nullable(),
  /**
   * 真实统计：该城市 ready 且未删除照片数（含散属该城市照片）。
   * 由内容路由按真实媒体统计补充；仓库层不直接查询媒体表。
   */
  photoCount: z.number().int().min(0).optional(),
  effectiveStatus: footprintStatusSchema,
  sources: z.object({
    manual: z.boolean(),
    publishedVisitCount: z.number().int().min(0),
  }),
  revision: z.number().int().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export type FootprintRecordDto = z.infer<typeof footprintRecordSchema>;
