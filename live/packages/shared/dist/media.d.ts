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
export declare const PHOTO_STATUSES: readonly ["processing", "ready", "failed"];
export type PhotoStatus = (typeof PHOTO_STATUSES)[number];
export declare const photoStatusSchema: z.ZodEnum<{
    ready: "ready";
    failed: "failed";
    processing: "processing";
}>;
export declare const MEDIA_JOB_STATUSES: readonly ["queued", "running", "finished", "failed"];
export type MediaJobStatus = (typeof MEDIA_JOB_STATUSES)[number];
export declare const mediaJobStatusSchema: z.ZodEnum<{
    queued: "queued";
    running: "running";
    failed: "failed";
    finished: "finished";
}>;
export declare const PHOTO_VARIANTS: readonly ["original", "thumb", "display"];
export type PhotoVariant = (typeof PHOTO_VARIANTS)[number];
export declare const photoVariantSchema: z.ZodEnum<{
    original: "original";
    thumb: "thumb";
    display: "display";
}>;
export declare const PHOTO_SCOPES: readonly ["city", "visit"];
export type PhotoScope = (typeof PHOTO_SCOPES)[number];
export declare const photoScopeSchema: z.ZodEnum<{
    city: "city";
    visit: "visit";
}>;
export declare const PHOTO_SORTS: readonly ["manual", "taken"];
export type PhotoSort = (typeof PHOTO_SORTS)[number];
export declare const photoSortSchema: z.ZodEnum<{
    manual: "manual";
    taken: "taken";
}>;
/** 缩略图 / 展示图最长边（像素）。 */
export declare const PHOTO_THUMB_SIZE = 320;
export declare const PHOTO_DISPLAY_SIZE = 1600;
/** 说明文字上限。 */
export declare const PHOTO_CAPTION_MAX = 2000;
/** 幂等请求头名称（小写，Fastify 读取时大小写不敏感）。 */
export declare const PHOTO_IDEMPOTENCY_KEY_HEADER = "x-idempotency-key";
/** 拍摄本地墙钟：YYYY-MM-DDTHH:mm:ss，不含时区。 */
export declare const takenLocalSchema: z.ZodString;
/** 照片 DTO：默认不返回 GPS 坐标，只暴露 hasGps 与展示开关。 */
export declare const photoDtoSchema: z.ZodObject<{
    id: z.ZodString;
    regionId: z.ZodString;
    visitId: z.ZodNullable<z.ZodString>;
    originalFilename: z.ZodString;
    contentType: z.ZodString;
    bytes: z.ZodNumber;
    width: z.ZodNullable<z.ZodNumber>;
    height: z.ZodNullable<z.ZodNumber>;
    sha256: z.ZodString;
    status: z.ZodEnum<{
        ready: "ready";
        failed: "failed";
        processing: "processing";
    }>;
    errorCode: z.ZodNullable<z.ZodString>;
    caption: z.ZodNullable<z.ZodString>;
    citySortKey: z.ZodNullable<z.ZodNumber>;
    visitSortKey: z.ZodNullable<z.ZodNumber>;
    takenLocal: z.ZodNullable<z.ZodString>;
    takenOffsetMinutes: z.ZodNullable<z.ZodNumber>;
    orientation: z.ZodNullable<z.ZodNumber>;
    hasGps: z.ZodBoolean;
    gpsDisplayEnabled: z.ZodBoolean;
    revision: z.ZodNumber;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
    deletedAt: z.ZodNullable<z.ZodNumber>;
    trashedByVisitId: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export type PhotoDto = z.infer<typeof photoDtoSchema>;
/** 上传查询参数：regionId 必填；visitId 可选（必须同用户且同城）。 */
export declare const uploadPhotoQuerySchema: z.ZodObject<{
    regionId: z.ZodString;
    visitId: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export type UploadPhotoQuery = z.infer<typeof uploadPhotoQuerySchema>;
/** 列表查询参数。 */
export declare const listPhotosQuerySchema: z.ZodObject<{
    regionId: z.ZodOptional<z.ZodString>;
    visitId: z.ZodOptional<z.ZodString>;
    deleted: z.ZodOptional<z.ZodEnum<{
        true: "true";
        false: "false";
    }>>;
    sort: z.ZodOptional<z.ZodEnum<{
        manual: "manual";
        taken: "taken";
    }>>;
}, z.core.$strict>;
export type ListPhotosQuery = z.infer<typeof listPhotosQuerySchema>;
export declare const retryPhotoInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
}, z.core.$strict>;
export type RetryPhotoInput = z.infer<typeof retryPhotoInputSchema>;
/** 白名单更新：caption / takenLocal / takenOffsetMinutes。 */
export declare const updatePhotoInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
    caption: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    takenLocal: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    takenOffsetMinutes: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
}, z.core.$strict>;
export type UpdatePhotoInput = z.infer<typeof updatePhotoInputSchema>;
export declare const deletePhotoInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
}, z.core.$strict>;
export type DeletePhotoInput = z.infer<typeof deletePhotoInputSchema>;
export declare const restorePhotoInputSchema: z.ZodObject<{
    expectedRevision: z.ZodNumber;
}, z.core.$strict>;
export type RestorePhotoInput = z.infer<typeof restorePhotoInputSchema>;
/** 批次重排：完整列表，禁止重复。 */
export declare const reorderPhotosInputSchema: z.ZodObject<{
    scope: z.ZodEnum<{
        city: "city";
        visit: "visit";
    }>;
    scopeId: z.ZodString;
    ids: z.ZodArray<z.ZodString>;
}, z.core.$strict>;
export type ReorderPhotosInput = z.infer<typeof reorderPhotosInputSchema>;
/** 设置封面：photoId 为 null 表示清除封面。 */
export declare const setCoverInputSchema: z.ZodObject<{
    photoId: z.ZodNullable<z.ZodString>;
    expectedRevision: z.ZodNumber;
}, z.core.$strict>;
export type SetCoverInput = z.infer<typeof setCoverInputSchema>;
//# sourceMappingURL=media.d.ts.map