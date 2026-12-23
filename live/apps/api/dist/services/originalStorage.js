import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import OSS from 'ali-oss';
const OSS_TIMEOUT_MS = 30_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_FILENAME_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp|bin)$/i;
export class OriginalStorageError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'OriginalStorageError';
        this.code = code;
    }
}
/** 从照片行提取备份/导入可复用的原图引用，不含存储凭据。 */
export function originalReferenceFromPhoto(record) {
    return {
        storage: record.originalStorage,
        profileId: record.originalProfileId,
        objectKey: record.originalObjectKey,
        relativePath: record.relativeOriginal,
        bytes: record.bytes,
        sha256: record.sha256,
        contentType: record.contentType,
    };
}
function sha256(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}
function isMissingObject(error) {
    if (typeof error !== 'object' || error === null) {
        return false;
    }
    const value = error;
    return (value.status === 404 ||
        value.statusCode === 404 ||
        value.code === 'NoSuchKey' ||
        value.code === 'NoSuchKeyError' ||
        value.name === 'NoSuchKeyError' ||
        value.code === 'NotFound');
}
function safeRelativePath(value) {
    if (value.length === 0 ||
        isAbsolute(value) ||
        value.includes('\\') ||
        value.includes('\0') ||
        value.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new OriginalStorageError('INVALID_REFERENCE', '本地原图路径无效');
    }
    return value;
}
function hasForbiddenObjectKeyCharacter(value) {
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (character === '\\' ||
            (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f))) {
            return true;
        }
    }
    return false;
}
function safeObjectKey(value) {
    if (!value.startsWith('photos/') ||
        Buffer.byteLength(value, 'utf8') > 1023 ||
        hasForbiddenObjectKeyCharacter(value) ||
        value.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new OriginalStorageError('INVALID_REFERENCE', '对象原图 Key 无效');
    }
    return value;
}
function contentLength(result) {
    const headers = result.res?.headers ?? {};
    const candidate = headerValue(headers, 'content-length') ?? headerValue(result.meta ?? {}, 'content-length');
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0) {
        return candidate;
    }
    if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
        const parsed = Number(candidate);
        return Number.isSafeInteger(parsed) ? parsed : null;
    }
    return null;
}
function headerValue(headers, name) {
    const normalizedName = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === normalizedName) {
            return value;
        }
    }
    return undefined;
}
function responseEntityTag(response) {
    const value = headerValue(response?.headers ?? {}, 'etag');
    return typeof value === 'string' && value.length > 0 ? value : null;
}
function responseVersionId(response) {
    const value = headerValue(response?.headers ?? {}, 'x-oss-version-id');
    return typeof value === 'string' && value.length > 0 ? value : null;
}
function collectBounded(stream, maxBytes) {
    return new Promise((resolvePromise, rejectPromise) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const timer = setTimeout(() => {
            finish(new OriginalStorageError('UNAVAILABLE', '原图读取超时'));
            stream.destroy();
        }, OSS_TIMEOUT_MS);
        const finish = (error, value) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (error) {
                rejectPromise(error);
            }
            else {
                resolvePromise(value ?? Buffer.alloc(0));
            }
        };
        stream.on('data', (chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > maxBytes) {
                finish(new OriginalStorageError('TOO_LARGE', '对象原图超过读取上限'));
                stream.destroy();
                return;
            }
            chunks.push(buffer);
        });
        stream.once('error', (error) => {
            finish(error instanceof OriginalStorageError
                ? error
                : new OriginalStorageError('UNAVAILABLE', '对象原图读取失败'));
        });
        stream.once('end', () => finish(undefined, Buffer.concat(chunks, total)));
    });
}
function assertReadLimit(reference, maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new OriginalStorageError('INVALID_REFERENCE', '原图读取上限无效');
    }
    if (!Number.isSafeInteger(reference.bytes) || reference.bytes < 0) {
        throw new OriginalStorageError('INVALID_REFERENCE', '原图大小元数据无效');
    }
    if (!SHA256_PATTERN.test(reference.sha256)) {
        throw new OriginalStorageError('INVALID_REFERENCE', '原图 SHA-256 元数据无效');
    }
    if (reference.bytes > maxBytes) {
        throw new OriginalStorageError('TOO_LARGE', '原图超过读取上限');
    }
}
export function createOriginalStorage(config, mediaRoot, dependencies = {}) {
    const root = resolve(mediaRoot);
    let ossClient = null;
    if (config.ORIGINAL_STORAGE_BACKEND === 'oss') {
        if (!config.OSS_BUCKET ||
            !config.OSS_REGION ||
            !config.OSS_ACCESS_KEY_ID ||
            !config.OSS_ACCESS_KEY_SECRET) {
            throw new OriginalStorageError('CONFIGURATION', 'OSS 原图存储配置不完整');
        }
        const sdkOptions = {
            accessKeyId: config.OSS_ACCESS_KEY_ID,
            accessKeySecret: config.OSS_ACCESS_KEY_SECRET,
            bucket: config.OSS_BUCKET,
            region: config.OSS_REGION,
            secure: true,
            timeout: OSS_TIMEOUT_MS,
            ...(config.OSS_ENDPOINT ? { endpoint: config.OSS_ENDPOINT } : {}),
            ...(config.OSS_SECURITY_TOKEN ? { stsToken: config.OSS_SECURITY_TOKEN } : {}),
        };
        ossClient = dependencies.createOssClient
            ? dependencies.createOssClient(sdkOptions)
            : new OSS(sdkOptions);
    }
    function localPath(reference) {
        const relative = safeRelativePath(reference.relativePath);
        const absolute = resolve(root, relative);
        if (absolute !== root && !absolute.startsWith(root + sep)) {
            throw new OriginalStorageError('INVALID_REFERENCE', '本地原图路径越界');
        }
        return absolute;
    }
    function objectName(reference) {
        if (!ossClient) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        if (!reference.profileId || reference.profileId !== config.OSS_PROFILE_ID) {
            throw new OriginalStorageError('PROFILE_MISMATCH', '照片原图引用的 OSS 配置标识不匹配');
        }
        if (!reference.objectKey) {
            throw new OriginalStorageError('INVALID_REFERENCE', '对象原图缺少 Key');
        }
        return safeObjectKey(reference.objectKey);
    }
    function assertStorageShape(reference) {
        if (reference.storage === 'local') {
            if (reference.profileId !== null || reference.objectKey !== null) {
                throw new OriginalStorageError('INVALID_REFERENCE', '本地原图包含对象存储定位');
            }
            localPath(reference);
            return;
        }
        if (reference.storage !== 'object') {
            throw new OriginalStorageError('INVALID_REFERENCE', '原图存储类型无效');
        }
        objectName(reference);
    }
    async function readLocal(reference, maxBytes) {
        const path = localPath(reference);
        let info;
        try {
            info = await stat(path);
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                throw new OriginalStorageError('NOT_FOUND', '本地原图不存在');
            }
            throw new OriginalStorageError('UNAVAILABLE', '本地原图读取失败');
        }
        if (info.size > maxBytes) {
            throw new OriginalStorageError('TOO_LARGE', '本地原图超过读取上限');
        }
        let content;
        try {
            content = await collectBounded(createReadStream(path), maxBytes);
        }
        catch (error) {
            if (error instanceof OriginalStorageError) {
                throw error;
            }
            throw new OriginalStorageError('UNAVAILABLE', '本地原图读取失败');
        }
        if (content.length !== reference.bytes || sha256(content) !== reference.sha256) {
            throw new OriginalStorageError('INTEGRITY', '本地原图大小或 SHA-256 不匹配');
        }
        return content;
    }
    async function readObject(reference, maxBytes) {
        const client = ossClient;
        const key = objectName(reference);
        if (!client) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        let head;
        try {
            head = await client.head(key, { timeout: OSS_TIMEOUT_MS });
        }
        catch (error) {
            if (isMissingObject(error)) {
                throw new OriginalStorageError('NOT_FOUND', 'OSS 原图不存在');
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图核验失败');
        }
        const headBytes = contentLength(head);
        if (headBytes !== null && headBytes > maxBytes) {
            throw new OriginalStorageError('TOO_LARGE', 'OSS 原图超过读取上限');
        }
        if (headBytes !== null && headBytes !== reference.bytes) {
            throw new OriginalStorageError('INTEGRITY', 'OSS 原图大小不匹配');
        }
        let result;
        try {
            result = await client.getStream(key, { timeout: OSS_TIMEOUT_MS });
        }
        catch (error) {
            if (isMissingObject(error)) {
                throw new OriginalStorageError('NOT_FOUND', 'OSS 原图不存在');
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图读取失败');
        }
        if (!result.stream) {
            if (result.res?.status === 404) {
                throw new OriginalStorageError('NOT_FOUND', 'OSS 原图不存在');
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图读取失败');
        }
        const content = await collectBounded(result.stream, maxBytes);
        if (content.length !== reference.bytes || sha256(content) !== reference.sha256) {
            throw new OriginalStorageError('INTEGRITY', 'OSS 原图大小或 SHA-256 不匹配');
        }
        return content;
    }
    async function verifyOriginal(reference, maxBytes) {
        assertReadLimit(reference, maxBytes);
        assertStorageShape(reference);
        if (reference.storage === 'local') {
            const path = localPath(reference);
            let info;
            try {
                info = await stat(path);
            }
            catch (error) {
                if (error.code === 'ENOENT') {
                    return {
                        exists: false,
                        matches: false,
                        bytes: null,
                        sha256: null,
                        etag: null,
                        versionId: null,
                    };
                }
                throw new OriginalStorageError('UNAVAILABLE', '本地原图核验失败');
            }
            if (info.size > maxBytes) {
                return {
                    exists: true,
                    matches: false,
                    bytes: info.size,
                    sha256: null,
                    etag: null,
                    versionId: null,
                };
            }
            let content;
            try {
                content = await collectBounded(createReadStream(path), maxBytes);
            }
            catch (error) {
                if (error instanceof OriginalStorageError) {
                    throw error;
                }
                throw new OriginalStorageError('UNAVAILABLE', '本地原图核验失败');
            }
            const digest = sha256(content);
            return {
                exists: true,
                matches: content.length === reference.bytes && digest === reference.sha256,
                bytes: content.length,
                sha256: digest,
                etag: null,
                versionId: null,
            };
        }
        const client = ossClient;
        const key = objectName(reference);
        if (!client) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        let head;
        try {
            head = await client.head(key, { timeout: OSS_TIMEOUT_MS });
        }
        catch (error) {
            if (isMissingObject(error)) {
                return {
                    exists: false,
                    matches: false,
                    bytes: null,
                    sha256: null,
                    etag: null,
                    versionId: null,
                };
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图核验失败');
        }
        const headBytes = contentLength(head);
        if (headBytes !== null && headBytes > maxBytes) {
            return {
                exists: true,
                matches: false,
                bytes: headBytes,
                sha256: null,
                etag: null,
                versionId: null,
            };
        }
        if (headBytes !== null && headBytes !== reference.bytes) {
            return {
                exists: true,
                matches: false,
                bytes: headBytes,
                sha256: null,
                etag: null,
                versionId: null,
            };
        }
        let result;
        try {
            result = await client.getStream(key, { timeout: OSS_TIMEOUT_MS });
        }
        catch (error) {
            if (isMissingObject(error)) {
                return {
                    exists: false,
                    matches: false,
                    bytes: null,
                    sha256: null,
                    etag: null,
                    versionId: null,
                };
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图核验失败');
        }
        if (!result.stream) {
            return result.res?.status === 404
                ? {
                    exists: false,
                    matches: false,
                    bytes: null,
                    sha256: null,
                    etag: null,
                    versionId: null,
                }
                : {
                    exists: true,
                    matches: false,
                    bytes: null,
                    sha256: null,
                    etag: null,
                    versionId: null,
                };
        }
        const content = await collectBounded(result.stream, maxBytes);
        const digest = sha256(content);
        return {
            exists: true,
            matches: content.length === reference.bytes && digest === reference.sha256,
            bytes: content.length,
            sha256: digest,
            etag: responseEntityTag(result.res),
            versionId: responseVersionId(result.res),
        };
    }
    async function inspectOriginal(reference) {
        assertStorageShape(reference);
        if (reference.storage === 'local') {
            try {
                const info = await stat(localPath(reference));
                return { exists: true, bytes: info.size, etag: null, versionId: null };
            }
            catch (error) {
                if (error.code === 'ENOENT') {
                    return { exists: false, bytes: null, etag: null, versionId: null };
                }
                throw new OriginalStorageError('UNAVAILABLE', '本地原图元数据读取失败');
            }
        }
        const client = ossClient;
        const key = objectName(reference);
        if (!client) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        let head;
        try {
            head = await client.head(key, { timeout: OSS_TIMEOUT_MS });
        }
        catch (error) {
            if (isMissingObject(error)) {
                return { exists: false, bytes: null, etag: null, versionId: null };
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图元数据读取失败');
        }
        return {
            exists: true,
            bytes: contentLength(head),
            etag: responseEntityTag(head.res),
            versionId: responseVersionId(head.res),
        };
    }
    async function putIfAbsent(reference, content) {
        assertReadLimit(reference, Math.max(reference.bytes, 1));
        assertStorageShape(reference);
        if (content.length !== reference.bytes || sha256(content) !== reference.sha256) {
            throw new OriginalStorageError('INTEGRITY', '待写入原图大小或 SHA-256 不匹配');
        }
        if (reference.storage === 'local') {
            const target = localPath(reference);
            await mkdir(dirname(target), { recursive: true });
            const temporary = `${target}.${randomUUID()}.tmp`;
            try {
                await writeFile(temporary, content, { flag: 'wx' });
                try {
                    await link(temporary, target);
                }
                catch (error) {
                    if (error.code !== 'EEXIST') {
                        throw new OriginalStorageError('UNAVAILABLE', '本地原图写入失败');
                    }
                    const existing = await verifyOriginal(reference, Math.max(reference.bytes, 1));
                    if (!existing.matches) {
                        throw new OriginalStorageError('CONFLICT', '本地目标路径已有不同内容');
                    }
                    return 'reused';
                }
            }
            catch (error) {
                if (error instanceof OriginalStorageError) {
                    throw error;
                }
                throw new OriginalStorageError('UNAVAILABLE', '本地原图写入失败');
            }
            finally {
                try {
                    await unlink(temporary);
                }
                catch {
                    // 临时文件清理失败不改变目标文件的写入结果。
                }
            }
            const verification = await verifyOriginal(reference, Math.max(reference.bytes, 1));
            if (!verification.matches) {
                throw new OriginalStorageError('INTEGRITY', '本地原图写入后核验失败');
            }
            return 'created';
        }
        const client = ossClient;
        const key = objectName(reference);
        if (!client) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        const before = await verifyOriginal(reference, Math.max(reference.bytes, 1));
        if (before.exists) {
            if (before.matches) {
                return 'reused';
            }
            throw new OriginalStorageError('CONFLICT', 'OSS 目标 Key 已有不同内容');
        }
        try {
            await client.put(key, content, {
                timeout: OSS_TIMEOUT_MS,
                headers: {
                    'content-type': reference.contentType,
                    'x-oss-forbid-overwrite': 'true',
                },
            });
        }
        catch {
            // PUT 可能在对象已提交后因网络中断报错；读取实际字节，匹配才作为幂等成功。
            const afterFailure = await verifyOriginal(reference, Math.max(reference.bytes, 1));
            if (afterFailure.exists && afterFailure.matches) {
                return 'reused';
            }
            if (afterFailure.exists) {
                throw new OriginalStorageError('CONFLICT', 'OSS 目标 Key 已有不同内容');
            }
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图上传失败');
        }
        const afterPut = await verifyOriginal(reference, Math.max(reference.bytes, 1));
        if (afterPut.matches) {
            return 'created';
        }
        if (afterPut.exists) {
            throw new OriginalStorageError('CONFLICT', 'OSS 目标 Key 上传后内容不匹配');
        }
        throw new OriginalStorageError('UNAVAILABLE', 'OSS 原图上传后无法核验');
    }
    function signDownload(reference, filename) {
        assertStorageShape(reference);
        if (reference.storage !== 'object') {
            throw new OriginalStorageError('INVALID_REFERENCE', '本地原图无需签名下载');
        }
        if (!UUID_FILENAME_PATTERN.test(filename)) {
            throw new OriginalStorageError('INVALID_REFERENCE', '下载文件名无效');
        }
        const client = ossClient;
        const key = objectName(reference);
        if (!client) {
            throw new OriginalStorageError('CONFIGURATION', '未启用 OSS 原图存储配置');
        }
        const url = client.signatureUrl(key, {
            expires: config.OSS_SIGNED_URL_TTL_SECONDS,
            method: 'GET',
            response: {
                'content-disposition': `attachment; filename="${filename}"`,
                'cache-control': 'private,no-store',
            },
        });
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 未返回有效下载地址');
        }
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
            throw new OriginalStorageError('UNAVAILABLE', 'OSS 下载地址未使用安全 HTTPS');
        }
        return url;
    }
    return {
        readOriginal: async (reference, maxBytes) => {
            assertReadLimit(reference, maxBytes);
            assertStorageShape(reference);
            return reference.storage === 'local'
                ? readLocal(reference, maxBytes)
                : readObject(reference, maxBytes);
        },
        verifyOriginal,
        inspectOriginal,
        putIfAbsent,
        signDownload,
    };
}
//# sourceMappingURL=originalStorage.js.map