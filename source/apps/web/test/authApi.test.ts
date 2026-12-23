import { afterEach, describe, expect, it, vi } from 'vitest';
import { logout, readSession } from '../src/lib/authApi';

/**
 * 构造一个“headers 已收到、body 永远挂起”的响应：
 * body 是与 fetch init.signal 关联的 ReadableStream，signal abort 时以 AbortError 结束读取。
 * 这样超时/外部取消必须真实 abort 到 body，而不是只让外层 Promise 提前 reject。
 */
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
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authApi 请求生命周期', () => {
  it('readSession：body 读取挂起时短超时拒绝 TIMEOUT', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) =>
      Promise.resolve(hangingResponse(init)),
    );

    await expect(readSession({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    });
  });

  it('readSession：外部 controller.abort 真实取消 body 读取，拒绝 ABORTED', async () => {
    let fetchCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      fetchCalled = true;
      return Promise.resolve(hangingResponse(init));
    });

    const controller = new AbortController();
    const promise = readSession({ timeoutMs: 1000, signal: controller.signal });
    expect(fetchCalled).toBe(true);
    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('logout：401 视为已经匿名，正常 resolve', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(logout('csrf-token')).resolves.toBeUndefined();
  });
});
