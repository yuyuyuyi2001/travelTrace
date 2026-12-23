import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { StatsDto, TimelineMeta, VisitDto } from '@mytravel/shared';
import { openDatabase } from '../src/db/database.js';
import { buildServer } from '../src/server.js';
import {
  cleanupTestContexts,
  createTestContext,
  createVisit,
  ensureRegion,
  login,
  readHeaders,
  trackApp,
  trackHandle,
  visitInput,
  writeHeaders,
  TEST_ORIGIN,
  type QaSession,
  type TestContext,
} from './helpers/travelFixture.js';

afterEach(async () => {
  await cleanupTestContexts();
});

function json<T>(response: { json(): unknown }): T {
  return response.json() as T;
}

async function getVisits(app: FastifyInstance, session: QaSession): Promise<VisitDto[]> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/visits?lifecycle=all',
    headers: readHeaders(session),
  });
  expect(response.statusCode).toBe(200);
  return json<{ data: VisitDto[] }>(response).data;
}

async function cityDetail(app: FastifyInstance, session: QaSession, regionId: string) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/cities/${regionId}`,
    headers: readHeaders(session),
  });
  expect(response.statusCode).toBe(200);
  return json<{
    data: {
      footprint: { effectiveStatus: string; revision: number; sources: { publishedVisitCount: number } };
      summary: { publishedVisitCount: number; actualVisitCount: number };
    };
  }>(response).data;
}

describe('旅行 API（真实 SQLite + Fastify inject）', () => {
  it('登录后真实写读，关闭重开同一 SQLite 后仍保留', async () => {
    const context: TestContext = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const created = await createVisit(context.app, context.session, regionId, {
      title: '西湖三日',
    });

    const list = await getVisits(context.app, context.session);
    expect(list.map((visit) => visit.id)).toContain(created.id);
    expect(list[0]?.title).toBe('西湖三日');
    expect(list[0]?.lifecycle).toBe('published');

    // 关闭 app 与句柄后重开同一文件，会话 Cookie 依旧有效。
    await context.app.close();
    context.handle.close();

    const reopened = openDatabase(context.databasePath);
    trackHandle(reopened);
    const app2 = buildServer({ config: context.config, database: reopened, logger: false });
    trackApp(app2);
    await app2.ready();

    const list2 = await getVisits(app2, context.session);
    expect(list2).toHaveLength(1);
    expect(list2[0]).toMatchObject({ id: created.id, title: '西湖三日', regionId });
  });

  it('匿名 401；跨 Origin 与缺少 CSRF 均 403', async () => {
    const context = await createTestContext();

    const anonymous = await context.app.inject({ method: 'GET', url: '/api/v1/visits' });
    expect(anonymous.statusCode).toBe(401);
    expect(json<{ error: { code: string } }>(anonymous).error.code).toBe('UNAUTHENTICATED');

    const badOrigin = await context.app.inject({
      method: 'POST',
      url: '/api/v1/cities',
      headers: {
        origin: 'http://evil.example',
        cookie: context.session.cookie,
        'x-csrf-token': context.session.csrfToken,
      },
      payload: { city: { adcode: '330100', name: '杭州' } },
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(json<{ error: { code: string } }>(badOrigin).error.code).toBe('FORBIDDEN_ORIGIN');

    const noCsrf = await context.app.inject({
      method: 'POST',
      url: '/api/v1/cities',
      headers: { origin: TEST_ORIGIN, cookie: context.session.cookie },
      payload: { city: { adcode: '330100', name: '杭州' } },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(json<{ error: { code: string } }>(noCsrf).error.code).toBe('INVALID_CSRF');
  });

  it('严格拒绝未知字段 400，revision 冲突 409', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');

    const extra = await context.app.inject({
      method: 'POST',
      url: '/api/v1/visits',
      headers: writeHeaders(context.session),
      payload: { ...visitInput(regionId), unexpected: true },
    });
    expect(extra.statusCode).toBe(400);
    expect(json<{ error: { code: string } }>(extra).error.code).toBe('INVALID_INPUT');

    const created = await createVisit(context.app, context.session, regionId);
    const conflict = await context.app.inject({
      method: 'PATCH',
      url: `/api/v1/visits/${created.id}`,
      headers: writeHeaders(context.session),
      payload: {
        ...visitInput(regionId, { title: '改名' }),
        expectedRevision: created.revision + 5,
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(json<{ error: { code: string } }>(conflict).error.code).toBe('REVISION_CONFLICT');
  });

  it('同城两次 published / draft / 清手动 / 删除恢复，足迹有效状态正确', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const first = await createVisit(context.app, context.session, regionId);
    await createVisit(context.app, context.session, regionId);

    let detail = await cityDetail(context.app, context.session, regionId);
    expect(detail.footprint.sources.publishedVisitCount).toBe(2);
    expect(detail.footprint.effectiveStatus).toBe('visited');
    expect(detail.summary.actualVisitCount).toBe(2);

    // draft 不参与足迹与 published 计数。
    await createVisit(context.app, context.session, regionId, { lifecycle: 'draft' });
    detail = await cityDetail(context.app, context.session, regionId);
    expect(detail.footprint.sources.publishedVisitCount).toBe(2);
    expect(await getVisits(context.app, context.session)).toHaveLength(3);

    // 删除一条 published（保留照片）后计数下降；恢复后回升。
    const deleted = await context.app.inject({
      method: 'DELETE',
      url: `/api/v1/visits/${first.id}`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: first.revision, photos: 'keep' },
    });
    expect(deleted.statusCode).toBe(200);
    const deletedRevision = json<{ data: VisitDto }>(deleted).data.revision;
    detail = await cityDetail(context.app, context.session, regionId);
    expect(detail.footprint.sources.publishedVisitCount).toBe(1);

    const restored = await context.app.inject({
      method: 'POST',
      url: `/api/v1/visits/${first.id}/restore`,
      headers: writeHeaders(context.session),
      payload: { expectedRevision: deletedRevision },
    });
    expect(restored.statusCode).toBe(200);
    detail = await cityDetail(context.app, context.session, regionId);
    expect(detail.footprint.sources.publishedVisitCount).toBe(2);

    // 另一城市：手动 visited 后清除，有效状态回落为未到访且记录保留。
    const manualRegion = await ensureRegion(context.app, context.session, '330200', '宁波');
    // ensureRegion 已为城市创建足迹，手动保存必须基于详情中的当前 revision，不能从 0 开始。
    const manualBefore = await cityDetail(context.app, context.session, manualRegion);
    const saved = await context.app.inject({
      method: 'POST',
      url: '/api/v1/footprints',
      headers: writeHeaders(context.session),
      payload: {
        city: { adcode: '330200', name: '宁波' },
        manualStatus: 'visited',
        expectedRevision: manualBefore.footprint.revision,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(json<{ data: { effectiveStatus: string } }>(saved).data.effectiveStatus).toBe('visited');

    const manualAfter = await cityDetail(context.app, context.session, manualRegion);
    const cleared = await context.app.inject({
      method: 'POST',
      url: '/api/v1/footprints',
      headers: writeHeaders(context.session),
      payload: {
        city: { adcode: '330200', name: '宁波' },
        manualStatus: null,
        expectedRevision: manualAfter.footprint.revision,
      },
    });
    expect(cleared.statusCode).toBe(200);
    const clearedData = json<{ data: { manualStatus: string | null; effectiveStatus: string } }>(
      cleared,
    ).data;
    expect(clearedData.manualStatus).toBeNull();
    expect(clearedData.effectiveStatus).toBe('unvisited');
    expect((await cityDetail(context.app, context.session, manualRegion)).footprint.sources.publishedVisitCount).toBe(0);
  });

  it('published 旅行 autosave 独立草稿，不改发布正文；草稿版本冲突 409', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');
    const created = await createVisit(context.app, context.session, regionId, {
      title: '发布标题',
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '发布正文' }] }] },
    });

    const draftPayload = {
      title: '草稿标题',
      startDate: { precision: 'unknown' },
      endDate: { precision: 'unknown' },
      visitStatus: 'visited',
      travelType: 'leisure',
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '草稿正文' }] }] },
    };

    const draftSave = await context.app.inject({
      method: 'PUT',
      url: `/api/v1/visits/${created.id}/draft`,
      headers: writeHeaders(context.session),
      payload: { baseRevision: created.revision, expectedDraftRevision: 0, payload: draftPayload },
    });
    expect(draftSave.statusCode).toBe(200);
    expect(json<{ data: { revision: number } }>(draftSave).data.revision).toBe(1);

    // 发布正文与版本不变。
    const visit = await context.app.inject({
      method: 'GET',
      url: `/api/v1/visits/${created.id}`,
      headers: readHeaders(context.session),
    });
    const visitData = json<{ data: VisitDto }>(visit).data;
    expect(visitData.title).toBe('发布标题');
    expect(visitData.revision).toBe(created.revision);

    const draftRead = await context.app.inject({
      method: 'GET',
      url: `/api/v1/visits/${created.id}/draft`,
      headers: readHeaders(context.session),
    });
    expect(json<{ data: { payload: { title: string } } }>(draftRead).data.payload.title).toBe('草稿标题');

    // 陈旧 expectedDraftRevision（多设备并发）必须 409，不覆盖。
    const stale = await context.app.inject({
      method: 'PUT',
      url: `/api/v1/visits/${created.id}/draft`,
      headers: writeHeaders(context.session),
      payload: { baseRevision: created.revision, expectedDraftRevision: 0, payload: draftPayload },
    });
    expect(stale.statusCode).toBe(409);
    expect(json<{ error: { code: string } }>(stale).error.code).toBe('REVISION_CONFLICT');

    // 正确的下一版本可保存。
    const next = await context.app.inject({
      method: 'PUT',
      url: `/api/v1/visits/${created.id}/draft`,
      headers: writeHeaders(context.session),
      payload: { baseRevision: created.revision, expectedDraftRevision: 1, payload: draftPayload },
    });
    expect(next.statusCode).toBe(200);
    expect(json<{ data: { revision: number } }>(next).data.revision).toBe(2);
  });

  it('日期精度：有效闰年 / 无效日期 / 年 / 月 / unknown 及结束日期约束', async () => {
    const context = await createTestContext();
    const regionId = await ensureRegion(context.app, context.session, '330100', '杭州');

    const leap = await createVisit(context.app, context.session, regionId, {
      startDate: { precision: 'day', year: 2024, month: 2, day: 29 },
      endDate: { precision: 'day', year: 2024, month: 3, day: 1 },
    });
    expect(leap.id).toBeTruthy();

    const invalid = await context.app.inject({
      method: 'POST',
      url: '/api/v1/visits',
      headers: writeHeaders(context.session),
      payload: visitInput(regionId, {
        startDate: { precision: 'day', year: 2023, month: 2, day: 29 },
        endDate: { precision: 'day', year: 2023, month: 3, day: 1 },
      }),
    });
    expect(invalid.statusCode).toBe(400);

    const yearOnly = await createVisit(context.app, context.session, regionId, {
      startDate: { precision: 'year', year: 2021 },
      endDate: { precision: 'year', year: 2021 },
    });
    const monthOnly = await createVisit(context.app, context.session, regionId, {
      startDate: { precision: 'month', year: 2022, month: 7 },
      endDate: { precision: 'month', year: 2022, month: 7 },
    });
    const unknown = await createVisit(context.app, context.session, regionId, {
      startDate: { precision: 'unknown' },
      endDate: { precision: 'unknown' },
    });

    const list = await getVisits(context.app, context.session);
    const byId = new Map(list.map((visit) => [visit.id, visit]));
    expect(byId.get(yearOnly.id)?.startDate).toEqual({ precision: 'year', year: 2021 });
    expect(byId.get(monthOnly.id)?.startDate).toEqual({ precision: 'month', year: 2022, month: 7 });
    expect(byId.get(unknown.id)?.startDate).toEqual({ precision: 'unknown' });

    // 开始日期 unknown 时结束日期不能已知。
    const badEnd = await context.app.inject({
      method: 'POST',
      url: '/api/v1/visits',
      headers: writeHeaders(context.session),
      payload: visitInput(regionId, {
        startDate: { precision: 'unknown' },
        endDate: { precision: 'day', year: 2024, month: 1, day: 1 },
      }),
    });
    expect(badEnd.statusCode).toBe(400);
  });

  it('统计：跨年开始年、路过单列、城市去重、首次未知年待定', async () => {
    const context = await createTestContext();
    const hangzhou = await ensureRegion(context.app, context.session, '330100', '杭州');
    const ningbo = await ensureRegion(context.app, context.session, '330200', '宁波');
    const wenzhou = await ensureRegion(context.app, context.session, '330300', '温州');

    // 跨年旅行：按开始日期归 2023 年。
    await createVisit(context.app, context.session, hangzhou, {
      startDate: { precision: 'day', year: 2023, month: 12, day: 30 },
      endDate: { precision: 'day', year: 2024, month: 1, day: 2 },
    });
    // 同城第二段 published：城市去重。
    await createVisit(context.app, context.session, hangzhou, {
      startDate: { precision: 'day', year: 2024, month: 6, day: 1 },
      endDate: { precision: 'day', year: 2024, month: 6, day: 2 },
    });
    // 仅路过的城市：不构成实际到访，单独计路过。
    await createVisit(context.app, context.session, wenzhou, {
      visitStatus: 'passed',
      startDate: { precision: 'year', year: 2024 },
      endDate: { precision: 'year', year: 2024 },
    });
    // 未知开始日期但已到访：首次年份待定。
    await createVisit(context.app, context.session, ningbo, {
      startDate: { precision: 'unknown' },
      endDate: { precision: 'unknown' },
    });

    const statsResponse = await context.app.inject({
      method: 'GET',
      url: '/api/v1/stats',
      headers: readHeaders(context.session),
    });
    expect(statsResponse.statusCode).toBe(200);
    const stats = json<{ data: StatsDto }>(statsResponse).data;

    expect(stats.visitedCities).toBe(2);
    expect(stats.passedCities).toBe(1);
    expect(stats.unknownFirstYearCities).toBeGreaterThanOrEqual(1);
    expect(stats.unknownStartYearVisits).toBe(1);
    const year2023 = stats.annual.find((item) => item.year === 2023);
    expect(year2023?.visits).toBe(1);

    const only2024 = await context.app.inject({
      method: 'GET',
      url: '/api/v1/stats?year=2024',
      headers: readHeaders(context.session),
    });
    expect(json<{ data: StatsDto }>(only2024).data.publishedVisits).toBe(2);
  });

  it('时间轴：year / month / region / unknown 筛选与稳定游标无重复', async () => {
    const context = await createTestContext();
    const hangzhou = await ensureRegion(context.app, context.session, '330100', '杭州');
    const ningbo = await ensureRegion(context.app, context.session, '330200', '宁波');

    await createVisit(context.app, context.session, hangzhou, {
      title: 'A',
      startDate: { precision: 'day', year: 2024, month: 5, day: 3 },
      endDate: { precision: 'day', year: 2024, month: 5, day: 3 },
    });
    await createVisit(context.app, context.session, hangzhou, {
      title: 'B',
      startDate: { precision: 'day', year: 2024, month: 5, day: 1 },
      endDate: { precision: 'day', year: 2024, month: 5, day: 1 },
    });
    await createVisit(context.app, context.session, ningbo, {
      title: 'C',
      startDate: { precision: 'day', year: 2023, month: 8, day: 10 },
      endDate: { precision: 'day', year: 2023, month: 8, day: 10 },
    });
    await createVisit(context.app, context.session, hangzhou, {
      title: 'D',
      startDate: { precision: 'unknown' },
      endDate: { precision: 'unknown' },
    });

    async function timeline(query: string) {
      const response = await context.app.inject({
        method: 'GET',
        url: `/api/v1/timeline${query}`,
        headers: readHeaders(context.session),
      });
      expect(response.statusCode).toBe(200);
      return json<{ data: VisitDto[]; meta: TimelineMeta }>(response);
    }

    const y2024 = await timeline('?year=2024');
    expect(y2024.data.map((visit) => visit.title).sort()).toEqual(['A', 'B']);

    const may = await timeline('?month=5');
    expect(may.data.map((visit) => visit.title).sort()).toEqual(['A', 'B']);

    const regionScoped = await timeline(`?regionId=${ningbo}`);
    expect(regionScoped.data.map((visit) => visit.title)).toEqual(['C']);

    const unknownOnly = await timeline('?unknown=true');
    expect(unknownOnly.data.map((visit) => visit.title)).toEqual(['D']);
    expect(unknownOnly.meta.unknownCount).toBe(1);

    // 分页：limit=2 取两页，无重复且总数一致。
    const firstPage = await timeline('?limit=2');
    expect(firstPage.data).toHaveLength(2);
    expect(firstPage.meta.nextCursor).toBeTruthy();
    const secondPage = await timeline(`?limit=2&cursor=${encodeURIComponent(firstPage.meta.nextCursor as string)}`);
    const ids = [...firstPage.data, ...secondPage.data].map((visit) => visit.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(4);
  });

  it('设置按 revision 保存并拒绝陈旧版本', async () => {
    const context = await createTestContext();

    const initial = await context.app.inject({
      method: 'GET',
      url: '/api/v1/settings',
      headers: readHeaders(context.session),
    });
    expect(json<{ data: { revision: number } }>(initial).data.revision).toBe(0);

    const saved = await context.app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      headers: writeHeaders(context.session),
      payload: { expectedRevision: 0, theme: 'dark', mapMode: 'standard', defaultVisitStatus: 'visited' },
    });
    expect(saved.statusCode).toBe(200);
    expect(json<{ data: { revision: number; theme: string } }>(saved).data).toMatchObject({
      revision: 1,
      theme: 'dark',
    });

    const stale = await context.app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      headers: writeHeaders(context.session),
      payload: { expectedRevision: 0, theme: 'light', mapMode: 'district', defaultVisitStatus: 'visited' },
    });
    expect(stale.statusCode).toBe(409);

    const second = await context.app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      headers: writeHeaders(context.session),
      payload: { expectedRevision: 1, theme: 'dark', mapMode: 'standard', defaultVisitStatus: 'short-stay' },
    });
    expect(json<{ data: { revision: number } }>(second).data.revision).toBe(2);
  });

  it('修改密码撤销全部会话（含当前会话），新密码可登录', async () => {
    const context = await createTestContext();
    const second = await login(context.app);
    expect(second.cookie).not.toBe(context.session.cookie);

    const changed = await context.app.inject({
      method: 'POST',
      url: '/api/v1/account/password',
      headers: writeHeaders(context.session),
      payload: { currentPassword: 'qa-synthetic-password', newPassword: 'qa-rotated-password' },
    });
    expect(changed.statusCode).toBe(204);

    for (const session of [context.session, second]) {
      const probe = await context.app.inject({
        method: 'GET',
        url: '/api/v1/auth/session',
        headers: { cookie: session.cookie },
      });
      expect(probe.statusCode).toBe(401);
    }

    const relogin = await login(context.app, 'qa-traveler', 'qa-rotated-password');
    expect(relogin.userId).toBe(context.session.userId);

    // 旧密码失效。
    const oldPassword = await context.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: TEST_ORIGIN, 'content-type': 'application/json' },
      payload: { username: 'qa-traveler', password: 'qa-synthetic-password' },
    });
    expect(oldPassword.statusCode).toBe(401);
  });
});
