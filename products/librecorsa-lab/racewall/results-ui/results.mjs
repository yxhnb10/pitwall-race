const by = id => document.getElementById(id);
const make = (tag,text) => Object.assign(document.createElement(tag),{textContent:text});
const who = row => [row.number && "#"+row.number,row.name].filter(Boolean).join(" ");
const date = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Shanghai"});
const time = at => date.format(new Date(at));
const titles = {pending:"已提交",reviewing:"复核中",upheld:"维持原判",amended:"更正裁决"};
const duration = ms => Number.isFinite(ms) ? Math.floor(ms/60000)+":"+((ms%60000)/1000).toFixed(3).padStart(6,"0") : "—";
let data, busy = false;
function season() {
  const year=by("year").value;
  for(const kind of ["drivers","teams"]) {
    const board = data.standings[year]?.[kind];
    if(!board?.length){by(kind).replaceChildren(make("p","本赛季暂无积分。"));continue;}
    const table = make("table","");
    const head=table.createTHead().insertRow();
    for(const name of ["名次",kind==="drivers"?"车手":"车队","胜场","积分"])head.append(Object.assign(make("th",name),{scope:"col"}));
    const body=table.createTBody();
    board.forEach((row,i)=>{
      const tr=body.insertRow();
      for (const val of [i+1,who(row),row.wins,row.points]) tr.insertCell().textContent=val;
    });
    by(kind).replaceChildren(table);
  }
  const rounds=data.rounds.filter(r=>String(new Date(r.at+28800000).getUTCFullYear())===year);
  by("calendar").replaceChildren(...rounds.map(r=>make("li",[time(r.at),r.name,r.scored?"已计分":""].filter(Boolean).join("　"))));
  if(!rounds.length)by("calendar").append(make("li","暂无赛程。"));
}
function record() {
  const item=data.entries.find(r=>r.id===by("sessions").value);
  by("record").hidden=!item;
  by("reason").value="";
  by("reply").textContent="";
  if(!item)return;
  const r=item.row;
  by("driver").textContent=who(r)+(item.team?" · "+item.team:"");
  const stats=[["名次",r.dq?"DSQ":r.dnf?"DNF":r.position?"P"+r.position:"—"],["圈数",r.laps],
    ["最快圈",duration(r.bestLapMs)],["罚时",r.penaltyS+" 秒"],["赛道限制",r.strikes+" 次"],["本站积分",item.points??"—"]];
  by("stats").replaceChildren(...stats.map(([k,v])=>{
    const group=make("div","");group.append(make("dt",k),make("dd",v));return group;
  }));
  by("events").hidden=!r.notices.length;
  by("notes").replaceChildren(...r.notices.map(n=>make("li",[time(n.at),n.s!=null?n.s+" 米":"",n.reason].filter(Boolean).join(" · "))));
  by("reviews").replaceChildren(...item.reviews.map(n=>make("li",[time(n.at),titles[n.status],n.text,n.adjustment?"积分调整 "+n.adjustment:""].filter(Boolean).join(" · "))));
  by("appeal").hidden=item.reviews.some(r=>r.status==="pending");
}
function clear() {
  data=null;
  by("results").hidden=true;
  for(const key of ["driver","stats","sessions","notes","reviews","drivers","teams","calendar"])by(key).replaceChildren();
  by("reason").value="";
}
async function load(appeal) {
  if(busy)return;
  const race=by("sessions").value;
  busy=true;
  by("sessions").disabled=by("reload").disabled=by("appeal").querySelector("button").disabled=true;
  try {
    const res=await fetch("/api/race/my-results",appeal?{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({race,text:by("reason").value.trim()})}:{cache:"no-store"});
    if(res.status===401){
      clear();by("login").hidden=false;
      by("status").textContent="登录后查看联赛积分、个人成绩和申诉进度。";return;
    }
    const next=await res.json();
    if(!res.ok)throw Error(next.error||"请稍后重试。");
    data=next;
    by("login").hidden=true;by("results").hidden=false;
    by("status").textContent="";
    by("sessions").replaceChildren(...data.entries.map(e=>new Option([time(e.at),e.name,e.name.endsWith(e.segment||"正赛")?"":e.segment||"正赛"].filter(Boolean).join(" · "),e.id)));
    if(data.entries.some(e=>e.id===race))by("sessions").value=race;
    if(!data.entries.length)by("sessions").append(new Option("暂无已归档的参赛记录",""));
    const nearest=Object.keys(data.standings).sort((a,b)=>Math.abs(a-data.year)-Math.abs(b-data.year)||b-a)[0];
    const selected=by("year").value||nearest||String(data.year);
    const years=[...new Set([String(data.year),...Object.keys(data.standings)])].sort().reverse();
    by("year").replaceChildren(...years.map(y=>new Option(y+" 赛季",y,false,y===selected)));
    season();record();
    if(appeal)by("reply").textContent="申诉已提交，处理进度会显示在这里。";
  }catch(e){
    by(appeal?"reply":"status").textContent=e.message;
  }finally{
    busy=false;
    by("sessions").disabled=by("reload").disabled=by("appeal").querySelector("button").disabled=false;
  }
}
by("year").onchange=season;
by("sessions").onchange=record;
by("reload").onclick=()=>load(false);
by("appeal").onsubmit=e=>{ e.preventDefault();void load(true); };
window.addEventListener("pageshow",event=>{ if(event.persisted){clear();void load(false);} });
void load(false);
