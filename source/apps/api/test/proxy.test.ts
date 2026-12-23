import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { parseConfig, type AppConfig } from '../src/config.js';
import { hasUnsafePath, type FetchLike } from '../src/proxy/amapProxy.js';
import { buildServer } from '../src/server.js';

const WEB_KEY = 'test-web-key';
const JSCODE = 'test-jscode';
const MAX_BYTES = 2 * 1024 * 1024;

interface FetchCall {
  url: string;
  init?: { headers?: Record<string, string>; signal?: AbortSignal };
}

function createFetchMock(response: Response, calls: FetchCall[]): FetchLike {
  return async (input, init) => {
    calls.push({ url: input, init });
    return response;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** 用真实 Response 但覆盖 headers，稳定模拟声明 content-length。 */
function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  Object.defineProperty(response, 'headers', { value: headers });
  return response;
}

interface CancelFlag {
  canceled: boolean;
}

/** 永不结束的响应体流，用于观察 cancel 是否被调用。 */
function openBody(flag: CancelFlag): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    cancel() {
      flag.canceled = true;
    },
  });
}

function devConfig(overrides: Record<string, string> = {}): AppConfig {
  return parseConfig({
    NODE_ENV: 'test',
    AMAP_WEB_JS_KEY: WEB_KEY,
    AMAP_SECURITY_JSCODE: JSCODE,
    ...overrides,
  });
}

