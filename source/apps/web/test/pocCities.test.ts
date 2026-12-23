import { describe, expect, it } from 'vitest';
import {
  findPocCity,
  POC_CITY_INDEX,
  POC_CITY_KIND_LABELS,
  searchPocCities,
} from '../src/features/map/pocCities';

describe('本地试验索引', () => {
  it('包含约定的十二个人工试验标识', () => {
    const codes = POC_CITY_INDEX.map((city) => city.code);
    expect(codes).toEqual([
      '330100',
      '320100',
      '110000',
      '310000',
      '222400',
      '542500',
      '152500',
      '419001',
      '429021',
      '810000',
      '820000',
      '710000',
    ]);
  });

  it('普通城市杭州/南京/北京标记为已验证，其余明确未验证', () => {
    expect(findPocCity('330100')?.verified).toBe(true);
    expect(findPocCity('320100')?.verified).toBe(true);
    expect(findPocCity('110000')?.verified).toBe(true);
    expect(findPocCity('222400')?.verified).toBe(false);
  });

  it('每个类别都有中文说明', () => {
    for (const city of POC_CITY_INDEX) {
      expect(POC_CITY_KIND_LABELS[city.kind]).toBeTruthy();
    }
  });
});

describe('searchPocCities 本地筛选', () => {
  it('空查询返回空数组，不返回全量', () => {
    expect(searchPocCities('')).toEqual([]);
    expect(searchPocCities('   ')).toEqual([]);
  });

  it('按名称、编码与备注筛选', () => {
    expect(searchPocCities('杭州').map((city) => city.code)).toEqual(['330100']);
    expect(searchPocCities('330100').map((city) => city.name)).toEqual(['杭州']);
    expect(searchPocCities('延边').map((city) => city.code)).toEqual(['222400']);
    expect(searchPocCities('朝鲜族').map((city) => city.code)).toEqual(['222400']);
  });

  it('无匹配返回空数组', () => {
    expect(searchPocCities('不存在的地方')).toEqual([]);
    expect(searchPocCities('999999')).toEqual([]);
  });

  it('可注入自定义集合', () => {
    const custom = [{ code: '000001', name: '测试', kind: 'city' as const, verified: false }];
    expect(searchPocCities('测试', custom).map((city) => city.code)).toEqual(['000001']);
  });
});

describe('findPocCity', () => {
  it('按编码精确匹配，非法或未收录返回 null', () => {
    expect(findPocCity(' 330100 ')?.name).toBe('杭州');
    expect(findPocCity('999999')).toBeNull();
    expect(findPocCity('')).toBeNull();
  });
});
