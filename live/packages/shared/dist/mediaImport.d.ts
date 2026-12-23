import { z } from 'zod';
export declare const photoImportUuidSchema: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
export declare const photoImportSha256Schema: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
export declare const photoImportDateSchema: z.ZodUnion<readonly [z.ZodString, z.ZodUnion<readonly [z.ZodObject<{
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
}, z.core.$strict>]>]>;
/** OSS object keys are exact UTF-8 paths; only forbidden path structure is rejected. */
export declare function isValidPhotoImportObjectKey(key: string): boolean;
export declare const photoImportObjectKeySchema: z.ZodString;
/** Strict core import fields plus enumerated generator metadata that is intentionally ignored. */
export declare const photoImportManifestSchema: z.ZodObject<{
    normalizedFormatVersion: z.ZodLiteral<1>;
    sourceManifestSha256: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
    target: z.ZodObject<{
        username: z.ZodOptional<z.ZodString>;
        regionSource: z.ZodOptional<z.ZodUnknown>;
        photoStatus: z.ZodOptional<z.ZodUnknown>;
        photoRevision: z.ZodOptional<z.ZodUnknown>;
        gpsDisplayEnabled: z.ZodOptional<z.ZodUnknown>;
        bodyJson: z.ZodOptional<z.ZodUnknown>;
        dateJsonFormat: z.ZodOptional<z.ZodUnknown>;
        thumbSize: z.ZodOptional<z.ZodUnknown>;
        displaySize: z.ZodOptional<z.ZodUnknown>;
        maxPixels: z.ZodOptional<z.ZodUnknown>;
        maxBytes: z.ZodOptional<z.ZodUnknown>;
        userId: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
    }, z.core.$strict>;
    regions: z.ZodArray<z.ZodObject<{
        id: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        adcode: z.ZodString;
        name: z.ZodString;
        provinceName: z.ZodString;
    }, z.core.$strict>>;
    photos: z.ZodArray<z.ZodObject<{
        id: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        ossKey: z.ZodString;
        sha256: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        bytes: z.ZodNumber;
        contentType: z.ZodEnum<{
            "image/jpeg": "image/jpeg";
            "image/png": "image/png";
            "image/webp": "image/webp";
        }>;
        relativeOriginal: z.ZodString;
        relativeThumb: z.ZodString;
        relativeDisplay: z.ZodString;
        originalFilename: z.ZodString;
        takenLocal: z.ZodString;
        takenOffsetMinutes: z.ZodNullable<z.ZodNumber>;
        orientation: z.ZodNullable<z.ZodNumber>;
        width: z.ZodNumber;
        height: z.ZodNumber;
        gpsLat: z.ZodNullable<z.ZodNumber>;
        gpsLon: z.ZodNullable<z.ZodNumber>;
        regionId: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        regionAdcode: z.ZodString;
        regionCity: z.ZodString;
        regionProvince: z.ZodString;
        visitId: z.ZodNullable<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>;
        visitTitle: z.ZodNullable<z.ZodString>;
        visitStartDate: z.ZodNullable<z.ZodUnion<readonly [z.ZodString, z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>]>>;
        visitEndDate: z.ZodNullable<z.ZodUnion<readonly [z.ZodString, z.ZodUnion<readonly [z.ZodObject<{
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
        }, z.core.$strict>]>]>>;
        citySortKey: z.ZodNumber;
        visitSortKey: z.ZodNullable<z.ZodNumber>;
        thumbSha256: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        thumbBytes: z.ZodNumber;
        displaySha256: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        displayBytes: z.ZodNumber;
        visitFolder: z.ZodOptional<z.ZodString>;
        visitSplitIndex: z.ZodOptional<z.ZodNumber>;
        sourcePath: z.ZodOptional<z.ZodString>;
        rel: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>;
    stats: z.ZodUnknown;
    normalization: z.ZodOptional<z.ZodUnknown>;
    generatedAt: z.ZodOptional<z.ZodUnknown>;
    mode: z.ZodOptional<z.ZodUnknown>;
    skipped: z.ZodOptional<z.ZodUnknown>;
    warnings: z.ZodOptional<z.ZodUnknown>;
    normalizedAt: z.ZodOptional<z.ZodUnknown>;
}, z.core.$strict>;
/** Per-photo receipt proving bytes were downloaded and hashed before this import run. */
export declare const photoImportReceiptSchema: z.ZodObject<{
    version: z.ZodLiteral<1>;
    bucket: z.ZodString;
    region: z.ZodString;
    profileId: z.ZodString;
    items: z.ZodRecord<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>, z.ZodObject<{
        photoId: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        key: z.ZodString;
        sha256: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        bytes: z.ZodNumber;
        etag: z.ZodString;
        versionId: z.ZodNullable<z.ZodString>;
        verifiedAt: z.ZodISODateTime;
        verification: z.ZodLiteral<"download-sha256">;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type PhotoImportManifest = z.infer<typeof photoImportManifestSchema>;
export type PhotoImport = PhotoImportManifest['photos'][number];
export type PhotoImportRegion = PhotoImportManifest['regions'][number];
export type PhotoImportDate = z.infer<typeof photoImportDateSchema>;
export type PhotoImportReceipt = z.infer<typeof photoImportReceiptSchema>;
//# sourceMappingURL=mediaImport.d.ts.map