/**
 * 城市选择与临时状态的单一 React 状态源。
 *
 * 纯函数 reducer，便于合成测试：状态源同步（试验工具与城市面板共用同一份）
 * 不依赖任何 SDK 或浏览器 API；非法编码/空名称被忽略，不写入坏数据。
 */

import { normalizeDistrictCode, type MapStatus } from './districtStatus';

export interface SelectedCity {
  readonly code: string;
  readonly name: string;
  readonly source: 'map' | 'search';
}

export interface CitySelectionState {
  readonly statuses: Readonly<Record<string, MapStatus>>;
  readonly selected: SelectedCity | null;
}

export const initialCitySelection: CitySelectionState = { statuses: {}, selected: null };

export type CitySelectionAction =
  | { readonly type: 'set-status'; readonly code: string; readonly status: MapStatus }
  | { readonly type: 'select-city'; readonly city: SelectedCity }
  | { readonly type: 'close-city' };

export function citySelectionReducer(
  state: CitySelectionState,
  action: CitySelectionAction,
): CitySelectionState {
  switch (action.type) {
    case 'set-status': {
      const code = normalizeDistrictCode(action.code);
      if (!code) {
        return state;
      }
      return { ...state, statuses: { ...state.statuses, [code]: action.status } };
    }
    case 'select-city': {
      const code = normalizeDistrictCode(action.city.code);
      const name = action.city.name.trim();
      if (!code || !name) {
        return state;
      }
      return { ...state, selected: { code, name, source: action.city.source } };
    }
    case 'close-city':
      return state.selected === null ? state : { ...state, selected: null };
    default:
      return state;
  }
}

/** 读取某编码的当前临时状态；未知保持未到访默认。 */
export function resolveSelectedStatus(state: CitySelectionState, code: string | null): MapStatus {
  const normalized = code ? normalizeDistrictCode(code) : null;
  if (!normalized) {
    return 'unvisited';
  }
  return state.statuses[normalized] ?? 'unvisited';
}
