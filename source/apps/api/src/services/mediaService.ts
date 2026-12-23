import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import exifr from 'exifr';
import sharp from 'sharp';
import {
  PHOTO_DISPLAY_SIZE,
  PHOTO_THUMB_SIZE,
  deletePhotoInputSchema,
  reorderPhotosInputSchema,
  restorePhotoInputSchema,
  retryPhotoInputSchema,
  setCoverInputSchema,
  updatePhotoInputSchema,
  type PhotoDto,
  type PhotoSort,
  type PhotoVariant,
  type ReorderPhotosInput,
  type SetCoverInput,
} from '@mytravel/shared';
import { and, asc, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { DatabaseHandle } from '../db/database.js';
import { footprints, mediaJobs, photos, regions, visits } from '../db/schema.js';
import type { MaintenanceLock } from './maintenance.js';
import { MaintenanceError } from './maintenance.js';

/**
 * 媒体服务：上传、处理队列、私密文件访问、排序与封面。
 *
 * 安全与一致性要点：
 * - 所有资源路径只由服务生成的 UUID 组成，绝不使用用户文件名。
 * - 原图字节不改写；staging 临时文件 + 事务 + 同卷 rename，崩溃可对账恢复。
 * - GPS 坐标私密存储，DTO 默认不返回。
 * - 处理任务持久化，启动重拾 queued/running；只有文件齐全才 ready。
 * - 维护锁期间不取新任务，新上传 503；track() 计入 active 计数供 whenIdle 等待。
 */

export type MediaErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'CONFLICT'
  | 'UNSUPPORTED_MEDIA'
  | 'PAYLOAD_TOO_LARGE'
  | 'MAINTENANCE'
  | 'INTERNAL_ERROR';

export class MediaError extends Error {
  readonly code: MediaErrorCode;

  constructor(code: MediaErrorCode, message: string) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new MediaError('INVALID_INPUT', `${field} 必须是 UUID`);
  }
}

type PhotoRow = typeof photos.$inferSelect;

/** 复用 Sharp 实际 `metadata()` 返回类型，避免依赖 sharp 命名空间类型。 */
type SharpMetadata = Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;

/** 排序 scope → 固定列名映射；只用于已验证 scope，绝不拼接任意输入。 */
const SORT_KEY_COLUMNS = {
  city: 'city_sort_key',
  visit: 'visit_sort_key',
} as const;

/* ------------------------------------------------------------------ *
 * 目录
 * ------------------------------------------------------------------ */

const DIRS = {
  originals: 'originals',
  thumbs: 'thumbs',
  displays: 'displays',
  staging: 'staging',
} as const;

/* ------------------------------------------------------------------ *
 * 图片格式魔数
 * ------------------------------------------------------------------ */

interface DetectedFormat {
  readonly format: 'jpeg' | 'png' | 'webp';
  readonly contentType: string;
  readonly ext: string;
}

function startsWith(buffer: Buffer, bytes: readonly number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) {
    return false;
  }
  return bytes.every((value, index) => buffer[offset + index] === value);
}

/**
 * 只接受 JPEG / PNG / WebP 真实魔数；对 SVG / GIF / AVIF / HEIC 给出明确错误。
 * 返回格式信息；调用方仍需用 sharp 复核格式严格一致。
 */
export function detectImageFormat(buffer: Buffer): DetectedFormat {
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) {
    return { format: 'jpeg', contentType: 'image/jpeg', ext: 'jpg' };
  }
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { format: 'png', contentType: 'image/png', ext: 'png' };
  }
  if (
    startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return { format: 'webp', contentType: 'image/webp', ext: 'webp' };
  }
  // 明确的拒绝：给出可区分的错误说明。
  if (startsWith(buffer, [0x47, 0x49, 0x46, 0x38])) {
    throw new MediaError('UNSUPPORTED_MEDIA', '不支持 GIF，请使用 JPEG/PNG/WebP');
  }
  const head = buffer.subarray(0, 512).toString('latin1').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) {
    throw new MediaError('UNSUPPORTED_MEDIA', '不支持 SVG');
  }
  if (startsWith(buffer, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = buffer.subarray(8, 12).toString('latin1').toLowerCase();
    if (brand.startsWith('avif') || brand.startsWith('avis')) {
      throw new MediaError('UNSUPPORTED_MEDIA', '不支持 AVIF，请使用 JPEG/PNG/WebP');
    }
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif1')) {
      throw new MediaError('UNSUPPORTED_MEDIA', '不支持 HEIC，请使用 JPEG/PNG/WebP');
    }
  }
  throw new MediaError('UNSUPPORTED_MEDIA', '仅支持 JPEG/PNG/WebP 图片');
}

/* ------------------------------------------------------------------ *
 * EXIF
 * ------------------------------------------------------------------ */

