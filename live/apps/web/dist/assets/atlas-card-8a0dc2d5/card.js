import {byCode,mainland} from './model.js'
import nation from './cn.js'
export function level(n,total){
 return n===0?0:n===total?3:n/total>=.45?2:1
}
// Export keeps its paper palette even if opened outside the app.
const inks=['#e4e0d6','#8a9a7b','#63745b','#4a5548']
export function annual(year,view){
 const rows=Math.ceil(view.ranking.length/2)
 const height=1250+Math.max(0,rows-1)*54
 const cities=view.ranking.map(([code,count],i)=>{
  const name=byCode.get(code).name
  const x=i%2?478:68, y=1169+Math.floor(i/2)*54
  const size=Math.min(29,Math.floor((293-16*String(count).length)/name.length))
  return `<g transform="translate(${x} ${y})">
   <text font-size="${size}">${name}</text>
   <text x="354" text-anchor="end" font-size="28" font-weight="600">${count} 次</text>
   ${i+2<view.ranking.length?'<path d="M0 17H354" stroke="#c4bba8" stroke-opacity=".35"/>':''}
  </g>`
 }).join('') || `<text x="68" y="1167" font-size="24">到访 ${view.lit.size} 个地方</text>`
 const map=nation.map(p=>{
  const r=view.regions.find(r=>r.id===p.id)
  return '<path d="'+p.d+'" fill="'+(r?inks[level(r.n,r.cities.length)]:'#799d91')+'" stroke="'+(r?'#f5f3ee':'none')+'" stroke-width="1.1" fill-rule="evenodd"/>'
 }).join('')
 return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 ${height}" width="900" height="${height}" style="max-height:none" font-family="Noto Serif SC, Songti SC, STSong, SimSun, Georgia, serif" font-weight="500" fill="#4a5548">
 <rect width="900" height="${height}" fill="#f5f3ee"/><rect x="22" y="22" width="856" height="${height-44}" rx="3" stroke="#c4bba8" stroke-opacity=".3" fill="none"/>
 <text x="68" y="92" font-size="24" font-weight="600" letter-spacing="7">山海足迹年度纪念</text>
 <text x="62" y="208" fill="#4a5548" font-size="110" font-weight="600">${year}</text>
 <text x="390" y="190" font-size="32">到访 ${view.provinceCount} 个省级地区</text>
 <g transform="translate(-50 220)">${map}</g>
 <path stroke="#c4bba8" stroke-opacity=".3" d="M68 1044H832"/>
 <text x="68" y="1105" font-size="29">大陆城市  ${view.total} / ${mainland}</text><text x="832" y="1105" font-size="29" text-anchor="end">已发布行程  ${view.tripCount} 次</text>
 ${cities}
</svg>`
}
