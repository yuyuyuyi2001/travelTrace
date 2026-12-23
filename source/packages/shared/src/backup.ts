import { z } from 'zod';

/**
 * 备份 / 恢复共享契约。
 *
 * - 备份产物为 ZIP：manifest.json + records.json + database.sqlite + district-catalog.json + files/**。
 * - DTO 只暴露摘要，绝不返回服务器实际路径。
 * - 恢复采用“原图不可变合并 + 候选 DB + 启动前切换”，必须显式确认。
 */

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_APP_VERSION = '1.0.0';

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

export type RecordCounts = z.infer<typeof recordCountsSchema>;

/* ------------------------------------------------------------------ *
 * 备份任务
 * ------------------------------------------------------------------ */

export const BACKUP_TASK_STATUSES = ['queued', 'running', 'ready', 'failed'] as const;
export type BackupTaskStatus = (typeof BACKUP_TASK_STATUSES)[number];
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
  errorCode: z.string().nullable(),
});

export type BackupDto = z.infer<typeof backupDtoSchema>;

export const createBackupInputSchema = z.strictObject({});

export const backupCreateResultSchema = z.object({
  id: z.string().min(1),
  status: backupTaskStatusSchema,
});

export type BackupCreateResult = z.infer<typeof backupCreateResultSchema>;

/* ------------------------------------------------------------------ *
 * Manifest
 * ------------------------------------------------------------------ */

export const backupManifestFileSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z.number().int().min(0),
});

export type BackupManifestFile = z.infer<typeof backupManifestFileSchema>;

export const backupManifestSchema = z.object({
  formatVersion: z.number().int().min(1),
  appVersion: z.string().min(1),
  /** 备份时授权目录版本；必须与 district-catalog.json 的 meta.version 一致。 */
  catalogVersion: z.string().min(1),
  createdAt: z.number().int(),
  schemaVersions: z.array(
    z.object({
      number: z.number().int().min(1),
      name: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
  recordCounts: recordCountsSchema,
  files: z.array(backupManifestFileSchema),
});

export type BackupManifest = z.infer<typeof backupManifestSchema>;

/* ------------------------------------------------------------------ *
 * 恢复预检 / 应用
 * ------------------------------------------------------------------ */

export const restorePreflightDtoSchema = z.object({
  id: z.string().min(1),
  status: z.literal('ready'),
  token: z.string().min(1),
  expiresAt: z.number().int(),
  counts: recordCountsSchema,
  currentCounts: recordCountsSchema,
  bytes: z.object({
    compressed: z.number().int().min(0),
    unpacked: z.number().int().min(0),
    files: z.number().int().min(0),
  }),
  warnings: z.array(z.string()),
});

export type RestorePreflightDto = z.infer<typeof restorePreflightDtoSchema>;

/** 选择已有备份做预检。 */
export const restorePreflightLocalInputSchema = z.strictObject({
  backupId: uuidSchema,
});

export type RestorePreflightLocalInput = z.infer<typeof restorePreflightLocalInputSchema>;

export const restoreApplyInputSchema = z.strictObject({
  preflightId: uuidSchema,
  token: z.string().min(1).max(256),
  confirmation: z.literal(RESTORE_CONFIRMATION_PHRASE),
});

export type RestoreApplyInput = z.infer<typeof restoreApplyInputSchema>;

export const restoreApplyResultSchema = z.object({
  status: z.literal('restart-required'),
});

export type RestoreApplyResult = z.infer<typeof restoreApplyResultSchema>;
