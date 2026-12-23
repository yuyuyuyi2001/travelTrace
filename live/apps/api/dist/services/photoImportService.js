import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import sharp from 'sharp';
import { businessDateBounds, createVisitInputSchema, emptyRichBody, findCatalogCity, photoImportManifestSchema, photoImportReceiptSchema, } from '@mytravel/shared';
import { createOriginalStorage, } from './originalStorage.js';
import { syncFootprintForRegion } from '../repositories/footprintRepository.js';
const MAX_CONCURRENCY = 4;
const BATCH_HASH_PATTERN = /^[0-9a-f]{64}$/;
export class PhotoImportError extends Error {
    code;
    constructor(code) {
        super(code);
        this.name = 'PhotoImportError';
        this.code = code;
    }
}
function sha256(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}
function normalizeRegion(value) {
    const lower = value.toLowerCase();
    return lower.startsWith('oss-') ? lower.slice(4) : lower;
}
function dateToBusinessDate(value) {
    if (typeof value !== 'string')
        return value;
    const [year, month, day] = value.split('-').map(Number);
    return { precision: 'day', year, month, day };
}
function businessDateJson(value) {
    return JSON.stringify(dateToBusinessDate(value));
}
function businessDateBoundsFor(value) {
    return businessDateBounds(dateToBusinessDate(value));
}
function takenDateNumber(photo) {
    const [year, month, day] = photo.takenLocal.slice(0, 10).split('-').map(Number);
    return year * 10000 + month * 100 + day;
}
function createResolvedRegionId() {
    return randomUUID().toLowerCase();
}
function ensureCatalogRegion(manifest) {
    const sourceById = new Map();
    const adcodes = new Set();
    for (const region of manifest.regions) {
        if (sourceById.has(region.id) || adcodes.has(region.adcode)) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
        sourceById.set(region.id, region);
        adcodes.add(region.adcode);
        const catalog = findCatalogCity(region.adcode);
        if (!catalog ||
            (region.name !== catalog.name && !catalog.aliases.includes(region.name)) ||
            region.provinceName !== catalog.provinceName) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
    }
    const photoIds = new Set();
    const objectKeys = new Set();
    for (const photo of manifest.photos) {
        if (photoIds.has(photo.id) || objectKeys.has(photo.ossKey)) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
        photoIds.add(photo.id);
        objectKeys.add(photo.ossKey);
        const region = sourceById.get(photo.regionId);
        const catalog = findCatalogCity(photo.regionAdcode);
        const extension = photo.relativeOriginal.match(/^originals\/([0-9a-f-]+)\.(jpg|png|webp)$/i);
        const expectedMime = extension?.[2] === 'jpg' ? 'image/jpeg' : `image/${extension?.[2] ?? ''}`;
        if (!region ||
            region.adcode !== photo.regionAdcode ||
            region.provinceName !== photo.regionProvince ||
            !catalog ||
            (photo.regionCity !== catalog.name && !catalog.aliases.includes(photo.regionCity)) ||
            photo.regionProvince !== catalog.provinceName ||
            !extension ||
            extension[1].toLowerCase() !== photo.id ||
            photo.contentType !== expectedMime ||
            photo.relativeThumb !== `thumbs/${photo.id}.webp` ||
            photo.relativeDisplay !== `displays/${photo.id}.webp` ||
            (photo.gpsLat === null) !== (photo.gpsLon === null)) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
    }
    const visits = new Map();
    for (const photo of manifest.photos) {
        if (photo.visitId === null) {
            if (photo.visitTitle !== null ||
                photo.visitStartDate !== null ||
                photo.visitEndDate !== null ||
                photo.visitSortKey !== null) {
                throw new PhotoImportError('INVALID_MANIFEST');
            }
            continue;
        }
        if (photo.visitTitle === null ||
            photo.visitStartDate === null ||
            photo.visitEndDate === null ||
            photo.visitSortKey === null) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
        const group = visits.get(photo.visitId);
        if (!group) {
            visits.set(photo.visitId, {
                regionId: photo.regionId,
                title: photo.visitTitle,
                start: photo.visitStartDate,
                end: photo.visitEndDate,
                photos: [photo],
            });
        }
        else {
            if (group.regionId !== photo.regionId ||
                group.title !== photo.visitTitle ||
                businessDateJson(group.start) !== businessDateJson(photo.visitStartDate) ||
                businessDateJson(group.end) !== businessDateJson(photo.visitEndDate)) {
                throw new PhotoImportError('INVALID_MANIFEST');
            }
            group.photos.push(photo);
        }
    }
    for (const [visitId, group] of visits) {
        const parsed = createVisitInputSchema.safeParse({
            regionId: group.regionId,
            title: group.title,
            startDate: dateToBusinessDate(group.start),
            endDate: dateToBusinessDate(group.end),
            visitStatus: 'visited',
            travelType: 'leisure',
            body: emptyRichBody(),
            lifecycle: 'published',
        });
        if (!parsed.success || visitId.length === 0) {
            throw new PhotoImportError('INVALID_MANIFEST');
        }
        const start = businessDateBoundsFor(group.start);
        const end = businessDateBoundsFor(group.end);
        for (const photo of group.photos) {
            const shotDay = takenDateNumber(photo);
            if ((start && shotDay < start.start) || (end && shotDay > end.end)) {
                throw new PhotoImportError('INVALID_MANIFEST');
            }
        }
    }
}
function pathIsInside(root, target) {
    const difference = relative(root, target);
    return difference !== '' && difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}
