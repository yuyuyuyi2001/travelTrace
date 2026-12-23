/**
 * 自动生成文件，请勿手改。
 * 生成器：packages/shared/scripts/importCatalog.mjs
 * 数据源：modood/Administrative-divisions-of-China dist/pca-code.json（2023-06-30，国家统计局，WTFPL v2）
 * SHA256：83b7536f853ad16beb4d37b92890a3fd7bb9d33d4f37e7c8885fb948749a9bc4
 *
 * 大陆 369 单元（4 直辖市 + 333 地级 + 32 省直辖县级）计入覆盖率分母；
 * 香港/澳门/台湾仅作整体记忆单元，scope='other'，不计入大陆分母。
 */
import type { CatalogCity, CatalogProvince } from './catalog.js';
export declare const CITY_CATALOG: readonly CatalogCity[];
export declare const CATALOG_PROVINCES: readonly CatalogProvince[];
export declare const CATALOG_PROVINCE_COUNTS: Readonly<Record<string, number>>;
//# sourceMappingURL=catalogData.d.ts.map