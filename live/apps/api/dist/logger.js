/**
 * 安全日志序列化器。
 * - 请求只记录 method 与 path（去掉 query），避免密钥/参数进入日志。
 * - 异常只记录稳定 code 与类型，不打印上游 URL、堆栈或消息体。
 * - 稳定字段只允许保守 token 形状，避免把动态秘密带进 code/type。
 */
/** 只允许字母开头、字母数字下划线，长度受限，避免动态秘密进入稳定字段。 */
const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
function safeToken(value, fallback) {
    return typeof value === 'string' && SAFE_TOKEN.test(value) ? value : fallback;
}
export function serializeRequest(request) {
    const value = (request ?? {});
    const method = typeof value.method === 'string' ? value.method : 'UNKNOWN';
    const rawUrl = typeof value.url === 'string' ? value.url : '';
    const queryIndex = rawUrl.indexOf('?');
    const path = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    return { method, path };
}
export function serializeResponse(reply) {
    const value = (reply ?? {});
    return {
        statusCode: typeof value.statusCode === 'number' ? value.statusCode : 0,
    };
}
/**
 * 异常序列化：message/stack 用固定稳定说明与空字符串，
 * 绝不回显原始 error.message/stack、URL 或任何秘密。
 */
export function serializeError(error) {
    const value = (error ?? {});
    return {
        code: safeToken(value.code, 'INTERNAL_ERROR'),
        type: safeToken(value.name, 'Error'),
        message: '内部错误（详情已省略）',
        stack: '',
    };
}
export function createLoggerOptions(level) {
    return {
        level,
        serializers: {
            req: serializeRequest,
            res: serializeResponse,
            err: serializeError,
        },
    };
}
//# sourceMappingURL=logger.js.map