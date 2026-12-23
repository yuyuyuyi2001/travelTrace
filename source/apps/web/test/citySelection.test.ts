import { describe, expect, it } from 'vitest';
import {
  citySelectionReducer,
  initialCitySelection,
  resolveSelectedStatus,
  type CitySelectionState,
} from '../src/features/map/citySelection';

describe('citySelectionReducer 单一状态源', () => {
  it('set-status 归一化编码并写入状态', () => {
    const next = citySelectionReducer(initialCitySelection, {
      type: 'set-status',
      code: ' 330100 ',
      status: 'visited',
    });
    expect(next.statuses).toEqual({ 330100: 'visited' });
    expect(next.selected).toBeNull();
  });

  it('set-status 忽略非法编码，不写入坏数据', () => {
    const next = citySelectionReducer(initialCitySelection, {
      type: 'set-status',
      code: 'bad-code',
      status: 'visited',
    });
    expect(next).toBe(initialCitySelection);
  });

  it('select-city 归一化并去空白，记录来源', () => {
    const next = citySelectionReducer(initialCitySelection, {
      type: 'select-city',
      city: { code: ' 330100 ', name: ' 杭州 ', source: 'map' },
    });
    expect(next.selected).toEqual({ code: '330100', name: '杭州', source: 'map' });
  });

  it('select-city 忽略空名称或非法编码', () => {
    expect(
      citySelectionReducer(initialCitySelection, {
        type: 'select-city',
        city: { code: '330100', name: '   ', source: 'search' },
      }),
    ).toBe(initialCitySelection);
    expect(
      citySelectionReducer(initialCitySelection, {
        type: 'select-city',
        city: { code: 'nope', name: '杭州', source: 'search' },
      }),
    ).toBe(initialCitySelection);
  });

  it('close-city 清空选择，已空时保持同一引用', () => {
    const selected = citySelectionReducer(initialCitySelection, {
      type: 'select-city',
      city: { code: '330100', name: '杭州', source: 'search' },
    });
    const closed = citySelectionReducer(selected, { type: 'close-city' });
    expect(closed.selected).toBeNull();
    expect(citySelectionReducer(initialCitySelection, { type: 'close-city' })).toBe(
      initialCitySelection,
    );
  });

  it('状态与选择互不影响，同一状态源可同步', () => {
    let state: CitySelectionState = initialCitySelection;
    state = citySelectionReducer(state, { type: 'set-status', code: '330100', status: 'visited' });
    state = citySelectionReducer(state, {
      type: 'select-city',
      city: { code: '330100', name: '杭州', source: 'map' },
    });
    expect(state.statuses['330100']).toBe('visited');
    expect(state.selected?.code).toBe('330100');
  });
});

describe('resolveSelectedStatus', () => {
  const state = citySelectionReducer(initialCitySelection, {
    type: 'set-status',
    code: '330100',
    status: 'short-stay',
  });

  it('按编码返回临时状态，未知保持未到访', () => {
    expect(resolveSelectedStatus(state, '330100')).toBe('short-stay');
    expect(resolveSelectedStatus(state, '320100')).toBe('unvisited');
    expect(resolveSelectedStatus(state, null)).toBe('unvisited');
    expect(resolveSelectedStatus(state, 'bad')).toBe('unvisited');
  });
});