interface ExifInfo {
  readonly takenLocal: string | null;
  readonly takenOffsetMinutes: number | null;
  readonly orientation: number | null;
  readonly gpsLat: number | null;
  readonly gpsLon: number | null;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

/** 归一化 EXIF 墙钟字符串（YYYY:MM:DD HH:MM:SS 或 ISO 变体）为 YYYY-MM-DDTHH:mm:ss。 */
function normalizeTakenLocal(value: unknown): string | null {
  if (typeof value === 'string') {
    const match = value.match(
      /^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})/,
    );
    if (match) {
      return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
    }
    return null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    // 兜底：exifr 未禁用 reviveValues 时可能给出 Date；
    // 使用本地字段还原墙钟，绝不 toISOString（那会把无时区值误当 UTC）。
    return (
      `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}` +
      `T${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(value.getSeconds())}`
    );
  }
  return null;
}

/** OffsetTimeOriginal（如 +08:00）转分钟；缺失返回 null。 */
function parseOffsetMinutes(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.trim().match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) {
    return null;
  }
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function extractExif(buffer: Buffer): Promise<ExifInfo> {
  const empty: ExifInfo = {
    takenLocal: null,
    takenOffsetMinutes: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
  };

  let raw: Record<string, unknown> | undefined;
  try {
    raw = (await exifr.parse(buffer, {
      pick: ['DateTimeOriginal', 'OffsetTimeOriginal', 'Orientation'],
      reviveValues: false,
      translateValues: false,
      tiff: true,
      exif: true,
      gps: false,
      ifd0: false,
      ifd1: false,
      interop: false,
      makerNote: false,
      userComment: false,
      xmp: false,
      icc: false,
      iptc: false,
      jfif: false,
      ihdr: false,
    } as unknown as Parameters<typeof exifr.parse>[1])) as Record<string, unknown> | undefined;
  } catch {
    raw = undefined;
  }

  let gps: Record<string, unknown> | undefined;
  try {
    gps = (await exifr.parse(buffer, {
      pick: ['latitude', 'longitude'],
      gps: true,
      tiff: false,
      exif: false,
      ifd0: false,
      ifd1: false,
      interop: false,
      makerNote: false,
      userComment: false,
      xmp: false,
      icc: false,
      iptc: false,
      jfif: false,
      ihdr: false,
    } as unknown as Parameters<typeof exifr.parse>[1])) as Record<string, unknown> | undefined;
  } catch {
    gps = undefined;
  }

  if (!raw && !gps) {
    return empty;
  }

  const orientationRaw = raw?.Orientation;
  const orientation =
    typeof orientationRaw === 'number' && orientationRaw >= 1 && orientationRaw <= 8
      ? orientationRaw
      : null;

  return {
    takenLocal: normalizeTakenLocal(raw?.DateTimeOriginal),
    takenOffsetMinutes: parseOffsetMinutes(raw?.OffsetTimeOriginal),
    orientation,
    gpsLat: toFiniteNumber(gps?.latitude),
    gpsLon: toFiniteNumber(gps?.longitude),
  };
}

/* ------------------------------------------------------------------ *
 * 行 → DTO
 * ------------------------------------------------------------------ */

function toPhotoDto(row: PhotoRow): PhotoDto {
  return {
    id: row.id,
    regionId: row.regionId,
    visitId: row.visitId,
    originalFilename: row.originalFilename,
    contentType: row.contentType,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    status: row.status,
    errorCode: row.errorCode,
    caption: row.caption,
    citySortKey: row.citySortKey,
    visitSortKey: row.visitSortKey,
    takenLocal: row.takenLocal,
    takenOffsetMinutes: row.takenOffsetMinutes,
    orientation: row.orientation,
    hasGps: row.gpsLat !== null && row.gpsLon !== null,
    gpsDisplayEnabled: row.gpsDisplayEnabled === 1,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    trashedByVisitId: row.trashedByVisitId,
  };
}

/* ------------------------------------------------------------------ *
 * 选项与接口
 * ------------------------------------------------------------------ */

export interface MediaServiceOptions {
  readonly database: DatabaseHandle;
  readonly config: AppConfig;
  readonly maintenance: MaintenanceLock;
  /** 媒体根目录（绝对路径）。 */
  readonly mediaRoot: string;
  readonly now?: () => number;
}

export interface UploadPhotoInput {
  readonly regionId: string;
  readonly visitId?: string;
  readonly idempotencyKey: string;
  readonly filename: string;
  readonly buffer: Buffer;
}

export interface UploadPhotoResult {
  readonly photo: PhotoDto;
  readonly created: boolean;
}

export interface ListPhotosFilter {
  readonly regionId?: string;
  readonly visitId?: string;
  readonly deleted?: boolean;
  readonly sort?: PhotoSort;
}

export interface VariantFile {
  readonly absolutePath: string;
  readonly contentType: string;
  readonly filename: string;
  readonly attachment: boolean;
}

