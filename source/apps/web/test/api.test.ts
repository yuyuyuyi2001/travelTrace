import { afterEach, describe, expect, it } from 'vitest';
import { fetchRuntimeConfig, RuntimeConfigError } from '../src/lib/api';

const VALID_PAYLOAD = {
  data: {
    amap: {
      configured: true,
      status: 'configured',
      webJsKey: 'test-web-key',
      serviceHost: '/_AMapService',
      securityJscodeConfigured: true,
    },
  },
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(impl: typeof fetch): void {
  globalThis.fetch = impl;
}

describe('fetchRuntimeConfig', () => {
  it('解析合法响应并请求 no-store', async () => {
    let captured: RequestInit | undefined;
    stubFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured = init;
      return new Response(JSON.stringify(VALID_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch);

    const config = await fetchRuntimeConfig();
    expect(config.serviceHost).toBe('/_AMapService');
    expect(config.configured).toBe(true);
    expect(captured?.cache).toBe('no-store');
  });

  it('非法 JSON 返回中文稳定错误', async () => {
    stubFetch((async () => new Response('not-json{', { status: 200 })) as typeof fetch);

    await expect(fetchRuntimeConfig()).rejects.toBeInstanceOf(RuntimeConfigError);
    await expect(fetchRuntimeConfig()).rejects.toMatchObject({ code: 'INVALID_JSON' });
  });

  it('字段不合法时返回稳定错误而非渲染坏对象', async () => {
    stubFetch(
      (async () =>
        new Response(JSON.stringify({ data: {} }), { status: 200 })) as typeof fetch,
    );

    await expect(fetchRuntimeConfig()).rejects.toMatchObject({ code: 'INVALID_SHAPE' });
  });

  it('非 2xx 状态返回稳定错误', async () => {
    stubFetch((async () => new Response('nope', { status: 500 })) as typeof fetch);

    await expect(fetchRuntimeConfig()).rejects.toMatchObject({ code: 'STATUS' });
  });

  it('有界超时后中止请求', async () => {
    stubFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as typeof fetch);

    await expect(fetchRuntimeConfig({ timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('外部取消信号可中止请求', async () => {
    stubFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as typeof fetch);

    const controller = new AbortController();
    const pending = fetchRuntimeConfig({ signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
