// Adapt the shared HUD slots for a single-speed EV. All other cars keep their usual cells.
export function electricHud(name, source) {
  function edit(from,to) {
    if (!source.includes(from)) throw Error("EV native UI hook changed: "+from);
    source=source.replace(from,to);
  }
  if(name==="components/hud/styles/BladeHud.tsx"){
    for(const [cell,label,value,unit] of [
      ["Tyre","Hoosier",'"R20"',"SLICK"],
      ["Fuel","输出功率","t.mgukPowerKw","/ {t.limitKw} kW"],
      ["Electronics","下压力","t.downforceN","N"]
    ]){
      const tag='<'+cell+'Cell t={t} '+(cell==="Tyre"?'compound={compound} ':'')+'w={w} />';
      edit(tag,'{t.dre26 ? <div className={CELL+" items-center"}><span className={UNIT}>'+label+
        '</span><span className="mt-[7px] flex items-baseline gap-2"><b className={VAL+" text-[27px]"}>{'+value+
        '}</b><span className={UNIT}>'+unit+'</span></span></div> : '+tag+'}');
    }
  }
  if(name==="components/hud/styles/PhoneHud.tsx"){
    edit('{hasErs ? (','{t.dre26 ? <span className={HUD_LBL}>{t.mgukPowerKw} / {t.limitKw} kW</span> : hasErs ? (');
  }
  if(name==="components/hud/PauseMenu.tsx"){
    edit('const canFly = ', 'const canFly = !props.dreSession && ');
    edit('const trackInfo = getTrackInfo(ACTIVE_TRACK_ID);',
      'const trackInfo = props.dreSession ? {name:props.dreTitle, city:"",country:"DRe26"} : getTrackInfo(ACTIVE_TRACK_ID);');
    edit('const tabs = useMemo(\n    () =>', 'const tabs = useMemo(\n    () => props.dreSession ? [{ id:"settings" as const, label:tx("tabs.session"), icon:"options" as const }] :');
    for (const tag of ['<TrackQualityBadge track={trackInfo} size="sm" />','<MadeBy trackSource={trackModelSource(trackInfo)} carId={props.carId} />']) edit(tag,'{!props.dreSession && '+tag+'}');
    edit('<SessionPanel {...props} />','(props.dreSession || <SessionPanel {...props} />)');
  }
  if(name==="components/menu/TitleMenu.tsx"){
    edit('<CircuitBrowser','<CircuitBrowser electric={dreActive}');
  }
  if(name==="components/menu/CircuitBrowser.tsx"){
    edit('venues = CIRCUIT_VENUES }) => {',`venues: catalog = CIRCUIT_VENUES, electric = false }) => {
  const venues = electric ? [...catalog, parkVenue] : catalog;`);
    edit('export const CircuitBrowser:', `import parkLine from "pitwall-park-line";
const parkLayout = {id:"luogang",name:"骆岗公园",country:"中国",city:"合肥",region:"Asia",
  layout:"2023 高速避障", lengthM:1040,quality:"original",direction:"",turns:0};
const parkVenue = {...parkLayout,layouts:[parkLayout]};
const ParkOutline = () => {
  const points=parkLine.filter((_,i)=>i%4===0);
  const x=points.map(p=>p[0]),y=points.map(p=>p[1]);
  const bounds=(v:number[])=>Math.max(...v)-Math.min(...v);
  return <svg viewBox={[Math.min(...x)-9000,Math.min(...y)-9000,bounds(x)+18000,bounds(y)+18000].join(" ")}
    className="size-full" aria-label="骆岗公园">
    <polygon points={points.join(" ")} fill="none" stroke="currentColor" strokeWidth={3400} strokeLinejoin="round"/>
    <circle cx={x[0]} cy={y[0]} r={5200} fill="var(--color-lc-volt)"/>
  </svg>;
};
export const CircuitBrowser:`);
    edit('const pb = bestLapForCircuit(bestLaps, t.id, vehicleModel);', `if(t.id==="luogang")return {title:v.name,meta:"中国 · 合肥 · 1.04 km",media:<ParkOutline/>,badges:<Badge size="sm">高速避障</Badge>};
        const pb = electric ? null : bestLapForCircuit(bestLaps, t.id, vehicleModel);`);
    edit('const active = t.id === trackId;', `if(t.id==="luogang")return <>
          <div className="aspect-video w-full"><ParkOutline/></div>
          <h3 className="lc-h3 m-0">{v.name}</h3>
          <p className="lc-body">合肥 · 2023 高速避障 · 约 1.04 km</p>
          <p className="lc-body">DRe26 单人计时。通过起点开始计时，碰桩或越界时本圈无效。</p>
        </>;
        const active = t.id === trackId;`);
    edit('if (t.id === trackId) return', 'if(t.id==="luogang") return {label:"开始驾驶",disabled:false,run:()=>location.assign("/drive/dre26/?track=luogang")}; if (t.id === trackId) return');
    edit('const circuitPbs = selectDetailPbs(', 'const circuitPbs = electric ? [] : selectDetailPbs(');
  }
  return source;
}
