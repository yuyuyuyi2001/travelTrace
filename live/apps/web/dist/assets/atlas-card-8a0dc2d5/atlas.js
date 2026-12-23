import nation from './cn.js'
import {byCode,mainland,provinces,history,frame,visited} from './model.js'
import {annual,level} from './card.js'
const pct=(n,t)=>Number((100*n/t).toFixed(1))+'%'
const province=id=>provinces.find(p=>p.id===id)
// Interior label boxes computed from the atlas outlines. Small regions use the detail panel.
const anchors={"13":[643.65,261.5,13],"14":[608.9,286.4,14],"15":[620.2,199.1,14],"21":[722.5,203.4,14],"22":[748.9,167.85,14],"23":[758.5,116.75,14],"32":[711.0,346.55,11],"33":[717.45,384.6,14],"34":[675.95,348.9,12],"35":[697.15,430.6,14],"36":[665.0,405.55,14],"37":[676.25,288.05,14],"41":[625.45,328.85,14],"42":[621.6,369.85,14],"43":[611.15,414.1,14],"44":[648.9,473.55,14],"45":[578.45,479.0,14],"46":[594.45,545.15,9],"51":[498.65,377.0,14],"52":[551.9,436.25,14],"53":[482.25,467.1,14],"54":[324.1,347.7,14],"61":[567.65,330.15,14],"62":[438.6,242.85,14],"63":[421.7,299.7,14],"65":[312.15,208.75,14],"110000":[489.2,448.0,20],"120000":[475.2,483.0,20],"130100":[322.2,559.3,20],"130200":[637.4,345.6,20],"130300":[701.9,275.9,20],"130400":[346.3,737.4,20],"130500":[361.7,662.0,20],"130600":[377.5,456.8,20],"130700":[344.3,252.1,20],"130800":[543.2,174.0,20],"130900":[532.6,526.7,20],"131000":[488.6,416.6,20],"131100":[449.2,596.1,20],"140100":[485.9,376.9,20],"140200":[603.2,137.0,20],"140300":[613.7,366.5,20],"140400":[565.0,550.4,20],"140500":[549.7,653.7,20],"140600":[507.3,185.7,20],"140700":[577.0,437.3,20],"140800":[394.6,716.0,20],"140900":[495.3,269.0,20],"141000":[416.5,586.7,20],"141100":[396.8,419.4,20],"150200":[498.3,590.4,20],"150400":[773.5,492.8,20],"150500":[876.1,468.5,20],"150600":[457.8,679.2,20],"150700":[805.1,210.0,20],"150800":[408.7,609.0,20],"150900":[581.5,591.7,19],"152200":[830.7,343.8,20],"152500":[644.3,482.6,20],"152900":[234.0,637.4,20],"210100":[564.5,263.1,20],"210200":[529.6,625.2,20],"210300":[613.3,482.4,20],"210400":[736.7,257.7,20],"210500":[731.4,352.7,20],"210600":[749.8,448.1,20],"210700":[404.1,380.1,20],"210800":[540.6,527.6,20],"210900":[424.2,249.5,20],"211000":[601.1,366.8,20],"211100":[465.5,423.9,20],"211200":[659.9,154.0,20],"211300":[237.1,401.3,20],"211400":[270.5,531.1,20],"220100":[419.8,307.1,20],"220200":[554.2,370.9,20],"220300":[316.4,430.1,20],"220400":[436.8,491.9,20],"220500":[513.8,585.6,20],"220600":[642.0,551.3,20],"220700":[306.1,267.7,20],"220800":[174.0,224.3,20],"222400":[780.0,376.2,20],"230100":[573.4,630.2,20],"230200":[371.9,495.2,20],"230300":[821.0,580.0,20],"230400":[686.8,435.2,20],"230500":[782.9,502.4,20],"230600":[372.9,621.6,20],"230700":[603.4,455.9,20],"230800":[832.1,379.0,20],"230900":[722.8,578.6,14],"231000":[709.7,690.8,20],"231100":[455.6,350.2,20],"231200":[474.6,544.8,20],"232700":[245.8,117.0,20],"310000":[493.7,451.0,20],"320100":[463.2,602.0,20],"320200":[648.2,677.0,20],"320300":[214.0,208.3,20],"320400":[599.9,640.9,20],"320500":[769.4,678.1,20],"320600":[798.1,514.1,20],"320700":[456.0,142.3,20],"320800":[456.4,353.4,20],"320900":[634.9,296.8,20],"321000":[555.4,474.3,20],"321100":[567.2,578.5,20],"321200":[644.6,478.5,20],"321300":[381.2,292.9,20],"330100":[338.7,297.7,20],"330200":[675.4,277.5,20],"330300":[563.6,646.6,20],"330400":[532.2,133.0,20],"330500":[392.9,123.2,20],"330600":[539.2,299.0,20],"330700":[445.5,432.1,20],"330800":[242.7,491.2,20],"330900":[769.8,195.0,18],"331000":[648.0,457.5,20],"331100":[396.0,619.5,20],"340100":[517.1,446.5,20],"340200":[630.3,516.8,20],"340300":[481.0,248.8,20],"340400":[428.4,353.5,20],"340500":[635.4,447.9,20],"340600":[394.1,160.0,20],"340700":[530.0,586.8,20],"340800":[422.4,641.6,20],"341000":[641.5,723.2,20],"341100":[579.6,323.8,20],"341200":[284.1,305.0,20],"341300":[484.5,155.0,20],"341500":[371.6,489.4,20],"341600":[343.8,222.9,20],"341700":[554.8,660.0,20],"341800":[730.4,580.1,20],"350100":[623.8,359.2,20],"350200":[512.3,594.1,20],"350300":[593.6,463.1,20],"350400":[374.0,361.5,20],"350500":[513.2,517.3,20],"350600":[423.6,668.9,20],"350700":[455.8,192.0,20],"350800":[301.6,530.3,20],"350900":[650.3,218.8,20],"360100":[491.4,231.9,20],"360200":[620.2,91.8,16],"360300":[261.1,389.0,20],"360400":[412.1,148.0,20],"360500":[365.9,341.5,20],"360600":[615.3,264.5,20],"360700":[446.1,620.1,20],"360800":[373.8,458.4,20],"360900":[380.4,275.5,20],"361000":[554.0,364.0,20],"361100":[678.7,203.1,20],"370100":[315.4,410.9,20],"370200":[672.0,355.6,20],"370300":[407.6,411.8,20],"370400":[364.3,662.9,20],"370500":[462.8,223.1,20],"370600":[737.5,243.3,20],"370700":[536.5,385.5,20],"370800":[274.3,599.6,20],"370900":[313.0,504.2,20],"371000":[892.6,236.1,20],"371100":[569.7,532.2,20],"371300":[462.9,598.0,20],"371400":[225.1,315.6,20],"371500":[150.3,449.9,20],"371600":[365.2,237.6,20],"371700":[148.0,657.4,20],"410100":[496.0,303.2,20],"410200":[621.7,299.9,20],"410300":[307.7,377.2,20],"410400":[434.4,435.9,20],"410500":[588.9,75.0,20],"410600":[577.1,135.5,20],"410700":[552.2,202.6,20],"410800":[439.2,234.6,20],"410900":[687.8,110.5,20],"411000":[526.6,383.4,20],"411100":[554.0,460.8,20],"411200":[159.7,374.7,20],"411300":[346.1,563.5,20],"411400":[779.6,329.0,20],"411500":[718.2,687.5,20],"411600":[683.4,431.1,20],"411700":[603.3,561.1,20],"419001":[344.9,243.4,20],"420100":[735.4,457.8,20],"420200":[830.2,535.6,20],"420300":[271.4,238.2,20],"420500":[364.1,461.7,20],"420600":[445.2,294.7,20],"420700":[786.2,477.7,13],"420800":[530.9,401.0,20],"420900":[670.0,397.0,20],"421000":[525.4,555.1,20],"421100":[856.3,427.5,20],"421200":[736.7,583.3,20],"421300":[617.1,301.1,20],"422800":[164.0,557.9,20],"429004":[626.9,504.7,20],"429005":[555.6,504.7,20],"429006":[602.0,459.6,20],"429021":[286.2,345.2,14],"430100":[695.7,271.0,20],"430200":[735.3,410.8,20],"430300":[626.0,351.3,20],"430400":[635.0,478.2,20],"430500":[415.7,473.0,20],"430600":[696.9,166.0,20],"430700":[484.9,141.0,20],"430800":[360.6,131.6,20],"430900":[531.5,245.4,20],"431000":[712.1,611.5,20],"431100":[539.0,628.0,20],"431200":[315.8,382.7,20],"431300":[489.4,351.1,20],"433100":[266.9,211.2,20],"440100":[500.0,321.5,20],"440200":[500.1,119.4,20],"440300":[562.4,415.1,18],"440400":[484.0,494.5,20],"440500":[867.9,295.6,20],"440600":[443.1,383.6,20],"440700":[406.3,477.8,20],"440800":[84.0,669.1,20],"440900":[193.4,533.3,20],"441200":[334.0,315.5,20],"441300":[611.2,332.9,20],"441400":[803.4,180.7,20],"441500":[752.5,349.1,20],"441600":[667.1,218.2,20],"441700":[293.7,525.4,20],"441800":[416.0,208.1,20],"441900":[543.4,373.0,20],"442000":[495.0,437.9,19],"445100":[888.8,229.4,20],"445200":[808.9,289.8,20],"445300":[292.0,409.9,20],"450100":[537.1,496.5,20],"450200":[636.1,251.7,20],"450300":[764.2,180.4,20],"450400":[846.8,445.2,20],"450500":[649.2,673.3,20],"450600":[480.8,664.4,20],"450700":[600.3,611.7,20],"450800":[725.3,451.4,20],"450900":[749.7,567.2,20],"451000":[274.0,385.5,20],"451100":[879.6,307.1,20],"451200":[448.8,292.8,20],"451300":[643.1,394.0,20],"451400":[388.4,576.3,20],"500000":[520.6,435.0,20],"510100":[574.1,376.1,20],"510300":[650.8,509.7,15],"510400":[391.4,708.5,20],"510500":[710.6,615.1,20],"510600":[605.6,325.4,20],"510700":[634.0,269.4,20],"510800":[720.8,226.6,20],"510900":[690.7,384.6,20],"511000":[645.1,462.9,20],"511100":[540.1,504.1,20],"511300":[750.3,322.4,20],"511400":[575.1,428.3,20],"511500":[634.8,563.4,20],"511600":[777.5,386.8,20],"511700":[858.1,308.6,20],"511800":[474.8,422.1,20],"511900":[811.7,252.0,20],"512000":[657.6,420.3,20],"513200":[464.0,218.8,20],"513300":[279.7,354.0,20],"513400":[420.5,617.1,20],"520100":[514.3,417.9,20],"520200":[263.8,517.5,20],"520300":[569.9,207.0,20],"520400":[400.2,559.6,20],"520500":[307.1,385.7,20],"520600":[776.9,240.0,20],"522300":[353.7,689.5,20],"522600":[788.0,470.5,20],"522700":[596.5,579.5,20],"530100":[587.2,382.7,20],"530300":[679.6,371.5,20],"530400":[535.3,504.0,20],"530500":[260.3,419.7,20],"530600":[693.1,188.0,20],"530700":[414.6,251.2,20],"530800":[396.9,600.4,20],"530900":[311.4,527.2,20],"532300":[484.0,390.0,20],"532500":[594.3,602.6,20],"532600":[749.9,550.1,20],"532800":[402.3,705.6,20],"532900":[352.6,358.6,20],"533100":[191.3,467.3,16],"533300":[286.2,258.8,12],"533400":[319.8,157.0,20],"540100":[585.7,513.3,20],"540200":[402.8,525.2,20],"540300":[882.3,504.5,20],"540400":[769.3,572.8,20],"540500":[630.4,611.9,20],"540600":[522.1,350.2,20],"542500":[227.0,266.1,20],"610100":[539.4,565.5,20],"610200":[552.8,459.8,19],"610300":[419.9,538.6,20],"610400":[507.4,506.9,20],"610500":[617.5,479.9,20],"610600":[580.3,342.2,20],"610700":[409.1,660.8,20],"610800":[604.0,170.0,20],"610900":[558.2,698.9,20],"611000":[632.8,605.3,20],"620100":[653.4,504.1,20],"620300":[577.1,366.5,20],"620400":[716.1,481.8,20],"620500":[788.6,633.3,20],"620600":[630.6,395.3,20],"620700":[465.1,318.9,20],"620800":[866.8,591.3,20],"620900":[241.0,213.4,20],"621000":[898.3,529.4,20],"621100":[715.5,596.4,20],"621200":[760.6,712.1,20],"622900":[643.6,572.6,12],"623000":[622.6,632.6,20],"630100":[851.3,341.0,20],"630200":[913.3,369.0,20],"632200":[791.6,257.7,20],"632300":[854.6,470.9,17],"632500":[775.2,392.2,20],"632600":[702.6,536.5,20],"632700":[369.0,503.9,20],"632800":[417.0,283.9,20],"640100":[546.6,219.4,20],"640200":[573.7,102.0,20],"640300":[587.4,391.5,20],"640400":[534.7,663.3,20],"640500":[430.8,462.7,20],"650100":[641.3,356.8,14],"650400":[707.6,426.4,20],"650500":[852.0,413.8,20],"652300":[716.9,321.9,20],"652700":[465.4,262.2,13],"652800":[592.3,579.6,20],"652900":[380.4,427.3,20],"653000":[153.0,423.9,20],"653100":[174.1,524.6,20],"653200":[304.2,626.7,20],"654000":[437.3,324.5,20],"654200":[540.5,193.6,20],"654300":[697.5,197.8,20],"710000":[373.9,481.0,20],"810000":[498.0,357.5,20],"820000":[471.7,383.0,20]}
function pieces(d,inset){
 return d.slice(1).split('M').filter(r=>(parseFloat(r.split(',')[1])>563)===inset).map(r=>'M'+r).join('')
}
const statusNames={passed:'路过',visited:'到访','short-stay':'短住','long-stay':'长住',unvisited:'未到访'}
export function mount(root,{api,invalidateTravel},navigate,memory){
 const $=sel=>root.querySelector(sel)
 const controller=new AbortController(),signal=controller.signal
 const on=(el,type,fn)=>el.addEventListener(type,fn,{signal})
 const motion=matchMedia('(prefers-reduced-motion: reduce)')
 const mobile=matchMedia('(max-width:850px)')
 let data,view,id='',selected='',year='',step=null,timer=null,colourKey='',hover='',loadId=0,filter='all',busy=false
 let shapes=nation,alive=true,burst=''
 root.className='atlas'
 root.innerHTML=`
 <div class="at-top"><div><h2>我的中国足迹</h2></div>
 <div class="at-actions"><select aria-label="回顾年份" disabled><option value="">全部年份</option></select>
 <button class="at-card" disabled>年度纪念卡 ↗</button></div></div>
 <div class="at-info" role="status">正在整理足迹…</div>
 <div class="at-ready" hidden>
 <div class="at-numbers"></div>
 <div class="at-layout"><section class="at-paper">
 <div class="at-toolbar"><button class="at-back" hidden>← 全国</button><strong></strong><span></span></div>
 <div class="at-stage"></div>
 <div class="at-legend"><i></i>未到访<i></i>已到访<i></i>深入探索<i></i>已点亮全部</div>
 <div class="at-player"><button class="at-play">▶ 回放</button><div><div class="at-date"></div><input type="range" min="0" step="1" aria-label="旅行进度"></div>
 <button type="button" class="at-speed" aria-live="polite">1×</button>
 <button class="at-reset">看全程</button></div>
 </section>
 <aside><div class="at-side"></div><div class="at-list"></div><div class="at-rank"></div></aside></div>
 </div>
 <dialog><div class="at-actions"><button class="at-close">关闭</button><button class="at-save">保存 SVG 纪念卡</button></div><div class="at-preview"></div></dialog>`
 const info=$('.at-info'),stage=$('.at-stage'),slider=$('input'),play=$('.at-play'),select=$('select')
 const note=msg=>{info.textContent=msg;info.hidden=!msg}
 const stop=()=>{clearInterval(timer);timer=null;play.textContent='▶ 回放'}
 const current=()=>view.regions.find(r=>r.id===id)
 const label=key=>key.length===2?province(key)?.short:byCode.get(key)?.name
 // Keep the national geometry plus the three most recently used provinces.
 const sheets=new Map()
 const loadMap=code=>import('./'+code+'.js').then(m=>m.default)
 // Only prefetch on deliberate mouse press. Hovering and scrolling stay offline.
 on(root,'pointerdown',e=>{
  if(e.pointerType!=='mouse'||e.button!==0||busy)return
  const key=e.target.closest('[data-place],[data-key]')?.dataset
  const code=(key?.place||key?.key||'').slice(0,2)
  if(code&&code!==id&&province(code))loadMap(code).catch(()=>{})
 })
 let sheet,finishTransition=()=>{},pending='',hoverFrame=0
 const scrollPositions=new Map()
 function cityLabels(shapes){
  const used=[],lines=[],texts=[]
  for(const s of [...shapes].sort((a,b)=>Number(!!anchors[b.id])-Number(!!anchors[a.id]))){
   if(!byCode.has(s.id))continue
   const title=label(s.id).replace(/(市|地区|自治州|盟)$/,'').slice(0,5)
   const [cx,cy]=s.xy
   let [x,y,size]=anchors[s.id]||[cx,cy,16]
   const w=title.length*size/2+4
   if(!anchors[s.id]){
    // Reserve space for the interior names first, then place small-area callouts.
    if(s.id.startsWith('46')&&s.id!=='460300'){
     const left=cx<330
     const column=shapes.filter(t=>t.id!=='460300'&&(t.xy[0]<330)===left).sort((a,b)=>a.xy[1]-b.xy[1])
     x=left?200-w:465+w
     y=20+column.indexOf(s)*26
    }else{
     search:for(let r=30;r<800;r+=12)for(let i=0;i<16;i++){
      const a=i*Math.PI/8,u=cx+r*Math.cos(a),v=cy+r*Math.sin(a)
      if(u>w&&u<1000-w&&v>14&&v<806&&!used.some(([px,py,pw])=>Math.abs(px-u)<pw+w&&Math.abs(py-v)<26)){
       x=u;y=v;break search
      }
     }
    }
    lines.push(`<path d="M${cx},${cy}L${x},${y}" stroke="var(--map-ink)" stroke-width="1" opacity=".65"/>`)
   }
   used.push([x,y,w])
   texts.push(`<text x="${x}" y="${y}" font-size="${size}" data-city="${s.id}" text-anchor="middle" dominant-baseline="central">${title}</text>`)
  }
  return lines.join('')+texts.join('')
 }
 function outline(group,path){
  group.replaceChildren()
  if(!path)return
  const border=document.createElementNS(path.namespaceURI,'path')
  border.setAttribute('d',path.getAttribute('d'))
  border.setAttribute('class','at-outline')
  group.append(border)
 }
 function createSheet(id,shapes){
  const layer=document.createElement('div')
  layer.className='at-sheet'
  let paths=''
  for(const s of shapes){
   if(s.id==='sea')continue
   if(!label(s.id))continue
   const d=s.id==='46'?pieces(s.d,false):s.d
   const name=label(s.id)
   paths+='<path class="at-land" data-key="'+s.id+'" d="'+d+'" fill-rule="evenodd" aria-label="'+name+'"/>'
  }
  let inset='',sea=''
  if(!id){
   const line=nation.find(s=>s.id==='sea').d
   sea=`<path fill="var(--map-muted)" stroke="var(--map-muted)" stroke-width=".7" d="${pieces(line,false)}"/>`
   inset=`<div class="at-inset"><svg viewBox="560 556 200 255" aria-hidden="true">
    <path d="${pieces(line,true)}" fill="var(--map-muted)" stroke="var(--map-muted)" stroke-width="2"/>
    <path d="${pieces(nation.find(s=>s.id==='46').d,true)}" fill="var(--color-accent)" stroke="var(--color-accent)" stroke-width="1.7"/>
   </svg>南海诸岛</div>`
  }
  layer.innerHTML=`<svg class="at-map" viewBox="${id?'0 0 1000 820':'147 0 735 594'}" role="group" aria-label="${id?province(id).name:'中国'}旅行地图"><g class="at-main">${paths}</g>
  <g class="at-selection" pointer-events="none"></g><g class="at-float" pointer-events="none"></g><g pointer-events="none">${sea}</g>${id?`<g class="at-names" pointer-events="none">${cityLabels(shapes)}</g>`:""}
  </svg>${inset}<div class="at-tip" hidden></div>`
  return layer
 }
 function draw(){
  sheet=sheets.get(id)||createSheet(id,shapes)
  sheets.delete(id)
  sheets.set(id,sheet)
  if(sheets.size>4)sheets.delete([...sheets.keys()].find(k=>k))
  stage.prepend(sheet)
  colourKey=''
  $('.at-toolbar strong').textContent=id?province(id).name:'全国'
  $('.at-back').hidden=!id
  $('.at-toolbar span').textContent=''
 }
 function paint(){
  const key=[id,selected,...view.lit].join('|')
  if(key===colourKey)return
  colourKey=key
  for(const path of sheet.querySelectorAll('.at-land')){
   const k=path.dataset.key
   const p=view.regions.find(p=>p.id===k)
   const n=p?p.n:Number(view.lit.has(k))
   const tone=level(n,p?p.cities.length:6)
   path.style.fill='var(--land-'+tone+')'
   path.classList.toggle('at-visited',n>0)
   path.classList.toggle('at-chosen',k===selected)
  }
  if(id)outline(sheet.querySelector('.at-selection'),sheet.querySelector('.at-chosen'))
 }
 function focus(key){
  if(hover===key)return
  hover=key
  const group=sheet.querySelector('.at-float'),tip=sheet.querySelector('.at-tip')
  if(id){
   outline(group,key?sheet.querySelector('[data-key="'+key+'"]'):null)
   tip.hidden=!key
   if(key)showTip(tip,key)
   return
  }
  const old=group.querySelector('.at-raised:not([data-leaving])')
  group.querySelector('[data-leaving]')?.remove()
  if(old&&!motion.matches){
   old.dataset.leaving=''
   const out=old.animate([{transform:getComputedStyle(old).transform,opacity:1},{transform:'none',opacity:0}],{duration:165})
   out.onfinish=()=>old.remove()
  }else old?.remove()
  tip.hidden=true
  if(!key)return
  const path=sheet.querySelector('[data-key="'+key+'"]')
  if(!path)return
  const clone=path.cloneNode()
  clone.removeAttribute('data-key')
  clone.setAttribute('class','at-lift')
  clone.style.fill='var(--map-highlight)'
  const raised=document.createElementNS(path.namespaceURI,'g')
  raised.setAttribute('class','at-raised')
  raised.setAttribute('aria-hidden','true')
  raised.append(clone)
  if(anchors[key]){
   const [x,y,size]=anchors[key]
   const text=document.createElementNS(path.namespaceURI,'text')
   for(const [attr,value] of Object.entries({x,y,'font-size':size,'text-anchor':'middle','dominant-baseline':'central'}))text.setAttribute(attr,value)
   text.textContent=id?label(key).replace(/(市|地区|自治州|盟)$/,'').slice(0,5):label(key)
   raised.append(text)
  }
  group.append(raised)
  showTip(tip,key)
 }
 function showTip(tip,key){
  const p=view.regions.find(p=>p.id===key)
  const detail=document.createElement('span')
  detail.textContent=p?'已点亮 '+p.n+' / '+p.cities.length:(view.lit.has(key)?'已到访':'未到访')
  tip.replaceChildren(p?p.name:label(key),detail)
  tip.hidden=false
  if(!id&&!motion.matches)tip.animate([{opacity:0},{opacity:1}],{duration:380,easing:'ease-out'})
 }
 function pulse(code){
  const path=sheet.querySelector('[data-key="'+(id?code:code.slice(0,2))+'"]')
  if(!path||motion.matches)return
  const shape=shapes.find(s=>s.id===path.dataset.key)
  const ring=document.createElementNS('http://www.w3.org/2000/svg','circle')
  for(const [k,v] of Object.entries({cx:shape.xy[0],cy:shape.xy[1],r:11,fill:'none',stroke:'var(--seal)','stroke-width':3,'pointer-events':'none'}))ring.setAttribute(k,v)
  ring.style.transformBox='fill-box';ring.style.transformOrigin='center'
  sheet.querySelector('svg').append(ring)
  ring.animate([{opacity:1,transform:'scale(.4)'},{opacity:0,transform:'scale(4)'}],{duration:960,easing:'ease-out'}).onfinish=()=>ring.remove()
  path.animate([{fill:'var(--map-highlight)',filter:'brightness(1.12)'},{fill:path.style.fill,filter:'none'}],{duration:820})
 }
 function render(){
  focus('')
  view=frame(data,year,step)
  const sub=year?year+' 年共':'累计'
  $('.at-card').textContent=(year||data.years[0]||'')+' 年度纪念卡 ↗'
  const nums=[['省级地区',view.provinceCount,' / 34'],['大陆城市',view.total,' / '+mainland],['大陆探索度',pct(view.total,mainland),''],['到访行程',view.tripCount,' 次']]
  $('.at-numbers').innerHTML=nums.map(([name,n,unit])=>`<div><span>${name}</span><b>${n}</b><em>${unit}</em></div>`).join('')
  slider.max=view.events.length;slider.value=step??view.events.length
  speed.disabled=slider.disabled=play.disabled=!view.events.length
  $('.at-date').textContent=!view.events.length?'暂无回放':step===null?sub+' '+view.events.length+' 条足迹':step===0?'旅程起点':view.last.date+'  /  '+label(view.last.code)+'　'+step+' / '+view.events.length
  $('.at-reset').disabled=step===null
  paint()
  panel()
 }
 function panel(){
  const p=current(),side=$('.at-side'),list=$('.at-list')
  const c=byCode.get(selected),r=data.rows.get(selected)
  const active=c&&visited(r?.effectiveStatus)
  const title=p?p.name:'省份图鉴'
  let content=''
  if(c){
   const args=new URLSearchParams({adcode:c.adcode,name:c.name,province:c.provinceName})
   content=`<div class="at-city"><button data-act="close" aria-label="取消选择">×</button><h3>${c.name}</h3><p>${statusNames[r?.effectiveStatus]||'未到访'}</p>
   <div class="at-actions">${r?'<button data-act="open">城市记忆</button>':''}
   <button data-act="new" data-query="${args}">记一程</button>
   ${!active?'<button data-act="mark" '+(busy?'disabled':'')+'>点亮城市</button>':''}</div>
   ${burst===selected?'<p role="status">已点亮</p>':''}</div>`
  }
  if(p)content+=`<div class="at-progress"><div style="width:${100*p.n/p.cities.length}%"></div></div>
   <p><span>已点亮 ${p.n} / ${p.cities.length}</span><span>${pct(p.n,p.cities.length)}</span><span>还差 ${p.cities.length-p.n} 个</span></p>
   <button data-act="filter">${filter==='all'?'只看未点亮':'查看全部'}</button>
   ${id==='65'?'<p>新星市、白杨市仅在列表中显示。</p>':''}`
  side.innerHTML=`<h3>${title}</h3>${content}`
  // Retain rows while the playhead moves, including during touch scrolling.
  const changed=list.dataset.region!==id
  const rows=p?p.cities.filter(c=>filter==='all'||!view.lit.has(c.adcode)):view.regions
  const keys=rows.map(r=>r.adcode||r.id).join(',')
  if(changed||list.dataset.keys!==keys){
   list.dataset.region=id
   list.dataset.keys=keys
   list.innerHTML=rows.map(r=>`<button data-place="${r.adcode||r.id}">${r.short||r.name}<span></span></button>`).join('')||'<p>全部已点亮</p>'
  }
  rows.forEach((row,i)=>{
   const b=list.children[i],span=b.lastElementChild
   if(p){
    const pressed=String(row.adcode===selected)
    if(b.getAttribute('aria-pressed')!==pressed)b.setAttribute('aria-pressed',pressed)
   }else b.classList.toggle('at-lit',!!row.n)
   const text=p?(view.lit.has(row.adcode)?'✦ 已点亮':'未点亮'):row.n+' / '+row.cities.length+'  ›'
   if(span.textContent!==text)span.textContent=text
  })
  if(changed)list.scrollTop=scrollPositions.get(id)||0
  const ranking=view.ranking.filter(([k])=>k.startsWith(id)).slice(0,3)
  $('.at-rank').innerHTML='<h3>最常到访</h3>'+(ranking.map(([k,n],i)=>`<button data-place="${k}">0${i+1}　${label(k)}<span>${n} 次</span></button>`).join('')||'<p>暂无已发布的到访行程</p>')
 }
 function transition(old,origin){
  if(motion.matches){old.remove();return}
  const incoming=sheet
  old.inert=true
  old.style.transformOrigin=origin
  // Let the browser rasterize a new complex SVG before moving either layer.
  // A second selection or unmount can cancel the warm-up as well as the animation.
  incoming.style.opacity='0.01'
  let raf,leave,enter
  const done=()=>{
   cancelAnimationFrame(raf)
   old.remove()
   old.inert=false
   old.style.transformOrigin=''
   incoming.style.opacity=''
   leave?.cancel();enter?.cancel()
   finishTransition=()=>{}
  }
  finishTransition=done
  const start=()=>{
   const timing={duration:225,easing:'cubic-bezier(.22,.68,.28,1)',fill:'both'}
   leave=old.animate([{opacity:1,transform:'none'},{opacity:0,transform:id?'scale(1.15)':'scale(.94)'}],timing)
   enter=incoming.animate([{opacity:.01,transform:id?'scale(.94)':'scale(1.06)'},{opacity:1,transform:'none'}],timing)
   enter.onfinish=()=>{if(finishTransition===done)done()}
  }
  raf=requestAnimationFrame(()=>{raf=requestAnimationFrame(start)})
 }
 async function choose(key){
  if(busy)return
  const next=key.slice(0,2)
  if(pending&&pending===key)return
  const seq=++loadId
  pending=''
  stage.removeAttribute('aria-busy')
  stop()
  finishTransition()
  cancelAnimationFrame(hoverFrame)
  focus('')
  if(next===id){
   selected=key;filter='all';paint();panel()
   if(mobile.matches)$('.at-side').scrollIntoView({block:'nearest',behavior:motion.matches?'instant':'smooth'})
   return
  }
  pending=key
  stage.setAttribute('aria-busy','true')
  $('.at-toolbar span').textContent=next?'正在展开'+province(next).short+'…':'返回全国'
  let map
  try{
   map=next?await loadMap(next):nation
  }catch{
   if(seq!==loadId||!alive)return
   pending=''
   stage.removeAttribute('aria-busy')
   $('.at-toolbar span').textContent='加载失败，请重新选择'
   return
  }
  if(seq!==loadId||!alive)return
  const old=sheet
  const s=nation.find(s=>s.id===next)
  const origin=s?((s.xy[0]-147)/735*100)+'% '+(s.xy[1]/594*100)+'%':'center'
  scrollPositions.set(id,$('.at-list').scrollTop)
  pending=''
  old.querySelector('.at-float').replaceChildren()
  old.querySelector('.at-tip').hidden=true
  hover=''
  id=next;selected=key.length===6?key:'';filter='all';shapes=map
  draw();paint();panel()
  stage.removeAttribute('aria-busy')
  transition(old,origin)
  if(mobile.matches)$('.at-toolbar').scrollIntoView({block:'nearest',behavior:motion.matches?'instant':'smooth'})
 }
 async function mark(){
  const c=byCode.get(selected),r=data.rows.get(selected)
  if(!c||busy||visited(r?.effectiveStatus))return
  const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())
  if(!confirm('确认将'+c.name+'标记为到访？将使用今天（'+date+'）作为手动到访日。历史行程请选「记一程」。'))return
  busy=true;panel()
  try{
   const {adcode,name,provinceName}=c
   const saved=await api.saveFootprint({city:{adcode,name,provinceName},manualStatus:'visited',expectedRevision:r?.revision??0,manualDate:{precision:'day',year:Number(date.slice(0,4)),month:Number(date.slice(5,7)),day:Number(date.slice(8))},...(r?.note!=null?{note:r.note}:{})})
   invalidateTravel()
   if(!alive)return
   burst=adcode
   year='';step=null;stop()
   const rows=new Map(data.rows);rows.set(adcode,saved)
   refresh([...rows.values()],trips)
  }catch{if(alive)note('未能确认保存结果，请刷新后核对城市状态。')}
  finally{busy=false;if(alive)panel()}
 }
 let trips=[]
 function refresh(rows,visits){
  trips=visits;data=history(rows,visits)
  select.innerHTML='<option value="">全部年份</option>'+data.years.map(y=>'<option>'+y+'</option>').join('')
  select.value=year;select.disabled=false
  $('.at-card').disabled=!data.years.length
  note(data.unknown?data.unknown+' 个目录外地点未计入地图。':'')
  $('.at-ready').hidden=false
  render()
  const before=memory.current
  memory.current=new Set(view.lit)
  if(before)for(const k of view.lit)if(!before.has(k))pulse(k)
 }
 on(select,'change',()=>{stop();year=select.value;step=null;filter='all';render()})
 on(slider,'input',()=>{stop();step=Number(slider.value);render()})
 on($('.at-reset'),'click',()=>{stop();step=null;render()})
 const speed=$('.at-speed')
 let rate=1
 function showRate(){
  speed.textContent=rate+'×'
  speed.title='回放速度 '+rate+' 倍，点击切换至 '+(rate%3+1)+' 倍'
  speed.setAttribute('aria-label',speed.title)
 }
 function tick(){
  if(!alive)return
  const prev=step?view.lit:new Set()
  step++;render()
  if(!prev.has(view.last.code))pulse(view.last.code)
  if(step>=view.events.length)stop()
 }
 function schedule(){
  clearInterval(timer)
  timer=setInterval(tick,Math.round(1150/rate))
 }
 showRate()
 on(speed,'click',()=>{
  rate=rate%3+1
  showRate()
  if(timer)schedule()
 })
 on(play,'click',()=>{
  if(timer){stop();return}
  if(step===null||step>=view.events.length)step=0
  play.textContent='Ⅱ 暂停'
  schedule();tick()
 })
 on(document,'visibilitychange',()=>{if(document.hidden)stop()})
 on($('.at-back'),'click',()=>choose(''))
 on(stage,'pointerover',e=>{
  if(e.pointerType==='touch'||pending||stage.querySelector('[inert]'))return
  const key=e.target.dataset.key||''
  cancelAnimationFrame(hoverFrame)
  hoverFrame=requestAnimationFrame(()=>focus(key))
 })
 on(stage,'pointerleave',()=>{cancelAnimationFrame(hoverFrame);focus('')})
 function openPlace(key){
  if(busy||!key)return
  const row=data.rows.get(key)
  if(id&&row?.regionId&&visited(row.effectiveStatus)){
   stop()
   navigate('/cities/'+encodeURIComponent(row.regionId)+'?album=1')
   return
  }
  choose(key)
 }
 on(stage,'click',e=>openPlace(e.target.dataset.key))
 on($('aside'),'click',e=>{
  const b=e.target.closest('button')
  if(!b||busy)return
  if(b.dataset.place)return openPlace(b.dataset.place)
  switch(b.dataset.act){
   case 'close':selected='';render();break
   case 'filter':filter=filter==='all'?'missing':'all';panel();break
   case 'mark':mark();break
   case 'open':navigate('/cities/'+encodeURIComponent(data.rows.get(selected).regionId));break
   case 'new':navigate('/visits/new?'+b.dataset.query)
  }
 })
 on($('.at-card'),'click',()=>{
  stop()
  const y=year||data.years[0]
  $('.at-preview').innerHTML=annual(y,frame(data,y))
  $('dialog').showModal()
 })
 on($('.at-close'),'click',()=>$('dialog').close())
 on($('.at-save'),'click',()=>{
  const a=document.createElement('a')
  a.href=URL.createObjectURL(new Blob([$('.at-preview').innerHTML],{type:'image/svg+xml;charset=utf-8'}))
  a.download='山海足迹-'+(year||data.years[0])+'.svg';a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),1500)
 })
 draw()
 Promise.all([api.listCities({signal}),api.listVisits({lifecycle:'published',deleted:false},{signal})]).then(([rows,v])=>{
  if(!alive)return
  refresh(rows,v)
  const code=new URLSearchParams(location.search).get('adcode')
  if(byCode.has(code))choose(code)
 }).catch(()=>{if(alive)note('足迹加载失败，请刷新页面重试。')})
 return ()=>{alive=false;cancelAnimationFrame(hoverFrame);finishTransition();sheets.clear();controller.abort();stop();root.replaceChildren()}
}
