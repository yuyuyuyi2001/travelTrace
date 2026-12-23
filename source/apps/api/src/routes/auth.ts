import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AuthError,
  constantTimeStringEqual,
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE_NAME,
  type AuthService,
} from '../auth/authService.js';
import type { AppConfig } from '../config.js';

/** 内容 API 统一前缀。 */
const API_PREFIX = '/api/v1';

/** 登录 JSON 请求体上限（字节）。 */
const JSON_BODY_LIMIT_BYTES = 4096;

/** 登录限流：每 IP 10 次/分钟。 */
const LOGIN_RATE_MAX = 10;
const LOGIN_RATE_WINDOW = '1 minute';

type AuthRouteErrorCode =
  | 'FORBIDDEN_ORIGIN'
  | 'INVALID_CSRF'
  | 'UNAUTHENTICATED'
  | 'INVALID_INPUT'
  | 'INVALID_CREDENTIALS'
  | 'ADMIN_NOT_INITIALIZED'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

/** 固定中文错误信息，不回显输入、堆栈或内部细节。 */
const ERROR_MESSAGES: Record<AuthRouteErrorCode, string> = {
  FORBIDDEN_ORIGIN: '请求来源不被接受',
  INVALID_CSRF: 'CSRF 校验失败',
  UNAUTHENTICATED: '未登录或会话已失效',
  INVALID_INPUT: '请求内容无效',
  INVALID_CREDENTIALS: '用户名或密码不正确',
  ADMIN_NOT_INITIALIZED: '系统尚未初始化管理员',
  PAYLOAD_TOO_LARGE: '请求内容过大',
  RATE_LIMITED: '登录尝试过于频繁，请稍后再试',
  INTERNAL_ERROR: '服务器内部错误',
};

const ERROR_STATUS: Record<AuthRouteErrorCode, number> = {
  FORBIDDEN_ORIGIN: 403,
  INVALID_CSRF: 403,
  UNAUTHENTICATED: 401,
  INVALID_INPUT: 400,
  INVALID_CREDENTIALS: 401,
  ADMIN_NOT_INITIALIZED: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  code: AuthRouteErrorCode,
): FastifyReply {
  reply.code(ERROR_STATUS[code]);
  return reply.send({
    error: {
      code,
      message: ERROR_MESSAGES[code],
      requestId: request.id,
    },
  });
}

function mapAuthError(code: AuthError['code']): AuthRouteErrorCode {
  switch (code) {
    case 'INVALID_INPUT':
      return 'INVALID_INPUT';
    case 'INVALID_CREDENTIALS':
      return 'INVALID_CREDENTIALS';
    case 'ADMIN_NOT_INITIALIZED':
      return 'ADMIN_NOT_INITIALIZED';
    default:
      return 'INTERNAL_ERROR';
  }
}

export interface AuthRoutesOptions {
  readonly config: AppConfig;
  readonly auth: AuthService;
}

/**
 * 认证路由：登录 / 会话 / 注销。
 * - Cookie 会话，HttpOnly + SameSite=Strict + Path=/（host-only，不设 domain）。
 * - 写操作校验严格 Origin；注销另校验 X-CSRF-Token。
 * - 登录限流（每 IP 10 次/分钟，global=false，只作用于 login）。
 * - 所有 auth 响应 no-store；错误统一 `{error:{code,message,requestId}}`。
 * trustProxy 由 buildServer 固定为 false，不采信伪造的 X-Forwarded-For。
 */
export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { config, auth } = options;

  app.register(cookie);
  app.register(rateLimit, { global: false });

  app.register(async (instance) => {
    // 统一 no-store：覆盖成功、错误与限流响应。
    instance.addHook('onSend', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });

    instance.setErrorHandler((error, request, reply) => {
      if (error instanceof AuthError) {
        return sendError(reply, request, mapAuthError(error.code));
      }
      const status =
        typeof error === 'object' &&
        error !== null &&
        'statusCode' in error &&
        typeof error.statusCode === 'number'
          ? error.statusCode
          : 500;
      if (status === 413) {
        return sendError(reply, request, 'PAYLOAD_TOO_LARGE');
      }
      if (status === 429) {
        return sendError(reply, request, 'RATE_LIMITED');
      }
      if (status === 400 || status === 415) {
        return sendError(reply, request, 'INVALID_INPUT');
      }
      return sendError(reply, request, 'INTERNAL_ERROR');
    });

    instance.post(
      `${API_PREFIX}/auth/login`,
      {
        bodyLimit: JSON_BODY_LIMIT_BYTES,
        config: {
          rateLimit: {
            max: LOGIN_RATE_MAX,
            timeWindow: LOGIN_RATE_WINDOW,
          },
        },
      },
      async (request, reply) => {
        if (request.headers.origin !== config.PUBLIC_ORIGIN) {
          return sendError(reply, request, 'FORBIDDEN_ORIGIN');
        }

        const result = await auth.login(request.body);

        reply.setCookie(SESSION_COOKIE_NAME, result.rawToken, {
          path: '/',
          httpOnly: true,
          sameSite: 'strict',
          secure: config.SESSION_COOKIE_SECURE,
          maxAge: Math.floor(SESSION_ABSOLUTE_MS / 1000),
        });

        return reply.send({ data: result.session });
      },
    );

    instance.get(`${API_PREFIX}/auth/session`, async (request, reply) => {
      const rawToken = request.cookies[SESSION_COOKIE_NAME];
      const session = auth.readSession(rawToken);
      if (!session) {
        return sendError(reply, request, 'UNAUTHENTICATED');
      }
      return reply.send({ data: session });
    });

    instance.post(`${API_PREFIX}/auth/logout`, async (request, reply) => {
      if (request.headers.origin !== config.PUBLIC_ORIGIN) {
        return sendError(reply, request, 'FORBIDDEN_ORIGIN');
      }

      const rawToken = request.cookies[SESSION_COOKIE_NAME];
      const session = auth.readSession(rawToken);
      if (!session || typeof rawToken !== 'string') {
        return sendError(reply, request, 'UNAUTHENTICATED');
      }

      const provided = request.headers['x-csrf-token'];
      if (typeof provided !== 'string' || !constantTimeStringEqual(provided, session.csrfToken)) {
        return sendError(reply, request, 'INVALID_CSRF');
      }

      auth.logout(rawToken);
      reply.clearCookie(SESSION_COOKIE_NAME, {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: config.SESSION_COOKIE_SECURE,
      });
      reply.code(204);
      return reply.send();
    });
  });
}