export interface MediaService {
  ensureReady(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  listPhotos(userId: string, filter?: ListPhotosFilter): PhotoDto[];
  getPhoto(userId: string, photoId: string): PhotoDto | null;
  uploadPhoto(userId: string, input: UploadPhotoInput): Promise<UploadPhotoResult>;
  retryPhoto(userId: string, photoId: string, input: unknown): Promise<PhotoDto>;
  updatePhoto(userId: string, photoId: string, input: unknown): PhotoDto;
  deletePhoto(userId: string, photoId: string, input: unknown): PhotoDto;
  restorePhoto(userId: string, photoId: string, input: unknown): PhotoDto;
  reorderPhotos(userId: string, input: ReorderPhotosInput): PhotoDto[];
  setCityCover(userId: string, regionId: string, input: SetCoverInput): void;
  setVisitCover(userId: string, visitId: string, input: SetCoverInput): void;
  resolveVariant(userId: string, photoId: string, variant: PhotoVariant): VariantFile | null;
  countPhotosForRegion(userId: string, regionId: string): number;
  photoCountsByRegion(userId: string): Map<string, number>;
  photoCountsByVisit(userId: string): Map<string, number>;
  activeCount(): number;
}

/* ------------------------------------------------------------------ *
 * 统计（供 content / statistics 复用）
 * ------------------------------------------------------------------ */

/**
 * 真实照片统计口径：status='ready' 且未删除；排除 linked draft/deletedVisit 照片；
 * 散属城市（visit_id 为空）照片计入其 region。
 */
function readyPhotoScope(database: DatabaseHandle, userId: string) {
  const { db } = database;
  return db
    .select({ regionId: photos.regionId, visitId: photos.visitId, id: photos.id })
    .from(photos)
    .leftJoin(visits, eq(photos.visitId, visits.id))
    .where(
      and(
        eq(photos.userId, userId),
        eq(photos.status, 'ready'),
        isNull(photos.deletedAt),
        sql`(${photos.visitId} is null or (${visits.lifecycle} = 'published' and ${visits.deletedAt} is null))`,
      ),
    )
    .all();
}

export function countPhotosForRegion(
  database: DatabaseHandle,
  userId: string,
  regionId: string,
): number {
  return readyPhotoScope(database, userId).filter((row) => row.regionId === regionId).length;
}

export function photoCountsByRegion(
  database: DatabaseHandle,
  userId: string,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of readyPhotoScope(database, userId)) {
    counts.set(row.regionId, (counts.get(row.regionId) ?? 0) + 1);
  }
  return counts;
}

export function photoCountsByVisit(database: DatabaseHandle, userId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of readyPhotoScope(database, userId)) {
    if (row.visitId !== null) {
      counts.set(row.visitId, (counts.get(row.visitId) ?? 0) + 1);
    }
  }
  return counts;
}

/* ------------------------------------------------------------------ *
 * 实现
 * ------------------------------------------------------------------ */

