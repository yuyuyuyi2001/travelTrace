import { randomUUID } from 'node:crypto';
import {
  businessDateSchema,
  findCatalogCity,
  maxFootprintStatus,
  saveManualFootprintInputSchema,
  type BusinessDate,
  type FootprintCityInput,
  type FootprintRecordDto,
  type FootprintStatus,
  type SaveManualFootprintInput,
} from '@mytravel/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { footprints, regions, visits } from '../db/schema.js';

/** 仓库对外返回的足迹记录 DTO。 */
export type FootprintRecord = FootprintRecordDto;

export type FootprintErrorCode = 'INVALID_INPUT' | 'REVISION_CONFLICT' | 'NOT_FOUND';

export class FootprintError extends Error {
  readonly code: FootprintErrorCode;

  constructor(code: FootprintErrorCode, message: string) {
    super(message);
    this.name = 'FootprintError';
    this.code = code;
  }
}

export interface FootprintRepository {
  saveManualFootprint(userId: string, input: SaveManualFootprintInput): FootprintRecord;
  listFootprints(userId: string): FootprintRecord[];
  getFootprint(userId: string, regionId: string): FootprintRecord | null;
  ensureRegion(userId: string, city: FootprintCityInput): FootprintRecord;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new FootprintError('INVALID_INPUT', `${field} 必须是 UUID`);
  }
}