function rawGet(port: number, rawPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: rawPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () =>
        resolvePromise({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

describe('hasUnsafePath', () => {
  it('拒绝 encoded slash、反斜线、重复斜杠与 dot 段', () => {
    expect(hasUnsafePath('/_AMapService/v3/config%2Fdistrict')).toBe(true);
    expect(hasUnsafePath('/_AMapService/v3\\config\\district')).toBe(true);
    expect(hasUnsafePath('/_AMapService//v3/config/district')).toBe(true);
    expect(hasUnsafePath('/_AMapService/v3/../v3/config/district')).toBe(true);
    expect(hasUnsafePath('/_AMapService/./v4/map/styles')).toBe(true);
    expect(hasUnsafePath('/_AMapService/v4/map/styles')).toBe(false);
  });
});

describe('高德固定路径代理', () => {
  it('白名单路径转发到固定上游、覆盖注入 jscode，且不转发请求头', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({ status: '1' }), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}&style=normal`,
      remoteAddress: '127.0.0.1',
      headers: { cookie: 'session=abc', authorization: 'Bearer secret' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(calls).toHaveLength(1);

    const call = calls[0]!;
    const url = new URL(call.url);
    expect(url.host).toBe('webapi.amap.com');
    expect(url.pathname).toBe('/v4/map/styles');
    expect(url.searchParams.get('jscode')).toBe(JSCODE);
    expect(url.searchParams.get('key')).toBe(WEB_KEY);
    expect(url.searchParams.get('style')).toBe('normal');

    const forwarded = call.init?.headers ?? {};
    expect(forwarded.cookie).toBeUndefined();
    expect(forwarded.authorization).toBeUndefined();

    await app.close();
  });

  it('district 路径使用 restapi 上游', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v3/config/district?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(200);
    const url = new URL(calls[0]!.url);
    expect(url.host).toBe('restapi.amap.com');
    expect(url.pathname).toBe('/v3/config/district');
    expect(url.searchParams.get('jscode')).toBe(JSCODE);

    await app.close();
  });

  it('district 路径允许两个同名小写且同值的 key，出站只保留一个', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v3/config/district?key=${WEB_KEY}&key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.host).toBe('restapi.amap.com');
    expect(url.pathname).toBe('/v3/config/district');
    expect(url.searchParams.getAll('key')).toEqual([WEB_KEY]);
    expect(url.searchParams.get('jscode')).toBe(JSCODE);

    await app.close();
  });

  it('非 district 路径两个相同 key 仍被拒绝', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}&key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('AMAP_PROXY_KEY_INVALID');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('district 双 key 的不同值/都错/超量/大小写变体都被拒绝', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const cases: Array<{ query: string; code: string }> = [
      { query: `key=${WEB_KEY}&key=wrong-key`, code: 'AMAP_PROXY_KEY_INVALID' },
      { query: 'key=wrong-a&key=wrong-b', code: 'AMAP_PROXY_KEY_INVALID' },
      { query: 'key=wrong-key&key=wrong-key', code: 'AMAP_PROXY_KEY_MISMATCH' },
      { query: `key=${WEB_KEY}&key=${WEB_KEY}&key=${WEB_KEY}`, code: 'AMAP_PROXY_KEY_INVALID' },
      { query: `key=${WEB_KEY}&KEY=${WEB_KEY}`, code: 'AMAP_PROXY_KEY_INVALID' },
      { query: `KEY=${WEB_KEY}&KEY=${WEB_KEY}`, code: 'AMAP_PROXY_KEY_INVALID' },
    ];

    for (const { query, code } of cases) {
      const response = await app.inject({
        method: 'GET',
        url: `/_AMapService/v3/config/district?${query}`,
        remoteAddress: '127.0.0.1',
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe(code);
    }
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝非白名单上游路径', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v3/geocode/regeo?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('AMAP_PROXY_NOT_FOUND');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝 encoded slash 路径', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/_AMapService/v3/config%2Fdistrict',
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('AMAP_PROXY_INVALID_PATH');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝客户端注入 jscode', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}&jscode=evil`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('AMAP_PROXY_FORBIDDEN_PARAM');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝 jscode 的大小写与编码变体', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    for (const query of [`key=${WEB_KEY}&JSCODE=evil`, `key=${WEB_KEY}&%6A%73code=evil`]) {
      const response = await app.inject({
        method: 'GET',
        url: `/_AMapService/v4/map/styles?${query}`,
        remoteAddress: '127.0.0.1',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('AMAP_PROXY_FORBIDDEN_PARAM');
    }
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝客户端提供的 host / url 参数', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    for (const query of [
      `key=${WEB_KEY}&host=evil.example`,
      `key=${WEB_KEY}&url=https%3A%2F%2Fevil.example`,
      `key=${WEB_KEY}&HOST=evil.example`,
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: `/_AMapService/v4/map/styles?${query}`,
        remoteAddress: '127.0.0.1',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('AMAP_PROXY_FORBIDDEN_PARAM');
    }
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝不匹配的应用 Key', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/_AMapService/v4/map/styles?key=wrong-key',
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('AMAP_PROXY_KEY_MISMATCH');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝缺失或重复的 key 参数', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    for (const query of ['style=normal', `key=${WEB_KEY}&key=wrong-key`]) {
      const response = await app.inject({
        method: 'GET',
        url: `/_AMapService/v4/map/styles?${query}`,
        remoteAddress: '127.0.0.1',
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('AMAP_PROXY_KEY_INVALID');
    }
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('拒绝跟随上游重定向并取消响应体', async () => {
    const calls: FetchCall[] = [];
    const flag: CancelFlag = { canceled: false };
    const redirect = new Response(openBody(flag), {
      status: 302,
      headers: { location: 'https://evil.example/steal' },
    });
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(redirect, calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('AMAP_PROXY_UPSTREAM_REDIRECT');
    expect(flag.canceled).toBe(true);

    await app.close();
  });

  it('只接受 GET 方法', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/_AMapService/v4/map/styles',
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(405);
    expect(response.json().error.code).toBe('AMAP_PROXY_METHOD_NOT_ALLOWED');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('缺少任一服务端配置时不可用', async () => {
    const calls: FetchCall[] = [];
    const onlyKey = buildServer({
      config: parseConfig({ NODE_ENV: 'test', AMAP_WEB_JS_KEY: WEB_KEY }),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });
    const onlyJscode = buildServer({
      config: parseConfig({ NODE_ENV: 'test', AMAP_SECURITY_JSCODE: JSCODE }),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    for (const app of [onlyKey, onlyJscode]) {
      const response = await app.inject({
        method: 'GET',
        url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
        remoteAddress: '127.0.0.1',
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('AMAP_PROXY_NOT_CONFIGURED');
      await app.close();
    }
    expect(calls).toHaveLength(0);
  });

  it('拒绝非 loopback 来源', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '203.0.113.9',
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('AMAP_PROXY_FORBIDDEN');
    expect(calls).toHaveLength(0);

    await app.close();
  });

  it('生产环境在认证接入前禁用代理', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: parseConfig({
        NODE_ENV: 'production',
        SESSION_COOKIE_SECURE: 'true',
        PUBLIC_ORIGIN: 'https://example.com',
        AMAP_WEB_JS_KEY: WEB_KEY,
        AMAP_SECURITY_JSCODE: JSCODE,
      }),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('AMAP_PROXY_DISABLED');
    expect(calls).toHaveLength(0);

    await app.close();
  });
});

describe('高德代理上游异常与资源释放', () => {
  it('上游断网/抛错时返回 502 且不崩溃', async () => {
    const app = buildServer({
      config: devConfig(),
      fetchImpl: async () => {
        throw new Error('network down');
      },
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('AMAP_PROXY_UPSTREAM_UNREACHABLE');

    await app.close();
  });

  it('声明 content-length 超限时取消响应体', async () => {
    const calls: FetchCall[] = [];
    const flag: CancelFlag = { canceled: false };
    const oversized = withHeaders(new Response(openBody(flag), { status: 200 }), {
      'content-length': String(MAX_BYTES + 1),
    });
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(oversized, calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('AMAP_PROXY_RESPONSE_TOO_LARGE');
    expect(flag.canceled).toBe(true);

    await app.close();
  });

  it('实际流式响应超过 2 MiB 时取消读取', async () => {
    const calls: FetchCall[] = [];
    const flag: CancelFlag = { canceled: false };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_BYTES + 1));
      },
      cancel() {
        flag.canceled = true;
      },
    });
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(new Response(stream, { status: 200 }), calls),
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('AMAP_PROXY_RESPONSE_TOO_LARGE');
    expect(flag.canceled).toBe(true);

    await app.close();
  });

  it('响应体停滞到超时会被中止', async () => {
    const fetchImpl: FetchLike = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => controller.error(new Error('aborted'));
          if (init.signal.aborted) {
            abort();
          } else {
            init.signal.addEventListener('abort', abort, { once: true });
          }
        },
      });
      return new Response(stream, { status: 200 });
    };
    const app = buildServer({
      config: devConfig(),
      fetchImpl,
      upstreamTimeoutMs: 25,
      logger: false,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${WEB_KEY}`,
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('AMAP_PROXY_UPSTREAM_TIMEOUT');

    await app.close();
  });
});

describe('原始 HTTP 请求路径', () => {
  it('dot 段路径返回 400 且不调用上游', async () => {
    const calls: FetchCall[] = [];
    const app = buildServer({
      config: devConfig(),
      fetchImpl: createFetchMock(jsonResponse({}), calls),
      logger: false,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(address).port);

    try {
      const result = await rawGet(port, `/_AMapService/v3/../v3/config/district?key=${WEB_KEY}`);
      expect(result.statusCode).toBe(400);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
