import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeAdministrator, SESSION_COOKIE_NAME } from '../src/auth/authService.js';
import { parseConfig, type AppConfig } from '../src/config.js';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { buildServer } from '../src/server.js';

const WEB_KEY = 'test-web-key';
const JSCODE = 'test-jscode';
const PREVIEW_ORIGIN = 'http://localhost:5173';
const USERNAME = 'traveler';
const PASSWORD = 'correct-horse-battery';

const tempDirs: string[] = [];
const handles: DatabaseHandle[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    try {
      await apps.pop()?.close();
    } catch {
      // 已关闭的应用重复关闭会抛错，测试清理时忽略。
    }
  }
  while (handles.length > 0) {
    try {
      handles.pop()?.close();
    } catch {
      // 同上。
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 构造一个含 index.html 与 assets 的临时前端构建目录。 */
function tempWebRoot(): string {
  const dir = tempDir('mytravel-web-');
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>山海足迹</title>');
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("mytravel");');
  // 故意放置一个 dotfile，确认静态服务不会把它暴露出去。
  writeFileSync(join(dir, '.env'), 'SECRET=should-not-be-served');
  return dir;
}

/** 生产 HTTP 8080 临时预览的四项配合配置。 */
function previewConfig(): AppConfig {
  return parseConfig({
    NODE_ENV: 'production',
    HTTP_PREVIEW_ALLOW: 'true',
    SESSION_COOKIE_SECURE: 'false',
    PUBLIC_ORIGIN: PREVIEW_ORIGIN,
    AMAP_WEB_JS_KEY: WEB_KEY,
    AMAP_SECURITY_JSCODE: JSCODE,
  });
}

describe('deployment：HTTP 预览配置约束', () => {
  it('生产默认仍拒绝 HTTP origin 与不安全 Cookie（HTTPS + Secure 约束保留）', () => {
    expect(() => parseConfig({ NODE_ENV: 'production', PUBLIC_ORIGIN: PREVIEW_ORIGIN })).toThrow();
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        SESSION_COOKIE_SECURE: 'true',
        PUBLIC_ORIGIN: PREVIEW_ORIGIN,
      }),
    ).toThrow();
  });

  it('显式 HTTP 预览四项配合时允许，错组合被拒绝', () => {
    expect(() => previewConfig()).not.toThrow();
    // HTTPS origin + preview 拒绝。
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        HTTP_PREVIEW_ALLOW: 'true',
        SESSION_COOKIE_SECURE: 'false',
        PUBLIC_ORIGIN: 'https://example.com',
      }),
    ).toThrow();
    // HTTP preview + Secure 拒绝。
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        HTTP_PREVIEW_ALLOW: 'true',
        SESSION_COOKIE_SECURE: 'true',
        PUBLIC_ORIGIN: PREVIEW_ORIGIN,
      }),
    ).toThrow();
  });
});

describe('deployment：生产地图代理会话鉴权', () => {
  it('真实临时数据库下匿名 401、携带会话 Cookie 返回 200（伪造上游 fetch）', async () => {
    const dbPath = join(tempDir('mytravel-deploy-'), 'deploy.sqlite');
    const handle = openDatabase(dbPath);
    handles.push(handle);
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });

    const calls: string[] = [];
    const app = buildServer({
      config: previewConfig(),
      database: handle,
      logger: false,
      fetchImpl: async (input) => {
        calls.push(input);
        return new Response(JSON.stringify({ status: '1' }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      },
    });
    apps.push(app);

    const proxyUrl = `/_AMapService/v4/map/styles?key=${WEB_KEY}`;

    const anonymous = await app.inject({
      method: 'GET',
      url: proxyUrl,
      remoteAddress: '127.0.0.1',
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('AMAP_PROXY_UNAUTHENTICATED');
    expect(calls).toHaveLength(0);

    const loginResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: PREVIEW_ORIGIN, 'content-type': 'application/json' },
      payload: { username: USERNAME, password: PASSWORD },
    });
    expect(loginResponse.statusCode).toBe(200);
    const setCookie = loginResponse.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(typeof rawCookie).toBe('string');
    const cookiePair = (rawCookie as string).split(';')[0]!;
    expect(cookiePair.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);

    const authenticated = await app.inject({
      method: 'GET',
      url: proxyUrl,
      remoteAddress: '127.0.0.1',
      headers: { cookie: cookiePair },
    });
    expect(authenticated.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    const upstream = new URL(calls[0]!);
    expect(upstream.host).toBe('webapi.amap.com');
    expect(upstream.searchParams.get('jscode')).toBe(JSCODE);
  });
});

