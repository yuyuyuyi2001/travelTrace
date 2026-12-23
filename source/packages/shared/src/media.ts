import { z } from 'zod';

/**
 * 照片与私密媒体共享契约。
 *
 * 设计约束：
 * - 原图字节永不改写；DTO 默认不返回 GPS 坐标，只暴露 hasGps 布尔与 gpsDisplayEnabled 开关。
 * - 拍摄时间用本地墙钟字符串 takenLocal（YYYY-MM-DDTHH:mm:ss）+ 可选 offset 分钟，
 *   绝不用 createdAt 代替，也不把无时区的 DateTimeOriginal 强行当作 UTC。
 * - 排序用 citySortKey / visitSortKey 整数，手动顺序由批次 reorder 事务重排。
 */

/* ------------------------------------------------------------------ *
 * 枚举
 * ------------------------------------------------------------------ */

export const PHOTO_STATUSES = ['processing', 'ready', 'failed'] as const;
export type PhotoStatus = (typeof PHOTO_STATUSES)[number];
export const photoStatusSchema = z.enum(PHOTO_STATUSES);

export const MEDIA_JOB_STATUSES = ['queued', 'running', 'finished', 'failed'] as const;
export type MediaJobStatus = (typeof MEDIA_JOB_STATUSES)[number];
export const mediaJobStatusSchema = z.enum(MEDIA_JOB_STATUSES);

export const PHOTO_VARIANTS = ['original', 'thumb', 'display'] as const;
export type PhotoVariant = (typeof PHOTO_VARIANTS)[number];
export const photoVariantSchema = z.enum(PHOTO_VARIANTS);

export const PHOTO_SCOPES = ['city', 'visit'] as const;
export type PhotoScope = (typeof PHOTO_SCOPES)[number];
export const photoScopeSchema = z.enum(PHOTO_SCOPES);

export const PHOTO_SORTS = ['manual', 'taken'] as const;
export type PhotoSort = (typeof PHOTO_SORTS)[number];
export const photoSortSchema = z.enum(PHOTO_SORTS);

/** 缩略图 / 展示图最长边（像素）。 */
export const PHOTO_THUMB_SIZE = 320;
export const PHOTO_DISPLAY_SIZE = 1600;

/** 说明文字上限。 */
export const PHOTO_CAPTION_MAX = 2000;

/** 幂等请求头名称（小写，Fastify 读取时大小写不敏感）。 */
export const PHOTO_IDEMPOTENCY_KEY_HEADER = 'x-idempotency-key';

/* ------------------------------------------------------------------ *
 * 基础字段
 * ------------------------------------------------------------------ */

const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    '必须是 UUID',
  );

const expectedRevisionField = z.number().int().min(0, 'expectedRevision 必须是非负整数');

/** 拍摄本地墙钟：YYYY-MM-DDTHH:mm:ss，不含时区。 */
export const takenLocalSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, 'takenLocal 必须是 YYYY-MM-DDTHH:mm:ss');

/** 时区偏移分钟：-14:00 到 +14:00。 */
const takenOffsetMinutesField = z
  .number()
  .int('takenOffsetMinutes 必须是整数分钟')
  .min(-840, 'takenOffsetMinutes 超出范围')
  .max(840, 'takenOffsetMinutes 超出范围');

/* ------------------------------------------------------------------ *
 * DTO
 * ------------------------------------------------------------------ */

/** 照片 DTO：默认不返回 GPS 坐标，只暴露 hasGps 与展示开关。 */
export const photoDtoSchema = z.object({
  id: z.string().min(1),
  regionId: z.string().min(1),
  visitId: z.string().min(1).nullable(),
  originalFilename: z.string(),
  contentType: z.string().min(1),
  bytes: z.number().int().min(0),
  width: z.number().int().min(1).nullable(),
  height: z.number().int().min(1).nullable(),
  sha256: z.string().min(1),
  status: photoStatusSchema,
  errorCode: z.string().nullable(),
  caption: z.string().nullable(),
  citySortKey: z.number().int().nullable(),
  visitSortKey: z.number().int().nullable(),
  takenLocal: z.string().nullable(),
  takenOffsetMinutes: z.number().int().nullable(),
  orientation: z.number().int().nullable(),
  hasGps: z.boolean(),
  gpsDisplayEnabled: z.boolean(),
  revision: z.number().int().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAt: z.number().int().nullable(),
  trashedByVisitId: z.string().nullable(),
});

export type PhotoDto = z.infer<typeof photoDtoSchema>;

/* ------------------------------------------------------------------ *
 * 输入
 * ------------------------------------------------------------------ */

/** 上传查询参数：regionId 必填；visitId 可选（必须同用户且同城）。 */
export const uploadPhotoQuerySchema = z.strictObject({
  regionId: uuidSchema,
  visitId: uuidSchema.optional(),
});

export type UploadPhotoQuery = z.infer<typeof uploadPhotoQuerySchema>;

/** 列表查询参数。 */
export const listPhotosQuerySchema = z.strictObject({
  regionId: uuidSchema.optional(),
  visitId: uuidSchema.optional(),
  deleted: z.enum(['true', 'false']).optional(),
  sort: photoSortSchema.optional(),
});

export type ListPhotosQuery = z.infer<typeof listPhotosQuerySchema>;

export const retryPhotoInputSchema = z.strictObject({
  expectedRevision: expectedRevisionField,
});

export type RetryPhotoInput = z.infer<typeof retryPhotoInputSchema>;

/** 白名单更新：caption / takenLocal / takenOffsetMinutes。 */
export const updatePhotoInputSchema = z
  .strictObject({
    expectedRevision: expectedRevisionField,
    caption: z.string().trim().max(PHOTO_CAPTION_MAX, '说明最多 2000 字').nullable().optional(),
    takenLocal: takenLocalSchema.nullable().optional(),
    takenOffsetMinutes: takenOffsetMinutesField.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    // 无拍摄时间时不允许单独携带偏移。
    if (value.takenOffsetMinutes !== undefined && value.takenOffsetMinutes !== null) {
      if (value.takenLocal === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['takenOffsetMinutes'],
          message: '缺少拍摄时间时不能设置时区偏移',
        });
      }
    }
  });

export type UpdatePhotoInput = z.infer<typeof updatePhotoInputSchema>;

export const deletePhotoInputSchema = z.strictObject({
  expectedRevision: expectedRevisionField,
});

export type DeletePhotoInput = z.infer<typeof deletePhotoInputSchema>;

export const restorePhotoInputSchema = z.strictObject({
  expectedRevision: expectedRevisionField,
});

export type RestorePhotoInput = z.infer<typeof restorePhotoInputSchema>;

/** 批次重排：完整列表，禁止重复。 */
export const reorderPhotosInputSchema = z
  .strictObject({
    scope: photoScopeSchema,
    scopeId: uuidSchema,
    ids: z.array(uuidSchema).min(1, '至少一张照片').max(5000, '单批最多 5000 张'),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const id of value.ids) {
      if (seen.has(id)) {
        ctx.addIssue({ code: 'custom', path: ['ids'], message: '照片列表不能重复' });
        return;
      }
      seen.add(id);
    }
  });

export type ReorderPhotosInput = z.infer<typeof reorderPhotosInputSchema>;

/** 设置封面：photoId 为 null 表示清除封面。 */
export const setCoverInputSchema = z.strictObject({
  photoId: uuidSchema.nullable(),
  expectedRevision: expectedRevisionField,
});

export type SetCoverInput = z.infer<typeof setCoverInputSchema>;
