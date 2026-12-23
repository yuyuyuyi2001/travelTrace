#!/usr/bin/env node
/**
 * 城市目录生成器：把国家统计局行政区划快照转换为纯 TS 字面量。
 *
 * 用法：
 *   node packages/shared/scripts/importCatalog.mjs --source .workbuddy/research/pca-code-2023.json
 *
 * 输入：modood/Administrative-divisions-of-China 仓库 dist/pca-code.json
 *       （2023-06-30 统计快照，来源国家统计局，许可 WTFPL v2；非高德数据，不含边界）。
 * 输出：packages/shared/src/catalogData.ts（纯字面量，无运行期依赖）。
 *
 * 生成规则（大陆 369 单元）：
 * - 普通省：4 位地级 code -> adcode = code + '00'，保留真实 name（市/自治州/地区/盟）。
 * - 直辖市（11/12/31/50）：整体唯一 adcode = 省 code + '0000'，排除区县与“市辖区/县”虚拟节点。
 * - 4190/4290/4690/6590 省直辖虚拟节点不计入自身，改用其六位 child 作为独立 county-level 单元。
 * - 其他县不展开。
 * - 校验：31 省、4 直辖市、333 地级、32 省直辖县级、369 总数、adcode 唯一且 31 省全覆盖。
 *   任一不满足则拒绝生成（不伪造补齐）。
 * - 附项：香港 810000 / 澳门 820000 / 台湾 710000，scope='other'、coverageEligible=false，
 *   不计入大陆分母，也不伪装成台湾完整城市目录。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_SHA256 = '83b7536f853ad16beb4d37b92890a3fd7bb9d33d4f37e7c8885fb948749a9bc4';
const SOURCE_LABEL = 'modood/Administrative-divisions-of-China dist/pca-code.json';
const SOURCE_VERSION = '2023-06-30';
const SOURCE_LICENSE = 'WTFPL v2';

const EXPECTED_PROVINCE_COUNT = 31;
const EXPECTED_MUNICIPALITY_COUNT = 4;
const EXPECTED_PREFECTURE_COUNT = 333;
const EXPECTED_COUNTY_LEVEL_COUNT = 32;
const EXPECTED_TOTAL_MAINLAND = 369;

/** 直辖市省级 code。 */
const MUNICIPALITY_CODES = new Set(['11', '12', '31', '50']);
/** 省直辖县级行政区划虚拟地级节点。 */
const PROVINCE_DIRECT_CODES = new Set(['4190', '4290', '4690', '6590']);
/** 大陆 31 个省级行政区 code。 */
const MAINLAND_PROVINCE_CODES = new Set([
  '11', '12', '13', '14', '15',
  '21', '22', '23',
  '31', '32', '33', '34', '35', '36', '37',
  '41', '42', '43', '44', '45', '46',
  '50', '51', '52', '53', '54',
  '61', '62', '63', '64', '65',
]);

/** 自行维护的可记录附项：不计入大陆分母。 */
const OTHER_REGIONS = [
  { adcode: '710000', name: '台湾省', provinceCode: '71', provinceName: '台湾省', kind: 'province' },
  { adcode: '810000', name: '香港特别行政区', provinceCode: '81', provinceName: '香港特别行政区', kind: 'sar' },
  { adcode: '820000', name: '澳门特别行政区', provinceCode: '82', provinceName: '澳门特别行政区', kind: 'sar' },
];

/** 去行政类型后缀生成搜索别名；保留民族简称含义（不删“朝鲜族/藏族”等）。 */
const ALIAS_SUFFIXES = ['自治州', '地区', '盟', '自治县', '林区', '市', '县', '特别行政区', '省'];

