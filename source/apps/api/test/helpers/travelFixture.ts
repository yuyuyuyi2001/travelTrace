import { mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { initializeAdministrator, SESSION_COOKIE_NAME } from '../../src/auth/authService.js';
import { parseConfig, type AppConfig } from '../../src/config.js';
import { openDatabase, type DatabaseHandle } from '../../src/db/database.js';
import { DATABASE_FILENAME } from '../../src/services/backupService.js';
import { buildServer } from '../../src/server.js';

/**
 * V1 核心测试共享夹具。
 *
 * - 每个上下文使用独立临时目录与真实 SQLite 文件（绝不触碰生产 DATA_DIR）。
 * - 只使用虚构 qa 账号与原图，不引用真实凭据、不读取 .env / 账户数据。
 * - afterEach 调用 cleanupTestContexts 关闭 app / 媒体 worker / DB 并删除临时目录。
 */

export const TEST_ORIGIN = 'http://localhost:5173';
export const QA_USERNAME = 'qa-traveler';
export const QA_PASSWORD = 'qa-synthetic-password';

export interface QaSession {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}

export interface TestContext {
  readonly root: string;
  readonly dataDir: string;
  readonly mediaDir: string;
  readonly backupDir: string;
  readonly databasePath: string;
  readonly config: AppConfig;
  readonly handle: DatabaseHandle;
  readonly app: FastifyInstance;
  readonly session: QaSession;
}

const contexts: TestContext[] = [];
const extraApps: FastifyInstance[] = [];
const extraHandles: DatabaseHandle[] = [];

/** 注册测试中另建的应用/句柄，统一在 cleanupTestContexts 中关闭。 */
export function trackApp(app: FastifyInstance): void {
  extraApps.push(app);
}

export function trackHandle(handle: DatabaseHandle): void {
  extraHandles.push(handle);
}

export async function createTestContext(
  configOverrides: Record<string, string> = {},
): Promise<TestContext> {
  const root = mkdtempSync(join(tmpdir(), 'mytravel-v1-'));
  const dataDir = join(root, 'data');
  const mediaDir = join(root, 'storage', 'media');
  const backupDir = join(root, 'backups');
  mkdirSync(dataDir, { recursive: true });

  const config = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: TEST_ORIGIN,
    DATA_DIR: dataDir,
    MEDIA_DIR: mediaDir,
    BACKUP_DIR: backupDir,
    ...configOverrides,
  });
  const databasePath = join(dataDir, DATABASE_FILENAME);
  const handle = openDatabase(databasePath);
  await initializeAdministrator(handle, { username: QA_USERNAME, password: QA_PASSWORD });

  const app = buildServer({ config, database: handle, logger: false });
  await app.ready();

  const session = await login(app);

  const context: TestContext = {
    root,
    dataDir,
    mediaDir,
    backupDir,
    databasePath,
    config,
    handle,
    app,
    session,
  };
  contexts.push(context);
  return context;
}

export async function cleanupTestContexts(): Promise<void> {
  // 先同步快照并摘除本次已登记的资源；后续异步清理期间若有新用例注册上下文，
  // 不会取走后来例的新上下文。只清理本次快照。
  const apps = extraApps.splice(0);
  const handles = extraHandles.splice(0);
  const localContexts = contexts.splice(0);

  for (const app of apps) {
    try {
      await app.close();
    } catch {
      // 忽略重复关闭。
    }
  }
  for (const handle of handles) {
    try {
      handle.close();
    } catch {
      // 忽略重复关闭。
    }
  }
  for (const context of localContexts) {
    try {
      await context.app.close();
    } catch {
      // 已关闭的应用重复关闭会抛错，清理时忽略。
    }
    try {
      context.handle.close();
    } catch {
      // 同上。
    }
    // 关闭 app / worker / 句柄后，用有界重试的 async rm 只删除本夹具 mkdtemp 根目录；
    // 失败不吞掉，直接抛出。
    await rm(context.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

interface InjectResponse {
  readonly cookies: ReadonlyArray<{ name: string; value: string }>;
}

export async function login(
  app: FastifyInstance,
  username = QA_USERNAME,
  password = QA_PASSWORD,
): Promise<QaSession> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: TEST_ORIGIN, 'content-type': 'application/json' },
    payload: { username, password },
  });
  if (response.statusCode !== 200) {
    throw new Error(`夹具登录失败：${response.statusCode} ${response.body}`);
  }
  const cookie = (response as unknown as InjectResponse).cookies.find(
    (item) => item.name === SESSION_COOKIE_NAME,
  );
  if (!cookie) {
    throw new Error('夹具登录缺少会话 Cookie');
  }
  const body = response.json() as { data: { csrfToken: string; user: { id: string } } };
  return {
    cookie: `${SESSION_COOKIE_NAME}=${cookie.value}`,
    csrfToken: body.data.csrfToken,
    userId: body.data.user.id,
  };
}

