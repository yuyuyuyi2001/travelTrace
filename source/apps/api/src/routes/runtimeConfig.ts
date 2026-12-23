import type { FastifyInstance } from 'fastify';
import { runtimeConfigSchema, type RuntimeConfigResponse } from '@mytravel/shared';
import type { AppConfig } from '../config.js';

/** 内容 API 统一前缀，见 docs/API_SPEC.md 第 1 节。 */
const API_PREFIX = '/api/v1';

/**
 * 公开运行配置：只回 Web Key 与 serviceHost 及配置状态。
 * - serviceHost 为同源相对路径，M02 再组合页面 origin 给 SDK。
 * - 安全密钥（AMAP_SECURITY_JSCODE）永不返回，仅以布尔状态表达。
 * - 使用共享 schema 校验响应形状，确保不会意外多带字段。
 * - no-store：运行配置随环境变化，不允许缓存。
 */
export function registerRuntimeConfigRoutes(app: FastifyInstance, config: AppConfig): void {
  app.get(`${API_PREFIX}/runtime-config`, async (_request, reply) => {
    reply.header('cache-control', 'no-store');

    const payload: RuntimeConfigResponse = {
      data: {
        amap: {
          configured: config.amap.configured,
          status: config.amap.configured ? 'configured' : 'missing',
          webJsKey: config.amap.webJsKey ?? null,
          serviceHost: config.amap.servicePath,
          securityJscodeConfigured: Boolean(config.amap.securityJscode),
        },
      },
    };

    return runtimeConfigSchema.parse(payload);
  });
}
