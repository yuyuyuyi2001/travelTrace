import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateVisitInput, VisitDto } from '@mytravel/shared';
import {
  ContentApiError,
  SESSION_EXPIRED_EVENT,
  createVisit,
  readSettings,
  readTimeline,
  readVisitDraft,
  saveSettings,
} from '../src/lib/contentApi';

/**
 * contentApi：同源写请求头、错误码映射、401 会话过期事件与完整 body 超时。
 * 使用真实 fetch mock，不引入额外依赖；不做颜色/清单外观检查。
 */

const REGION_ID = '11111111-1111-4111-8111-111111111111';

const visitDto: VisitDto = {
  id: '22222222-2222-4222-8222-222222222222',
  regionId: REGION_ID,
  regionName: '杭州',
  title: '杭州之行',
  startDate: { precision: 'unknown' },
  endDate: { precision: 'unknown' },
  visitStatus: 'visited',
  travelType: 'leisure',
  body: { type: 'doc', content: [] },
  lifecycle: 'published',
  coverPhotoId: null,
  photoCount: 0,
  deletedAt: null,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** headers 已收到、body 永久挂起的响应；abort 时以 AbortError 结束读取。 */
function hangingResponse(init: RequestInit | undefined): Response {
  const signal = init?.signal ?? undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = () => controller.error(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) {
        fail();
      } else {
        signal?.addEventListener('abort', fail, { once: true });
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { window?: unknown }).window;
});

describe('contentApi 请求契约', () => {
  it('写请求携带 Origin 内 CSRF、JSON 头与 same-origin 凭据', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ data: visitDto }));

    const input: CreateVisitInput = {
      regionId: REGION_ID,
      title: '杭州之行',
      startDate: { precision: 'unknown' },
      endDate: { precision: 'unknown' },
      visitStatus: 'visited',
      travelType: 'leisure',
      body: { type: 'doc', content: [] },
      lifecycle: 'published',
    };
    const result = await createVisit(input, { csrfToken: 'csrf-token-123' });
    expect(result.id).toBe(visitDto.id);

    const call = spy.mock.calls[0];
    expect(call).toBeDefined();
    const [url, init] = call as [string, RequestInit];
    expect(String(url)).toBe('/api/v1/visits');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-token-123');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual(input);
  });

  it('401 映射 UNAUTHENTICATED 并派发会话过期事件', async () => {
    const dispatch = vi.fn();
    (globalThis as { window?: unknown }).window = { dispatchEvent: dispatch };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 'UNAUTHENTICATED', message: 'x', requestId: 'r' } }, 401),
    );

    await expect(readSettings()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0]).toBeInstanceOf(Event);
    expect((dispatch.mock.calls[0]?.[0] as Event).type).toBe(SESSION_EXPIRED_EVENT);
  });

  it('409 映射 REVISION_CONFLICT', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 'REVISION_CONFLICT', message: 'x', requestId: 'r' } }, 409),
    );

    await expect(
      saveSettings({
        expectedRevision: 0,
        theme: 'dark',
        mapMode: 'standard',
        defaultVisitStatus: 'visited',
      }),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT', retryable: false });
  });

  it('响应体读取挂起时短超时拒绝 TIMEOUT（覆盖完整 body）', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) =>
      Promise.resolve(hangingResponse(init)),
    );

    await expect(readSettings({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    });
  });

  it('响应结构不符合 DTO 时拒绝 INVALID_SHAPE', async () => {
    // 每次 fetch 生成新的 Response，避免第二次读取复用已消费的 body 变成 INVALID_JSON。
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(jsonResponse({ data: { theme: 'nope' } })),
    );
    await expect(readSettings()).rejects.toBeInstanceOf(ContentApiError);
    await expect(readSettings()).rejects.toMatchObject({ code: 'INVALID_SHAPE' });
  });

  it('时间轴返回 data + meta，无草稿返回 null', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({ data: [visitDto], meta: { nextCursor: null, years: [2024], unknownCount: 0 } }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: null }));

    const timeline = await readTimeline({ year: 2024 });
    expect(timeline.data).toHaveLength(1);
    expect(timeline.meta.years).toEqual([2024]);

    const draft = await readVisitDraft(visitDto.id);
    expect(draft).toBeNull();
  });
});
