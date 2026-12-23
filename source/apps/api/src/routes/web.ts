import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface WebRoutesOptions {
  /** 前端构建产物根目录（apps/web/dist），必须已存在且含 index.html。 */
  readonly webRoot: string;
}

/**
 * 前端明确的深链路由白名单。React Router 在客户端接管这些路径，
 * 刷新或直接打开时必须由服务端返回同一份 index.html 入口，否则浏览器会停留在旧 document。
 * 只登记已知前端路由，不做任意路径 SPA fallback；未登记路径仍按未找到处理。
 */
const HTML_ENTRY_ROUTES = [
  '/',
  '/cities',
  '/cities/:id',
  '/visits/new',
  '/visits/:id',
  '/visits/:id/edit',
  '/timeline',
  '/stats',
  '/settings',
] as const;

/** 仅当请求接受 HTML（浏览器导航）时返回入口；非 HTML 请求按未找到处理，不当作 fallback。 */
function acceptsHtml(accept: string | undefined): boolean {
  if (!accept) {
    return true;
  }
  return accept.includes('text/html') || accept.includes('*/*');
}

/**
 * 托管前端构建产物。
 * - root 只指向传入的 apps/web/dist，不回落源码根、仓库根或秘密目录。
 * - 目录或入口缺失时同步抛出，交由启动入口关闭数据库并以固定中文错误退出。
 * - 不做 SPA 全量 fallback：只为上面登记的明确前端路由返回 index（入口不缓存旧 index），
 *   未知路径与未知资源一律 404，非 HTML 请求不会拿到 index，dotfile（如 .env）默认不服务。
 * - 不注册全局 errorHandler，避免覆盖 auth 路由的错误细节。
 */
export function registerWebRoutes(app: FastifyInstance, options: WebRoutesOptions): void {
  const { webRoot } = options;
  if (!existsSync(webRoot) || !statSync(webRoot).isDirectory()) {
    throw new Error('前端构建目录不存在');
  }
  if (!existsSync(join(webRoot, 'index.html'))) {
    throw new Error('前端构建缺少 index.html');
  }

  app.register(fastifyStatic, {
    root: webRoot,
    prefix: '/',
    index: 'index.html',
    wildcard: true,
    decorateReply: true,
    // 显式拒绝所有 dotfile（含路径中隐含的 dot 段，如 /.env、/.git/config）：
    // @fastify/static 默认 dotfiles:'allow' 会把秘密文件直接暴露，这里改为 'ignore'，
    // 让 @fastify/send 将命中 dotfile 的请求当作不存在并返回 404，且不泄露内容。
    dotfiles: 'ignore',
  });

  const sendHtmlEntry = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!acceptsHtml(request.headers.accept)) {
      return reply.callNotFound();
    }
    // 前端入口始终重新校验，避免浏览器继续复用旧 document。
    reply.header('cache-control', 'no-cache');
    // 禁用 @fastify/static 的 sendFile 自动 cache-control 覆盖，保留上面的 no-cache；
    // 仅作用于本入口 sendFile，不影响其他静态资源。
    return reply.sendFile('index.html', { cacheControl: false });
  };

  // Fastify 默认 exposeHeadRoutes 会为每个 GET 同步登记 HEAD，GET/HEAD 行为一致。
  for (const url of HTML_ENTRY_ROUTES) {
    app.get(url, sendHtmlEntry);
  }
}
