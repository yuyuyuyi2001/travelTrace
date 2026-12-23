import { describe, expect, it } from 'vitest';
import { runtimeConfigSchema } from '@mytravel/shared';
import { parseConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';

const SECRET = 'test-jscode-should-not-leak';

describe('GET /api/v1/runtime-config', () => {
  it('配置完整时返回 Web Key 与 serviceHost，且不泄露安全密钥', async () => {
    const app = buildServer({
      config: parseConfig({
        NODE_ENV: 'test',
        AMAP_WEB_JS_KEY: 'test-web-key',
        AMAP_SECURITY_JSCODE: SECRET,
      }),
      logger: false,
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/runtime-config' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    const parsed = runtimeConfigSchema.parse(response.json());
    expect(parsed.data.amap.configured).toBe(true);
    expect(parsed.data.amap.status).toBe('configured');
    expect(parsed.data.amap.webJsKey).toBe('test-web-key');
    expect(parsed.data.amap.securityJscodeConfigured).toBe(true);
    expect(parsed.data.amap.serviceHost).toBe('/_AMapService');

    // 安全密钥值绝不出现，且响应不含可回读密钥的字段名。
    expect(response.body).not.toContain(SECRET);
    expect(response.body).not.toContain('securityJscode"');

    await app.close();
  });

  it('缺配置时返回 missing，不伪造就绪地图', async () => {
    const app = buildServer({ config: parseConfig({ NODE_ENV: 'test' }), logger: false });

    const response = await app.inject({ method: 'GET', url: '/api/v1/runtime-config' });
    expect(response.headers['cache-control']).toBe('no-store');
    const parsed = runtimeConfigSchema.parse(response.json());
    expect(parsed.data.amap.configured).toBe(false);
    expect(parsed.data.amap.status).toBe('missing');
    expect(parsed.data.amap.webJsKey).toBeNull();
    expect(parsed.data.amap.securityJscodeConfigured).toBe(false);

    await app.close();
  });
});
