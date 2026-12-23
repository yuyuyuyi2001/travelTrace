import { z } from 'zod';
/**
 * 用户名：先 trim 再去空白后转小写，再校验字符集与长度。
 * 规范化后的值即服务端存储/比对使用的用户名。
 */
export declare const usernameSchema: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
/** 密码：10–128 字符，不做 trim（前后空白属于密码内容）。 */
export declare const passwordSchema: z.ZodString;
/** 登录输入：严格对象，未知字段直接拒绝。 */
export declare const loginInputSchema: z.ZodObject<{
    username: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
    password: z.ZodString;
}, z.core.$strict>;
export type LoginInput = z.infer<typeof loginInputSchema>;
/** 会话用户摘要：只含 id 与规范化用户名，不含密码/哈希。 */
export declare const sessionUserSchema: z.ZodObject<{
    id: z.ZodString;
    username: z.ZodString;
}, z.core.$strip>;
export type SessionUser = z.infer<typeof sessionUserSchema>;
/** 会话 DTO：HTTP 成功响应体中的 data 字段。 */
export declare const sessionDtoSchema: z.ZodObject<{
    user: z.ZodObject<{
        id: z.ZodString;
        username: z.ZodString;
    }, z.core.$strip>;
    csrfToken: z.ZodString;
    expiresAt: z.ZodString;
}, z.core.$strip>;
export type SessionDto = z.infer<typeof sessionDtoSchema>;
/** 成功响应包装 `{ data: DTO }`。 */
export declare const sessionResponseSchema: z.ZodObject<{
    data: z.ZodObject<{
        user: z.ZodObject<{
            id: z.ZodString;
            username: z.ZodString;
        }, z.core.$strip>;
        csrfToken: z.ZodString;
        expiresAt: z.ZodString;
    }, z.core.$strip>;
}, z.core.$strip>;
export type SessionResponse = z.infer<typeof sessionResponseSchema>;
/** 统一错误响应 `{ error: { code, message, requestId } }`。 */
export declare const apiErrorSchema: z.ZodObject<{
    error: z.ZodObject<{
        code: z.ZodString;
        message: z.ZodString;
        requestId: z.ZodString;
    }, z.core.$strip>;
}, z.core.$strip>;
export type ApiErrorResponse = z.infer<typeof apiErrorSchema>;
//# sourceMappingURL=auth.d.ts.map