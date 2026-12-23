import { z } from 'zod';

/** 进程存活探测：不包含任何依赖拓扑或敏感信息。 */
export const healthLiveSchema = z.object({
  data: z.object({
    status: z.literal('ok'),
    service: z.string(),
  }),
});

/**
 * 就绪探测：当前只检查底座能力（配置加载与高德配置状态）。
 * 尚未接入数据库，因此不声明 DB ready。
 */
export const healthReadySchema = z.object({
  data: z.object({
    status: z.literal('ready'),
    checks: z.object({
      config: z.literal('ok'),
      amap: z.enum(['configured', 'missing']),
    }),
  }),
});

export type HealthLiveResponse = z.infer<typeof healthLiveSchema>;
export type HealthReadyResponse = z.infer<typeof healthReadySchema>;
