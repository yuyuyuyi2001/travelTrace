import { describe, expect, it } from 'vitest';
import {
  createStatusLookup,
  extractDistrictCode,
  MAP_STATUSES,
  normalizeDistrictCode,
  resolveDistrictStatus,
  resolveFillColor,
  STATUS_TOKENS,
} from '../src/features/map/districtStatus';

describe('五状态与 Token', () => {
  it('恰好包含五种状态', () => {
    expect([...MAP_STATUSES]).toEqual([
      'unvisited',
      'passed',
      'visited',
      'short-stay',
      'long-stay',
    ]);
  });

  it('每种状态都有中文标签与 UI_UX_SPEC 颜色', () => {
    expect(STATUS_TOKENS.unvisited).toEqual({ label: '未到访', fill: '#D5DBD0', stroke: '#C3CBBE' });
    expect(STATUS_TOKENS.passed.fill).toBe('#BCD0B5');
    expect(STATUS_TOKENS.visited.fill).toBe('#6A8561');
    expect(STATUS_TOKENS['short-stay'].fill).toBe('#3B5D47');
    expect(STATUS_TOKENS['long-stay'].fill).toBe('#40556E');
  });
});

describe('行政区编码归一化', () => {
  it('接受 6 位数字字符串并去除空白', () => {
    expect(normalizeDistrictCode('330100')).toBe('330100');
    expect(normalizeDistrictCode(' 320100 ')).toBe('320100');
  });

  it('接受有限数字', () => {
    expect(normalizeDistrictCode(330100)).toBe('330100');
  });

  it('绝不截断或推断特殊单位', () => {
    expect(normalizeDistrictCode('419001')).toBe('419001');
    expect(normalizeDistrictCode('429021')).toBe('429021');
  });

  it('特殊编码的数值形态同样不截断', () => {
    expect(normalizeDistrictCode(419001)).toBe('419001');
    expect(normalizeDistrictCode(429021)).toBe('429021');
  });

  it('拒绝小数与 Infinity，绝不静默取整', () => {
    expect(normalizeDistrictCode(330100.5)).toBeNull();
    expect(normalizeDistrictCode(-330100.5)).toBeNull();
    expect(normalizeDistrictCode(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizeDistrictCode(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it('拒绝非 6 位、非数字与非法输入', () => {
    expect(normalizeDistrictCode('33010')).toBeNull();
    expect(normalizeDistrictCode('3301000')).toBeNull();
    expect(normalizeDistrictCode('abc')).toBeNull();
    expect(normalizeDistrictCode('')).toBeNull();
    expect(normalizeDistrictCode(null)).toBeNull();
    expect(normalizeDistrictCode(undefined)).toBeNull();
    expect(normalizeDistrictCode({})).toBeNull();
    expect(normalizeDistrictCode(Number.NaN)).toBeNull();
  });
});

describe('市编码候选提取', () => {
  it('只从真实 props 的明确字段读取', () => {
    expect(extractDistrictCode({ adcode: '330100' })).toBe('330100');
    expect(extractDistrictCode({ adcode_c: '320100' })).toBe('320100');
    expect(extractDistrictCode({ properties: { adcode: '110000' } })).toBe('110000');
  });

  it('无匹配字段时返回 null，不猜测', () => {
    expect(extractDistrictCode({})).toBeNull();
    expect(extractDistrictCode({ name: '杭州', SOC: 'CHN' })).toBeNull();
    expect(extractDistrictCode({ adcode: 'not-a-code' })).toBeNull();
    expect(extractDistrictCode(null)).toBeNull();
  });
});

describe('状态查表与填充色', () => {
  const lookup = createStatusLookup([
    ['330100', 'visited'],
    ['320100', 'passed'],
    ['110000', 'long-stay'],
  ]);

  it('按编码返回对应状态，未知保持未到访', () => {
    expect(resolveDistrictStatus({ adcode: '330100' }, lookup).status).toBe('visited');
    expect(resolveDistrictStatus({ adcode: '999999' }, lookup).status).toBe('unvisited');
    expect(resolveDistrictStatus({ name: '未知' }, lookup).status).toBe('unvisited');
  });

  it('fill 颜色来自 Token 表', () => {
    expect(resolveFillColor({ adcode: '330100' }, lookup)).toBe(STATUS_TOKENS.visited.fill);
    expect(resolveFillColor({ adcode: '320100' }, lookup)).toBe(STATUS_TOKENS.passed.fill);
    expect(resolveFillColor({ adcode: '110000' }, lookup)).toBe(STATUS_TOKENS['long-stay'].fill);
    expect(resolveFillColor({ adcode: '888888' }, lookup)).toBe(STATUS_TOKENS.unvisited.fill);
  });

  it('createStatusLookup 忽略非法编码', () => {
    const built = createStatusLookup([['abc', 'visited']]);
    expect(built.size).toBe(0);
  });
});
