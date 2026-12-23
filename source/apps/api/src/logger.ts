/**
 * 安全日志序列化器。
 * - 请求只记录 method 与 path（去掉 query），避免密钥/参数进入日志。
 * - 异常只记录稳定 code 与类型，不打印上游 URL、堆栈或消息体。
 * - 稳定字段只允许保守 token 形状，避免把动态秘密带进 code/type。
 */

interface RequestLike {
  method?: unknown;
  url?: unknown;
}

interface ReplyLike {
  statusCode?: unknown;
}

interface ErrorLike {
  code?: unknown;
  name?: unknown;
}

/**
 * 序列化后的异常：Fastify 要求 type/message/stack，另保留稳定 code。
 * 用对象类型别名（而非 interface），以获得隐式索引签名，匹配 Fastify serializer 类型。
 */
export type SerializedError = {
  code: string;
  type: string;
  message: string;
  stack: string;
};

/** 只允许字母开头、字母数字下划线，长度受限，避免动态秘密进入稳定字段。 */
const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function safeToken(value: unknown, fallback: string): string {
  return typeof value === 'string' && SAFE_TOKEN.test(value) ? value : fallback;
}

export function serializeRequest(request: unknown): { method: string; path: string } {
  const value = (request ?? {}) as RequestLike;
  const method = typeof value.method === 'string' ? value.method : 'UNKNOWN';
  const rawUrl = typeof value.url === 'string' ? value.url : '';
  const queryIndex = rawUrl.indexOf('?');
  const path = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  return { method, path };
}

export function serializeResponse(reply: unknown): { statusCode: number } {
  const value = (reply ?? {}) as ReplyLike;
  return {
    statusCode: typeof value.statusCode === 'number' ? value.statusCode : 0,
  };
}

/**
 * 异常序列化：message/stack 用固定稳定说明与空字符串，
 * 绝不回显原始 error.message/stack、URL 或任何秘密。
 */
export function serializeError(error: unknown): SerializedError {
  const value = (error ?? {}) as ErrorLike;
  return {
    code: safeToken(value.code, 'INTERNAL_ERROR'),
    type: safeToken(value.name, 'Error'),
    message: '内部错误（详情已省略）',
    stack: '',
  };
}

export function createLoggerOptions(level: string) {
  return {
    level,
    serializers: {
      req: serializeRequest,
      res: serializeResponse,
      err: serializeError,
    },
  };
}
