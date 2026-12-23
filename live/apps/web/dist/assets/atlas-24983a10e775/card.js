import {byCode,mainland} from './model.js'
import nation from './cn.js'
export function level(n,total){
 return n===0?0:n===total?3:n/total>=.45?2:1
}
// Export keeps its paper palette even if opened outside the app.
const inks=['#e4e0d6','#8a9a7b','#63745b','#4a5548']
export function annual(year,view){
 const top=view.ranking[0]
 const subtitle=top?'这一年去了'+byCode.get(top[0]).name+' '+top[1]+' 次':'到访 '+view.lit.size+' 个地方'
 const map=nation.map(p=>{
  const r=view.regions.find(r=>r.id===p.id)
  return '<path d="'+p.d+'" fill="'+(r?inks[level(r.n,r.cities.length)]:'#799d91')+'" stroke="'+(r?'#f5f3ee':'none')+'" stroke-width="1.1" fill-rule="evenodd"/>'
 }).join('')
 return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 1250" width="900" height="1250" font-family="Noto Serif SC, Songti SC, STSong, SimSun, Georgia, serif" font-weight="500" fill="#4a5548">
 <rect width="900" height="1250" fill="#f5f3ee"/><rect x="22" y="22" width="856" height="1206" rx="3" stroke="#c4bba8" stroke-opacity=".3" fill="none"/>
 <text x="68" y="92" font-size="24" font-weight="600" letter-spacing="7">山海足迹年度纪念</text>
 <text x="62" y="208" fill="#4a5548" font-size="110" font-weight="600">${year}</text>
 <text x="390" y="190" font-size="32">到访 ${view.provinceCount} 个省级地区</text>
 <g transform="translate(-50 220)">${map}</g>
 <path stroke="#c4bba8" stroke-opacity=".3" d="M68 1044H832"/>
 <text x="68" y="1105" font-size="29">大陆城市  ${view.total} / ${mainland}</text><text x="832" y="1105" font-size="29" text-anchor="end">已发布行程  ${view.tripCount} 次</text>
 <text x="68" y="1167" font-size="24">${subtitle}</text>
</svg>`
}
