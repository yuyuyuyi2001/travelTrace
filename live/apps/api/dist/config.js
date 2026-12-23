import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
/**
 * 环境配置契约。真实值只来自被 .gitignore 忽略的根目录 .env.local。
 * 所有键都带安全默认值，因此缺少地图配置时服务仍可启动。
 */
const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);
/** 布尔值：只接受明确的真/假写法，非法值直接报错而非静默转为 false。 */
const booleanish = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = value.trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) {
        return true;
    }
    if (FALSE_VALUES.has(normalized)) {
        return false;
    }
    ctx.addIssue({
        code: 'custom',
        message: '布尔值无效：只接受 true/false/1/0/yes/no/on/off',
    });
    return false;
});
/** 空字符串视为“未配置”，避免 .env.example 的空占位被当成有效值。 */
const optionalNonEmpty = z.preprocess((value) => {
    if (typeof value === 'string' && value.trim() === '') {
        return undefined;
    }
    return value;
}, z.string().trim().min(1).optional());
/** 本阶段只允许 loopback 监听地址。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
/**
 * 解析为 http/https origin。要求严格等于 URL.origin：
 * 从而拒绝 userinfo、路径、query、hash 以及无效 URL（含默认端口规范化差异）。
 */
function parseHttpOrigin(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return null;
    }
    if (url.username !== '' || url.password !== '') {
        return null;
    }
    if (url.origin !== value) {
        return null;
    }
    return url;
}
/** OSS endpoint 只能是完整 HTTPS origin，避免凭据被发送到任意路径或主机。 */
function parseHttpsOrigin(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
        return null;
    }
    return url.origin === value ? url : null;
}
export const configSchema = z
    .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    /**
     * 容器/自托管显式开关，默认 false。
     * 仅当显式为 true 时才允许 API_HOST=0.0.0.0（容器内网监听，由 Caddy 反代，
     * 不对宿主直接暴露端口）。默认仍严格只接受 loopback，绝不为方便部署放宽。
     */
    CONTAINER_MODE: booleanish.default(false),
    PUBLIC_ORIGIN: z
        .string()
        .min(1)
        .default('http://localhost:5173')
        .refine((value) => parseHttpOrigin(value) !== null, {
        message: 'PUBLIC_ORIGIN 必须是有效的 http/https origin，不含 userinfo、路径、query 或 hash',
    }),
    AMAP_WEB_JS_KEY: optionalNonEmpty,
    AMAP_SECURITY_JSCODE: optionalNonEmpty,
    AMAP_SERVICE_PATH: z
        .string()
        .default('/_AMapService')
        .refine((value) => value === '/_AMapService', {
        message: 'AMAP_SERVICE_PATH 固定为 /_AMapService，不接受自定义前缀',
    }),
    SESSION_COOKIE_SECURE: booleanish.default(false),
    /**
     * 用户指定的 HTTP 8080 临时预览开关，默认 false。
     * 只在 production 下与 PUBLIC_ORIGIN=http://... 且 SESSION_COOKIE_SECURE=false
     * 四项明确配合时允许；否则按正式 HTTPS 约束拒绝，默认不静默降级。
     */
    HTTP_PREVIEW_ALLOW: booleanish.default(false),
    DATA_DIR: z.string().min(1).default('./data'),
    MEDIA_DIR: z.string().min(1).default('./storage/media'),
    BACKUP_DIR: z.string().min(1).default('./backups'),
    MEDIA_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
    PHOTO_MAX_BYTES: z.coerce.number().int().positive().default(31457280),
    PHOTO_MAX_PIXELS: z.coerce.number().int().positive().default(60000000),
    ORIGINAL_STORAGE_BACKEND: z.enum(['local', 'oss']).default('local'),
    OSS_PROFILE_ID: optionalNonEmpty.default('photos-primary'),
    OSS_BUCKET: optionalNonEmpty,
    OSS_REGION: optionalNonEmpty,
    OSS_ENDPOINT: optionalNonEmpty,
    OSS_ACCESS_KEY_ID: optionalNonEmpty,
    OSS_ACCESS_KEY_SECRET: optionalNonEmpty,
    OSS_SECURITY_TOKEN: optionalNonEmpty,
    OSS_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
})
    .superRefine((value, ctx) => {
    // 监听地址：默认只允许 loopback；只有显式 CONTAINER_MODE=true 才允许 0.0.0.0。
    const hostAllowed = LOOPBACK_HOSTS.has(value.API_HOST) ||
        (value.CONTAINER_MODE && value.API_HOST === '0.0.0.0');
    if (!hostAllowed) {
        ctx.addIssue({
            code: 'custom',
            path: ['API_HOST'],
            message: value.CONTAINER_MODE
                ? 'CONTAINER_MODE=true 时 API_HOST 只接受 loopback 或 0.0.0.0'
                : 'API_HOST 默认只接受 loopback（127.0.0.1 / ::1 / localhost）；容器内网需显式 CONTAINER_MODE=true',
        });
    }
    if (value.ORIGINAL_STORAGE_BACKEND === 'oss') {
        const requiredOssFields = [
            ['OSS_BUCKET', value.OSS_BUCKET],
            ['OSS_REGION', value.OSS_REGION],
            ['OSS_ACCESS_KEY_ID', value.OSS_ACCESS_KEY_ID],
            ['OSS_ACCESS_KEY_SECRET', value.OSS_ACCESS_KEY_SECRET],
        ];
        for (const [field, fieldValue] of requiredOssFields) {
            if (!fieldValue) {
                ctx.addIssue({
                    code: 'custom',
                    path: [field],
                    message: `${field} 在 OSS 原图存储模式下必填`,
                });
            }
        }
        if (value.OSS_REGION && !/^oss-[a-z0-9-]+$/.test(value.OSS_REGION)) {
            ctx.addIssue({
                code: 'custom',
                path: ['OSS_REGION'],
                message: 'OSS_REGION 格式无效',
            });
        }
        if (value.OSS_BUCKET && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value.OSS_BUCKET)) {
            ctx.addIssue({
                code: 'custom',
                path: ['OSS_BUCKET'],
                message: 'OSS_BUCKET 格式无效',
            });
        }
        if (value.OSS_ENDPOINT && parseHttpsOrigin(value.OSS_ENDPOINT) === null) {
            ctx.addIssue({
                code: 'custom',
                path: ['OSS_ENDPOINT'],
                message: 'OSS_ENDPOINT 必须是无路径、无凭据的 HTTPS origin',
            });
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.OSS_PROFILE_ID)) {
            ctx.addIssue({
                code: 'custom',
                path: ['OSS_PROFILE_ID'],
                message: 'OSS_PROFILE_ID 格式无效',
            });
        }
    }
    if (value.NODE_ENV !== 'production') {
        return;
    }
    const origin = parseHttpOrigin(value.PUBLIC_ORIGIN);
    if (value.HTTP_PREVIEW_ALLOW) {
        // 显式 HTTP 预览：必须同时是 http origin 且关闭 Secure，缺一即拒绝。
        if (origin && origin.protocol !== 'http:') {
            ctx.addIssue({
                code: 'custom',
                path: ['PUBLIC_ORIGIN'],
                message: 'HTTP_PREVIEW_ALLOW=true 时 PUBLIC_ORIGIN 必须使用 http',
            });
        }
        if (value.SESSION_COOKIE_SECURE) {
            ctx.addIssue({
                code: 'custom',
                path: ['SESSION_COOKIE_SECURE'],
                message: 'HTTP_PREVIEW_ALLOW=true 时 SESSION_COOKIE_SECURE 必须为 false',
            });
        }
        return;
    }
    // 默认正式约束：HTTPS origin + Secure Cookie，不能静默降级。
    if (!value.SESSION_COOKIE_SECURE) {
        ctx.addIssue({
            code: 'custom',
            path: ['SESSION_COOKIE_SECURE'],
            message: '生产环境必须设置 SESSION_COOKIE_SECURE=true',
        });
    }
    if (origin && origin.protocol !== 'https:') {
        ctx.addIssue({
            code: 'custom',
            path: ['PUBLIC_ORIGIN'],
            message: '生产环境 PUBLIC_ORIGIN 必须使用 https',
        });
    }
});
export class ConfigError extends Error {
    code = 'INVALID_CONFIG';
    issues;
    constructor(issues) {
        super(`配置校验失败：${issues.map((issue) => `${issue.path}: ${issue.message}`).join('；')}`);
        this.name = 'ConfigError';
        this.issues = issues;
    }
}
/** 从模块文件位置向上查找仓库根目录，避免受启动工作目录影响。 */
export function findRepoRoot(startDir = dirname(fileURLToPath(import.meta.url))) {
    let current = startDir;
    for (let depth = 0; depth < 12; depth += 1) {
        if (existsSync(join(current, 'package.json')) && existsSync(join(current, '.env.example'))) {
            return current;
        }
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return startDir;
}
/** 依次尝试根目录 .env.local 与 .env，加载第一个存在的文件到 process.env。 */
export function loadEnvFiles(repoRoot) {
    for (const candidate of ['.env.local', '.env']) {
        const file = join(repoRoot, candidate);
        if (existsSync(file)) {
            process.loadEnvFile(file);
            return file;
        }
    }
    return null;
}
export function parseConfig(raw = process.env) {
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
        throw new ConfigError(parsed.error.issues.map((issue) => ({
            path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
            message: issue.message,
        })));
    }
    const value = parsed.data;
    const webJsKey = value.AMAP_WEB_JS_KEY;
    const securityJscode = value.AMAP_SECURITY_JSCODE;
    return {
        ...value,
        isProduction: value.NODE_ENV === 'production',
        amap: {
            webJsKey,
            securityJscode,
            servicePath: value.AMAP_SERVICE_PATH,
            configured: Boolean(webJsKey && securityJscode),
        },
    };
}
/** 读取根目录 .env.local（或 .env）并校验，返回最终配置。 */
export function createConfig(env = process.env) {
    loadEnvFiles(findRepoRoot());
    return parseConfig(env);
}
export function describeConfigError(error) {
    if (error instanceof ConfigError) {
        return [
            '环境配置无效，无法启动 API：',
            ...error.issues.map((issue) => `  - ${issue.path}: ${issue.message}`),
            '请检查根目录 .env.local（字段说明见 .env.example）。',
        ].join('\n');
    }
    return `启动失败：${error instanceof Error ? error.message : String(error)}`;
}
//# sourceMappingURL=config.js.map