/**
 * 高德安全代理的固定上游白名单。
 * 只允许官方固定路径，禁止任意 URL / host 转发。
 */

export interface AmapUpstream {
  /** 相对 servicePath 的后缀路径。 */
  readonly suffix: string;
  /** 固定上游主机（不接受客户端指定）。 */
  readonly host: string;
  /** 上游请求路径。 */
  readonly upstreamPath: string;
}

export const AMAP_UPSTREAMS: readonly AmapUpstream[] = [
  {
    suffix: '/v3/config/district',
    host: 'restapi.amap.com',
    upstreamPath: '/v3/config/district',
  },
  {
    suffix: '/v4/map/styles',
    host: 'webapi.amap.com',
    upstreamPath: '/v4/map/styles',
  },
];

export function buildUpstreamTable(servicePath: string): Map<string, AmapUpstream> {
  const table = new Map<string, AmapUpstream>();
  for (const entry of AMAP_UPSTREAMS) {
    table.set(`${servicePath}${entry.suffix}`, entry);
  }
  return table;
}
