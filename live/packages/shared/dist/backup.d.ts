import { z } from 'zod';
/**
 * 备份 / 恢复共享契约。
 *
 * - 备份产物为 ZIP：manifest.json + records.json + database.sqlite + district-catalog.json + files/**。
 * - DTO 只暴露摘要，绝不返回服务器实际路径。
 * - 恢复采用“原图不可变合并 + 候选 DB + 启动前切换”，必须显式确认。
 */
export declare const BACKUP_FORMAT_VERSION = 2;
export declare const BACKUP_LEGACY_FORMAT_VERSION = 1;
export declare const BACKUP_APP_VERSION = "1.0.0";
export declare const BACKUP_MODES: readonly ["reference", "full"];
export type BackupMode = (typeof BACKUP_MODES)[number];
export declare const backupModeSchema: z.ZodEnum<{
    reference: "reference";
    full: "full";
}>;
/** 恢复确认口令（服务端字面量校验）。 */
export declare const RESTORE_CONFIRMATION_PHRASE = "\u6062\u590D\u5E76\u66FF\u6362\u5F53\u524D\u6570\u636E";
/** 预检 token 有效期（毫秒）。 */
export declare const RESTORE_PREFLIGHT_TTL_MS: number;
export declare const recordCountsSchema: z.ZodObject<{
    users: z.ZodNumber;
    regions: z.ZodNumber;
    footprints: z.ZodNumber;
    visits: z.ZodNumber;
    visitDrafts: z.ZodNumber;
    appSettings: z.ZodNumber;
    photos: z.ZodNumber;
    mediaJobs: z.ZodNumber;
}, z.core.$strip>;
export type RecordCounts = z.infer<typeof recordCountsSchema>;
export declare const BACKUP_TASK_STATUSES: readonly ["queued", "running", "ready", "failed"];
export type BackupTaskStatus = (typeof BACKUP_TASK_STATUSES)[number];
export declare const backupTaskStatusSchema: z.ZodEnum<{
    queued: "queued";
    running: "running";
    ready: "ready";
    failed: "failed";
}>;
/** 备份摘要 DTO：无实际路径、无内容。 */
export declare const backupDtoSchema: z.ZodObject<{
    id: z.ZodString;
    status: z.ZodEnum<{
        queued: "queued";
        running: "running";
        ready: "ready";
        failed: "failed";
    }>;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
    byteSize: z.ZodNullable<z.ZodNumber>;
    fileCount: z.ZodNullable<z.ZodNumber>;
    recordCounts: z.ZodNullable<z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>>;
    mode: z.ZodOptional<z.ZodEnum<{
        reference: "reference";
        full: "full";
    }>>;
    formatVersion: z.ZodOptional<z.ZodNumber>;
    packageOriginalCount: z.ZodOptional<z.ZodNumber>;
    remoteOriginalCount: z.ZodOptional<z.ZodNumber>;
    errorCode: z.ZodNullable<z.ZodString>;
}, z.core.$strip>;
export type BackupDto = z.infer<typeof backupDtoSchema>;
export declare const createBackupInputSchema: z.ZodObject<{}, z.core.$strict>;
export declare const backupCreateResultSchema: z.ZodObject<{
    id: z.ZodString;
    status: z.ZodEnum<{
        queued: "queued";
        running: "running";
        ready: "ready";
        failed: "failed";
    }>;
}, z.core.$strip>;
export type BackupCreateResult = z.infer<typeof backupCreateResultSchema>;
export declare const backupManifestFileSchema: z.ZodObject<{
    path: z.ZodString;
    sha256: z.ZodString;
    byteSize: z.ZodNumber;
}, z.core.$strip>;
export type BackupManifestFile = z.infer<typeof backupManifestFileSchema>;
/** 严格保留旧归档形状；不能把缺字段的 v1 包当成 v2 接受。 */
export declare const backupManifestV1Schema: z.ZodObject<{
    appVersion: z.ZodString;
    catalogVersion: z.ZodString;
    createdAt: z.ZodNumber;
    schemaVersions: z.ZodArray<z.ZodObject<{
        number: z.ZodNumber;
        name: z.ZodString;
        sha256: z.ZodString;
    }, z.core.$strip>>;
    recordCounts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        sha256: z.ZodString;
        byteSize: z.ZodNumber;
    }, z.core.$strip>>;
    formatVersion: z.ZodLiteral<1>;
}, z.core.$strict>;
export declare const backupManifestV2Schema: z.ZodObject<{
    mode: z.ZodEnum<{
        reference: "reference";
        full: "full";
    }>;
    packageOriginalCount: z.ZodNumber;
    remoteOriginalCount: z.ZodNumber;
    remoteOriginalsPath: z.ZodLiteral<"remote-originals.json">;
    storageConfigPath: z.ZodLiteral<"storage-config.json">;
    appVersion: z.ZodString;
    catalogVersion: z.ZodString;
    createdAt: z.ZodNumber;
    schemaVersions: z.ZodArray<z.ZodObject<{
        number: z.ZodNumber;
        name: z.ZodString;
        sha256: z.ZodString;
    }, z.core.$strip>>;
    recordCounts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        sha256: z.ZodString;
        byteSize: z.ZodNumber;
    }, z.core.$strip>>;
    formatVersion: z.ZodLiteral<2>;
}, z.core.$strict>;
export declare const backupManifestSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    appVersion: z.ZodString;
    catalogVersion: z.ZodString;
    createdAt: z.ZodNumber;
    schemaVersions: z.ZodArray<z.ZodObject<{
        number: z.ZodNumber;
        name: z.ZodString;
        sha256: z.ZodString;
    }, z.core.$strip>>;
    recordCounts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        sha256: z.ZodString;
        byteSize: z.ZodNumber;
    }, z.core.$strip>>;
    formatVersion: z.ZodLiteral<1>;
}, z.core.$strict>, z.ZodObject<{
    mode: z.ZodEnum<{
        reference: "reference";
        full: "full";
    }>;
    packageOriginalCount: z.ZodNumber;
    remoteOriginalCount: z.ZodNumber;
    remoteOriginalsPath: z.ZodLiteral<"remote-originals.json">;
    storageConfigPath: z.ZodLiteral<"storage-config.json">;
    appVersion: z.ZodString;
    catalogVersion: z.ZodString;
    createdAt: z.ZodNumber;
    schemaVersions: z.ZodArray<z.ZodObject<{
        number: z.ZodNumber;
        name: z.ZodString;
        sha256: z.ZodString;
    }, z.core.$strip>>;
    recordCounts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        sha256: z.ZodString;
        byteSize: z.ZodNumber;
    }, z.core.$strip>>;
    formatVersion: z.ZodLiteral<2>;
}, z.core.$strict>], "formatVersion">;
export type BackupManifest = z.infer<typeof backupManifestSchema>;
/** v2 远端原图索引；不包含凭据或可访问 URL。 */
export declare const remoteOriginalReferenceSchema: z.ZodObject<{
    photoId: z.ZodString;
    profileId: z.ZodString;
    objectKey: z.ZodString;
    relativePath: z.ZodString;
    sha256: z.ZodString;
    bytes: z.ZodNumber;
    contentType: z.ZodString;
}, z.core.$strict>;
export type RemoteOriginalReference = z.infer<typeof remoteOriginalReferenceSchema>;
export declare const remoteOriginalsFileSchema: z.ZodObject<{
    schemaVersion: z.ZodLiteral<1>;
    originals: z.ZodArray<z.ZodObject<{
        photoId: z.ZodString;
        profileId: z.ZodString;
        objectKey: z.ZodString;
        relativePath: z.ZodString;
        sha256: z.ZodString;
        bytes: z.ZodNumber;
        contentType: z.ZodString;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type RemoteOriginalsFile = z.infer<typeof remoteOriginalsFileSchema>;
/** 只说明非秘密存储模式与 profile；实际凭据始终由恢复者单独配置。 */
export declare const storageConfigDescriptionSchema: z.ZodObject<{
    schemaVersion: z.ZodLiteral<1>;
    backend: z.ZodEnum<{
        object: "object";
        local: "local";
        mixed: "mixed";
    }>;
    remoteProfiles: z.ZodArray<z.ZodString>;
    credentialsRequiredSeparately: z.ZodBoolean;
}, z.core.$strict>;
export type StorageConfigDescription = z.infer<typeof storageConfigDescriptionSchema>;
export declare const restorePreflightDtoSchema: z.ZodObject<{
    id: z.ZodString;
    status: z.ZodLiteral<"ready">;
    token: z.ZodString;
    expiresAt: z.ZodNumber;
    mode: z.ZodEnum<{
        reference: "reference";
        full: "full";
    }>;
    formatVersion: z.ZodNumber;
    packageOriginalCount: z.ZodNumber;
    remoteOriginalCount: z.ZodNumber;
    counts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    currentCounts: z.ZodObject<{
        users: z.ZodNumber;
        regions: z.ZodNumber;
        footprints: z.ZodNumber;
        visits: z.ZodNumber;
        visitDrafts: z.ZodNumber;
        appSettings: z.ZodNumber;
        photos: z.ZodNumber;
        mediaJobs: z.ZodNumber;
    }, z.core.$strip>;
    bytes: z.ZodObject<{
        compressed: z.ZodNumber;
        unpacked: z.ZodNumber;
        files: z.ZodNumber;
    }, z.core.$strip>;
    warnings: z.ZodArray<z.ZodString>;
}, z.core.$strip>;
export type RestorePreflightDto = z.infer<typeof restorePreflightDtoSchema>;
/** 选择已有备份做预检。 */
export declare const restorePreflightLocalInputSchema: z.ZodObject<{
    backupId: z.ZodString;
}, z.core.$strict>;
export type RestorePreflightLocalInput = z.infer<typeof restorePreflightLocalInputSchema>;
export declare const restoreApplyInputSchema: z.ZodObject<{
    preflightId: z.ZodString;
    token: z.ZodString;
    confirmation: z.ZodLiteral<"恢复并替换当前数据">;
}, z.core.$strict>;
export type RestoreApplyInput = z.infer<typeof restoreApplyInputSchema>;
export declare const restoreApplyResultSchema: z.ZodObject<{
    status: z.ZodLiteral<"restart-required">;
}, z.core.$strip>;
export type RestoreApplyResult = z.infer<typeof restoreApplyResultSchema>;
//# sourceMappingURL=backup.d.ts.map