import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify as argon2Verify } from 'argon2';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  initializeAdministrator,
  SESSION_COOKIE_NAME,
} from '../src/auth/authService.js';
import { parseConfig, type AppConfig } from '../src/config.js';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { buildServer } from '../src/server.js';

const ORIGIN = 'http://localhost:5173';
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

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mytravel-auth-'));
  tempDirs.push(dir);
  return join(dir, 'auth.sqlite');
}

function testConfig(): AppConfig {
  return parseConfig({ NODE_ENV: 'test', PUBLIC_ORIGIN: ORIGIN });
}

function open(path: string): DatabaseHandle {
  const handle = openDatabase(path);
  handles.push(handle);
  return handle;
}

function makeApp(handle: DatabaseHandle, now?: () => number): FastifyInstance {
  const app = buildServer({
    config: testConfig(),
    database: handle,
    logger: false,
    ...(now ? { authNow: now } : {}),
  });
  apps.push(app);
  return app;
}

function login(
  app: FastifyInstance,
  username: string,
  password: string,
  origin = ORIGIN,
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin, 'content-type': 'application/json' },
    payload: { username, password },
  });
}

function cookieHeader(response: { cookies: Array<{ name: string; value: string }> }): string {
  const cookie = response.cookies.find((item) => item.name === SESSION_COOKIE_NAME);
  if (!cookie) {
    throw new Error('缺少会话 Cookie');
  }
  return `${SESSION_COOKIE_NAME}=${cookie.value}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('认证与会话（真实 SQLite + Fastify inject）', () => {
  it('初始化管理员：Argon2id 哈希、完整时间字段，并拒绝第二个管理员', async () => {
    const handle = open(tempPath());

    const summary = await initializeAdministrator(handle, {
      username: '  Traveler  ',
      password: PASSWORD,
    });
    expect(summary.username).toBe(USERNAME);

    const row = handle.sqlite
      .prepare(
        'SELECT password_hash, singleton_slot, created_at, updated_at, password_changed_at FROM users',
      )
      .get() as {
      password_hash: string;
      singleton_slot: number;
      created_at: number;
      updated_at: number;
      password_changed_at: number;
    };
    expect(row.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(row.singleton_slot).toBe(1);
    expect(row.created_at).toBeGreaterThan(0);
    expect(row.updated_at).toBeGreaterThan(0);
    expect(row.password_changed_at).toBeGreaterThan(0);
    expect(await argon2Verify(row.password_hash, PASSWORD)).toBe(true);

    await expect(
      initializeAdministrator(handle, { username: 'someone-else', password: PASSWORD }),
    ).rejects.toMatchObject({ code: 'ADMIN_ALREADY_INITIALIZED' });
  });

  it('登录成功：返回会话 DTO、设置安全 Cookie，DB 只存哈希', async () => {
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    const response = await login(app, USERNAME, PASSWORD);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    const body = response.json() as {
      data: { user: { id: string; username: string }; csrfToken: string; expiresAt: string };
    };
    expect(body.data.user.username).toBe(USERNAME);
    expect(body.data.user.id.length).toBeGreaterThan(0);
    expect(typeof body.data.csrfToken).toBe('string');
    expect(new Date(body.data.expiresAt).toISOString()).toBe(body.data.expiresAt);

    const rawSetCookie = response.headers['set-cookie'];
    const setCookie = Array.isArray(rawSetCookie) ? rawSetCookie.join('\n') : rawSetCookie ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain('Secure');

    const cookie = response.cookies.find((item) => item.name === SESSION_COOKIE_NAME);
    expect(cookie).toBeDefined();
    const rawToken = cookie?.value ?? '';
    expect(rawToken.length).toBeGreaterThan(0);

    const row = handle.sqlite
      .prepare('SELECT token_hash, csrf_secret_hash FROM sessions')
      .get() as { token_hash: string; csrf_secret_hash: string };
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.csrf_secret_hash).toMatch(/^[0-9a-f]{64}$/);
    // 原 token 不落库：库里只有 SHA256(rawToken)。
    expect(row.token_hash).toBe(sha256(rawToken));
    expect(row.token_hash).not.toBe(rawToken);
    // CSRF 存的是对外 token 的 SHA256。
    expect(row.csrf_secret_hash).toBe(sha256(body.data.csrfToken));
  });

  it('错误凭据统一返回 INVALID_CREDENTIALS，且不创建会话', async () => {
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    const wrong = await login(app, USERNAME, 'wrong-password-value');
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');

    const unknown = await login(app, 'nobody-here', PASSWORD);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe('INVALID_CREDENTIALS');

    const count = handle.sqlite.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number };
    expect(count.c).toBe(0);
  });

  it('会话读取：Cookie 派生同一 CSRF，重开数据库仍有效', async () => {
    const path = tempPath();
    const handle = open(path);
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    const loginResponse = await login(app, USERNAME, PASSWORD);
    const header = cookieHeader(loginResponse);
    const csrfToken = (loginResponse.json() as { data: { csrfToken: string } }).data.csrfToken;

    const sessionResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: header },
    });
    expect(sessionResponse.statusCode).toBe(200);
    expect(sessionResponse.headers['cache-control']).toBe('no-store');
    expect((sessionResponse.json() as { data: { csrfToken: string } }).data.csrfToken).toBe(
      csrfToken,
    );

    // 关闭后重开同一文件，会话仍可读。
    await app.close();
    handle.close();
    const reopened = open(path);
    const app2 = makeApp(reopened);
    const reopenedResponse = await app2.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: header },
    });
    expect(reopenedResponse.statusCode).toBe(200);
  });

  it('会话空闲超时与绝对过期均返回 401 并删除会话行', async () => {
    let current = Date.now();
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle, () => current);

    const first = await login(app, USERNAME, PASSWORD);
    const firstHeader = cookieHeader(first);

    // 超过 24 小时空闲，但未到 7 天绝对期限。
    current += 25 * 60 * 60 * 1000;
    const idle = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: firstHeader },
    });
    expect(idle.statusCode).toBe(401);
    expect((idle.json() as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    const afterIdle = handle.sqlite.prepare('SELECT COUNT(*) AS c FROM sessions').get() as {
      c: number;
    };
    expect(afterIdle.c).toBe(0);

    // 重新登录后推进到绝对期限之后。
    const second = await login(app, USERNAME, PASSWORD);
    const secondHeader = cookieHeader(second);
    current += 8 * 24 * 60 * 60 * 1000;
    const expired = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: secondHeader },
    });
    expect(expired.statusCode).toBe(401);
  });

  it('Origin 与 CSRF：错误来源 403、错误 CSRF 403、正确注销 204', async () => {
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    const badOrigin = await login(app, USERNAME, PASSWORD, 'http://evil.example');
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json().error.code).toBe('FORBIDDEN_ORIGIN');

    const loginResponse = await login(app, USERNAME, PASSWORD);
    const header = cookieHeader(loginResponse);
    const csrfToken = (loginResponse.json() as { data: { csrfToken: string } }).data.csrfToken;

    const badCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: ORIGIN, cookie: header, 'x-csrf-token': 'not-the-token' },
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(badCsrf.json().error.code).toBe('INVALID_CSRF');

    const badLogoutOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: 'http://evil.example', cookie: header, 'x-csrf-token': csrfToken },
    });
    expect(badLogoutOrigin.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: ORIGIN, cookie: header, 'x-csrf-token': csrfToken },
    });
    expect(ok.statusCode).toBe(204);
    const remaining = handle.sqlite.prepare('SELECT COUNT(*) AS c FROM sessions').get() as {
      c: number;
    };
    expect(remaining.c).toBe(0);

    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: header },
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it('未初始化时登录返回 ADMIN_NOT_INITIALIZED', async () => {
    const handle = open(tempPath());
    const app = makeApp(handle);

    const response = await login(app, USERNAME, PASSWORD);
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('ADMIN_NOT_INITIALIZED');
  });

  it('登录限流：每分钟第 11 次请求返回 429', async () => {
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await login(app, USERNAME, 'wrong-password-value');
      expect(response.statusCode).toBe(401);
    }
    const eleventh = await login(app, USERNAME, 'wrong-password-value');
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json().error.code).toBe('RATE_LIMITED');
    expect(eleventh.headers['cache-control']).toBe('no-store');
  });

  it('未知字段返回 400，超大 JSON 返回 413', async () => {
    const handle = open(tempPath());
    await initializeAdministrator(handle, { username: USERNAME, password: PASSWORD });
    const app = makeApp(handle);

    const extra = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      payload: { username: USERNAME, password: PASSWORD, extra: true },
    });
    expect(extra.statusCode).toBe(400);
    expect(extra.json().error.code).toBe('INVALID_INPUT');

    const huge = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      payload: JSON.stringify({ username: USERNAME, password: 'x'.repeat(5000) }),
    });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