export function createMediaService(options: MediaServiceOptions): MediaService {
  const { database, config, maintenance } = options;
  const { db, sqlite } = database;
  const now = options.now ?? (() => Date.now());
  const mediaRoot = resolve(options.mediaRoot);
  const maxBytes = config.PHOTO_MAX_BYTES;
  const maxPixels = config.PHOTO_MAX_PIXELS;
  const concurrency = config.MEDIA_WORKER_CONCURRENCY;

  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const inFlight = new Set<Promise<void>>();
  const activePhotoIds = new Set<string>();

  /* ---- 路径 ---- */

  function absOf(relative: string): string {
    const absolute = resolve(mediaRoot, relative);
    if (absolute !== mediaRoot && !absolute.startsWith(mediaRoot + sep)) {
      throw new MediaError('INTERNAL_ERROR', '资源路径越界');
    }
    return absolute;
  }

  async function ensureDirs(): Promise<void> {
    for (const dir of Object.values(DIRS)) {
      await mkdir(join(mediaRoot, dir), { recursive: true });
    }
  }

  /* ---- 行读取 ---- */

  function selectRow(userId: string, photoId: string): PhotoRow | null {
    return (
      db
        .select()
        .from(photos)
        .where(and(eq(photos.userId, userId), eq(photos.id, photoId)))
        .get() ?? null
    );
  }

  function requireRow(userId: string, photoId: string): PhotoRow {
    const row = selectRow(userId, photoId);
    if (!row) {
      throw new MediaError('NOT_FOUND', '照片不存在');
    }
    return row;
  }

  /* ---- 归属校验 ---- */

  function regionExists(regionId: string): boolean {
    return db.select({ id: regions.id }).from(regions).where(eq(regions.id, regionId)).get() !== undefined;
  }

  function requireOwnedVisit(userId: string, visitId: string): { regionId: string; deletedAt: number | null } {
    const row = db
      .select({ regionId: visits.regionId, deletedAt: visits.deletedAt })
      .from(visits)
      .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
      .get();
    if (!row) {
      throw new MediaError('NOT_FOUND', '旅行记录不存在');
    }
    return row;
  }

  /* ---- 上传 ---- */

  async function uploadPhoto(userId: string, input: UploadPhotoInput): Promise<UploadPhotoResult> {
    assertUuid(userId, 'userId');
    assertUuid(input.regionId, 'regionId');
    assertUuid(input.idempotencyKey, 'X-Idempotency-Key');
    if (input.visitId !== undefined) {
      assertUuid(input.visitId, 'visitId');
    }
    const buffer = input.buffer;
    if (buffer.length === 0) {
      throw new MediaError('INVALID_INPUT', '空文件');
    }
    if (buffer.length > maxBytes) {
      throw new MediaError('PAYLOAD_TOO_LARGE', '照片超出大小上限');
    }
    if (!regionExists(input.regionId)) {
      throw new MediaError('NOT_FOUND', '城市不存在');
    }

    const visitId = input.visitId ?? null;
    if (visitId !== null) {
      const visit = requireOwnedVisit(userId, visitId);
      if (visit.deletedAt !== null) {
        throw new MediaError('NOT_FOUND', '旅行记录不存在');
      }
      if (visit.regionId !== input.regionId) {
        throw new MediaError('INVALID_INPUT', '照片城市必须与旅行城市一致');
      }
    }

    const detected = detectImageFormat(buffer);

    let meta: SharpMetadata;
    try {
      meta = await sharp(buffer, { limitInputPixels: maxPixels, failOn: 'warning' }).metadata();
    } catch {
      throw new MediaError('UNSUPPORTED_MEDIA', '无法解析图片，请确认文件有效');
    }
    if (meta.format !== detected.format) {
      throw new MediaError('UNSUPPORTED_MEDIA', '文件扩展与真实格式不一致');
    }
    if (!meta.width || !meta.height) {
      throw new MediaError('UNSUPPORTED_MEDIA', '无法读取图片尺寸');
    }
    if (meta.width * meta.height > maxPixels) {
      throw new MediaError('PAYLOAD_TOO_LARGE', '照片像素超出上限');
    }

    const sha256 = createHash('sha256').update(buffer).digest('hex');

    // 幂等：同 key 同 sha/归属返回原 photo；不同请求 409。
    const existing = db
      .select()
      .from(photos)
      .where(and(eq(photos.userId, userId), eq(photos.idempotencyKey, input.idempotencyKey)))
      .get();
    if (existing) {
      const sameOwner =
        existing.sha256 === sha256 &&
        existing.regionId === input.regionId &&
        (existing.visitId ?? null) === visitId;
      if (sameOwner) {
        return { photo: toPhotoDto(existing), created: false };
      }
      throw new MediaError('CONFLICT', '幂等键已被不同的上传占用');
    }

    const exif = await extractExif(buffer);

    const id = randomUUID();
    const relativeOriginal = `${DIRS.originals}/${id}.${detected.ext}`;
    const stagingRelative = `${DIRS.staging}/${id}.${detected.ext}`;
    const stagingAbs = absOf(stagingRelative);

    await ensureDirs();
    try {
      await writeFile(stagingAbs, buffer, { flag: 'wx' });
    } catch {
      throw new MediaError('INTERNAL_ERROR', '写入临时文件失败');
    }

    const timestamp = now();
    try {
      await maintenance.track(async () => {
        sqlite.transaction(() => {
          db.insert(photos)
            .values({
              id,
              userId,
              regionId: input.regionId,
              visitId,
              originalFilename: input.filename,
              contentType: detected.contentType,
              bytes: buffer.length,
              width: meta.width ?? null,
              height: meta.height ?? null,
              sha256,
              status: 'processing',
              errorCode: null,
              caption: null,
              citySortKey: null,
              visitSortKey: null,
              takenLocal: exif.takenLocal,
              takenOffsetMinutes: exif.takenOffsetMinutes,
              orientation: exif.orientation,
              gpsLat: exif.gpsLat,
              gpsLon: exif.gpsLon,
              gpsDisplayEnabled: 0,
              relativeOriginal,
              relativeThumb: null,
              relativeDisplay: null,
              stagingPath: stagingRelative,
              idempotencyKey: input.idempotencyKey,
              revision: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
              deletedAt: null,
              trashedByVisitId: null,
            })
            .run();
          db.insert(mediaJobs)
            .values({
              id: randomUUID(),
              userId,
              photoId: id,
              status: 'queued',
              attempts: 0,
              errorCode: null,
              stagingPath: stagingRelative,
              createdAt: timestamp,
              updatedAt: timestamp,
              startedAt: null,
              finishedAt: null,
            })
            .run();
        })();
      });
    } catch (error) {
      await safeUnlink(stagingAbs);
      if (error instanceof MaintenanceError) {
        throw new MediaError('MAINTENANCE', error.message);
      }
      throw error;
    }

    // 同卷 rename：staging → originals。失败保留 stagingPath 供对账恢复。
    try {
      await rename(stagingAbs, absOf(relativeOriginal));
      db.update(photos).set({ stagingPath: null }).where(eq(photos.id, id)).run();
      db.update(mediaJobs).set({ stagingPath: null }).where(eq(mediaJobs.photoId, id)).run();
    } catch {
      // 保持 stagingPath；worker 对账时会重试 rename。
    }

    void tick();

    const row = requireRow(userId, id);
    return { photo: toPhotoDto(row), created: true };
  }

  async function safeUnlink(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch {
      // 忽略：文件可能不存在。
    }
  }

  /* ---- 处理 ---- */

  function jobFor(photoId: string): { id: string } | null {
    return (
      db
        .select({ id: mediaJobs.id })
        .from(mediaJobs)
        .where(eq(mediaJobs.photoId, photoId))
        .orderBy(desc(mediaJobs.createdAt))
        .get() ?? null
    );
  }

  function markJob(
    photoId: string,
    status: 'queued' | 'running' | 'finished' | 'failed',
    errorCode: string | null,
  ): void {
    const job = jobFor(photoId);
    if (!job) {
      return;
    }
    const timestamp = now();
    const patch: Partial<typeof mediaJobs.$inferInsert> = {
      status,
      errorCode,
      updatedAt: timestamp,
    };
    if (status === 'running') {
      patch.startedAt = timestamp;
    }
    if (status === 'finished' || status === 'failed') {
      patch.finishedAt = timestamp;
    }
    db.update(mediaJobs).set(patch).where(eq(mediaJobs.id, job.id)).run();
  }

  /**
   * 以原图 Buffer 为输入渲染变体。使用 Buffer 而非文件路径，避免 Sharp 原生文件缓存
   * 在 Windows 上长期持有原图句柄（会导致删除原图/临时目录 EBUSY）。
   * 上传原图大小已由 PHOTO_MAX_BYTES 限制，EXIF 也在 Buffer 阶段提取。
   */
  async function renderVariant(
    originalBuffer: Buffer,
    destAbs: string,
    size: number,
  ): Promise<void> {
    const tmp = join(mediaRoot, DIRS.staging, `${randomUUID()}.webp`);
    await sharp(originalBuffer, { limitInputPixels: maxPixels, failOn: 'warning' })
      .rotate()
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .webp()
      .toFile(tmp);
    await rename(tmp, destAbs);
  }

  async function processPhoto(photoId: string): Promise<void> {
    const row = db
      .select()
      .from(photos)
      .where(eq(photos.id, photoId))
      .get();
    if (!row || row.status === 'ready') {
      markJob(photoId, 'finished', null);
      return;
    }
    if (row.deletedAt !== null) {
      // 已回收照片不再生成资源；保留原图。
      markJob(photoId, 'finished', null);
      return;
    }

    try {
      const originalAbs = absOf(row.relativeOriginal);
      if (!existsSync(originalAbs)) {
        throw new MediaError('INTERNAL_ERROR', '原图缺失');
      }
      // 只读一次原图：两个变体共用同一 Buffer，处理结束即无原图句柄。
      const originalBuffer = await readFile(originalAbs);
      await ensureDirs();
      const thumbAbs = absOf(row.relativeThumb ?? `${DIRS.thumbs}/${photoId}.webp`);
      const displayAbs = absOf(row.relativeDisplay ?? `${DIRS.displays}/${photoId}.webp`);
      await renderVariant(originalBuffer, thumbAbs, PHOTO_THUMB_SIZE);
      await renderVariant(originalBuffer, displayAbs, PHOTO_DISPLAY_SIZE);
      if (!existsSync(thumbAbs) || !existsSync(displayAbs)) {
        throw new MediaError('INTERNAL_ERROR', '生成资源缺失');
      }
      const timestamp = now();
      db.update(photos)
        .set({
          status: 'ready',
          errorCode: null,
          relativeThumb: `${DIRS.thumbs}/${photoId}.webp`,
          relativeDisplay: `${DIRS.displays}/${photoId}.webp`,
          stagingPath: null,
          revision: row.revision + 1,
          updatedAt: timestamp,
        })
        .where(eq(photos.id, photoId))
        .run();
      markJob(photoId, 'finished', null);
    } catch (error) {
      const code = error instanceof MediaError ? error.code : 'INTERNAL_ERROR';
      db.update(photos)
        .set({ status: 'failed', errorCode: code, updatedAt: now() })
        .where(eq(photos.id, photoId))
        .run();
      markJob(photoId, 'failed', code);
    }
  }

  /** 崩溃对账：恢复未完成的 staging → originals rename；不删除现有孤立原图。 */
  async function reconcile(): Promise<void> {
    // running 任务重拾为 queued。
    db.update(mediaJobs)
      .set({ status: 'queued', updatedAt: now() })
      .where(eq(mediaJobs.status, 'running'))
      .run();

    const pending = db
      .select({
        id: photos.id,
        relativeOriginal: photos.relativeOriginal,
        stagingPath: photos.stagingPath,
      })
      .from(photos)
      .where(and(isNotNull(photos.stagingPath), eq(photos.status, 'processing')))
      .all();

    for (const row of pending) {
      if (row.stagingPath === null) {
        continue;
      }
      const stagingAbs = absOf(row.stagingPath);
      const originalAbs = absOf(row.relativeOriginal);
      if (existsSync(originalAbs)) {
        await safeUnlink(stagingAbs);
        db.update(photos).set({ stagingPath: null }).where(eq(photos.id, row.id)).run();
        db.update(mediaJobs).set({ stagingPath: null }).where(eq(mediaJobs.photoId, row.id)).run();
        continue;
      }
      if (existsSync(stagingAbs)) {
        try {
          await rename(stagingAbs, originalAbs);
          db.update(photos).set({ stagingPath: null }).where(eq(photos.id, row.id)).run();
          db.update(mediaJobs).set({ stagingPath: null }).where(eq(mediaJobs.photoId, row.id)).run();
        } catch {
          // 保留 stagingPath，后续重试。
        }
      }
    }
  }

  async function pickQueued(limit: number): Promise<string[]> {
    const rows = db
      .select({ photoId: mediaJobs.photoId })
      .from(mediaJobs)
      .where(eq(mediaJobs.status, 'queued'))
      .orderBy(asc(mediaJobs.createdAt))
      .limit(limit)
      .all();
    return rows
      .map((row) => row.photoId)
      .filter((photoId) => !activePhotoIds.has(photoId));
  }

  async function processOne(photoId: string): Promise<void> {
    activePhotoIds.add(photoId);
    markJob(photoId, 'running', null);
    try {
      await maintenance.track(() => processPhoto(photoId));
    } catch (error) {
      if (error instanceof MaintenanceError) {
        // 维护开始：退回 queued，稍后继续。
        markJob(photoId, 'queued', null);
      }
    } finally {
      activePhotoIds.delete(photoId);
    }
  }

  /** 单次调度：在并发与维护约束下取任务。 */
  async function tick(): Promise<void> {
    if (stopped || maintenance.isActive()) {
      return;
    }
    const slots = concurrency - inFlight.size;
    if (slots <= 0) {
      return;
    }
    const queued = await pickQueued(slots);
    for (const photoId of queued) {
      if (stopped || maintenance.isActive()) {
        break;
      }
      const task = processOne(photoId).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }
  }

  function scheduleTimer(): void {
    if (timer !== null) {
      return;
    }
    timer = setInterval(() => {
      void tick();
    }, 1000);
    // 测试不遗留句柄：不阻止进程退出。
    timer.unref();
  }

  function start(): void {
    if (stopped) {
      return;
    }
    void (async () => {
      try {
        await ensureDirs();
        await reconcile();
      } catch {
        // 对账失败不阻塞启动；后续 tick 仍会尝试。
      }
      await tick();
    })();
    scheduleTimer();
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    // 等待必要任务完成。
    while (inFlight.size > 0) {
      await Promise.allSettled(Array.from(inFlight));
    }
  }

  /* ---- 列表 / 读取 ---- */

  function listPhotos(userId: string, filter: ListPhotosFilter = {}): PhotoDto[] {
    assertUuid(userId, 'userId');
    const conditions = [eq(photos.userId, userId)];
    if (filter.regionId !== undefined) {
      assertUuid(filter.regionId, 'regionId');
      conditions.push(eq(photos.regionId, filter.regionId));
    }
    if (filter.visitId !== undefined) {
      assertUuid(filter.visitId, 'visitId');
      conditions.push(eq(photos.visitId, filter.visitId));
    }
    if (filter.deleted === true) {
      conditions.push(isNotNull(photos.deletedAt));
    } else {
      conditions.push(isNull(photos.deletedAt));
    }

    const sort = filter.sort ?? 'manual';
    const rows = db
      .select()
      .from(photos)
      .where(and(...conditions))
      .orderBy(
        ...(sort === 'taken'
          ? [asc(photos.takenLocal), asc(photos.createdAt), asc(photos.id)]
          : [
              sql`${photos.citySortKey} is null`,
              asc(photos.citySortKey),
              sql`${photos.visitSortKey} is null`,
              asc(photos.visitSortKey),
              asc(photos.createdAt),
              asc(photos.id),
            ]),
      )
      .all();
    return rows.map(toPhotoDto);
  }

  function getPhoto(userId: string, photoId: string): PhotoDto | null {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const row = selectRow(userId, photoId);
    return row ? toPhotoDto(row) : null;
  }

  /* ---- 变更 ---- */

  async function retryPhoto(userId: string, photoId: string, input: unknown): Promise<PhotoDto> {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const parsed = retryPhotoInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '重试输入无效');
    }
    const row = requireRow(userId, photoId);
    if (row.deletedAt !== null) {
      throw new MediaError('NOT_FOUND', '照片不存在');
    }
    if (row.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '照片版本冲突');
    }
    if (row.status !== 'failed') {
      throw new MediaError('INVALID_INPUT', '只有失败的照片可以重试');
    }
    sqlite.transaction(() => {
      db.update(photos)
        .set({ status: 'processing', errorCode: null, revision: row.revision + 1, updatedAt: now() })
        .where(eq(photos.id, photoId))
        .run();
      const job = jobFor(photoId);
      const timestamp = now();
      if (job) {
        const jobRow = db
          .select({ attempts: mediaJobs.attempts })
          .from(mediaJobs)
          .where(eq(mediaJobs.id, job.id))
          .get();
        db.update(mediaJobs)
          .set({
            status: 'queued',
            errorCode: null,
            attempts: (jobRow?.attempts ?? 0) + 1,
            updatedAt: timestamp,
          })
          .where(eq(mediaJobs.id, job.id))
          .run();
      } else {
        db.insert(mediaJobs)
          .values({
            id: randomUUID(),
            userId,
            photoId,
            status: 'queued',
            attempts: 1,
            errorCode: null,
            stagingPath: row.stagingPath,
            createdAt: timestamp,
            updatedAt: timestamp,
            startedAt: null,
            finishedAt: null,
          })
          .run();
      }
    })();
    void tick();
    return toPhotoDto(requireRow(userId, photoId));
  }

  function updatePhoto(userId: string, photoId: string, input: unknown): PhotoDto {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const parsed = updatePhotoInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '照片更新输入无效');
    }
    const row = requireRow(userId, photoId);
    if (row.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '照片版本冲突');
    }
    const data = parsed.data;
    const patch: Partial<typeof photos.$inferInsert> = {
      revision: row.revision + 1,
      updatedAt: now(),
    };
    if (data.caption !== undefined) {
      patch.caption = data.caption === null || data.caption.length === 0 ? null : data.caption;
    }
    if (data.takenLocal !== undefined) {
      patch.takenLocal = data.takenLocal;
    }
    if (data.takenOffsetMinutes !== undefined) {
      patch.takenOffsetMinutes = data.takenOffsetMinutes;
    }
    // 清除拍摄时间时同步清空偏移，避免残留不一致。
    if (data.takenLocal === null) {
      patch.takenOffsetMinutes = null;
    }
    db.update(photos).set(patch).where(eq(photos.id, photoId)).run();
    return toPhotoDto(requireRow(userId, photoId));
  }

  /** 删除照片的封面时自动改选下一 ready 照片。 */
  function reselectCoversForDeletedPhoto(row: PhotoRow, timestamp: number): void {
    if (row.visitId !== null) {
      const visit = db
        .select({ coverPhotoId: visits.coverPhotoId })
        .from(visits)
        .where(eq(visits.id, row.visitId))
        .get();
      if (visit && visit.coverPhotoId === row.id) {
        const next = nextReadyPhoto(row.userId, { visitId: row.visitId }, row.id);
        db.update(visits)
          .set({ coverPhotoId: next?.id ?? null, updatedAt: timestamp })
          .where(eq(visits.id, row.visitId))
          .run();
      }
    }
    const footprint = db
      .select({ coverPhotoId: footprints.coverPhotoId, revision: footprints.revision })
      .from(footprints)
      .where(and(eq(footprints.userId, row.userId), eq(footprints.regionId, row.regionId)))
      .get();
    if (footprint && footprint.coverPhotoId === row.id) {
      const next = nextReadyPhoto(row.userId, { regionId: row.regionId }, row.id);
      db.update(footprints)
        .set({
          coverPhotoId: next?.id ?? null,
          revision: footprint.revision + 1,
          updatedAt: timestamp,
        })
        .where(and(eq(footprints.userId, row.userId), eq(footprints.regionId, row.regionId)))
        .run();
    }
  }

  function nextReadyPhoto(
    userId: string,
    scope: { regionId?: string; visitId?: string },
    excludeId: string,
  ): { id: string } | null {
    const conditions = [
      eq(photos.userId, userId),
      eq(photos.status, 'ready'),
      isNull(photos.deletedAt),
      sql`${photos.id} <> ${excludeId}`,
    ];
    if (scope.regionId !== undefined) {
      conditions.push(eq(photos.regionId, scope.regionId));
    }
    if (scope.visitId !== undefined) {
      conditions.push(eq(photos.visitId, scope.visitId));
    }
    return (
      db
        .select({ id: photos.id })
        .from(photos)
        .where(and(...conditions))
        .orderBy(sql`${photos.citySortKey} is null`, asc(photos.citySortKey), asc(photos.createdAt), asc(photos.id))
        .get() ?? null
    );
  }

  function deletePhoto(userId: string, photoId: string, input: unknown): PhotoDto {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const parsed = deletePhotoInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '删除输入无效');
    }
    const row = requireRow(userId, photoId);
    if (row.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '照片版本冲突');
    }
    if (row.deletedAt === null) {
      const timestamp = now();
      sqlite.transaction(() => {
        db.update(photos)
          .set({ deletedAt: timestamp, revision: row.revision + 1, updatedAt: timestamp })
          .where(eq(photos.id, photoId))
          .run();
        reselectCoversForDeletedPhoto(row, timestamp);
      })();
    }
    return toPhotoDto(requireRow(userId, photoId));
  }

  function restorePhoto(userId: string, photoId: string, input: unknown): PhotoDto {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const parsed = restorePhotoInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '恢复输入无效');
    }
    const row = requireRow(userId, photoId);
    if (row.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '照片版本冲突');
    }
    if (row.deletedAt !== null) {
      db.update(photos)
        .set({ deletedAt: null, trashedByVisitId: null, revision: row.revision + 1, updatedAt: now() })
        .where(eq(photos.id, photoId))
        .run();
    }
    return toPhotoDto(requireRow(userId, photoId));
  }

  function reorderPhotos(userId: string, input: ReorderPhotosInput): PhotoDto[] {
    assertUuid(userId, 'userId');
    const parsed = reorderPhotosInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '排序输入无效');
    }
    const { scope, scopeId, ids } = parsed.data;
    const scopeColumn = scope === 'city' ? photos.regionId : photos.visitId;

    const active = db
      .select({ id: photos.id })
      .from(photos)
      .where(
        and(
          eq(photos.userId, userId),
          eq(scopeColumn, scopeId),
          eq(photos.status, 'ready'),
          isNull(photos.deletedAt),
        ),
      )
      .all()
      .map((row) => row.id);

    const activeSet = new Set(active);
    const providedSet = new Set(ids);
    if (activeSet.size !== providedSet.size) {
      throw new MediaError('INVALID_INPUT', '排序必须包含该范围内全部可用照片');
    }
    for (const id of ids) {
      if (!activeSet.has(id)) {
        throw new MediaError('INVALID_INPUT', '排序列表包含不属于该范围的照片');
      }
    }

    const timestamp = now();
    // 列名只由已验证 scope 从固定映射选择，绝不拼接输入；UPDATE 明确带 id 与 user_id 维持私密条件。
    const sortKeyColumn = SORT_KEY_COLUMNS[scope];
    const updateSortKey = sqlite.prepare(
      `update photos set ${sortKeyColumn} = @sortKey, updated_at = @updatedAt where id = @id and user_id = @userId`,
    );
    sqlite.transaction(() => {
      ids.forEach((id, index) => {
        updateSortKey.run({ id, userId, sortKey: index, updatedAt: timestamp });
      });
    })();

    return listPhotos(userId, scope === 'city' ? { regionId: scopeId } : { visitId: scopeId });
  }

  function requireReadyPhoto(userId: string, photoId: string): PhotoRow {
    const row = requireRow(userId, photoId);
    if (row.status !== 'ready' || row.deletedAt !== null) {
      throw new MediaError('INVALID_INPUT', '只能使用 ready 且未删除的照片');
    }
    return row;
  }

  function setCityCover(userId: string, regionId: string, input: SetCoverInput): void {
    assertUuid(userId, 'userId');
    assertUuid(regionId, 'regionId');
    const parsed = setCoverInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '封面输入无效');
    }
    const footprint = db
      .select({ revision: footprints.revision })
      .from(footprints)
      .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
      .get();
    if (!footprint) {
      throw new MediaError('NOT_FOUND', '城市不存在');
    }
    if (footprint.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '城市版本冲突');
    }
    const photoId = parsed.data.photoId;
    if (photoId !== null) {
      const photo = requireReadyPhoto(userId, photoId);
      if (photo.regionId !== regionId) {
        throw new MediaError('INVALID_INPUT', '封面必须是同城照片');
      }
    }
    db.update(footprints)
      .set({
        coverPhotoId: photoId,
        revision: footprint.revision + 1,
        updatedAt: now(),
      })
      .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
      .run();
  }

  function setVisitCover(userId: string, visitId: string, input: SetCoverInput): void {
    assertUuid(userId, 'userId');
    assertUuid(visitId, 'visitId');
    const parsed = setCoverInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MediaError('INVALID_INPUT', '封面输入无效');
    }
    const visit = db
      .select({ revision: visits.revision })
      .from(visits)
      .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
      .get();
    if (!visit) {
      throw new MediaError('NOT_FOUND', '旅行记录不存在');
    }
    if (visit.revision !== parsed.data.expectedRevision) {
      throw new MediaError('REVISION_CONFLICT', '旅行版本冲突');
    }
    const photoId = parsed.data.photoId;
    if (photoId !== null) {
      const photo = requireReadyPhoto(userId, photoId);
      if (photo.visitId !== visitId) {
        throw new MediaError('INVALID_INPUT', '封面必须是同旅行照片');
      }
    }
    db.update(visits)
      .set({ coverPhotoId: photoId, revision: visit.revision + 1, updatedAt: now() })
      .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
      .run();
  }

  /* ---- 文件访问 ---- */

  function resolveVariant(
    userId: string,
    photoId: string,
    variant: PhotoVariant,
  ): VariantFile | null {
    assertUuid(userId, 'userId');
    assertUuid(photoId, 'photoId');
    const row = selectRow(userId, photoId);
    if (!row) {
      return null;
    }
    if (variant === 'original') {
      const absolutePath = absOf(row.relativeOriginal);
      if (!existsSync(absolutePath)) {
        return null;
      }
      const ext = row.relativeOriginal.split('.').pop() ?? 'bin';
      return {
        absolutePath,
        contentType: row.contentType,
        // 固定安全文件名，不回显用户原始文件名或路径。
        filename: `${row.id}.${ext}`,
        attachment: true,
      };
    }
    if (row.status !== 'ready') {
      return null;
    }
    const relative = variant === 'thumb' ? row.relativeThumb : row.relativeDisplay;
    if (relative === null) {
      return null;
    }
    const absolutePath = absOf(relative);
    if (!existsSync(absolutePath)) {
      return null;
    }
    return {
      absolutePath,
      contentType: 'image/webp',
      filename: `${row.id}.webp`,
      attachment: false,
    };
  }

  return {
    ensureReady: ensureDirs,
    start,
    stop,
    listPhotos,
    getPhoto,
    uploadPhoto,
    retryPhoto,
    updatePhoto,
    deletePhoto,
    restorePhoto,
    reorderPhotos,
    setCityCover,
    setVisitCover,
    resolveVariant,
    countPhotosForRegion(userId, regionId) {
      return countPhotosForRegion(database, userId, regionId);
    },
    photoCountsByRegion(userId) {
      return photoCountsByRegion(database, userId);
    },
    photoCountsByVisit(userId) {
      return photoCountsByVisit(database, userId);
    },
    activeCount() {
      return inFlight.size;
    },
  };
}