/** 写请求所需的安全头：精确 Origin + 会话 Cookie + 内存 CSRF。 */
export function writeHeaders(session: QaSession): Record<string, string> {
  return {
    origin: TEST_ORIGIN,
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
  };
}

export function readHeaders(session: QaSession): Record<string, string> {
  return { cookie: session.cookie };
}

/** 确保城市已注册并返回 regionId。 */
export async function ensureRegion(
  app: FastifyInstance,
  session: QaSession,
  adcode: string,
  name: string,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/cities',
    headers: writeHeaders(session),
    payload: { city: { adcode, name } },
  });
  if (response.statusCode !== 200) {
    throw new Error(`注册城市失败：${response.statusCode} ${response.body}`);
  }
  return (response.json() as { data: { regionId: string } }).data.regionId;
}

export interface VisitOverrides {
  readonly title?: string;
  readonly startDate?: Record<string, unknown>;
  readonly endDate?: Record<string, unknown>;
  readonly visitStatus?: string;
  readonly travelType?: string;
  readonly lifecycle?: string;
  readonly body?: unknown;
}

/** 构造合法创建旅行请求体。 */
export function visitInput(regionId: string, overrides: VisitOverrides = {}): Record<string, unknown> {
  return {
    regionId,
    title: overrides.title ?? '杭州之行',
    startDate: overrides.startDate ?? { precision: 'day', year: 2024, month: 5, day: 1 },
    endDate: overrides.endDate ?? { precision: 'day', year: 2024, month: 5, day: 3 },
    visitStatus: overrides.visitStatus ?? 'visited',
    travelType: overrides.travelType ?? 'leisure',
    body: overrides.body ?? { type: 'doc', content: [] },
    lifecycle: overrides.lifecycle ?? 'published',
  };
}

export async function createVisit(
  app: FastifyInstance,
  session: QaSession,
  regionId: string,
  overrides: VisitOverrides = {},
): Promise<{ id: string; revision: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/visits',
    headers: writeHeaders(session),
    payload: visitInput(regionId, overrides),
  });
  if (response.statusCode !== 200) {
    throw new Error(`创建旅行失败：${response.statusCode} ${response.body}`);
  }
  const data = (response.json() as { data: { id: string; revision: number } }).data;
  return { id: data.id, revision: data.revision };
}

export type ImageFormat = 'jpeg' | 'png' | 'webp';

/** 用真实 Sharp 生成一张小图片（虚构内容，绝不引用真实照片）。 */
export async function createImageBuffer(
  format: ImageFormat,
  width = 40,
  height = 30,
): Promise<Buffer> {
  const pipeline = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 120, g: 180, b: 90 },
    },
  });
  if (format === 'jpeg') {
    return pipeline.jpeg({ quality: 90 }).toBuffer();
  }
  if (format === 'png') {
    return pipeline.png().toBuffer();
  }
  return pipeline.webp().toBuffer();
}

/** 轮询直到条件成立，或超时抛错。 */
export async function waitFor<T>(
  probe: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 8000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (predicate(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error('等待条件超时');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
