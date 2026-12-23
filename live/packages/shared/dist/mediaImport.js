import { z } from 'zod';
import { takenLocalSchema } from './media.js';
import { businessDateSchema } from './travel.js';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TAKEN_LOCAL_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
function hasControlCharacters(value) {
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint !== undefined &&
            (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f))) {
            return true;
        }
    }
    return false;
}
function isValidCalendarDate(year, month, day) {
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day);
    return (date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day);
}
function utf8ByteLength(value) {
    let byteLength = 0;
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint <= 0x7f)
            byteLength += 1;
        else if (codePoint <= 0x7ff)
            byteLength += 2;
        else if (codePoint <= 0xffff)
            byteLength += 3;
        else
            byteLength += 4;
    }
    return byteLength;
}
export const photoImportUuidSchema = z
    .string()
    .regex(UUID_PATTERN)
    .transform((value) => value.toLowerCase());
export const photoImportSha256Schema = z.string().regex(SHA256_PATTERN).transform((value) => value.toLowerCase());
export const photoImportDateSchema = z.union([
    z.string().regex(DATE_PATTERN).refine((value) => {
        const [year, month, day] = value.split('-').map(Number);
        return isValidCalendarDate(year, month, day);
    }),
    businessDateSchema,
]);
/** OSS object keys are exact UTF-8 paths; only forbidden path structure is rejected. */
export function isValidPhotoImportObjectKey(key) {
    if (key.length === 0 ||
        utf8ByteLength(key) > 1023 ||
        !key.startsWith('photos/') ||
        key.includes('\\') ||
        hasControlCharacters(key)) {
        return false;
    }
    const segments = key.split('/');
    return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}
export const photoImportObjectKeySchema = z.string().refine(isValidPhotoImportObjectKey);
const positiveInteger = z.number().int().positive().max(2_147_483_647);
const nonNegativeInteger = z.number().int().nonnegative().max(2_147_483_647);
const validTakenLocalSchema = takenLocalSchema.refine((value) => {
    if (!TAKEN_LOCAL_PATTERN.test(value))
        return false;
    const [datePart, timePart] = value.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    const [hour, minute, second] = timePart.split(':').map(Number);
    return (isValidCalendarDate(year, month, day) &&
        hour <= 23 &&
        minute <= 59 &&
        second <= 59);
});
const importPhotoSchema = z.strictObject({
    id: photoImportUuidSchema,
    ossKey: photoImportObjectKeySchema,
    sha256: photoImportSha256Schema,
    bytes: positiveInteger,
    contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
    relativeOriginal: z.string().min(1),
    relativeThumb: z.string().min(1),
    relativeDisplay: z.string().min(1),
    originalFilename: z.string().min(1).max(512),
    takenLocal: validTakenLocalSchema,
    takenOffsetMinutes: z.number().int().min(-840).max(840).nullable(),
    orientation: z.number().int().min(1).max(8).nullable(),
    width: positiveInteger,
    height: positiveInteger,
    gpsLat: z.number().finite().min(-90).max(90).nullable(),
    gpsLon: z.number().finite().min(-180).max(180).nullable(),
    regionId: photoImportUuidSchema,
    regionAdcode: z.string().regex(/^\d{6}$/),
    regionCity: z.string().trim().min(1).max(120),
    regionProvince: z.string().trim().min(1).max(120),
    visitId: photoImportUuidSchema.nullable(),
    visitTitle: z.string().trim().min(1).max(120).nullable(),
    visitStartDate: photoImportDateSchema.nullable(),
    visitEndDate: photoImportDateSchema.nullable(),
    citySortKey: positiveInteger,
    visitSortKey: positiveInteger.nullable(),
    thumbSha256: photoImportSha256Schema,
    thumbBytes: positiveInteger,
    displaySha256: photoImportSha256Schema,
    displayBytes: positiveInteger,
    // These known generator fields describe the source only. Import never reads sourcePath.
    visitFolder: z.string().optional(),
    visitSplitIndex: nonNegativeInteger.optional(),
    sourcePath: z.string().optional(),
    rel: z.string().optional(),
});
const importRegionSchema = z.strictObject({
    id: photoImportUuidSchema,
    adcode: z.string().regex(/^\d{6}$/),
    name: z.string().trim().min(1).max(120),
    provinceName: z.string().trim().min(1).max(120),
});
const ignoredTargetMetadataSchema = {
    username: z.string().optional(),
    regionSource: z.unknown().optional(),
    photoStatus: z.unknown().optional(),
    photoRevision: z.unknown().optional(),
    gpsDisplayEnabled: z.unknown().optional(),
    bodyJson: z.unknown().optional(),
    dateJsonFormat: z.unknown().optional(),
    thumbSize: z.unknown().optional(),
    displaySize: z.unknown().optional(),
    maxPixels: z.unknown().optional(),
    maxBytes: z.unknown().optional(),
};
const importTargetSchema = z.strictObject({
    userId: photoImportUuidSchema,
    ...ignoredTargetMetadataSchema,
});
/** Strict core import fields plus enumerated generator metadata that is intentionally ignored. */
export const photoImportManifestSchema = z.strictObject({
    normalizedFormatVersion: z.literal(1),
    sourceManifestSha256: photoImportSha256Schema,
    target: importTargetSchema,
    regions: z.array(importRegionSchema).min(1),
    photos: z.array(importPhotoSchema).min(1),
    stats: z.unknown(),
    normalization: z.unknown().optional(),
    generatedAt: z.unknown().optional(),
    mode: z.unknown().optional(),
    skipped: z.unknown().optional(),
    warnings: z.unknown().optional(),
    normalizedAt: z.unknown().optional(),
});
const receiptItemSchema = z.strictObject({
    photoId: photoImportUuidSchema,
    key: photoImportObjectKeySchema,
    sha256: photoImportSha256Schema,
    bytes: positiveInteger,
    etag: z.string().min(1),
    versionId: z.string().min(1).nullable(),
    verifiedAt: z.iso.datetime({ offset: true }),
    verification: z.literal('download-sha256'),
});
/** Per-photo receipt proving bytes were downloaded and hashed before this import run. */
export const photoImportReceiptSchema = z.strictObject({
    version: z.literal(1),
    bucket: z.string().min(1),
    region: z.string().min(1),
    profileId: z.string().min(1),
    items: z.record(photoImportUuidSchema, receiptItemSchema),
});
//# sourceMappingURL=mediaImport.js.map