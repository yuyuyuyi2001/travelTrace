import { describe, expect, it } from 'vitest';
import {
  AMAP_SERVICE_PATH,
  AmapServiceHostError,
  resolveServiceHost,
} from '../src/features/map/amapAdapter';

describe('resolveServiceHost 同源固定路径校验', () => {
  it('相对固定路径与当前源组合为绝对地址', () => {
    expect(resolveServiceHost('/_AMapService', 'https://example.test')).toBe(
      'https://example.test/_AMapService',
    );
    expect(resolveServiceHost(' /_AMapService ', 'https://example.test/')).toBe(
      'https://example.test/_AMapService',
    );
  });

  it('绝对地址必须同源且路径一致', () => {
    expect(resolveServiceHost('https://example.test/_AMapService', 'https://example.test')).toBe(
      'https://example.test/_AMapService',
    );
    expect(resolveServiceHost('https://example.test/_AMapService/', 'https://example.test')).toBe(
      'https://example.test/_AMapService',
    );
  });

  it('跨源绝对地址被拒绝，错误不含原值', () => {
    const bad = 'https://evil.invalid/_AMapService';
    let error: unknown;
    try {
      resolveServiceHost(bad, 'https://example.test');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AmapServiceHostError);
    expect((error as Error).message).toBe('地图代理地址配置无效。');
    expect((error as Error).message).not.toContain('evil.invalid');
  });

  it('其他路径被拒绝，错误不含原值', () => {
    for (const bad of ['/api', '/_AMapService/extra', 'https://example.test/other']) {
      let error: unknown;
      try {
        resolveServiceHost(bad, 'https://example.test');
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AmapServiceHostError);
      expect((error as Error).message).not.toContain(bad);
    }
  });

  it('空地址被拒绝', () => {
    expect(() => resolveServiceHost('   ', 'https://example.test')).toThrow(AmapServiceHostError);
  });

  it('缺少当前源时相对路径仍返回固定路径', () => {
    expect(resolveServiceHost('/_AMapService', '')).toBe(AMAP_SERVICE_PATH);
  });
});
