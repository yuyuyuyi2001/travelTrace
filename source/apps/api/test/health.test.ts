import { afterAll, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';

const app = buildServer({ config: parseConfig({ NODE_ENV: 'test' }), logger: false });

afterAll(async () => {
  await app.close();
});

describe('健康探测', () => {
  it('GET /api/v1/health/live 返回存活状态且不缓存', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/health/live' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      data: { status: 'ok', service: 'mytravel-api' },
    });
  });

  it('GET /api/v1/health/ready 只声明底座能力，不声明数据库就绪', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const payload = response.json() as {
      data: { status: string; checks: Record<string, unknown> };
    };
    expect(payload.data.status).toBe('ready');
    expect(payload.data.checks).toEqual({ config: 'ok', amap: 'missing' });
    expect(payload.data.checks.database).toBeUndefined();
  });
});
