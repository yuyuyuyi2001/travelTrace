import { z } from 'zod';

/**
 * 公开运行配置：只包含浏览器可安全获取的字段。
 * - serviceHost 为同源相对路径（如 /_AMapService），M02 再由页面 origin 组合成 SDK 所需地址。
 * - 安全密钥（jscode）永远不进入该结构，仅通过布尔状态表达是否已在服务端配置。
 */
export const amapRuntimeConfigSchema = z.object({
  configured: z.boolean(),
  status: z.enum(['configured', 'missing']),
  webJsKey: z.string().nullable(),
  serviceHost: z.string(),
  securityJscodeConfigured: z.boolean(),
});

export const runtimeConfigSchema = z.object({
  data: z.object({
    amap: amapRuntimeConfigSchema,
  }),
});

export type AmapRuntimeConfig = z.infer<typeof amapRuntimeConfigSchema>;
export type RuntimeConfigResponse = z.infer<typeof runtimeConfigSchema>;
