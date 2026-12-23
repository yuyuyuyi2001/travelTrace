import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  argon2id,
  hash as argon2Hash,
  verify as argon2Verify,
} from 'argon2';
import { loginInputSchema, type SessionDto } from '@mytravel/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { sessions, users } from '../db/schema.js';

/**
 * 单管理员认证与会话服务。
 * - 密码只以 Argon2id 哈希存储；会话只以 token 的 SHA256 存储。
 * - 原 token 仅在 Cookie；DB 不落原值。
 * - 时间可注入 now()，便于测试过期/空闲续期。
 */

/** Argon2id 参数（OWASP 推荐基线）。 */
const ARGON2_OPTIONS = {
  type: argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

/** 7 天绝对期限、24 小时空闲期限。 */
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;

/** 会话 Cookie 名称（host-only）。 */
export const SESSION_COOKIE_NAME = 'mytravel_session';

/** 唯一管理员占位槽。 */
const ADMIN_SINGLETON_SLOT = 1;

/** 账户不存在时用于等价耗时的假密码；惰性缓存，不每请求重算哈希。 */
const DUMMY_PASSWORD = 'mytravel-dummy-password-for-timing';
let dummyHashPromise: Promise<string> | null = null;

function getDummyHash(): Promise<string> {
  if (dummyHashPromise === null) {
    dummyHashPromise = argon2Hash(DUMMY_PASSWORD, ARGON2_OPTIONS);
  }
  return dummyHashPromise;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 从 Cookie 原 token 派生对外的 CSRF token（hex）。 */
function deriveCsrfToken(rawToken: string): string {
  return sha256Hex(`csrf:${rawToken}`);
}

/** 定长常量时间比较；长度不同直接返回 false。 */
function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  if (bufferA.length !== bufferB.length) {
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

/** 常量时间比较两个字符串（长度不同直接 false），供路由比对 CSRF。 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  return safeEqual(a, b);
}

export type AuthErrorCode =
  | 'ADMIN_ALREADY_INITIALIZED'
  | 'ADMIN_NOT_INITIALIZED'
  | 'INVALID_INPUT'
  | 'INVALID_CREDENTIALS';

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export interface AdministratorCredentials {
  readonly username: string;
  readonly password: string;
}

export interface AdministratorSummary {
  readonly id: string;
  readonly username: string;
}

/**
 * 创建首个（也是唯一）管理员。
 * - 已存在管理员（singleton_slot=1）时拒绝。
 * - 服务器生成 UUID；所有时间字段完整。
 * - 无默认密码、无公开注册、不种示例数据。
 */
export async function initializeAdministrator(
  database: DatabaseHandle,
  credentials: AdministratorCredentials,
): Promise<AdministratorSummary> {
  const parsed = loginInputSchema.safeParse(credentials);
  if (!parsed.success) {
    throw new AuthError('INVALID_INPUT', '管理员凭据不符合要求');
  }

  const { db } = database;
  const existing = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.singletonSlot, ADMIN_SINGLETON_SLOT))
    .get();
  if (existing) {
    throw new AuthError('ADMIN_ALREADY_INITIALIZED', '管理员已存在，未重复初始化');
  }

  const passwordHash = await argon2Hash(parsed.data.password, ARGON2_OPTIONS);
  const id = randomUUID();
  const now = Date.now();

  db.insert(users)
    .values({
      id,
      singletonSlot: ADMIN_SINGLETON_SLOT,
      username: parsed.data.username,
      passwordHash,
      createdAt: now,
      updatedAt: now,
      passwordChangedAt: now,
    })
    .run();

  return { id, username: parsed.data.username };
}

export interface AuthServiceOptions {
  /** 可注入时钟，默认 Date.now。 */
  readonly now?: () => number;
}

export interface LoginResult {
  readonly session: SessionDto;
  /** 原始 token，仅供调用方写入 Cookie，绝不落库。 */
  readonly rawToken: string;
}

export interface AuthService {
  login(input: unknown): Promise<LoginResult>;
  readSession(rawToken: string | undefined): SessionDto | null;
  logout(rawToken: string | undefined): void;
}

interface SessionRow {
  readonly id: string;
  readonly userId: string;
  readonly csrfSecretHash: string;
  readonly expiresAt: number;
  readonly idleExpiresAt: number;
  readonly username: string;
}

export function createAuthService(
  database: DatabaseHandle,
  options: AuthServiceOptions = {},
): AuthService {
  const { db } = database;
  const now = options.now ?? (() => Date.now());

  function selectSession(rawToken: string): SessionRow | null {
    const tokenHash = sha256Hex(rawToken);
    const row = db
      .select({
        id: sessions.id,
        userId: sessions.userId,
        csrfSecretHash: sessions.csrfSecretHash,
        expiresAt: sessions.expiresAt,
        idleExpiresAt: sessions.idleExpiresAt,
        username: users.username,
      })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.tokenHash, tokenHash))
      .get();
    return row ?? null;
  }

  function toDto(row: SessionRow, rawToken: string): SessionDto {
    return {
      user: { id: row.userId, username: row.username },
      csrfToken: deriveCsrfToken(rawToken),
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  }

  return {
    async login(input) {
      const parsed = loginInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError('INVALID_INPUT', '登录输入无效');
      }

      const admin = db
        .select({ id: users.id, username: users.username, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.singletonSlot, ADMIN_SINGLETON_SLOT))
        .get();
      if (!admin) {
        throw new AuthError('ADMIN_NOT_INITIALIZED', '系统尚未初始化管理员');
      }

      // 账号不存在也执行等价 Argon2 校验，避免用户名枚举的时序差异。
      if (admin.username !== parsed.data.username) {
        try {
          await argon2Verify(await getDummyHash(), parsed.data.password);
        } catch {
          // 假哈希校验失败不影响对外统一错误。
        }
        throw new AuthError('INVALID_CREDENTIALS', '用户名或密码不正确');
      }

      let valid: boolean;
      try {
        valid = await argon2Verify(admin.passwordHash, parsed.data.password);
      } catch {
        valid = false;
      }
      if (!valid) {
        throw new AuthError('INVALID_CREDENTIALS', '用户名或密码不正确');
      }

      const rawToken = randomBytes(32).toString('base64url');
      const csrfToken = deriveCsrfToken(rawToken);
      const createdAt = now();
      const expiresAt = createdAt + SESSION_ABSOLUTE_MS;
      const idleExpiresAt = createdAt + SESSION_IDLE_MS;

      db.insert(sessions)
        .values({
          id: randomUUID(),
          userId: admin.id,
          tokenHash: sha256Hex(rawToken),
          csrfSecretHash: sha256Hex(csrfToken),
          expiresAt,
          idleExpiresAt,
          lastSeenAt: createdAt,
          createdAt,
        })
        .run();

      return {
        session: {
          user: { id: admin.id, username: admin.username },
          csrfToken,
          expiresAt: new Date(expiresAt).toISOString(),
        },
        rawToken,
      };
    },

    readSession(rawToken) {
      if (typeof rawToken !== 'string' || rawToken.length === 0) {
        return null;
      }
      const row = selectSession(rawToken);
      if (!row) {
        return null;
      }

      const current = now();
      if (current >= row.expiresAt || current >= row.idleExpiresAt) {
        db.delete(sessions).where(eq(sessions.id, row.id)).run();
        return null;
      }

      // 派生值必须与库中哈希一致（长度 + 常量时间比对）。
      const csrfToken = deriveCsrfToken(rawToken);
      if (!safeEqual(sha256Hex(csrfToken), row.csrfSecretHash)) {
        return null;
      }

      // 空闲续期不超过绝对期限。
      const nextIdle = Math.min(current + SESSION_IDLE_MS, row.expiresAt);
      db.update(sessions)
        .set({ lastSeenAt: current, idleExpiresAt: nextIdle })
        .where(eq(sessions.id, row.id))
        .run();

      return toDto(row, rawToken);
    },

    logout(rawToken) {
      if (typeof rawToken !== 'string' || rawToken.length === 0) {
        return;
      }
      db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(rawToken))).run();
    },
  };
}
