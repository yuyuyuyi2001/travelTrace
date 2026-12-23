import { z } from 'zod';

/**
 * 认证相关共享契约：登录输入、会话 DTO 与统一错误响应。
 * 前端与后端共用同一 schema，避免两处规则漂移。
 */

/** 用户名规范化后：3–64 位 ASCII 字母数字与 . _ @ -。 */
const USERNAME_PATTERN = /^[a-z0-9._@-]{3,64}$/;

/**
 * 用户名：先 trim 再去空白后转小写，再校验字符集与长度。
 * 规范化后的值即服务端存储/比对使用的用户名。
 */
export const usernameSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .refine((value) => USERNAME_PATTERN.test(value), {
    message: '用户名需为 3–64 位字母数字或 . _ @ -',
  });

/** 密码：12–128 字符，不做 trim（前后空白属于密码内容）。 */
export const passwordSchema = z
  .string()
  .min(12, '密码至少 12 个字符')
  .max(128, '密码最多 128 个字符');

/** 登录输入：严格对象，未知字段直接拒绝。 */
export const loginInputSchema = z.strictObject({
  username: usernameSchema,
  password: passwordSchema,
});

export type LoginInput = z.infer<typeof loginInputSchema>;

/** 会话用户摘要：只含 id 与规范化用户名，不含密码/哈希。 */
export const sessionUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
});

export type SessionUser = z.infer<typeof sessionUserSchema>;

/** ISO8601 时间字符串（可被 Date.parse 解析）。 */
const isoDateTimeSchema = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: '必须是 ISO8601 时间字符串',
  });

/** 会话 DTO：HTTP 成功响应体中的 data 字段。 */
export const sessionDtoSchema = z.object({
  user: sessionUserSchema,
  csrfToken: z.string().min(1),
  expiresAt: isoDateTimeSchema,
});

export type SessionDto = z.infer<typeof sessionDtoSchema>;

/** 成功响应包装 `{ data: DTO }`。 */
export const sessionResponseSchema = z.object({
  data: sessionDtoSchema,
});

export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/** 统一错误响应 `{ error: { code, message, requestId } }`。 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().min(1),
  }),
});

export type ApiErrorResponse = z.infer<typeof apiErrorSchema>;
