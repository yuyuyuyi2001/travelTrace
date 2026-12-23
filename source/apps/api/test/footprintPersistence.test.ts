import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database as SqliteConnection } from 'better-sqlite3';
import type { SaveManualFootprintInput } from '@mytravel/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { MigrationError } from '../src/db/migrations.js';
import {
  createFootprintRepository,
  FootprintError,
} from '../src/repositories/footprintRepository.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const MISSING_USER_ID = '55555555-5555-4555-8555-555555555555';
const REGION_ID = '33333333-3333-4333-8333-333333333333';
const REGION_ID_2 = '33333333-3333-4333-8333-333333333334';
const REGION_ID_3 = '33333333-3333-4333-8333-333333333335';
const REGION_ID_4 = '33333333-3333-4333-8333-333333333336';
const REGION_ID_5 = '33333333-3333-4333-8333-333333333337';
const FOOTPRINT_ID = '44444444-4444-4444-8444-444444444444';

const tempDirs: string[] = [];
const handles: DatabaseHandle[] = [];

function createTempDatabasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mytravel-footprint-'));
  tempDirs.push(dir);
  return join(dir, 'footprint.sqlite');
}

function open(path: string): DatabaseHandle {
  const handle = openDatabase(path);
  handles.push(handle);
  return handle;
}

