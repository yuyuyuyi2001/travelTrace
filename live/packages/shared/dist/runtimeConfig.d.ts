import { z } from 'zod';
/**
 * 公开运行配置：只包含浏览器可安全获取的字段。
 * - serviceHost 为同源相对路径（如 /_AMapService），M02 再由页面 origin 组合成 SDK 所需地址。
 * - 安全密钥（jscode）永远不进入该结构，仅通过布尔状态表达是否已在服务端配置。
 */
export declare const amapRuntimeConfigSchema: z.ZodObject<{
    configured: z.ZodBoolean;
    status: z.ZodEnum<{
        configured: "configured";
        missing: "missing";
    }>;
    webJsKey: z.ZodNullable<z.ZodString>;
    serviceHost: z.ZodString;
    securityJscodeConfigured: z.ZodBoolean;
}, z.core.$strip>;
export declare const runtimeConfigSchema: z.ZodObject<{
    data: z.ZodObject<{
        amap: z.ZodObject<{
            configured: z.ZodBoolean;
            status: z.ZodEnum<{
                configured: "configured";
                missing: "missing";
            }>;
            webJsKey: z.ZodNullable<z.ZodString>;
            serviceHost: z.ZodString;
            securityJscodeConfigured: z.ZodBoolean;
        }, z.core.$strip>;
    }, z.core.$strip>;
}, z.core.$strip>;
export type AmapRuntimeConfig = z.infer<typeof amapRuntimeConfigSchema>;
export type RuntimeConfigResponse = z.infer<typeof runtimeConfigSchema>;
//# sourceMappingURL=runtimeConfig.d.ts.map