/**
 * 高德安全代理的固定上游白名单。
 * 只允许官方固定路径，禁止任意 URL / host 转发。
 */
export const AMAP_UPSTREAMS = [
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
export function buildUpstreamTable(servicePath) {
    const table = new Map();
    for (const entry of AMAP_UPSTREAMS) {
        table.set(`${servicePath}${entry.suffix}`, entry);
    }
    return table;
}
//# sourceMappingURL=upstreams.js.map