async function assertNoSymlinkComponents(path) {
    const absolute = resolve(path);
    const components = [];
    let current = absolute;
    while (true) {
        components.unshift(current);
        const parent = dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    for (const component of components) {
        try {
            if ((await lstat(component)).isSymbolicLink())
                throw new Error('variant-link');
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
    }
}
async function readVerifiedVariant(mediaRoot, relativePath, expectedBytes, expectedSha256, maxBytes, maxPixels) {
    if (expectedBytes > maxBytes)
        throw new Error('variant-size');
    const rootPath = resolve(mediaRoot);
    await assertNoSymlinkComponents(rootPath);
    const rootInfo = await lstat(rootPath);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
        throw new Error('media-root');
    const rootRealPath = await realpath(rootPath);
    const pieces = relativePath.split('/');
    let current = rootRealPath;
    for (let index = 0; index < pieces.length; index += 1) {
        current = join(current, pieces[index]);
        if (!pathIsInside(rootRealPath, current))
            throw new Error('variant-path');
        const info = await lstat(current);
        if (info.isSymbolicLink())
            throw new Error('variant-link');
        if (index < pieces.length - 1 ? !info.isDirectory() : !info.isFile()) {
            throw new Error('variant-type');
        }
    }
    if ((await realpath(current)) !== current)
        throw new Error('variant-realpath');
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const file = await open(current, flags);
    let content;
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size !== expectedBytes || info.size > maxBytes) {
            throw new Error('variant-size');
        }
        content = await file.readFile();
    }
    finally {
        await file.close();
    }
    if (content.length !== expectedBytes || sha256(content) !== expectedSha256) {
        throw new Error('variant-hash');
    }
    const decoderOptions = { limitInputPixels: maxPixels, failOn: 'error' };
    const metadata = await sharp(content, decoderOptions).metadata();
    if (metadata.format !== 'webp' || !metadata.width || !metadata.height) {
        throw new Error('variant-format');
    }
    // stats forces a full decode; metadata alone would accept truncated pixel data.
    await sharp(content, decoderOptions).stats();
}
function itemResult(plan, status = plan.status, errorCode = plan.errorCode) {
    return {
        photoId: plan.photo.id,
        sourceRegionId: plan.photo.regionId,
        resolvedRegionId: plan.resolvedRegionId,
        visitId: plan.photo.visitId,
        status,
        errorCode,
    };
}
function reportCounts(items, visits, regions) {
    return {
        photos: items.length,
        inserted: items.filter((item) => item.status === 'inserted').length,
        reused: items.filter((item) => item.status === 'reused').length,
        conflicts: items.filter((item) => item.status === 'conflict').length,
        failed: items.filter((item) => item.status === 'failed').length,
        visits,
        regions,
    };
}
function reportFromPlans(batchId, status, manifest, regions, items) {
    const visitIds = [...new Set(manifest.photos.flatMap((photo) => (photo.visitId ? [photo.visitId] : [])))].sort();
    const regionMappings = regions.map((region) => ({
        sourceRegionId: region.sourceRegionId,
        adcode: region.adcode,
        name: region.name,
        provinceName: region.provinceName,
        resolvedRegionId: region.resolvedRegionId,
        created: region.created,
    }));
    return {
        batchId,
        status,
        counts: reportCounts(items, visitIds.length, regions.length),
        photoIds: manifest.photos.map((photo) => photo.id),
        visitIds,
        regionMappings,
        items,
    };
}
function getExistingPhoto(database, photoId) {
    return database.sqlite
        .prepare(`SELECT id, user_id, region_id, visit_id, sha256, bytes, status, deleted_at,
              relative_original, original_storage, original_profile_id, original_object_key,
              relative_thumb, relative_display, idempotency_key
       FROM photos WHERE id = ?`)
        .get(photoId);
}
function matchesExistingPhoto(existing, photo, userId, regionId, profileId) {
    return (existing.user_id === userId &&
        existing.region_id === regionId &&
        (existing.visit_id ?? null) === photo.visitId &&
        existing.sha256 === photo.sha256 &&
        existing.bytes === photo.bytes &&
        existing.status === 'ready' &&
        existing.deleted_at === null &&
        existing.relative_original === photo.relativeOriginal &&
        existing.original_storage === 'object' &&
        existing.original_profile_id === profileId &&
        existing.original_object_key === photo.ossKey &&
        existing.relative_thumb === photo.relativeThumb &&
        existing.relative_display === photo.relativeDisplay &&
        existing.idempotency_key === photo.id);
}
function photoReference(photo, profileId) {
    return {
        storage: 'object',
        profileId,
        objectKey: photo.ossKey,
        relativePath: photo.relativeOriginal,
        bytes: photo.bytes,
        sha256: photo.sha256,
        contentType: photo.contentType,
    };
}
async function mapBounded(values, limit, mapper) {
    const result = new Array(values.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
        while (true) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= values.length)
                return;
            result[index] = await mapper(values[index], index);
        }
    });
    await Promise.all(workers);
    return result;
}
function verifyReceiptContext(receipt, manifest, config) {
    if (config.ORIGINAL_STORAGE_BACKEND !== 'oss' ||
        !config.OSS_BUCKET ||
        !config.OSS_REGION ||
        !config.OSS_PROFILE_ID) {
        throw new PhotoImportError('STORAGE_CONFIGURATION');
    }
    if (!receipt)
        return;
    if (receipt.bucket !== config.OSS_BUCKET ||
        normalizeRegion(receipt.region) !== normalizeRegion(config.OSS_REGION) ||
        receipt.profileId !== config.OSS_PROFILE_ID) {
        throw new PhotoImportError('INVALID_RECEIPT');
    }
    for (const [photoId, item] of Object.entries(receipt.items)) {
        if (item.photoId !== photoId)
            throw new PhotoImportError('INVALID_RECEIPT');
    }
    for (const photo of manifest.photos) {
        const item = receipt.items[photo.id];
        if (!item ||
            item.photoId !== photo.id ||
            item.key !== photo.ossKey ||
            item.sha256 !== photo.sha256 ||
            item.bytes !== photo.bytes ||
            item.verification !== 'download-sha256' ||
            item.etag.length === 0) {
            throw new PhotoImportError('INVALID_RECEIPT');
        }
    }
}
function loadReceipt(value) {
    const parsed = photoImportReceiptSchema.safeParse(value);
    if (!parsed.success)
        throw new PhotoImportError('INVALID_RECEIPT');
    return parsed.data;
}
function ensureUserExists(database, userId) {
    const row = database.sqlite.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!row)
        throw new PhotoImportError('TARGET_USER_NOT_FOUND');
}
function existingVisit(database, visitId) {
    return database.sqlite
        .prepare('SELECT id, user_id, region_id, lifecycle, deleted_at, cover_photo_id, revision FROM visits WHERE id = ?')
        .get(visitId);
}
function visitRowCompatible(row, visitId, userId, resolvedRegionId) {
    return (row.id === visitId &&
        row.user_id === userId &&
        row.region_id === resolvedRegionId &&
        row.lifecycle === 'published' &&
        row.deleted_at === null);
}
function assertReceiptItem(receipt, photo) {
    const item = receipt.items[photo.id];
    if (!item)
        throw new PhotoImportError('INVALID_RECEIPT');
    return item;
}
function createPhotoImportService(options) {
    const { database, config } = options;
    const originalStorage = options.originalStorage ?? createOriginalStorage(config, options.mediaRoot);
    const now = options.now ?? Date.now;
    async function prepare(input) {
        const hash = input.manifestSha256.toLowerCase();
        if (!BATCH_HASH_PATTERN.test(hash))
            throw new PhotoImportError('INVALID_MANIFEST');
        const parsedManifest = photoImportManifestSchema.safeParse(input.manifest);
        if (!parsedManifest.success)
            throw new PhotoImportError('INVALID_MANIFEST');
        const manifest = parsedManifest.data;
        ensureCatalogRegion(manifest);
        ensureUserExists(database, manifest.target.userId);
        const receipt = input.receipt === undefined ? undefined : loadReceipt(input.receipt);
        verifyReceiptContext(receipt, manifest, config);
        const regionPlans = manifest.regions.map((region) => {
            const existing = database.sqlite
                .prepare('SELECT id FROM regions WHERE adcode = ?')
                .get(region.adcode);
            return {
                sourceRegionId: region.id,
                adcode: region.adcode,
                name: findCatalogCity(region.adcode).name,
                provinceName: findCatalogCity(region.adcode).provinceName,
                resolvedRegionId: existing?.id ?? createResolvedRegionId(),
                created: !existing,
            };
        });
        const regionBySourceId = new Map(regionPlans.map((region) => [region.sourceRegionId, region]));
        const visitGroups = new Map();
        for (const photo of manifest.photos) {
            if (!photo.visitId)
                continue;
            const current = visitGroups.get(photo.visitId);
            if (current)
                current.photoIds.push(photo.id);
            else
                visitGroups.set(photo.visitId, { photo, photoIds: [photo.id] });
        }
        const visitPlans = [];
        const conflictingVisits = new Set();
        for (const [visitId, group] of visitGroups) {
            const regionPlan = regionBySourceId.get(group.photo.regionId);
            if (!regionPlan)
                throw new PhotoImportError('INVALID_MANIFEST');
            const existing = existingVisit(database, visitId);
            if (existing && !visitRowCompatible(existing, visitId, manifest.target.userId, regionPlan.resolvedRegionId)) {
                conflictingVisits.add(visitId);
            }
            visitPlans.push({
                id: visitId,
                sourceRegionId: group.photo.regionId,
                title: group.photo.visitTitle,
                startDate: dateToBusinessDate(group.photo.visitStartDate),
                endDate: dateToBusinessDate(group.photo.visitEndDate),
                photoIds: group.photoIds,
            });
        }
        const photoPlans = manifest.photos.map((photo) => {
            const regionPlan = regionBySourceId.get(photo.regionId);
            if (!regionPlan)
                throw new PhotoImportError('INVALID_MANIFEST');
            const existing = getExistingPhoto(database, photo.id);
            const keyRows = database.sqlite
                .prepare(`SELECT id, sha256, bytes FROM photos
           WHERE original_storage = 'object' AND original_profile_id = ? AND original_object_key = ?`)
                .all(config.OSS_PROFILE_ID, photo.ossKey);
            let status = 'inserted';
            let errorCode = null;
            if (photo.visitId && conflictingVisits.has(photo.visitId)) {
                status = 'conflict';
                errorCode = 'VISIT_IDENTITY_CONFLICT';
            }
            else if (keyRows.some((row) => row.sha256 !== photo.sha256 || row.bytes !== photo.bytes)) {
                status = 'conflict';
                errorCode = 'PHOTO_IDENTITY_CONFLICT';
            }
            else if (existing) {
                if (matchesExistingPhoto(existing, photo, manifest.target.userId, regionPlan.resolvedRegionId, config.OSS_PROFILE_ID)) {
                    status = 'reused';
                }
                else {
                    status = 'conflict';
                    errorCode = 'PHOTO_IDENTITY_CONFLICT';
                }
            }
            else {
                const keyOwner = database.sqlite
                    .prepare('SELECT id FROM photos WHERE user_id = ? AND idempotency_key = ?')
                    .get(manifest.target.userId, photo.id);
                if (keyOwner) {
                    status = 'conflict';
                    errorCode = 'PHOTO_IDENTITY_CONFLICT';
                }
            }
            return {
                photo,
                resolvedRegionId: regionPlan.resolvedRegionId,
                status,
                errorCode,
            };
        });
        const ioCodes = await mapBounded(photoPlans, MAX_CONCURRENCY, async (plan) => {
            if (plan.status === 'conflict')
                return null;
            if (plan.photo.bytes > config.PHOTO_MAX_BYTES ||
                BigInt(plan.photo.width) * BigInt(plan.photo.height) > BigInt(config.PHOTO_MAX_PIXELS)) {
                return 'OSS_VERIFY_FAILED';
            }
            try {
                await readVerifiedVariant(options.mediaRoot, plan.photo.relativeThumb, plan.photo.thumbBytes, plan.photo.thumbSha256, config.PHOTO_MAX_BYTES, config.PHOTO_MAX_PIXELS);
                await readVerifiedVariant(options.mediaRoot, plan.photo.relativeDisplay, plan.photo.displayBytes, plan.photo.displaySha256, config.PHOTO_MAX_BYTES, config.PHOTO_MAX_PIXELS);
            }
            catch {
                return 'VARIANT_VERIFY_FAILED';
            }
            try {
                const reference = photoReference(plan.photo, config.OSS_PROFILE_ID);
                if (receipt) {
                    const evidence = assertReceiptItem(receipt, plan.photo);
                    const current = await originalStorage.inspectOriginal(reference);
                    if (!current.exists ||
                        current.bytes !== plan.photo.bytes ||
                        current.etag !== evidence.etag ||
                        (evidence.versionId !== null && current.versionId !== evidence.versionId)) {
                        return 'OSS_VERIFY_FAILED';
                    }
                }
                else {
                    const verification = await originalStorage.verifyOriginal(reference, config.PHOTO_MAX_BYTES);
                    if (!verification.exists ||
                        !verification.matches ||
                        verification.bytes !== plan.photo.bytes ||
                        verification.sha256 !== plan.photo.sha256) {
                        return 'OSS_VERIFY_FAILED';
                    }
                }
            }
            catch {
                return 'OSS_VERIFY_FAILED';
            }
            return null;
        });
        for (let index = 0; index < photoPlans.length; index += 1) {
            const issue = ioCodes[index];
            const plan = photoPlans[index];
            if (issue && plan.status !== 'conflict') {
                plan.status = 'failed';
                plan.errorCode = issue;
            }
        }
        const results = photoPlans.map((plan) => itemResult(plan));
        const hasFailures = results.some((item) => item.status === 'conflict' || item.status === 'failed');
        const report = reportFromPlans(hash, hasFailures ? 'failed' : 'preflight-ready', manifest, regionPlans, results);
        return {
            batchId: hash,
            manifest,
            report,
            readyToApply: !hasFailures,
            regionPlans,
            visitPlans,
            photoPlans,
        };
    }
    function saveBatch(report, manifest, status) {
        const prior = database.sqlite
            .prepare('SELECT status FROM photo_import_batches WHERE batch_id = ?')
            .get(report.batchId);
        // A stable manifest hash represents its first successful application; later retries
        // still return their live counts but must not rewrite that historical receipt.
        if (prior?.status === 'completed')
            return;
        const timestamp = now();
        const items = report.items;
        const counters = reportCounts(items, report.visitIds.length, report.regionMappings.length);
        database.sqlite
            .prepare(`INSERT INTO photo_import_batches
           (batch_id, user_id, manifest_sha256, source_manifest_sha256, status,
            photo_ids_json, visit_ids_json, region_mappings_json,
            inserted_count, reused_count, conflict_count, failed_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET
           user_id = excluded.user_id,
           manifest_sha256 = excluded.manifest_sha256,
           source_manifest_sha256 = excluded.source_manifest_sha256,
           status = excluded.status,
           photo_ids_json = excluded.photo_ids_json,
           visit_ids_json = excluded.visit_ids_json,
           region_mappings_json = excluded.region_mappings_json,
           inserted_count = excluded.inserted_count,
           reused_count = excluded.reused_count,
           conflict_count = excluded.conflict_count,
           failed_count = excluded.failed_count,
           updated_at = excluded.updated_at`)
            .run(report.batchId, manifest.target.userId, report.batchId, manifest.sourceManifestSha256, status, JSON.stringify(report.photoIds), JSON.stringify(report.visitIds), JSON.stringify(report.regionMappings), counters.inserted, counters.reused, counters.conflicts, counters.failed, timestamp, timestamp);
        database.sqlite.prepare('DELETE FROM photo_import_items WHERE batch_id = ?').run(report.batchId);
        const insertItem = database.sqlite.prepare(`INSERT INTO photo_import_items
         (batch_id, photo_id, source_region_id, resolved_region_id, visit_id, status, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const item of items) {
            insertItem.run(report.batchId, item.photoId, item.sourceRegionId, item.resolvedRegionId, item.visitId, item.status, item.errorCode, timestamp);
        }
    }
    function recordFailure(prepared, errorCode = 'DATABASE_WRITE_FAILED') {
        const failureItems = prepared.report.items.map((item) => {
            if (item.status === 'conflict')
                return item;
            return { ...item, status: 'failed', errorCode: item.errorCode ?? errorCode };
        });
        const report = reportFromPlans(prepared.batchId, 'failed', prepared.manifest, prepared.regionPlans.map((region) => ({ ...region, created: false })), failureItems);
        database.sqlite.transaction(() => saveBatch(report, prepared.manifest, 'failed'))();
        return report;
    }
    function apply(prepared) {
        if (!prepared.readyToApply)
            throw new PhotoImportError('DATABASE_CONFLICT');
        const { manifest } = prepared;
        const userId = manifest.target.userId;
        const timestamp = now();
        const resolvedBySource = new Map();
        const createdRegionIds = new Set();
        const createdVisitIds = new Set();
        let finalReport;
        const transaction = database.sqlite.transaction(() => {
            ensureUserExists(database, userId);
            const insertRegion = database.sqlite.prepare(`INSERT INTO regions (id, adcode, name, province_name, source, created_at)
         VALUES (?, ?, ?, ?, 'user-selection', ?)`);
            for (const region of prepared.regionPlans) {
                const existing = database.sqlite
                    .prepare('SELECT id FROM regions WHERE adcode = ?')
                    .get(region.adcode);
                if (existing) {
                    resolvedBySource.set(region.sourceRegionId, existing.id);
                }
                else {
                    const idCollision = database.sqlite.prepare('SELECT id FROM regions WHERE id = ?').get(region.resolvedRegionId);
                    if (idCollision)
                        throw new PhotoImportError('DATABASE_CONFLICT');
                    insertRegion.run(region.resolvedRegionId, region.adcode, region.name, region.provinceName, timestamp);
                    resolvedBySource.set(region.sourceRegionId, region.resolvedRegionId);
                    createdRegionIds.add(region.sourceRegionId);
                }
            }
            const insertVisit = database.sqlite.prepare(`INSERT INTO visits
           (id, user_id, region_id, title, start_date_json, end_date_json, visit_status,
            travel_type, body_json, lifecycle, cover_photo_id, revision, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'visited', 'leisure', ?, 'published', NULL, 1, NULL, ?, ?)`);
            for (const visit of prepared.visitPlans) {
                const regionId = resolvedBySource.get(visit.sourceRegionId);
                if (!regionId)
                    throw new PhotoImportError('DATABASE_CONFLICT');
                const existing = existingVisit(database, visit.id);
                if (existing) {
                    if (!visitRowCompatible(existing, visit.id, userId, regionId)) {
                        throw new PhotoImportError('DATABASE_CONFLICT');
                    }
                    continue;
                }
                insertVisit.run(visit.id, userId, regionId, visit.title, JSON.stringify(visit.startDate), JSON.stringify(visit.endDate), JSON.stringify(emptyRichBody()), timestamp, timestamp);
                createdVisitIds.add(visit.id);
            }
            const insertPhoto = database.sqlite.prepare(`INSERT INTO photos
           (id, user_id, region_id, visit_id, original_filename, content_type, bytes, width, height,
            sha256, status, error_code, caption, city_sort_key, visit_sort_key, taken_local,
            taken_offset_minutes, orientation, gps_lat, gps_lon, gps_display_enabled,
            relative_original, original_storage, original_profile_id, original_object_key,
            relative_thumb, relative_display, staging_path, idempotency_key, revision,
            created_at, updated_at, deleted_at, trashed_by_visit_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 0,
                 ?, 'object', ?, ?, ?, ?, NULL, ?, 1, ?, ?, NULL, NULL)`);
            const finalItems = [];
            const visitHadPhotos = new Map();
            for (const visit of prepared.visitPlans) {
                const row = database.sqlite
                    .prepare(`SELECT 1 FROM photos
             WHERE user_id = ? AND visit_id = ? AND status = 'ready' AND deleted_at IS NULL
             LIMIT 1`)
                    .get(userId, visit.id);
                visitHadPhotos.set(visit.id, row !== undefined);
            }
            const regionHadPhotos = new Map();
            for (const regionId of new Set([...resolvedBySource.values()])) {
                const row = database.sqlite
                    .prepare(`SELECT 1 FROM photos
             WHERE user_id = ? AND region_id = ? AND status = 'ready' AND deleted_at IS NULL
             LIMIT 1`)
                    .get(userId, regionId);
                regionHadPhotos.set(regionId, row !== undefined);
            }
            for (const plan of prepared.photoPlans) {
                const regionId = resolvedBySource.get(plan.photo.regionId);
                if (!regionId)
                    throw new PhotoImportError('DATABASE_CONFLICT');
                const existing = getExistingPhoto(database, plan.photo.id);
                if (existing) {
                    if (!matchesExistingPhoto(existing, plan.photo, userId, regionId, config.OSS_PROFILE_ID)) {
                        throw new PhotoImportError('DATABASE_CONFLICT');
                    }
                    finalItems.push({ ...itemResult(plan, 'reused', null), resolvedRegionId: regionId });
                    continue;
                }
                const keyCollision = database.sqlite
                    .prepare('SELECT id FROM photos WHERE user_id = ? AND idempotency_key = ?')
                    .get(userId, plan.photo.id);
                if (keyCollision)
                    throw new PhotoImportError('DATABASE_CONFLICT');
                const keyRows = database.sqlite
                    .prepare(`SELECT sha256, bytes FROM photos
             WHERE original_storage = 'object' AND original_profile_id = ? AND original_object_key = ?`)
                    .all(config.OSS_PROFILE_ID, plan.photo.ossKey);
                if (keyRows.some((row) => row.sha256 !== plan.photo.sha256 || row.bytes !== plan.photo.bytes)) {
                    throw new PhotoImportError('DATABASE_CONFLICT');
                }
                insertPhoto.run(plan.photo.id, userId, regionId, plan.photo.visitId, plan.photo.originalFilename, plan.photo.contentType, plan.photo.bytes, plan.photo.width, plan.photo.height, plan.photo.sha256, plan.photo.citySortKey, plan.photo.visitSortKey, plan.photo.takenLocal, plan.photo.takenOffsetMinutes, plan.photo.orientation, plan.photo.gpsLat, plan.photo.gpsLon, plan.photo.relativeOriginal, config.OSS_PROFILE_ID, plan.photo.ossKey, plan.photo.relativeThumb, plan.photo.relativeDisplay, plan.photo.id, timestamp, timestamp);
                finalItems.push({ ...itemResult(plan, 'inserted', null), resolvedRegionId: regionId });
            }
            const affectedRegions = [...new Set(prepared.regionPlans.map((region) => resolvedBySource.get(region.sourceRegionId)))];
            const existingFootprints = new Map();
            for (const regionId of affectedRegions) {
                const row = database.sqlite
                    .prepare('SELECT id FROM footprints WHERE user_id = ? AND region_id = ?')
                    .get(userId, regionId);
                existingFootprints.set(regionId, row !== undefined);
            }
            for (const regionId of affectedRegions) {
                syncFootprintForRegion(database, userId, regionId, timestamp);
            }
            for (const visit of prepared.visitPlans) {
                const firstPhotoId = [...visit.photoIds]
                    .sort((leftId, rightId) => {
                    const left = prepared.photoPlans.find((plan) => plan.photo.id === leftId).photo;
                    const right = prepared.photoPlans.find((plan) => plan.photo.id === rightId).photo;
                    return (left.visitSortKey - right.visitSortKey ||
                        left.takenLocal.localeCompare(right.takenLocal) ||
                        left.id.localeCompare(right.id));
                })[0];
                const row = existingVisit(database, visit.id);
                if (row?.cover_photo_id === null && !visitHadPhotos.get(visit.id)) {
                    database.sqlite
                        .prepare('UPDATE visits SET cover_photo_id = ?, revision = ?, updated_at = ? WHERE id = ? AND cover_photo_id IS NULL')
                        .run(firstPhotoId, row.revision + (createdVisitIds.has(visit.id) ? 0 : 1), timestamp, visit.id);
                }
            }
            const firstPhotoForRegion = new Map();
            for (const plan of prepared.photoPlans) {
                const regionId = resolvedBySource.get(plan.photo.regionId);
                if (!regionId)
                    throw new PhotoImportError('DATABASE_CONFLICT');
                const current = firstPhotoForRegion.get(regionId);
                if (!current ||
                    plan.photo.citySortKey < current.citySortKey ||
                    (plan.photo.citySortKey === current.citySortKey && plan.photo.id.localeCompare(current.id) < 0)) {
                    firstPhotoForRegion.set(regionId, plan.photo);
                }
            }
            for (const [regionId, photo] of firstPhotoForRegion) {
                const footprint = database.sqlite
                    .prepare('SELECT cover_photo_id, revision FROM footprints WHERE user_id = ? AND region_id = ?')
                    .get(userId, regionId);
                if (footprint && footprint.cover_photo_id === null && !regionHadPhotos.get(regionId)) {
                    database.sqlite
                        .prepare('UPDATE footprints SET cover_photo_id = ?, revision = ?, updated_at = ? WHERE user_id = ? AND region_id = ? AND cover_photo_id IS NULL')
                        .run(photo.id, footprint.revision + (existingFootprints.get(regionId) ? 1 : 0), timestamp, userId, regionId);
                }
            }
            finalReport = reportFromPlans(prepared.batchId, 'completed', manifest, prepared.regionPlans.map((region) => ({
                ...region,
                resolvedRegionId: resolvedBySource.get(region.sourceRegionId),
                created: createdRegionIds.has(region.sourceRegionId),
            })), finalItems);
            saveBatch(finalReport, manifest, 'completed');
        });
        try {
            transaction();
        }
        catch (error) {
            if (error instanceof PhotoImportError)
                throw error;
            throw new PhotoImportError('DATABASE_WRITE_FAILED');
        }
        if (!finalReport)
            throw new PhotoImportError('DATABASE_WRITE_FAILED');
        return finalReport;
    }
    return { prepare, apply, recordFailure };
}
export { createPhotoImportService };
//# sourceMappingURL=photoImportService.js.map