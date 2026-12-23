import { randomUUID } from 'node:crypto';
import {
  businessDateBounds,
  businessDateSchema,
  createVisitInputSchema,
  deleteVisitInputSchema,
  emptyRichBody,
  footprintStatusAtLeast,
  putVisitDraftInputSchema,
  restoreVisitInputSchema,
  updateVisitInputSchema,
  validateRichBody,
  visitDraftPayloadSchema,
  type BusinessDate,
  type CreateVisitInput,
  type DeleteVisitInput,
  type FootprintStatus,
  type PutVisitDraftInput,
  type RegionSummary,
  type RestoreVisitInput,
  type UpdateVisitInput,
  type VisitDraftDto,
  type VisitDto,
  type VisitLifecycle,
} from '@mytravel/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { footprints, photos, regions, visitDrafts, visits } from '../db/schema.js';
import { syncFootprintForRegion } from './footprintRepository.js';

export type VisitRecord = VisitDto;
export type DraftRecord = VisitDraftDto;

export type TravelErrorCode = 'INVALID_INPUT' | 'REVISION_CONFLICT' | 'NOT_FOUND';

export class TravelError extends Error {
  readonly code: TravelErrorCode;

  constructor(code: TravelErrorCode, message: string) {
    super(message);
    this.name = 'TravelError';
    this.code = code;
  }
}

export interface ListVisitsFilter {
  readonly regionId?: string;
  readonly lifecycle?: VisitLifecycle | 'all';
  readonly deleted?: boolean;
}

export interface TravelRepository {
  createVisit(userId: string, input: CreateVisitInput): VisitRecord;
  listVisits(userId: string, filter?: ListVisitsFilter): VisitRecord[];
  getVisit(userId: string, visitId: string): VisitRecord | null;
  updateVisit(userId: string, visitId: string, input: UpdateVisitInput): VisitRecord;
  putDraft(userId: string, visitId: string, input: PutVisitDraftInput): DraftRecord;
  getDraft(userId: string, visitId: string): DraftRecord | null;
  deleteVisit(userId: string, visitId: string, input: DeleteVisitInput): VisitRecord;
  restoreVisit(userId: string, visitId: string, input: RestoreVisitInput): VisitRecord;
  getRegionSummary(userId: string, regionId: string): RegionSummary;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new TravelError('INVALID_INPUT', `${field} 必须是 UUID`);
  }
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseBusinessDate(raw: string): BusinessDate {
  const parsed = businessDateSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    // 已持久化数据损坏时回退为 unknown，不虚构日期。
    return { precision: 'unknown' };
  }
  return parsed.data;
}

function parseRichBody(raw: string) {
  try {
    return validateRichBody(parseJson(raw));
  } catch {
    return emptyRichBody();
  }
}

function parseDraftPayload(raw: string) {
  const parsed = visitDraftPayloadSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    throw new TravelError('INVALID_INPUT', '草稿数据损坏');
  }
  return parsed.data;
}