/** 安全解析持久化的业务日期 JSON；损坏数据视为 null，不猜测。 */
function parseBusinessDateJson(raw: string | null): BusinessDate | null {
  if (raw === null) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = businessDateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** 写入时补省级名称：用户显式提供优先，其次目录，最后 null。 */
function resolveProvinceName(adcode: string, provided: string | undefined): string | null {
  if (provided !== undefined && provided.trim().length > 0) {
    return provided;
  }
  return findCatalogCity(adcode)?.provinceName ?? null;
}

/** 读取时用目录补齐缺失省份；不覆盖库中已有名称（含用户手动名称）。 */
function fillProvinceName(stored: string | null, adcode: string): string | null {
  if (stored !== null && stored.length > 0) {
    return stored;
  }
  return findCatalogCity(adcode)?.provinceName ?? null;
}

function countPublishedVisits(database: DatabaseHandle, userId: string, regionId: string): number {
  const row = database.db
    .select({ value: sql<number>`count(*)` })
    .from(visits)
    .where(
      and(
        eq(visits.userId, userId),
        eq(visits.regionId, regionId),
        eq(visits.lifecycle, 'published'),
        isNull(visits.deletedAt),
      ),
    )
    .get();
  return row?.value ?? 0;
}

function publishedVisitStatuses(
  database: DatabaseHandle,
  userId: string,
  regionId: string,
): FootprintStatus[] {
  return database.db
    .select({ status: visits.visitStatus })
    .from(visits)
    .where(
      and(
        eq(visits.userId, userId),
        eq(visits.regionId, regionId),
        eq(visits.lifecycle, 'published'),
        isNull(visits.deletedAt),
      ),
    )
    .all()
    .map((row) => row.status as FootprintStatus);
}

/**
 * effectiveStatus = max(manualStatus ?? unvisited, 所有非删除 published Visit.visitStatus)。
 * 草稿与软删除旅行不计入。
 */
function resolveEffectiveStatus(
  database: DatabaseHandle,
  userId: string,
  regionId: string,
  manualStatus: FootprintStatus | null,
): FootprintStatus {
  let effective: FootprintStatus = manualStatus ?? 'unvisited';
  for (const status of publishedVisitStatuses(database, userId, regionId)) {
    effective = maxFootprintStatus(effective, status);
  }
  return effective;
}

/**
 * 事务内重算某城市足迹：旅行写、发布、删除、恢复、城市移动后调用。
 * 足迹行不存在且重算结果非未到访时自动创建；effectiveStatus 未变化时不改 revision。
 * 不自行开启事务，随调用方事务一起提交/回滚。
 */
export function syncFootprintForRegion(
  database: DatabaseHandle,
  userId: string,
  regionId: string,
  now: number,
): void {
  const { db } = database;
  const existing = db
    .select({
      id: footprints.id,
      effectiveStatus: footprints.effectiveStatus,
      revision: footprints.revision,
    })
    .from(footprints)
    .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
    .get();

  if (!existing) {
    // 无足迹行时 manualStatus 视为 null；若仍有 published 旅行支撑则补建行。
    const effective = resolveEffectiveStatus(database, userId, regionId, null);
    if (effective === 'unvisited') {
      return;
    }
    db.insert(footprints)
      .values({
        id: randomUUID(),
        userId,
        regionId,
        manualStatus: null,
        manualDateJson: null,
        note: null,
        coverPhotoId: null,
        effectiveStatus: effective,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return;
  }

  // 已有行：以库中 manualStatus 参与重算，effectiveStatus 未变化则不打扰 revision。
  const row = db
    .select({ manualStatus: footprints.manualStatus })
    .from(footprints)
    .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
    .get();
  const manualStatus = (row?.manualStatus ?? null) as FootprintStatus | null;
  const next = resolveEffectiveStatus(database, userId, regionId, manualStatus);
  if (existing.effectiveStatus === next) {
    return;
  }
  db.update(footprints)
    .set({ effectiveStatus: next, revision: existing.revision + 1, updatedAt: now })
    .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
    .run();
}

export function createFootprintRepository(database: DatabaseHandle): FootprintRepository {
  const { db, sqlite } = database;

  function selectRecord(userId: string, regionId: string): FootprintRecord | null {
    const row = db
      .select({
        regionId: footprints.regionId,
        name: regions.name,
        adcode: regions.adcode,
        provinceName: regions.provinceName,
        manualStatus: footprints.manualStatus,
        manualDateJson: footprints.manualDateJson,
        note: footprints.note,
        coverPhotoId: footprints.coverPhotoId,
        effectiveStatus: footprints.effectiveStatus,
        revision: footprints.revision,
        createdAt: footprints.createdAt,
        updatedAt: footprints.updatedAt,
      })
      .from(footprints)
      .innerJoin(regions, eq(footprints.regionId, regions.id))
      .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
      .get();
    if (!row) {
      return null;
    }
    const manualStatus = (row.manualStatus ?? null) as FootprintStatus | null;
    return {
      regionId: row.regionId,
      name: row.name,
      adcode: row.adcode,
      provinceName: fillProvinceName(row.provinceName, row.adcode),
      manualStatus,
      manualDate: parseBusinessDateJson(row.manualDateJson),
      note: row.note,
      coverPhotoId: row.coverPhotoId,
      effectiveStatus: row.effectiveStatus as FootprintStatus,
      sources: {
        manual: manualStatus !== null,
        publishedVisitCount: countPublishedVisits(database, userId, regionId),
      },
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function findOrCreateRegion(city: FootprintCityInput, now: number): string {
    const existing = db
      .select({ id: regions.id })
      .from(regions)
      .where(eq(regions.adcode, city.adcode))
      .get();
    if (existing) {
      return existing.id;
    }
    const id = randomUUID();
    db.insert(regions)
      .values({
        id,
        adcode: city.adcode,
        name: city.name,
        provinceName: resolveProvinceName(city.adcode, city.provinceName),
        source: 'user-selection',
        createdAt: now,
      })
      .run();
    return id;
  }

  const saveTransaction = sqlite.transaction(
    (userId: string, input: SaveManualFootprintInput): FootprintRecord => {
      const now = Date.now();
      const regionId = findOrCreateRegion(input.city, now);

      const existingFootprint = db
        .select({
          revision: footprints.revision,
          manualDateJson: footprints.manualDateJson,
          note: footprints.note,
        })
        .from(footprints)
        .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
        .get();

      // 清除手动状态时同步清空手动日期；否则使用传入日期（未提供时保留原值）。
      const manualDateJson =
        input.manualStatus === null
          ? null
          : input.manualDate !== undefined
            ? JSON.stringify(input.manualDate)
            : (existingFootprint?.manualDateJson ?? null);
      const note =
        input.note !== undefined
          ? input.note.length > 0
            ? input.note
            : null
          : (existingFootprint?.note ?? null);

      if (!existingFootprint) {
        if (input.expectedRevision !== 0) {
          throw new FootprintError('REVISION_CONFLICT', '创建足迹时 expectedRevision 必须为 0');
        }
        const effective = resolveEffectiveStatus(database, userId, regionId, input.manualStatus);
        db.insert(footprints)
          .values({
            id: randomUUID(),
            userId,
            regionId,
            manualStatus: input.manualStatus,
            manualDateJson,
            note,
            coverPhotoId: null,
            effectiveStatus: effective,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      } else {
        if (input.expectedRevision !== existingFootprint.revision) {
          throw new FootprintError('REVISION_CONFLICT', '足迹版本冲突，请重新读取后再修改');
        }
        const effective = resolveEffectiveStatus(database, userId, regionId, input.manualStatus);
        const updated = db
          .update(footprints)
          .set({
            manualStatus: input.manualStatus,
            manualDateJson,
            note,
            effectiveStatus: effective,
            revision: existingFootprint.revision + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(footprints.userId, userId),
              eq(footprints.regionId, regionId),
              eq(footprints.revision, existingFootprint.revision),
            ),
          )
          .run();
        if (updated.changes !== 1) {
          throw new FootprintError('REVISION_CONFLICT', '足迹版本冲突，请重新读取后再修改');
        }
      }

      const record = selectRecord(userId, regionId);
      if (!record) {
        throw new FootprintError('REVISION_CONFLICT', '足迹写入后读取失败');
      }
      return record;
    },
  );

  const ensureTransaction = sqlite.transaction(
    (userId: string, city: FootprintCityInput): FootprintRecord => {
      const now = Date.now();
      const regionId = findOrCreateRegion(city, now);

      const existingFootprint = db
        .select({ id: footprints.id })
        .from(footprints)
        .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
        .get();
      if (!existingFootprint) {
        const effective = resolveEffectiveStatus(database, userId, regionId, null);
        db.insert(footprints)
          .values({
            id: randomUUID(),
            userId,
            regionId,
            manualStatus: null,
            manualDateJson: null,
            note: null,
            coverPhotoId: null,
            effectiveStatus: effective,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const record = selectRecord(userId, regionId);
      if (!record) {
        throw new FootprintError('REVISION_CONFLICT', '城市注册后读取失败');
      }
      return record;
    },
  );

  return {
    saveManualFootprint(userId, input) {
      assertUuid(userId, 'userId');
      const parsed = saveManualFootprintInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new FootprintError('INVALID_INPUT', '足迹输入无效');
      }
      return saveTransaction(userId, parsed.data);
    },

    listFootprints(userId) {
      assertUuid(userId, 'userId');
      const rows = db
        .select({
          regionId: footprints.regionId,
          name: regions.name,
          adcode: regions.adcode,
          provinceName: regions.provinceName,
          manualStatus: footprints.manualStatus,
          manualDateJson: footprints.manualDateJson,
          note: footprints.note,
          coverPhotoId: footprints.coverPhotoId,
          effectiveStatus: footprints.effectiveStatus,
          revision: footprints.revision,
          createdAt: footprints.createdAt,
          updatedAt: footprints.updatedAt,
        })
        .from(footprints)
        .innerJoin(regions, eq(footprints.regionId, regions.id))
        .where(eq(footprints.userId, userId))
        .orderBy(asc(regions.adcode), asc(footprints.regionId))
        .all();

      const countRows = db
        .select({ regionId: visits.regionId, value: sql<number>`count(*)` })
        .from(visits)
        .where(
          and(
            eq(visits.userId, userId),
            eq(visits.lifecycle, 'published'),
            isNull(visits.deletedAt),
          ),
        )
        .groupBy(visits.regionId)
        .all();
      const counts = new Map(countRows.map((row) => [row.regionId, row.value]));

      return rows.map((row) => {
        const manualStatus = (row.manualStatus ?? null) as FootprintStatus | null;
        return {
          regionId: row.regionId,
          name: row.name,
          adcode: row.adcode,
          provinceName: fillProvinceName(row.provinceName, row.adcode),
          manualStatus,
          manualDate: parseBusinessDateJson(row.manualDateJson),
          note: row.note,
          coverPhotoId: row.coverPhotoId,
          effectiveStatus: row.effectiveStatus as FootprintStatus,
          sources: {
            manual: manualStatus !== null,
            publishedVisitCount: counts.get(row.regionId) ?? 0,
          },
          revision: row.revision,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      });
    },

    getFootprint(userId, regionId) {
      assertUuid(userId, 'userId');
      assertUuid(regionId, 'regionId');
      return selectRecord(userId, regionId);
    },

    ensureRegion(userId, city) {
      assertUuid(userId, 'userId');
      return ensureTransaction(userId, city);
    },
  };
}
