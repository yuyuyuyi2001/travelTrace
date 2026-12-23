import { describe, expect, it } from 'vitest';
import { serializeError, serializeRequest, serializeResponse } from '../src/logger.js';

const SECRET = 'super-secret-jscode-value';

describe('安全日志序列化', () => {
  it('请求日志只保留 method 与 path，去掉 query 与 header', () => {
    const serialized = serializeRequest({
      method: 'GET',
      url: `/_AMapService/v4/map/styles?key=${SECRET}&jscode=${SECRET}`,
      headers: { authorization: `Bearer ${SECRET}` },
      query: { key: SECRET },
    });

    expect(serialized).toEqual({ method: 'GET', path: '/_AMapService/v4/map/styles' });
    expect(JSON.stringify(serialized)).not.toContain(SECRET);
  });

  it('异常日志使用稳定 message/stack，保留合法 code/type，且不泄露原始信息', () => {
    const error = Object.assign(new Error(`boom ${SECRET}`), {
      code: 'AMAP_TEST',
      name: 'TypeError',
    });

    const serialized = serializeError(error);
    expect(serialized.code).toBe('AMAP_TEST');
    expect(serialized.type).toBe('TypeError');
    expect(serialized.message).toBe('内部错误（详情已省略）');
    expect(serialized.stack).toBe('');
    expect(JSON.stringify(serialized)).not.toContain(SECRET);
  });

  it('稳定字段不携带动态秘密', () => {
    const error = Object.assign(new Error('x'), { code: SECRET, name: SECRET });

    const serialized = serializeError(error);
    expect(serialized.code).toBe('INTERNAL_ERROR');
    expect(serialized.type).toBe('Error');
    expect(JSON.stringify(serialized)).not.toContain(SECRET);
  });

  it('响应日志只保留状态码', () => {
    expect(serializeResponse({ statusCode: 200 })).toEqual({ statusCode: 200 });
    expect(serializeResponse({})).toEqual({ statusCode: 0 });
  });
});
