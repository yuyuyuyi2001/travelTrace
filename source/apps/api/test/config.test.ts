import { describe, expect, it } from 'vitest';
import { ConfigError, describeConfigError, parseConfig } from '../src/config.js';

describe('parseConfig', () => {
  it('使用安全默认值，缺地图配置仍可解析', () => {
    const config = parseConfig({});
    expect(config.NODE_ENV).toBe('development');
    expect(config.API_HOST).toBe('127.0.0.1');
    expect(config.API_PORT).toBe(3000);
    expect(config.isProduction).toBe(false);
    expect(config.amap.configured).toBe(false);
    expect(config.amap.webJsKey).toBeUndefined();
    expect(config.amap.servicePath).toBe('/_AMapService');
  });

  it('把空字符串地图配置视为未配置', () => {
    const config = parseConfig({ AMAP_WEB_JS_KEY: '   ', AMAP_SECURITY_JSCODE: '' });
    expect(config.amap.webJsKey).toBeUndefined();
    expect(config.amap.securityJscode).toBeUndefined();
    expect(config.amap.configured).toBe(false);
  });

  it('完整地图配置时标记为 configured', () => {
    const config = parseConfig({
      AMAP_WEB_JS_KEY: 'test-web-key',
      AMAP_SECURITY_JSCODE: 'test-jscode',
    });
    expect(config.amap.configured).toBe(true);
    expect(config.amap.webJsKey).toBe('test-web-key');
    expect(config.amap.securityJscode).toBe('test-jscode');
  });

  it('执行类型转换（端口、布尔值）', () => {
    const config = parseConfig({ API_PORT: '8080', SESSION_COOKIE_SECURE: 'true' });
    expect(config.API_PORT).toBe(8080);
    expect(config.SESSION_COOKIE_SECURE).toBe(true);
  });

  it('接受明确写法与大小写布尔值', () => {
    expect(parseConfig({ SESSION_COOKIE_SECURE: 'TRUE' }).SESSION_COOKIE_SECURE).toBe(true);
    expect(parseConfig({ SESSION_COOKIE_SECURE: '0' }).SESSION_COOKIE_SECURE).toBe(false);
    expect(parseConfig({ SESSION_COOKIE_SECURE: 'no' }).SESSION_COOKIE_SECURE).toBe(false);
  });

  it('拒绝非法布尔值而非静默转为 false', () => {
    expect(() => parseConfig({ SESSION_COOKIE_SECURE: 'maybe' })).toThrow(ConfigError);
    expect(() => parseConfig({ SESSION_COOKIE_SECURE: '2' })).toThrow(ConfigError);
  });

  it('布尔值错误信息不回显原始值', () => {
    const secret = 'synthetic-secret-boolean-value';
    let error: unknown;
    try {
      parseConfig({ SESSION_COOKIE_SECURE: secret });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const configError = error as ConfigError;
    expect(configError.message).not.toContain(secret);
    expect(configError.issues.map((issue) => issue.message).join('\n')).not.toContain(secret);
    expect(describeConfigError(configError)).not.toContain(secret);
  });

  it('拒绝无效端口', () => {
    expect(() => parseConfig({ API_PORT: 'not-a-port' })).toThrow(ConfigError);
  });

  it('拒绝非法 NODE_ENV', () => {
    expect(() => parseConfig({ NODE_ENV: 'staging' })).toThrow(ConfigError);
  });

  it('API_HOST 只接受 loopback', () => {
    expect(parseConfig({ API_HOST: '127.0.0.1' }).API_HOST).toBe('127.0.0.1');
    expect(parseConfig({ API_HOST: '::1' }).API_HOST).toBe('::1');
    expect(parseConfig({ API_HOST: 'localhost' }).API_HOST).toBe('localhost');
    expect(() => parseConfig({ API_HOST: '0.0.0.0' })).toThrow(ConfigError);
    expect(() => parseConfig({ API_HOST: '192.168.1.10' })).toThrow(ConfigError);
  });

  it('AMAP_SERVICE_PATH 固定为 /_AMapService', () => {
    expect(parseConfig({ AMAP_SERVICE_PATH: '/_AMapService' }).amap.servicePath).toBe(
      '/_AMapService',
    );
    for (const bad of ['/custom', '/_AMapService/', '//_AMapService', '/_AMapService*', '/_AMapS..']) {
      expect(() => parseConfig({ AMAP_SERVICE_PATH: bad })).toThrow(ConfigError);
    }
  });

  it('PUBLIC_ORIGIN 必须是有效的 http/https origin', () => {
    expect(parseConfig({ PUBLIC_ORIGIN: 'http://localhost:5173' }).PUBLIC_ORIGIN).toBe(
      'http://localhost:5173',
    );
    expect(parseConfig({ PUBLIC_ORIGIN: 'https://example.com' }).PUBLIC_ORIGIN).toBe(
      'https://example.com',
    );

    for (const bad of [
      'not a url',
      'ftp://example.com',
      'https://example.com/app',
      'https://example.com/?q=1',
      'https://example.com/#frag',
      'https://user:pass@example.com',
    ]) {
      expect(() => parseConfig({ PUBLIC_ORIGIN: bad })).toThrow(ConfigError);
    }
  });

  it('拒绝生产环境的不安全值', () => {
    try {
      parseConfig({
        NODE_ENV: 'production',
        SESSION_COOKIE_SECURE: 'false',
        PUBLIC_ORIGIN: 'http://localhost:5173',
      });
      throw new Error('应当抛出 ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const paths = (error as ConfigError).issues.map((issue) => issue.path);
      expect(paths).toContain('SESSION_COOKIE_SECURE');
      expect(paths).toContain('PUBLIC_ORIGIN');
    }
  });

  it('接受生产环境的安全值', () => {
    const config = parseConfig({
      NODE_ENV: 'production',
      SESSION_COOKIE_SECURE: 'true',
      PUBLIC_ORIGIN: 'https://example.com',
    });
    expect(config.isProduction).toBe(true);
  });
});

describe('CONTAINER_MODE 容器模式', () => {
  it('默认 false，且默认仍严格只接受 loopback', () => {
    const config = parseConfig({});
    expect(config.CONTAINER_MODE).toBe(false);
    expect(config.API_HOST).toBe('127.0.0.1');
    expect(() => parseConfig({ API_HOST: '0.0.0.0' })).toThrow(ConfigError);
    expect(() => parseConfig({ CONTAINER_MODE: 'false', API_HOST: '0.0.0.0' })).toThrow(ConfigError);
  });

  it('仅显式 CONTAINER_MODE=true 时允许 0.0.0.0，loopback 仍可用', () => {
    const container = parseConfig({ CONTAINER_MODE: 'true', API_HOST: '0.0.0.0' });
    expect(container.CONTAINER_MODE).toBe(true);
    expect(container.API_HOST).toBe('0.0.0.0');
    expect(parseConfig({ CONTAINER_MODE: 'true', API_HOST: '127.0.0.1' }).API_HOST).toBe('127.0.0.1');
  });

  it('CONTAINER_MODE=true 仍拒绝其它非内网地址', () => {
    expect(() => parseConfig({ CONTAINER_MODE: 'true', API_HOST: '192.168.1.10' })).toThrow(
      ConfigError,
    );
    expect(() => parseConfig({ CONTAINER_MODE: 'true', API_HOST: '10.0.0.5' })).toThrow(ConfigError);
  });

  it('容器模式不改变生产 HTTPS/Secure 要求', () => {
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        CONTAINER_MODE: 'true',
        API_HOST: '0.0.0.0',
        SESSION_COOKIE_SECURE: 'false',
        PUBLIC_ORIGIN: 'http://localhost:5173',
      }),
    ).toThrow(ConfigError);

    const safe = parseConfig({
      NODE_ENV: 'production',
      CONTAINER_MODE: 'true',
      API_HOST: '0.0.0.0',
      SESSION_COOKIE_SECURE: 'true',
      PUBLIC_ORIGIN: 'https://travel.example.com',
    });
    expect(safe.isProduction).toBe(true);
    expect(safe.API_HOST).toBe('0.0.0.0');
  });

  it('拒绝非法 CONTAINER_MODE 值', () => {
    expect(() => parseConfig({ CONTAINER_MODE: 'maybe' })).toThrow(ConfigError);
  });
});
