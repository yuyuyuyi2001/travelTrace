import { z } from 'zod';
/**
 * 备份 / 恢复共享契约。
 *
 * - 备份产物为 ZIP：manifest.json + records.json + database.sqlite + district-catalog.json + files/**。
 * - DTO 只暴露摘要，绝不返回服务器实际路径。
 * - 恢复采用“原图不可变合并 + 候选 DB + 启动前切换”，必须显式确认。
 */
export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_LEGACY_FORMAT_VERSION = 1;
export const BACKUP_APP_VERSION = '1.0.0';
export const BACKUP_MODES = ['reference', 'full'];
export const backupModeSchema = z.enum(BACKUP_MODES);
/** 恢复确认口令（服务端字面量校验）。 */
export const RESTORE_CONFIRMATION_PHRASE = '恢复并替换当前数据';
/** 预检 token 有效期（毫秒）。 */
export const RESTORE_PREFLIGHT_TTL_MS = 10 * 60 * 1000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().regex(uuidPattern, '必须是 UUID');
/* ------------------------------------------------------------------ *
 * 记录计数
 * ------------------------------------------------------------------ */
export const recordCountsSchema = z.object({
    users: z.number().int().min(0),
    regions: z.number().int().min(0),
    footprints: z.number().int().min(0),
    visits: z.number().int().min(0),
    visitDrafts: z.number().int().min(0),
    appSettings: z.number().int().min(0),
    photos: z.number().int().min(0),
    mediaJobs: z.number().int().min(0),
});
/* ------------------------------------------------------------------ *
 * 备份任务
 * ------------------------------------------------------------------ */
export const BACKUP_TASK_STATUSES = ['queued', 'running', 'ready', 'failed'];
export const backupTaskStatusSchema = z.enum(BACKUP_TASK_STATUSES);
/** 备份摘要 DTO：无实际路径、无内容。 */
export const backupDtoSchema = z.object({
    id: z.string().min(1),
    status: backupTaskStatusSchema,
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    byteSize: z.number().int().min(0).nullable(),
    fileCount: z.number().int().min(0).nullable(),
    recordCounts: recordCountsSchema.nullable(),
    /** v1 历史任务不带模式字段；新任务明确区分 reference/full。 */
    mode: backupModeSchema.optional(),
    formatVersion: z.number().int().min(1).optional(),
    packageOriginalCount: z.number().int().min(0).optional(),
    remoteOriginalCount: z.number().int().min(0).optional(),
    errorCode: z.string().nullable(),
});
export const createBackupInputSchema = z.strictObject({});
export const backupCreateResultSchema = z.object({
    id: z.string().min(1),
    status: backupTaskStatusSchema,
});
/* ------------------------------------------------------------------ *
 * Manifest
 * ------------------------------------------------------------------ */
export const backupManifestFileSchema = z.object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteSize: z.number().int().min(0),
});
const backupManifestBaseShape = {
    appVersion: z.string().min(1),
    /** 备份时授权目录版本；必须与 district-catalog.json 的 meta.version 一致。 */
    catalogVersion: z.string().min(1),
    createdAt: z.number().int(),
    schemaVersions: z.array(z.object({
        number: z.number().int().min(1),
        name: z.string().min(1),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })),
    recordCounts: recordCountsSchema,
    files: z.array(backupManifestFileSchema),
};
/** 严格保留旧归档形状；不能把缺字段的 v1 包当成 v2 接受。 */
export const backupManifestV1Schema = z.strictObject({
    formatVersion: z.literal(BACKUP_LEGACY_FORMAT_VERSION),
    ...backupManifestBaseShape,
});
export const backupManifestV2Schema = z.strictObject({
    formatVersion: z.literal(BACKUP_FORMAT_VERSION),
    ...backupManifestBaseShape,
    mode: backupModeSchema,
    packageOriginalCount: z.number().int().min(0),
    remoteOriginalCount: z.number().int().min(0),
    remoteOriginalsPath: z.literal('remote-originals.json'),
    storageConfigPath: z.literal('storage-config.json'),
});
export const backupManifestSchema = z.discriminatedUnion('formatVersion', [
    backupManifestV1Schema,
    backupManifestV2Schema,
]);
const controlledOriginalPathSchema = z
    .string()
    .regex(/^originals\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp)$/i);
/** v2 远端原图索引；不包含凭据或可访问 URL。 */
export const remoteOriginalReferenceSchema = z.strictObject({
    photoId: uuidSchema,
    profileId: z.string().min(1).max(64),
    objectKey: z.string().min(1).max(1024),
    relativePath: controlledOriginalPathSchema,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().positive(),
    contentType: z.string().min(1).max(128),
});
export const remoteOriginalsFileSchema = z.strictObject({
    schemaVersion: z.literal(1),
    originals: z.array(remoteOriginalReferenceSchema),
});
/** 只说明非秘密存储模式与 profile；实际凭据始终由恢复者单独配置。 */
export const storageConfigDescriptionSchema = z.strictObject({
    schemaVersion: z.literal(1),
    backend: z.enum(['local', 'object', 'mixed']),
    remoteProfiles: z.array(z.string().min(1).max(64)),
    credentialsRequiredSeparately: z.boolean(),
});
/* ------------------------------------------------------------------ *
 * 恢复预检 / 应用
 * ------------------------------------------------------------------ */
export const restorePreflightDtoSchema = z.object({
    id: z.string().min(1),
    status: z.literal('ready'),
    token: z.string().min(1),
    expiresAt: z.number().int(),
    mode: backupModeSchema,
    formatVersion: z.number().int().min(1),
    packageOriginalCount: z.number().int().min(0),
    remoteOriginalCount: z.number().int().min(0),
    counts: recordCountsSchema,
    currentCounts: recordCountsSchema,
    bytes: z.object({
        compressed: z.number().int().min(0),
        unpacked: z.number().int().min(0),
        files: z.number().int().min(0),
    }),
    warnings: z.array(z.string()),
});
/** 选择已有备份做预检。 */
export const restorePreflightLocalInputSchema = z.strictObject({
    backupId: uuidSchema,
});
export const restoreApplyInputSchema = z.strictObject({
    preflightId: uuidSchema,
    token: z.string().min(1).max(256),
    confirmation: z.literal(RESTORE_CONFIRMATION_PHRASE),
});
export const restoreApplyResultSchema = z.object({
    status: z.literal('restart-required'),
});
//# sourceMappingURL=backup.js.map