/** visits+regions 查询行形状，列表与详情共用同一映射。 */
interface VisitRow {
  readonly id: string;
  readonly regionId: string;
  readonly regionName: string;
  readonly title: string;
  readonly startDateJson: string;
  readonly endDateJson: string;
  readonly visitStatus: VisitDto['visitStatus'];
  readonly travelType: VisitDto['travelType'];
  readonly bodyJson: string;
  readonly lifecycle: VisitDto['lifecycle'];
  readonly coverPhotoId: string | null;
  readonly deletedAt: number | null;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 将查询行与照片计数映射为对外 DTO，保证列表/详情日期与正文解析语义一致。 */
function toVisitRecord(row: VisitRow, photoCount: number): VisitRecord {
  return {
    id: row.id,
    regionId: row.regionId,
    regionName: row.regionName,
    title: row.title,
    startDate: parseBusinessDate(row.startDateJson),
    endDate: parseBusinessDate(row.endDateJson),
    visitStatus: row.visitStatus,
    travelType: row.travelType,
    body: parseRichBody(row.bodyJson),
    lifecycle: row.lifecycle,
    coverPhotoId: row.coverPhotoId,
    photoCount,
    deletedAt: row.deletedAt,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createTravelRepository(database: DatabaseHandle): TravelRepository {
  const { db, sqlite } = database;

  function regionExists(regionId: string): boolean {
    return (
      db.select({ id: regions.id }).from(regions).where(eq(regions.id, regionId)).get() !== undefined
    );
  }

  /** 该旅行关联的 ready 且未删除照片数。 */
  function countReadyPhotosForVisit(userId: string, visitId: string): number {
    const row = db
      .select({ value: sql<number>`count(*)` })
      .from(photos)
      .where(
        and(
          eq(photos.userId, userId),
          eq(photos.visitId, visitId),
          eq(photos.status, 'ready'),
          isNull(photos.deletedAt),
        ),
      )
      .get();
    return row?.value ?? 0;
  }

  /** 城市封面失效时改选下一 ready 照片（仅当当前封面不再属于该城市）。 */
  function reselectRegionCover(userId: string, regionId: string, timestamp: number): void {
    const footprint = db
      .select({ coverPhotoId: footprints.coverPhotoId, revision: footprints.revision })
      .from(footprints)
      .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
      .get();
    if (!footprint || footprint.coverPhotoId === null) {
      return;
    }
    const cover = db
      .select({ regionId: photos.regionId, status: photos.status, deletedAt: photos.deletedAt })
      .from(photos)
      .where(eq(photos.id, footprint.coverPhotoId))
      .get();
    const stillValid =
      cover !== undefined &&
      cover.regionId === regionId &&
      cover.status === 'ready' &&
      cover.deletedAt === null;
    if (stillValid) {
      return;
    }
    const next = db
      .select({ id: photos.id })
      .from(photos)
      .where(
        and(
          eq(photos.userId, userId),
          eq(photos.regionId, regionId),
          eq(photos.status, 'ready'),
          isNull(photos.deletedAt),
        ),
      )
      .orderBy(
        sql`${photos.citySortKey} is null`,
        asc(photos.citySortKey),
        asc(photos.createdAt),
        asc(photos.id),
      )
      .get();
    db.update(footprints)
      .set({ coverPhotoId: next?.id ?? null, revision: footprint.revision + 1, updatedAt: timestamp })
      .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
      .run();
  }

  function selectVisit(userId: string, visitId: string): VisitRecord | null {
    const row = db
      .select({
        id: visits.id,
        regionId: visits.regionId,
        regionName: regions.name,
        title: visits.title,
        startDateJson: visits.startDateJson,
        endDateJson: visits.endDateJson,
        visitStatus: visits.visitStatus,
        travelType: visits.travelType,
        bodyJson: visits.bodyJson,
        lifecycle: visits.lifecycle,
        coverPhotoId: visits.coverPhotoId,
        deletedAt: visits.deletedAt,
        revision: visits.revision,
        createdAt: visits.createdAt,
        updatedAt: visits.updatedAt,
      })
      .from(visits)
      .innerJoin(regions, eq(visits.regionId, regions.id))
      .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
      .get();
    if (!row) {
      return null;
    }
    return toVisitRecord(row, countReadyPhotosForVisit(userId, visitId));
  }

  function requireOwnedRow(userId: string, visitId: string) {
    const row = db
      .select({
        id: visits.id,
        regionId: visits.regionId,
        lifecycle: visits.lifecycle,
        revision: visits.revision,
        deletedAt: visits.deletedAt,
      })
      .from(visits)
      .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
      .get();
    if (!row) {
      throw new TravelError('NOT_FOUND', '旅行记录不存在');
    }
    return row;
  }

  function draftRecord(visitId: string): DraftRecord {
    const row = db
      .select({
        visitId: visitDrafts.visitId,
        baseRevision: visitDrafts.baseRevision,
        payloadJson: visitDrafts.payloadJson,
        revision: visitDrafts.revision,
        createdAt: visitDrafts.createdAt,
        updatedAt: visitDrafts.updatedAt,
      })
      .from(visitDrafts)
      .where(eq(visitDrafts.visitId, visitId))
      .get();
    if (!row) {
      throw new TravelError('NOT_FOUND', '草稿不存在');
    }
    return {
      visitId: row.visitId,
      baseRevision: row.baseRevision,
      payload: parseDraftPayload(row.payloadJson),
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  const createTransaction = sqlite.transaction(
    (userId: string, input: CreateVisitInput): VisitRecord => {
      if (!regionExists(input.regionId)) {
        throw new TravelError('NOT_FOUND', '城市不存在');
      }
      const now = Date.now();
      const id = randomUUID();
      db.insert(visits)
        .values({
          id,
          userId,
          regionId: input.regionId,
          title: input.title,
          startDateJson: JSON.stringify(input.startDate),
          endDateJson: JSON.stringify(input.endDate),
          visitStatus: input.visitStatus,
          travelType: input.travelType,
          bodyJson: JSON.stringify(input.body),
          lifecycle: input.lifecycle,
          revision: 1,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (input.lifecycle === 'published') {
        syncFootprintForRegion(database, userId, input.regionId, now);
      }
      const record = selectVisit(userId, id);
      if (!record) {
        throw new TravelError('NOT_FOUND', '旅行写入后读取失败');
      }
      return record;
    },
  );

  const updateTransaction = sqlite.transaction(
    (userId: string, visitId: string, input: UpdateVisitInput): VisitRecord => {
      const existing = requireOwnedRow(userId, visitId);
      if (existing.revision !== input.expectedRevision) {
        throw new TravelError('REVISION_CONFLICT', '旅行版本冲突，请重新读取后再修改');
      }
      if (!regionExists(input.regionId)) {
        throw new TravelError('NOT_FOUND', '城市不存在');
      }
      const now = Date.now();
      db.update(visits)
        .set({
          regionId: input.regionId,
          title: input.title,
          startDateJson: JSON.stringify(input.startDate),
          endDateJson: JSON.stringify(input.endDate),
          visitStatus: input.visitStatus,
          travelType: input.travelType,
          bodyJson: JSON.stringify(input.body),
          lifecycle: input.lifecycle,
          revision: existing.revision + 1,
          updatedAt: now,
        })
        .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
        .run();

      // 明确发布保存后，旧草稿已被正文取代，直接删除避免 baseRevision 失效混淆。
      db.delete(visitDrafts).where(eq(visitDrafts.visitId, visitId)).run();

      // 城市移动时同事务把全部照片 regionId 同步，保证新旧封面合法。
      if (input.regionId !== existing.regionId) {
        db.update(photos)
          .set({ regionId: input.regionId, updatedAt: now })
          .where(and(eq(photos.userId, userId), eq(photos.visitId, visitId)))
          .run();
      }

      // 城市移动时同时重算旧、新城市足迹。
      syncFootprintForRegion(database, userId, existing.regionId, now);
      if (input.regionId !== existing.regionId) {
        // 旧城市封面可能随照片移走而失效，改选下一 ready。
        reselectRegionCover(userId, existing.regionId, now);
        syncFootprintForRegion(database, userId, input.regionId, now);
      }

      const record = selectVisit(userId, visitId);
      if (!record) {
        throw new TravelError('NOT_FOUND', '旅行更新后读取失败');
      }
      return record;
    },
  );

  const putDraftTransaction = sqlite.transaction(
    (userId: string, visitId: string, input: PutVisitDraftInput): DraftRecord => {
      const visit = requireOwnedRow(userId, visitId);
      // 草稿必须基于当前 published 正文版本，避免在旧版本上继续编辑。
      if (visit.revision !== input.baseRevision) {
        throw new TravelError('REVISION_CONFLICT', '旅行版本冲突，请重新读取后再修改');
      }
      const existing = db
        .select({ revision: visitDrafts.revision })
        .from(visitDrafts)
        .where(eq(visitDrafts.visitId, visitId))
        .get();
      const now = Date.now();
      if (existing) {
        // 已有草稿：客户端草稿版本必须严格匹配，防止多设备互相覆盖。
        if (existing.revision !== input.expectedDraftRevision) {
          throw new TravelError('REVISION_CONFLICT', '草稿版本冲突，请重新读取后再保存');
        }
        const result = db
          .update(visitDrafts)
          .set({
            userId,
            baseRevision: input.baseRevision,
            payloadJson: JSON.stringify(input.payload),
            revision: existing.revision + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(visitDrafts.visitId, visitId),
              eq(visitDrafts.revision, input.expectedDraftRevision),
            ),
          )
          .run();
        if (result.changes !== 1) {
          throw new TravelError('REVISION_CONFLICT', '草稿版本冲突，请重新读取后再保存');
        }
      } else {
        // 无草稿时客户端必须声明 0，否则视为持有过期/错误状态。
        if (input.expectedDraftRevision !== 0) {
          throw new TravelError('REVISION_CONFLICT', '草稿版本冲突，请重新读取后再保存');
        }
        db.insert(visitDrafts)
          .values({
            visitId,
            userId,
            baseRevision: input.baseRevision,
            payloadJson: JSON.stringify(input.payload),
            revision: 1,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
      return draftRecord(visitId);
    },
  );

  const deleteTransaction = sqlite.transaction(
    (userId: string, visitId: string, input: DeleteVisitInput): VisitRecord => {
      const existing = requireOwnedRow(userId, visitId);
      if (existing.revision !== input.expectedRevision) {
        throw new TravelError('REVISION_CONFLICT', '旅行版本冲突，请重新读取后再修改');
      }
      const now = Date.now();
      if (existing.deletedAt === null) {
        db.update(visits)
          .set({ deletedAt: now, revision: existing.revision + 1, updatedAt: now })
          .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
          .run();

        if (input.photos === 'trash') {
          // 将所属 active 照片同步软删除，并标记 trashedByVisitId 以便恢复旅行时精确还原。
          db.update(photos)
            .set({
              deletedAt: now,
              trashedByVisitId: visitId,
              revision: sql`${photos.revision} + 1`,
              updatedAt: now,
            })
            .where(
              and(
                eq(photos.userId, userId),
                eq(photos.visitId, visitId),
                isNull(photos.deletedAt),
              ),
            )
            .run();
          reselectRegionCover(userId, existing.regionId, now);
        } else {
          // keep：照片 detach 保留在城市相册（仅处理未删除照片）。
          db.update(photos)
            .set({ visitId: null, updatedAt: now })
            .where(
              and(
                eq(photos.userId, userId),
                eq(photos.visitId, visitId),
                isNull(photos.deletedAt),
              ),
            )
            .run();
        }

        syncFootprintForRegion(database, userId, existing.regionId, now);
      }
      const record = selectVisit(userId, visitId);
      if (!record) {
        throw new TravelError('NOT_FOUND', '旅行删除后读取失败');
      }
      return record;
    },
  );

  const restoreTransaction = sqlite.transaction(
    (userId: string, visitId: string, input: RestoreVisitInput): VisitRecord => {
      const existing = requireOwnedRow(userId, visitId);
      if (existing.revision !== input.expectedRevision) {
        throw new TravelError('REVISION_CONFLICT', '旅行版本冲突，请重新读取后再修改');
      }
      const now = Date.now();
      if (existing.deletedAt !== null) {
        db.update(visits)
          .set({ deletedAt: null, revision: existing.revision + 1, updatedAt: now })
          .where(and(eq(visits.userId, userId), eq(visits.id, visitId)))
          .run();

        // 仅恢复本次因删除旅行而回收的照片；不恢复此前单独删除的图。
        db.update(photos)
          .set({
            deletedAt: null,
            trashedByVisitId: null,
            revision: sql`${photos.revision} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(photos.userId, userId),
              eq(photos.visitId, visitId),
              eq(photos.trashedByVisitId, visitId),
              isNotNull(photos.deletedAt),
            ),
          )
          .run();

        syncFootprintForRegion(database, userId, existing.regionId, now);
      }
      const record = selectVisit(userId, visitId);
      if (!record) {
        throw new TravelError('NOT_FOUND', '旅行恢复后读取失败');
      }
      return record;
    },
  );

  return {
    createVisit(userId, input) {
      assertUuid(userId, 'userId');
      const parsed = createVisitInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new TravelError('INVALID_INPUT', '旅行输入无效');
      }
      return createTransaction(userId, parsed.data);
    },

    listVisits(userId, filter = {}) {
      assertUuid(userId, 'userId');
      const conditions = [eq(visits.userId, userId)];
      if (filter.regionId !== undefined) {
        assertUuid(filter.regionId, 'regionId');
        conditions.push(eq(visits.regionId, filter.regionId));
      }
      if (filter.lifecycle !== undefined && filter.lifecycle !== 'all') {
        conditions.push(eq(visits.lifecycle, filter.lifecycle));
      }
      if (filter.deleted === true) {
        conditions.push(isNotNull(visits.deletedAt));
      } else {
        conditions.push(isNull(visits.deletedAt));
      }

      // 固定两次查询：一次旅行+城市 join，一次按 visitId 聚合照片计数。
      const rows = db
        .select({
          id: visits.id,
          regionId: visits.regionId,
          regionName: regions.name,
          title: visits.title,
          startDateJson: visits.startDateJson,
          endDateJson: visits.endDateJson,
          visitStatus: visits.visitStatus,
          travelType: visits.travelType,
          bodyJson: visits.bodyJson,
          lifecycle: visits.lifecycle,
          coverPhotoId: visits.coverPhotoId,
          deletedAt: visits.deletedAt,
          revision: visits.revision,
          createdAt: visits.createdAt,
          updatedAt: visits.updatedAt,
        })
        .from(visits)
        .innerJoin(regions, eq(visits.regionId, regions.id))
        .where(and(...conditions))
        .orderBy(desc(visits.createdAt), asc(visits.id))
        .all();

      if (rows.length === 0) {
        return [];
      }

      // 与 countReadyPhotosForVisit 同规则：该用户 ready 且未删除照片，按 visitId 分组计数。
      const countRows = db
        .select({ visitId: photos.visitId, value: sql<number>`count(*)` })
        .from(photos)
        .where(
          and(
            eq(photos.userId, userId),
            eq(photos.status, 'ready'),
            isNull(photos.deletedAt),
            inArray(
              photos.visitId,
              rows.map((row) => row.id),
            ),
          ),
        )
        .groupBy(photos.visitId)
        .all();
      const photoCounts = new Map<string, number>();
      for (const row of countRows) {
        if (row.visitId !== null) {
          photoCounts.set(row.visitId, row.value);
        }
      }

      return rows.map((row) => toVisitRecord(row, photoCounts.get(row.id) ?? 0));
    },

    getVisit(userId, visitId) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      return selectVisit(userId, visitId);
    },

    updateVisit(userId, visitId, input) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      const parsed = updateVisitInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new TravelError('INVALID_INPUT', '旅行输入无效');
      }
      return updateTransaction(userId, visitId, parsed.data);
    },

    putDraft(userId, visitId, input) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      const parsed = putVisitDraftInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new TravelError('INVALID_INPUT', '草稿输入无效');
      }
      return putDraftTransaction(userId, visitId, parsed.data);
    },

    getDraft(userId, visitId) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      requireOwnedRow(userId, visitId);
      const row = db
        .select({ visitId: visitDrafts.visitId })
        .from(visitDrafts)
        .where(eq(visitDrafts.visitId, visitId))
        .get();
      return row ? draftRecord(visitId) : null;
    },

    deleteVisit(userId, visitId, input) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      const parsed = deleteVisitInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new TravelError('INVALID_INPUT', '删除输入无效');
      }
      return deleteTransaction(userId, visitId, parsed.data);
    },

    restoreVisit(userId, visitId, input) {
      assertUuid(userId, 'userId');
      assertUuid(visitId, 'visitId');
      const parsed = restoreVisitInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new TravelError('INVALID_INPUT', '恢复输入无效');
      }
      return restoreTransaction(userId, visitId, parsed.data);
    },

    getRegionSummary(userId, regionId) {
      assertUuid(userId, 'userId');
      assertUuid(regionId, 'regionId');
      const rows = db
        .select({ startDateJson: visits.startDateJson, visitStatus: visits.visitStatus })
        .from(visits)
        .where(
          and(
            eq(visits.userId, userId),
            eq(visits.regionId, regionId),
            eq(visits.lifecycle, 'published'),
            isNull(visits.deletedAt),
          ),
        )
        .all();

      let publishedVisitCount = 0;
      let actualVisitCount = 0;
      let unknownDateCount = 0;
      let firstKnownDate: BusinessDate | null = null;
      let lastKnownDate: BusinessDate | null = null;
      let firstKey: number | null = null;
      let lastKey: number | null = null;

      /** 汇总一条已知/未知的到访证据：unknown 计待定，否则参与首次/最近比较。 */
      const considerVisitDate = (date: BusinessDate): void => {
        const bounds = businessDateBounds(date);
        if (bounds === null) {
          unknownDateCount += 1;
          return;
        }
        if (firstKey === null || bounds.start < firstKey) {
          firstKey = bounds.start;
          firstKnownDate = date;
        }
        if (lastKey === null || bounds.start > lastKey) {
          lastKey = bounds.start;
          lastKnownDate = date;
        }
      };

      for (const row of rows) {
        // 旅行次数统计所有 published（含路过）。
        publishedVisitCount += 1;
        // 路过不构成实际到访，也不提供首次/最近实际到访日期。
        if (!footprintStatusAtLeast(row.visitStatus as FootprintStatus, 'visited')) {
          continue;
        }
        actualVisitCount += 1;
        considerVisitDate(parseBusinessDate(row.startDateJson));
      }

      // 手动证据：不增加 published/actual 次数；仅 visited+ 手动状态提供日期证据。
      const manual = db
        .select({ manualStatus: footprints.manualStatus, manualDateJson: footprints.manualDateJson })
        .from(footprints)
        .where(and(eq(footprints.userId, userId), eq(footprints.regionId, regionId)))
        .get();
      if (
        manual &&
        manual.manualStatus !== null &&
        footprintStatusAtLeast(manual.manualStatus as FootprintStatus, 'visited')
      ) {
        if (manual.manualDateJson === null) {
          // 手动标记为实际到访但未填日期：标待定。
          unknownDateCount += 1;
        } else {
          considerVisitDate(parseBusinessDate(manual.manualDateJson));
        }
      }

      return {
        publishedVisitCount,
        actualVisitCount,
        firstKnownDate,
        lastKnownDate,
        unknownDateCount,
      };
    },
  };
}