function fail(message) {
  console.error(`[importCatalog] 生成中止：${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let source = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source') {
      source = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
    }
  }
  if (!source) {
    fail('必须通过 --source <path> 指定源 JSON 路径');
  }
  return source;
}

function makeAliases(name) {
  for (const suffix of ALIAS_SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return [name.slice(0, -suffix.length)];
    }
  }
  return [];
}

function classifyPrefecture(name) {
  if (name.endsWith('自治州') || name.endsWith('地区') || name.endsWith('盟')) {
    return 'prefecture';
  }
  return 'city';
}

function makeMainlandCity({ adcode, name, provinceCode, provinceName, kind }) {
  return {
    adcode,
    name,
    provinceCode,
    provinceName,
    kind,
    scope: 'mainland',
    coverageEligible: true,
    aliases: makeAliases(name),
  };
}

function makeOtherRegion(region) {
  return {
    adcode: region.adcode,
    name: region.name,
    provinceCode: region.provinceCode,
    provinceName: region.provinceName,
    kind: region.kind,
    scope: 'other',
    coverageEligible: false,
    aliases: makeAliases(region.name),
  };
}

function tsString(value) {
  return JSON.stringify(value);
}

function tsCity(city) {
  return (
    `  { adcode: ${tsString(city.adcode)}, name: ${tsString(city.name)}, ` +
    `provinceCode: ${tsString(city.provinceCode)}, provinceName: ${tsString(city.provinceName)}, ` +
    `kind: ${tsString(city.kind)}, scope: ${tsString(city.scope)}, ` +
    `coverageEligible: ${city.coverageEligible ? 'true' : 'false'}, ` +
    `aliases: [${city.aliases.map(tsString).join(', ')}] },`
  );
}

function main() {
  const sourcePath = resolve(parseArgs(process.argv.slice(2)));
  const raw = readFileSync(sourcePath);

  const sha256 = createHash('sha256').update(raw).digest('hex');
  if (sha256 !== EXPECTED_SHA256) {
    fail(`源文件 SHA256 不匹配：期望 ${EXPECTED_SHA256}，实际 ${sha256}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    fail('源文件不是合法 JSON');
  }
  if (!Array.isArray(parsed)) {
    fail('源文件顶层必须是数组');
  }

  const provinces = parsed.filter(
    (province) => province && MAINLAND_PROVINCE_CODES.has(String(province.code)),
  );
  if (provinces.length !== EXPECTED_PROVINCE_COUNT) {
    fail(`大陆省级数量为 ${provinces.length}，期望 ${EXPECTED_PROVINCE_COUNT}`);
  }
  const municipalityCount = provinces.filter((province) =>
    MUNICIPALITY_CODES.has(String(province.code)),
  ).length;
  if (municipalityCount !== EXPECTED_MUNICIPALITY_COUNT) {
    fail(`直辖市数量为 ${municipalityCount}，期望 ${EXPECTED_MUNICIPALITY_COUNT}`);
  }

  const cities = [];
  for (const province of provinces) {
    const provinceCode = String(province.code);
    const provinceName = String(province.name);

    if (MUNICIPALITY_CODES.has(provinceCode)) {
      cities.push(
        makeMainlandCity({
          adcode: `${provinceCode}0000`,
          name: provinceName,
          provinceCode,
          provinceName,
          kind: 'municipality',
        }),
      );
      continue;
    }

    const prefectures = Array.isArray(province.children) ? province.children : [];
    for (const prefecture of prefectures) {
      const prefectureCode = String(prefecture.code);
      const prefectureName = String(prefecture.name);

      if (PROVINCE_DIRECT_CODES.has(prefectureCode)) {
        const units = Array.isArray(prefecture.children) ? prefecture.children : [];
        for (const unit of units) {
          cities.push(
            makeMainlandCity({
              adcode: String(unit.code),
              name: String(unit.name),
              provinceCode,
              provinceName,
              kind: 'county-level',
            }),
          );
        }
        continue;
      }

      cities.push(
        makeMainlandCity({
          adcode: `${prefectureCode}00`,
          name: prefectureName,
          provinceCode,
          provinceName,
          kind: classifyPrefecture(prefectureName),
        }),
      );
    }
  }

  const prefectureCount = cities.filter(
    (city) => city.kind === 'city' || city.kind === 'prefecture',
  ).length;
  const countyLevelCount = cities.filter((city) => city.kind === 'county-level').length;
  const mainlandMunicipalityCount = cities.filter((city) => city.kind === 'municipality').length;

  if (prefectureCount !== EXPECTED_PREFECTURE_COUNT) {
    fail(`地级单元为 ${prefectureCount}，期望 ${EXPECTED_PREFECTURE_COUNT}`);
  }
  if (countyLevelCount !== EXPECTED_COUNTY_LEVEL_COUNT) {
    fail(`省直辖县级单元为 ${countyLevelCount}，期望 ${EXPECTED_COUNTY_LEVEL_COUNT}`);
  }
  if (mainlandMunicipalityCount !== EXPECTED_MUNICIPALITY_COUNT) {
    fail(`直辖市单元为 ${mainlandMunicipalityCount}，期望 ${EXPECTED_MUNICIPALITY_COUNT}`);
  }
  if (cities.length !== EXPECTED_TOTAL_MAINLAND) {
    fail(`大陆总单元为 ${cities.length}，期望 ${EXPECTED_TOTAL_MAINLAND}`);
  }

  const seenAdcodes = new Set();
  for (const city of cities) {
    if (!/^\d{6}$/.test(city.adcode)) {
      fail(`adcode 非法：${city.adcode}`);
    }
    if (seenAdcodes.has(city.adcode)) {
      fail(`adcode 重复：${city.adcode}`);
    }
    seenAdcodes.add(city.adcode);
  }

  const provinceCodes = new Set(cities.map((city) => city.provinceCode));
  if (provinceCodes.size !== EXPECTED_PROVINCE_COUNT) {
    fail(`覆盖省级数量为 ${provinceCodes.size}，期望 ${EXPECTED_PROVINCE_COUNT}`);
  }

  cities.sort((a, b) => (a.adcode < b.adcode ? -1 : a.adcode > b.adcode ? 1 : 0));

  const provinceCounts = {};
  const provinceNames = {};
  for (const city of cities) {
    provinceCounts[city.provinceCode] = (provinceCounts[city.provinceCode] ?? 0) + 1;
    provinceNames[city.provinceCode] = city.provinceName;
  }
  const provinceList = Object.keys(provinceCounts)
    .sort()
    .map((code) => ({ code, name: provinceNames[code], totalCities: provinceCounts[code] }));

  const allCities = [
    ...cities,
    ...OTHER_REGIONS.map(makeOtherRegion).sort((a, b) => (a.adcode < b.adcode ? -1 : 1)),
  ];

  const header = `/**
 * 自动生成文件，请勿手改。
 * 生成器：packages/shared/scripts/importCatalog.mjs
 * 数据源：${SOURCE_LABEL}（${SOURCE_VERSION}，国家统计局，${SOURCE_LICENSE}）
 * SHA256：${EXPECTED_SHA256}
 *
 * 大陆 ${EXPECTED_TOTAL_MAINLAND} 单元（${EXPECTED_MUNICIPALITY_COUNT} 直辖市 + ${EXPECTED_PREFECTURE_COUNT} 地级 + ${EXPECTED_COUNTY_LEVEL_COUNT} 省直辖县级）计入覆盖率分母；
 * 香港/澳门/台湾仅作整体记忆单元，scope='other'，不计入大陆分母。
 */
import type { CatalogCity, CatalogProvince } from './catalog.js';
`;

  const body = `
export const CITY_CATALOG: readonly CatalogCity[] = [
${allCities.map(tsCity).join('\n')}
];

export const CATALOG_PROVINCES: readonly CatalogProvince[] = [
${provinceList
  .map((p) => `  { code: ${tsString(p.code)}, name: ${tsString(p.name)}, totalCities: ${p.totalCities} },`)
  .join('\n')}
];

export const CATALOG_PROVINCE_COUNTS: Readonly<Record<string, number>> = {
${Object.keys(provinceCounts)
  .sort()
  .map((code) => `  ${tsString(code)}: ${provinceCounts[code]},`)
  .join('\n')}
};
`;

  const outputPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/catalogData.ts');
  writeFileSync(outputPath, `${header}${body}`, 'utf8');

  console.log(
    `[importCatalog] 已生成 ${outputPath}\n` +
      `  大陆：${cities.length}（直辖市 ${mainlandMunicipalityCount} + 地级 ${prefectureCount} + 省直辖县级 ${countyLevelCount}）\n` +
      `  附项：${OTHER_REGIONS.length}（香港/澳门/台湾，scope=other）\n` +
      `  省级：${provinceList.length}`,
  );
}

main();
