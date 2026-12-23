import { describe, expect, it } from 'vitest';
import {
  LEVEL_LABELS,
  MUNICIPALITY_CODES,
  normalizePick,
  resolveRecordableCity,
} from '../src/features/map/districtPick';

describe('normalizePick 名称与编码', () => {
  it('以真实 NAME_CHN 为主，可兼容小写 name', () => {
    expect(normalizePick({ NAME_CHN: '杭州市', adcode: '330100', level: 'city' })).toMatchObject({
      name: '杭州市',
      code: '330100',
      level: 'city',
    });
    expect(normalizePick({ name: '南京市', adcode: '320100', level: 'city' })).toMatchObject({
      name: '南京市',
      code: '320100',
    });
  });

  it('NAME_CHN 为空串时回退到 name，不把空名当命中', () => {
    expect(
      normalizePick({ NAME_CHN: '  ', name: '北京市', adcode: '110000', level: 'province' }),
    ).toMatchObject({ name: '北京市' });
    expect(normalizePick({ NAME_CHN: '', adcode: '330100' })).toBeNull();
  });

  it('缺少合法名称或编码时返回 null', () => {
    expect(normalizePick(null)).toBeNull();
    expect(normalizePick({ adcode: '330100' })).toBeNull();
    expect(normalizePick({ NAME_CHN: '杭州' })).toBeNull();
    expect(normalizePick({ NAME_CHN: '杭州', adcode: 'not-a-code' })).toBeNull();
    expect(normalizePick({ NAME_CHN: '杭州', adcode: '33010' })).toBeNull();
  });

  it('读取 properties 内的字段并保留必要父市码', () => {
    expect(
      normalizePick({
        properties: { NAME_CHN: '杭州市', adcode: '330100', adcode_cit: '330100', level: 'city' },
      }),
    ).toMatchObject({ name: '杭州市', code: '330100', parentCityCode: '330100' });
    expect(normalizePick({ NAME_CHN: '杭州市', adcode: '330100' })?.parentCityCode).toBeNull();
  });

  it('未知层级归一化为 unknown，不猜测', () => {
    expect(normalizePick({ NAME_CHN: '某地', adcode: '330100', level: 'county' })).toMatchObject({
      level: 'unknown',
      rawLevel: 'county',
    });
  });
});

describe('normalizePick 外国区域拒绝', () => {
  it('SOC 非 CHN 明确拒绝', () => {
    expect(
      normalizePick({ NAME_CHN: 'Tokyo', adcode: '330100', level: 'city', SOC: 'JPN' }),
    ).toBeNull();
  });

  it('SOC 为 CHN 或缺失时接受', () => {
    expect(
      normalizePick({ NAME_CHN: '杭州市', adcode: '330100', level: 'city', SOC: 'CHN' }),
    ).not.toBeNull();
    expect(normalizePick({ NAME_CHN: '杭州市', adcode: '330100', level: 'city' })).not.toBeNull();
  });
});

describe('resolveRecordableCity 可记录判定', () => {
  it('地级市可记录，编码即城市编码', () => {
    const pick = normalizePick({ NAME_CHN: '杭州市', adcode: '330100', level: 'city' });
    expect(resolveRecordableCity(pick)).toEqual({
      recordable: true,
      cityCode: '330100',
      reason: 'city',
    });
  });

  it('直辖市按整体一座城市记录', () => {
    for (const code of MUNICIPALITY_CODES) {
      const pick = normalizePick({ NAME_CHN: '北京市', adcode: code, level: 'province' });
      expect(resolveRecordableCity(pick)).toEqual({
        recordable: true,
        cityCode: code,
        reason: 'municipality',
      });
    }
  });

  it('普通省级不可记录，绝不把省误当市', () => {
    const pick = normalizePick({ NAME_CHN: '浙江省', adcode: '330000', level: 'province' });
    expect(resolveRecordableCity(pick)).toEqual({
      recordable: false,
      cityCode: null,
      reason: 'province',
    });
  });

  it('区县不可记录，绝不把县误当市', () => {
    const pick = normalizePick({ NAME_CHN: '西湖区', adcode: '330106', level: 'district' });
    expect(resolveRecordableCity(pick)).toEqual({
      recordable: false,
      cityCode: null,
      reason: 'district',
    });
  });

  it('未知层级与空拾取不可记录', () => {
    const pick = normalizePick({ NAME_CHN: '某地', adcode: '330100', level: 'county' });
    expect(resolveRecordableCity(pick)).toEqual({
      recordable: false,
      cityCode: null,
      reason: 'unknown',
    });
    expect(resolveRecordableCity(null)).toEqual({
      recordable: false,
      cityCode: null,
      reason: 'unknown',
    });
  });

  it('层级标签完整', () => {
    expect(LEVEL_LABELS.city).toBe('地级');
    expect(LEVEL_LABELS.province).toBe('省级');
    expect(LEVEL_LABELS.district).toBe('区县');
    expect(LEVEL_LABELS.unknown).toBe('未知');
  });
});
