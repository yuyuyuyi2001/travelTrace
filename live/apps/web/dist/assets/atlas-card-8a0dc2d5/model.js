import catalog from './cities.js'
export const byCode=new Map(catalog.map(c=>[c.adcode,c]))
export const mainland=catalog.filter(c=>c.coverageEligible).length
export const provinces=[...new Set(catalog.map(c=>c.provinceCode))].map(id=>{
 const cities=catalog.filter(c=>c.provinceCode===id)
 const name=cities[0].provinceName
 return {id,cities,name,short:name.replace(/(壮族|回族|维吾尔)?(特别行政区|自治区|省|市)$/,'')}
})
export const visited=s=>['visited','short-stay','long-stay'].includes(s)
function dateOf(d){
 if(!d||d.precision==='unknown')return ''
 return [String(d.year).padStart(4,'0'),...[d.month,d.day].filter(Boolean).map(n=>String(n).padStart(2,'0'))].join('-')
}
export function history(records,visits){
 const rows=new Map(records.map(r=>[r.adcode,r]))
 const ids=new Map(records.map(r=>[r.regionId,r.adcode]))
 const events=[],undated=[]
 for(const v of visits){
  const code=ids.get(v.regionId)
  if(byCode.has(code)&&v.lifecycle==='published'&&v.deletedAt==null&&visited(v.visitStatus))
    {const date=dateOf(v.startDate);(date?events:undated).push({date,code,trip:true})}
 }
 for(const r of records){
  if(dateOf(r.manualDate)&&visited(r.manualStatus)&&byCode.has(r.adcode))
    events.push({date:dateOf(r.manualDate),code:r.adcode,trip:false})
 }
 events.sort((a,b)=>a.date.localeCompare(b.date)||a.code.localeCompare(b.code))
 const years=[...new Set(events.map(e=>e.date.slice(0,4)))].reverse()
 return {rows,events,undated,years,unknown:records.filter(r=>visited(r.effectiveStatus)&&!byCode.has(r.adcode)).length}
}
export function frame(data,year='',count=null){
 const events=data.events.filter(e=>e.date.startsWith(year))
 const shown=count===null?(year?events:[...events,...data.undated]):events.slice(0,count)
 const lit=!year&&count===null?new Set([...data.rows].filter(([k,r])=>byCode.has(k)&&visited(r.effectiveStatus)).map(([k])=>k)):new Set(shown.map(e=>e.code))
 const freq=new Map()
 for(const e of shown)if(e.trip)freq.set(e.code,(freq.get(e.code)||0)+1)
 const ranking=[...freq.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))
 const regions=provinces.map(p=>({...p,n:p.cities.filter(c=>lit.has(c.adcode)).length}))
 const total=[...lit].filter(k=>byCode.get(k).coverageEligible).length
 return {lit,ranking,regions,total,events,tripCount:shown.filter(e=>e.trip).length,
  provinceCount:regions.filter(p=>p.n).length,last:shown.at(-1)}
}
