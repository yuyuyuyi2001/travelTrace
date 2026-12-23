/** 内容 API 统一前缀，见 docs/API_SPEC.md 第 1 节。 */
const API_PREFIX = '/api/v1';
/**
 * 健康探测：
 * - live：进程存活。
 * - ready：只检查底座能力（配置加载 + 高德配置状态）。
 *   尚未接入数据库，因此不声明 DB ready。
 * 响应统一 no-store，避免健康状态被缓存。
 */
export function registerHealthRoutes(app, config) {
    app.get(`${API_PREFIX}/health/live`, async (_request, reply) => {
        reply.header('cache-control', 'no-store');
        return {
            data: {
                status: 'ok',
                service: 'mytravel-api',
            },
        };
    });
    app.get(`${API_PREFIX}/health/ready`, async (_request, reply) => {
        reply.header('cache-control', 'no-store');
        return {
            data: {
                status: 'ready',
                checks: {
                    config: 'ok',
                    amap: config.amap.configured ? 'configured' : 'missing',
                },
            },
        };
    });
}
//# sourceMappingURL=health.js.map