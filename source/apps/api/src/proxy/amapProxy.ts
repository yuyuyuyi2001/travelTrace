import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { buildUpstreamTable } from './upstreams.js';

/** 代理出站请求参数（固定方法/重定向策略，不透传客户端头）。 */
export interface ProxyFetchInit {
  readonly method: 'GET';
  readonly headers: Record<string, string>;
  readonly redirect: 'manual';
  readonly signal: AbortSignal;
}

/** 可注入的 fetch，便于用模拟上游独立测试。 */
export type FetchLike = (input: string, init: ProxyFetchInit) => Promise<Response>;

const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** 客户端不得提供的参数（大小写与编码变体一并拒绝）。 */
const FORBIDDEN_PARAMS = new Set(['jscode', 'host', 'url']);

const PROXY_MESSAGES: Record<string, string> = {
  AMAP_PROXY_METHOD_NOT_ALLOWED: '地图代理只接受 GET 请求',
  AMAP_PROXY_DISABLED: '地图代理在当前环境已禁用',
  AMAP_PROXY_UNAUTHENTICATED: '地图代理需要登录后访问',
  AMAP_PROXY_FORBIDDEN: '地图代理只允许本机回环访问',
  AMAP_PROXY_INVALID_PATH: '地图代理路径不合法',
  AMAP_PROXY_NOT_FOUND: '地图代理不接受该上游路径',
  AMAP_PROXY_FORBIDDEN_PARAM: '不接受客户端提供的 host/url/jscode 参数',
  AMAP_PROXY_KEY_INVALID: '地图代理要求有效的应用 Key 参数',
  AMAP_PROXY_KEY_MISMATCH: '应用 Key 与服务器配置不匹配',
  AMAP_PROXY_NOT_CONFIGURED: '地图代理缺少服务端安全配置',
  AMAP_PROXY_UPSTREAM_UNREACHABLE: '地图上游暂时不可达',
  AMAP_PROXY_UPSTREAM_TIMEOUT: '地图上游响应超时',
  AMAP_PROXY_UPSTREAM_REDIRECT: '地图上游返回了不允许的重定向',
  AMAP_PROXY_RESPONSE_TOO_LARGE: '地图上游响应超出大小限制',
  AMAP_PROXY_UPSTREAM_ERROR: '地图上游请求失败',
};

export interface AmapProxyOptions {
  readonly config: AppConfig;
  readonly fetchImpl: FetchLike;
  /**
   * 仅测试用内部期限，默认生产 8000ms。
   * 不是公开客户端参数，生产限制不得因测试放宽。
   */
  readonly upstreamTimeoutMs?: number;
  /** 仅测试用内部上限，默认生产 2 MiB；同样不向客户端开放。 */
  readonly maxResponseBytes?: number;
  /**
   * 可选会话鉴权回调。生产环境必须提供；未提供时维持旧的 503 AMAP_PROXY_DISABLED。
   * 提供后匿名请求返回 401，通过后继续已有的 loopback/路径/key/jscode/超时校验。
   * 回调只读取服务端会话，不向上游转发任何客户端 Cookie/Header。
   */
  readonly authenticate?: (request: FastifyRequest) => boolean | Promise<boolean>;
}

function isLoopback(request: FastifyRequest): boolean {
  const ip = typeof request.ip === 'string' ? request.ip : '';
  return LOOPBACK_ADDRESSES.has(ip) || ip.startsWith('127.');
}

function sendProxyError(reply: FastifyReply, status: number, code: string): FastifyReply {
  reply.header('cache-control', 'no-store');
  reply.code(status);
  return reply.send({
    error: {
      code,
      message: PROXY_MESSAGES[code] ?? '地图代理请求被拒绝',
    },
  });
}

/** 拒绝 encoded slash（%）、反斜线、重复斜杠与 dot 段，避免路径穿越或上游路径歧义。 */
export function hasUnsafePath(rawPath: string): boolean {
  if (rawPath.includes('%') || rawPath.includes('\\')) {
    return true;
  }
  if (rawPath.includes('//')) {
    return true;
  }
  return /(^|\/)\.\.?(\/|$)/.test(rawPath);
}

/** 尽力取消/释放上游响应体，忽略取消时的二次错误。 */
async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 体可能已被读取器锁定或已关闭，此处只做资源清理兜底。
  }
}

/**
 * 读取有界响应体。流式超限时立即取消读取器并返回 null，
 * 避免把超大响应读入内存。
 */
async function readBounded(response: Response, limit: number): Promise<Buffer | null> {
  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    return arrayBuffer.byteLength > limit ? null : Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  return Buffer.concat(chunks);
}

/**
 * 本地固定路径高德安全代理。
 * - 只允许白名单路径与固定上游 host。
 * - 要求 Web Key 与安全密钥都已在服务端配置完整。
 * - 拒绝 encoded slash / 反斜线 / dot 段 / 自定义 host 或 url / 客户端 jscode。
 * - key 默认恰好一个；仅 district 上游允许两个同名小写且同值的 key（官方 2.0 DistrictSearch
 *   会重复发送同一 key）。所有 key 都必须与服务器配置一致，出站统一为单个小写 key，
 *   拒绝缺失/不同值/错 Key/超量/大小写重复变体。
 * - 不透传请求头（尤其 Cookie / Authorization）；不跟随上游重定向。
 * - 有界超时（覆盖响应体）与响应大小；不缓存；错误路径释放上游资源。
 * - 生产：配置了会话鉴权时要求已登录（匿名 401），未配置鉴权仍禁用（503）；
 *   其余情况只允许 loopback 访问。
 */