describe('deployment：前端静态托管', () => {
  it('webRoot 临时目录：根路径返回 index、assets 可访问', async () => {
    const app = buildServer({
      config: parseConfig({ NODE_ENV: 'test' }),
      logger: false,
      webRoot: tempWebRoot(),
    });
    apps.push(app);

    const root = await app.inject({ method: 'GET', url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain('山海足迹');

    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain('mytravel');
  });

  it('webRoot 临时目录：明确前端深链返回 index 入口且不缓存旧 index', async () => {
    const app = buildServer({
      config: parseConfig({ NODE_ENV: 'test' }),
      logger: false,
      webRoot: tempWebRoot(),
    });
    apps.push(app);

    const deepLinks = [
      '/',
      '/cities',
      '/cities/42',
      '/visits/new',
      '/visits/2b1f0c7a-9d4e-4f3b-8a61-0c2d5e7f9012',
      '/visits/2b1f0c7a-9d4e-4f3b-8a61-0c2d5e7f9012/edit',
      '/timeline',
      '/stats',
      '/settings',
    ];

    for (const url of deepLinks) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
      expect(response.statusCode, url).toBe(200);
      expect(response.body, url).toContain('山海足迹');
      expect(response.headers['cache-control'], url).toBe('no-cache');
    }

    // HEAD 与 GET 行为一致（Fastify 默认 exposeHeadRoutes）。
    const head = await app.inject({ method: 'HEAD', url: '/stats' });
    expect(head.statusCode).toBe(200);

    // 非 HTML 请求（如 JSON 客户端）不返回 index，避免被当作任意 SPA fallback。
    const jsonEntry = await app.inject({
      method: 'GET',
      url: '/cities',
      headers: { accept: 'application/json' },
    });
    expect(jsonEntry.statusCode).toBe(404);
    expect(jsonEntry.body).not.toContain('山海足迹');
  });

  it('webRoot 临时目录：未知 API/未知资源/dotfile/地图前缀/未知路径均不暴露', async () => {
    const app = buildServer({
      config: parseConfig({ NODE_ENV: 'test' }),
      logger: false,
      webRoot: tempWebRoot(),
    });
    apps.push(app);

    const unknownApi = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    expect(unknownApi.statusCode).toBe(404);

    const unknownAsset = await app.inject({ method: 'GET', url: '/does-not-exist.js' });
    expect(unknownAsset.statusCode).toBe(404);

    const dotfile = await app.inject({ method: 'GET', url: '/.env' });
    expect(dotfile.statusCode).toBe(404);
    expect(dotfile.body).not.toContain('should-not-be-served');

    // 地图代理前缀不属于前端入口：绝不回 index（测试环境未配置代理，返回非 200）。
    const amapPrefix = await app.inject({
      method: 'GET',
      url: '/_AMapService/unknown',
      headers: { accept: 'text/html' },
    });
    expect(amapPrefix.statusCode).not.toBe(200);
    expect(amapPrefix.body).not.toContain('山海足迹');

    // 其他未登记路径即便声明 HTML 也不回 index（不扩大 webRoot、不做任意 fallback）。
    const unknownPage = await app.inject({
      method: 'GET',
      url: '/totally-unknown-page',
      headers: { accept: 'text/html' },
    });
    expect(unknownPage.statusCode).toBe(404);
    expect(unknownPage.body).not.toContain('山海足迹');
  });
});