afterEach(() => {
  while (handles.length > 0) {
    try {
      handles.pop()?.close();
    } catch {
      // 已关闭的连接再次关闭会抛错，测试清理时忽略。
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function insertUser(
  sqlite: SqliteConnection,
  id: string,
  singletonSlot = 1,
  username = `user-${id.slice(0, 4)}`,
): void {
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO users (id, singleton_slot, username, password_hash, created_at, updated_at, password_changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, singletonSlot, username, 'argon2id$synthetic$fixture', now, now, now);
}

function insertRegion(
  sqlite: SqliteConnection,
  id: string,
  adcode: string,
  name: string,
  source = 'user-selection',
): void {
  sqlite
    .prepare(
      `INSERT INTO regions (id, adcode, name, source, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, adcode, name, source, Date.now());
}

function insertFootprint(
  sqlite: SqliteConnection,
  options: {
    id: string;
    userId: string;
    regionId: string;
    manualStatus: string | null;
    effectiveStatus: string;
    revision: number;
  },
): void {
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO footprints (id, user_id, region_id, manual_status, effective_status, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      options.id,
      options.userId,
      options.regionId,
      options.manualStatus,
      options.effectiveStatus,
      options.revision,
      now,
      now,
    );
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('足迹持久化（真实 SQLite 文件）', () => {
  it('保存后关闭再打开仍保留，重复初始化不报错', () => {
    const path = createTempDatabasePath();

    const first = open(path);
    insertUser(first.sqlite, USER_ID);
    const firstRepo = createFootprintRepository(first);
    const saved = firstRepo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'visited',
      expectedRevision: 0,
    });
    expect(saved.revision).toBe(1);
    expect(saved.effectiveStatus).toBe('visited');
    first.close();

    const second = open(path);
    const secondRepo = createFootprintRepository(second);
    const list = secondRepo.listFootprints(USER_ID);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      regionId: saved.regionId,
      adcode: '330100',
      name: '杭州',
      manualStatus: 'visited',
      effectiveStatus: 'visited',
      revision: 1,
    });

    // 按用户过滤：其他用户看不到该足迹。
    expect(secondRepo.listFootprints(OTHER_USER_ID)).toHaveLength(0);
    expect(secondRepo.getFootprint(OTHER_USER_ID, saved.regionId)).toBeNull();
  });

  it('修改与清除手动状态，清除后记录保留且有效状态回落为未到访', () => {
    const handle = open(createTempDatabasePath());
    insertUser(handle.sqlite, USER_ID);
    const repo = createFootprintRepository(handle);

    const created = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'visited',
      expectedRevision: 0,
    });

    const modified = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'short-stay',
      expectedRevision: 1,
    });
    expect(modified.regionId).toBe(created.regionId);
    expect(modified.manualStatus).toBe('short-stay');
    expect(modified.effectiveStatus).toBe('short-stay');
    expect(modified.revision).toBe(2);

    const cleared = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: null,
      expectedRevision: 2,
    });
    expect(cleared.manualStatus).toBeNull();
    expect(cleared.effectiveStatus).toBe('unvisited');
    expect(cleared.revision).toBe(3);

    expect(repo.getFootprint(USER_ID, created.regionId)).toMatchObject({
      revision: 3,
      manualStatus: null,
      effectiveStatus: 'unvisited',
    });
  });

  it('同一 adcode 复用稳定 regionId，城市与足迹均唯一', () => {
    const handle = open(createTempDatabasePath());
    insertUser(handle.sqlite, USER_ID);
    const repo = createFootprintRepository(handle);

    const first = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'visited',
      expectedRevision: 0,
    });
    const second = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州市' },
      manualStatus: 'passed',
      expectedRevision: 1,
    });

    expect(second.regionId).toBe(first.regionId);
    expect(second.revision).toBe(2);
    const regionCount = handle.sqlite
      .prepare('SELECT COUNT(*) AS c FROM regions')
      .get() as { c: number };
    expect(regionCount.c).toBe(1);
    const footprintCount = handle.sqlite
      .prepare('SELECT COUNT(*) AS c FROM footprints')
      .get() as { c: number };
    expect(footprintCount.c).toBe(1);
  });

  it('版本冲突抛出稳定 code，且旧数据完整保留', () => {
    const handle = open(createTempDatabasePath());
    insertUser(handle.sqlite, USER_ID);
    const repo = createFootprintRepository(handle);

    const created = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'visited',
      expectedRevision: 0,
    });

    const error = captureError(() =>
      repo.saveManualFootprint(USER_ID, {
        city: { adcode: '330100', name: '杭州' },
        manualStatus: 'long-stay',
        expectedRevision: 0,
      }),
    );
    expect(error).toBeInstanceOf(FootprintError);
    expect((error as FootprintError).code).toBe('REVISION_CONFLICT');

    expect(repo.getFootprint(USER_ID, created.regionId)).toMatchObject({
      manualStatus: 'visited',
      effectiveStatus: 'visited',
      revision: 1,
    });
  });

  it('新地区注册后足迹失败时地区回滚，不残留孤儿地区', () => {
    const handle = open(createTempDatabasePath());
    insertUser(handle.sqlite, USER_ID);
    const repo = createFootprintRepository(handle);

    const hangzhou = repo.saveManualFootprint(USER_ID, {
      city: { adcode: '330100', name: '杭州' },
      manualStatus: 'visited',
      expectedRevision: 0,
    });

    const error = captureError(() =>
      repo.saveManualFootprint(USER_ID, {
        city: { adcode: '440100', name: '广州' },
        manualStatus: 'visited',
        expectedRevision: 5,
      }),
    );
    expect(error).toBeInstanceOf(FootprintError);
    expect((error as FootprintError).code).toBe('REVISION_CONFLICT');

    // 真实缺用户：footprints.user_id FK 失败，新地区随事务回滚。
    const missingUserError = captureError(() =>
      repo.saveManualFootprint(MISSING_USER_ID, {
        city: { adcode: '440300', name: '深圳' },
        manualStatus: 'visited',
        expectedRevision: 0,
      }),
    );
    expect(missingUserError).toBeDefined();

    const adcodes = handle.sqlite
      .prepare('SELECT adcode FROM regions ORDER BY adcode')
      .all() as Array<{ adcode: string }>;
    expect(adcodes.map((row) => row.adcode)).toEqual(['330100']);

    // 旧杭州记录仍在。
    expect(repo.getFootprint(USER_ID, hangzhou.regionId)).toMatchObject({
      manualStatus: 'visited',
      effectiveStatus: 'visited',
      revision: 1,
    });
  });

  it('拒绝无效输入：adcode、名称、状态、revision、未知字段与非法 userId', () => {
    const handle = open(createTempDatabasePath());
    const repo = createFootprintRepository(handle);

    const badInputs: unknown[] = [
      { city: { adcode: '33010', name: '杭州' }, manualStatus: 'visited', expectedRevision: 0 },
      { city: { adcode: '330100', name: '   ' }, manualStatus: 'visited', expectedRevision: 0 },
      { city: { adcode: '330100', name: '杭州' }, manualStatus: 'unknown', expectedRevision: 0 },
      { city: { adcode: '330100', name: '杭州' }, manualStatus: 'visited', expectedRevision: -1 },
      {
        city: { adcode: '330100', name: '杭州' },
        manualStatus: 'visited',
        expectedRevision: 0,
        unexpected: true,
      },
    ];

    for (const input of badInputs) {
      const error = captureError(() =>
        repo.saveManualFootprint(USER_ID, input as SaveManualFootprintInput),
      );
      expect(error).toBeInstanceOf(FootprintError);
      expect((error as FootprintError).code).toBe('INVALID_INPUT');
    }

    const userIdError = captureError(() =>
      repo.saveManualFootprint('not-a-uuid', {
        city: { adcode: '330100', name: '杭州' },
        manualStatus: 'visited',
        expectedRevision: 0,
      }),
    );
    expect(userIdError).toBeInstanceOf(FootprintError);

    const count = handle.sqlite
      .prepare('SELECT COUNT(*) AS c FROM footprints')
      .get() as { c: number };
    expect(count.c).toBe(0);
  });

  it('直接 SQL 触发单管理员、状态、唯一与 FK 约束', () => {
    const handle = open(createTempDatabasePath());
    const sqlite = handle.sqlite;

    insertUser(sqlite, USER_ID);
    // 单管理员：第二个 slot=1 违反 UNIQUE。
    expect(() => insertUser(sqlite, OTHER_USER_ID, 1, 'another')).toThrow();
    // slot=2 违反 CHECK。
    expect(() => insertUser(sqlite, OTHER_USER_ID, 2, 'another')).toThrow();

    insertRegion(sqlite, REGION_ID, '330100', '杭州');
    insertRegion(sqlite, REGION_ID_2, '330200', '宁波');
    insertRegion(sqlite, REGION_ID_3, '330300', '温州');
    insertRegion(sqlite, REGION_ID_4, '330400', '嘉兴');
    // source 固定 user-selection。
    expect(() => insertRegion(sqlite, REGION_ID_5, '440100', '广州', 'other')).toThrow();

    // FK：引用不存在的用户。
    expect(() =>
      insertFootprint(sqlite, {
        id: FOOTPRINT_ID,
        userId: MISSING_USER_ID,
        regionId: REGION_ID,
        manualStatus: null,
        effectiveStatus: 'unvisited',
        revision: 1,
      }),
    ).toThrow();

    // 合法插入。
    insertFootprint(sqlite, {
      id: FOOTPRINT_ID,
      userId: USER_ID,
      regionId: REGION_ID,
      manualStatus: 'visited',
      effectiveStatus: 'visited',
      revision: 1,
    });

    // UNIQUE(userId, regionId)。
    expect(() =>
      insertFootprint(sqlite, {
        id: REGION_ID_2,
        userId: USER_ID,
        regionId: REGION_ID,
        manualStatus: 'passed',
        effectiveStatus: 'passed',
        revision: 1,
      }),
    ).toThrow();

    // manual_status CHECK。
    expect(() =>
      insertFootprint(sqlite, {
        id: REGION_ID_2,
        userId: USER_ID,
        regionId: REGION_ID_2,
        manualStatus: 'bogus',
        effectiveStatus: 'visited',
        revision: 1,
      }),
    ).toThrow();

    // effective_status CHECK。
    expect(() =>
      insertFootprint(sqlite, {
        id: REGION_ID_3,
        userId: USER_ID,
        regionId: REGION_ID_3,
        manualStatus: null,
        effectiveStatus: 'bogus',
        revision: 1,
      }),
    ).toThrow();

    // revision CHECK（>= 1）。
    expect(() =>
      insertFootprint(sqlite, {
        id: REGION_ID_4,
        userId: USER_ID,
        regionId: REGION_ID_4,
        manualStatus: null,
        effectiveStatus: 'unvisited',
        revision: 0,
      }),
    ).toThrow();

    // 被足迹引用的用户不可删除（RESTRICT）。
    expect(() => sqlite.prepare('DELETE FROM users WHERE id = ?').run(USER_ID)).toThrow();
  });

  it('已执行迁移 hash 不符时拒绝打开', () => {
    const path = createTempDatabasePath();
    const handle = open(path);
    handle.sqlite
      .prepare(`UPDATE schema_migration_journal SET sha256 = 'deadbeef' WHERE number = 1`)
      .run();
    handle.close();

    const error = captureError(() => openDatabase(path));
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe('MIGRATION_HASH_MISMATCH');
  });

  it('出现未知更高迁移版本时拒绝打开', () => {
    const path = createTempDatabasePath();
    const handle = open(path);
    handle.sqlite
      .prepare(
        `INSERT INTO schema_migration_journal (number, name, sha256, applied_at) VALUES (999, 'future', 'abc', 0)`,
      )
      .run();
    handle.close();

    const error = captureError(() => openDatabase(path));
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe('MIGRATION_UNKNOWN_VERSION');
  });
});