export function registerAmapProxyRoutes(app: FastifyInstance, options: AmapProxyOptions): void {
  const { config, fetchImpl } = options;
  const servicePath = config.amap.servicePath;
  const upstreams = buildUpstreamTable(servicePath);
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  app.all(`${servicePath}/*`, async (request, reply) => {
    if (request.method !== 'GET') {
      return sendProxyError(reply, 405, 'AMAP_PROXY_METHOD_NOT_ALLOWED');
    }
    if (config.isProduction) {
      // 生产：先要求配置了会话鉴权；未配置仍按旧的禁用行为返回 503。
      // 配置了但匿名/会话无效则 401，之后继续既有 loopback/路径/key 校验。
      if (!options.authenticate) {
        return sendProxyError(reply, 503, 'AMAP_PROXY_DISABLED');
      }
      let authenticated: boolean;
      try {
        authenticated = await options.authenticate(request);
      } catch {
        authenticated = false;
      }
      if (!authenticated) {
        return sendProxyError(reply, 401, 'AMAP_PROXY_UNAUTHENTICATED');
      }
    }
    if (!isLoopback(request)) {
      return sendProxyError(reply, 403, 'AMAP_PROXY_FORBIDDEN');
    }
    // 两项配置必须完整：缺 Web Key 或安全密钥都不能转发。
    const webJsKey = config.amap.webJsKey;
    const securityJscode = config.amap.securityJscode;
    if (!config.amap.configured || !webJsKey || !securityJscode) {
      return sendProxyError(reply, 503, 'AMAP_PROXY_NOT_CONFIGURED');
    }

    const rawUrl = request.raw.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? '' : rawUrl.slice(queryIndex + 1);

    if (hasUnsafePath(rawPath)) {
      return sendProxyError(reply, 400, 'AMAP_PROXY_INVALID_PATH');
    }

    const upstream = upstreams.get(rawPath);
    if (!upstream) {
      return sendProxyError(reply, 404, 'AMAP_PROXY_NOT_FOUND');
    }

    // 仅 district 上游允许恰好两个同名小写 key；其他路径仍只允许一个 key。
    const districtUpstream = upstream.upstreamPath === '/v3/config/district';
    const allowedKeyCount = districtUpstream ? 2 : 1;

    const params = new URLSearchParams(rawQuery);
    const keyNames: string[] = [];
    const keyValues: string[] = [];
    const outbound = new URLSearchParams();
    for (const [name, value] of params) {
      const normalizedName = name.toLowerCase();
      if (FORBIDDEN_PARAMS.has(normalizedName)) {
        return sendProxyError(reply, 400, 'AMAP_PROXY_FORBIDDEN_PARAM');
      }
      if (normalizedName === 'key') {
        keyNames.push(name);
        keyValues.push(value);
        continue;
      }
      outbound.append(name, value);
    }

    if (keyValues.length < 1 || keyValues.length > allowedKeyCount) {
      return sendProxyError(reply, 403, 'AMAP_PROXY_KEY_INVALID');
    }
    if (keyValues.length > 1) {
      // 双 key 必须同名小写；拒绝大小写重复变体与不同值。
      if (keyNames.some((name) => name !== 'key')) {
        return sendProxyError(reply, 403, 'AMAP_PROXY_KEY_INVALID');
      }
      if (keyValues.some((value) => value !== keyValues[0])) {
        return sendProxyError(reply, 403, 'AMAP_PROXY_KEY_INVALID');
      }
    }
    if (keyValues.some((value) => value !== webJsKey)) {
      return sendProxyError(reply, 403, 'AMAP_PROXY_KEY_MISMATCH');
    }

    // 出站统一使用服务端已验证配置的单个小写 key，不透传原始重复/大小写变体；
    // 服务器覆盖注入安全密钥；客户端 jscode 已在上面拒绝。
    outbound.set('key', webJsKey);
    outbound.set('jscode', securityJscode);

    const upstreamUrl = `https://${upstream.host}${upstream.upstreamPath}?${outbound.toString()}`;

    // AbortController 同时约束连接与响应体读取，形成完整请求截止时间。
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('upstream timeout')), upstreamTimeoutMs);

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchImpl(upstreamUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timeout);
      return sendProxyError(
        reply,
        502,
        controller.signal.aborted ? 'AMAP_PROXY_UPSTREAM_TIMEOUT' : 'AMAP_PROXY_UPSTREAM_UNREACHABLE',
      );
    }

    try {
      if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
        await cancelBody(upstreamResponse);
        return sendProxyError(reply, 502, 'AMAP_PROXY_UPSTREAM_REDIRECT');
      }

      const declaredLength = Number(upstreamResponse.headers.get('content-length') ?? '');
      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
        await cancelBody(upstreamResponse);
        return sendProxyError(reply, 502, 'AMAP_PROXY_RESPONSE_TOO_LARGE');
      }

      let body: Buffer | null;
      try {
        body = await readBounded(upstreamResponse, maxResponseBytes);
      } catch {
        await cancelBody(upstreamResponse);
        return sendProxyError(
          reply,
          502,
          controller.signal.aborted ? 'AMAP_PROXY_UPSTREAM_TIMEOUT' : 'AMAP_PROXY_UPSTREAM_ERROR',
        );
      }
      if (body === null) {
        await cancelBody(upstreamResponse);
        return sendProxyError(reply, 502, 'AMAP_PROXY_RESPONSE_TOO_LARGE');
      }

      reply.header(
        'content-type',
        upstreamResponse.headers.get('content-type') ?? 'application/json; charset=utf-8',
      );
      reply.header('cache-control', 'no-store');
      reply.code(upstreamResponse.status);
      return reply.send(body);
    } finally {
      clearTimeout(timeout);
    }
  });
}
