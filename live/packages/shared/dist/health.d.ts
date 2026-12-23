import { z } from 'zod';
/** 进程存活探测：不包含任何依赖拓扑或敏感信息。 */
export declare const healthLiveSchema: z.ZodObject<{
    data: z.ZodObject<{
        status: z.ZodLiteral<"ok">;
        service: z.ZodString;
    }, z.core.$strip>;
}, z.core.$strip>;
/**
 * 就绪探测：当前只检查底座能力（配置加载与高德配置状态）。
 * 尚未接入数据库，因此不声明 DB ready。
 */
export declare const healthReadySchema: z.ZodObject<{
    data: z.ZodObject<{
        status: z.ZodLiteral<"ready">;
        checks: z.ZodObject<{
            config: z.ZodLiteral<"ok">;
            amap: z.ZodEnum<{
                configured: "configured";
                missing: "missing";
            }>;
        }, z.core.$strip>;
    }, z.core.$strip>;
}, z.core.$strip>;
export type HealthLiveResponse = z.infer<typeof healthLiveSchema>;
export type HealthReadyResponse = z.infer<typeof healthReadySchema>;
//# sourceMappingURL=health.d.ts.map