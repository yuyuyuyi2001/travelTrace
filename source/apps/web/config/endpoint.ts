import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

/**
 * 开发代理端点解析：只关心 API_HOST / API_PORT 两个键。
 *
 * 优先级与 apps/api createConfig 的 process.loadEnvFile 保持一致：
 * 已存在的进程变量优先；仅当其为 undefined 时才采用根目录 .env.local（其次 .env）的值。
 * 空字符串视为“已存在”，继续走严格校验（与 API 校验一致，属无效值）。
 *
 * 只读取这两个键，绝不读取、打印或传递其他环境变量（尤其安全密钥）。
 */

export const DEFAULT_API_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = 3000;

/** 本阶段只允许 loopback，与 apps/api 校验一致。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 稳定且不含原始值的错误说明。 */
const HOST_ERROR = 'API_HOST 无效：本阶段只接受 loopback（127.0.0.1 / localhost / ::1）';
const PORT_ERROR = 'API_PORT 无效：必须是 1-65535 之间的整数';

export interface ApiEndpoint {
  readonly host: string;
  readonly port: number;
  /** 供 Vite 代理使用的 http origin；IPv6 主机带方括号。 */
  readonly target: string;
}

export interface EndpointOptions {
  readonly repoRoot: string;
  /** 进程环境变量；仅访问 API_HOST / API_PORT。 */
  readonly processEnv: Record<string, string | undefined>;
}

/** 端点解析错误：message 稳定且不包含原始值。 */
export class ApiEndpointError extends Error {
  readonly code = 'INVALID_API_ENDPOINT';

  constructor(message: string) {
    super(message);
    this.name = 'ApiEndpointError';
  }
}

/** 解析根目录第一个存在的 .env.local / .env，仅返回解析结果，不打印内容。 */
function readFileEnv(repoRoot: string): Record<string, string | undefined> {
  for (const candidate of ['.env.local', '.env']) {
    const file = resolve(repoRoot, candidate);
    if (!existsSync(file)) {
      continue;
    }
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      throw new ApiEndpointError('无法读取根目录环境文件以解析 API 端点');
    }
    try {
      const parsed: Record<string, string | undefined> = parseEnv(content);
      return parsed;
    } catch {
      throw new ApiEndpointError('根目录环境文件格式无效，无法解析 API 端点');
    }
  }
  return {};
}

function pick(
  key: string,
  processEnv: Record<string, string | undefined>,
  fileEnv: Record<string, string | undefined>,
): string | undefined {
  const fromProcess = processEnv[key];
  if (fromProcess !== undefined) {
    return fromProcess;
  }
  return fileEnv[key];
}

/** 严格整数端口：拒绝 3001junk、小数、越界与前后空白。 */
function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new ApiEndpointError(PORT_ERROR);
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new ApiEndpointError(PORT_ERROR);
  }
  return port;
}

export function resolveApiEndpoint(options: EndpointOptions): ApiEndpoint {
  const fileEnv = readFileEnv(options.repoRoot);

  const host = pick('API_HOST', options.processEnv, fileEnv) ?? DEFAULT_API_HOST;
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ApiEndpointError(HOST_ERROR);
  }

  const portRaw = pick('API_PORT', options.processEnv, fileEnv);
  const port = portRaw === undefined ? DEFAULT_API_PORT : parsePort(portRaw);

  const target = host.includes(':') ? `http://[${host}]:${port}` : `http://${host}:${port}`;
  return { host, port, target };
}
