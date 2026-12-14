import { renderEvidence } from "./fia-controls.mjs";
const el = id => document.getElementById("league-" + id);
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent:text });
const button = (text, onclick) => Object.assign(make("button",text),{type:"button",onclick});
const date = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});
const time = ms => date.format(new Date(ms));
const beijing = ms => new Date(ms+8*3600000).toISOString();
const statusText = {pending:"车手申诉",reviewing:"复核中",amended:"更正裁决",upheld:"维持原判"};
const modeText = {multiplayer:"真人",solo:"自己驾驶",drill:"全 AI"};
const names = {"league-score":"计入分站","league-schedule":"保存赛历","league-cancel":"取消分站","league-unscore":"撤销计分","league-review":"复核"};
const causes = {"yellow-pass":"黄旗下疑似超车","vsc-pass":"VSC 下疑似超车",collision:"接触"};
const who = d => [d.number && "#"+d.number,d.name].filter(Boolean).join(" ");
const title = r => [time(r.at),modeText[r.mode],r.name,r.name.endsWith(r.segment??"正赛")?"":r.segment??"正赛"].filter(Boolean).join(" · ");
function table(head, list, caption) {
  const t = make("table",""); t.className="stewards-results"; t.setAttribute("aria-label",caption);
  const row=t.createTHead().insertRow();
  for(const text of head) row.append(Object.assign(make("th",text),{scope:"col"}));
  const body=t.createTBody();
  for(const cells of list) {
    const r=body.insertRow();
    for(const value of cells) r.insertCell().append(value ?? "—");
  }
  return t;
}
function options(select, list, selected) {
  select.replaceChildren(...list.map(([id,text])=>new Option(text,String(id))));
  if(list.some(([id])=>String(id)===String(selected)))select.value=String(selected);
}
export function mountChampionship(token, actionLabel) {
  const panel=document.getElementById("league");
  let data, editing, busy=false, version=0;
  const year = () => Number(el("year").value);
  const currentRace = () => el("races").value;
  const selectedRound = () => data?.rounds.find(r=>r.race && r.race===data.detail?.id);
  const message = (text, error=false) => { el("status").textContent=text; el("status").toggleAttribute("data-error",error); };
  const notify = current => {
    el("warning").textContent=current.leagueWarning || "";
    el("warning").hidden=!current.leagueWarning;
    el("pending").textContent=current.leaguePending ? "· "+current.leaguePending+" 条待处理" : "";
  };
  async function request(id="",post=null,index=null) {
    if(!token() || busy)return;
    busy=true;
    const seq=++version;
    panel.setAttribute("aria-busy","true");
    message(post?"正在保存…":"正在读取…");
    const read = async race => fetch("/api/racecontrol?league="+encodeURIComponent(race),{cache:"no-store"});
    try {
      const response=post ? await fetch("/api/racecontrol",{method:"POST",headers:{
        "content-type":"application/json","x-race-control-token":token()},
        body:JSON.stringify({leagueRevision:data.revision,race:id,...post})}) : await read(id);
      let next=await response.json();
      if(!response.ok) throw Error(next.error||"操作失败，请刷新。");
      if(!next.detail && next.history.length) {
        const res=await read(next.history[0].id);
        next=await res.json();
        if(!res.ok)throw Error(next.error);
      }
      if(seq!==version)return;
      data=next;
      render(post?.at ? Number(beijing(post.at).slice(0,4)) : year()||data.year);
      if(post?.action==="league-schedule")el("round").reset();
      if(index!==null) {
        el("review-driver").value=String(index); renderReviews();
        el("reviews").open=true;
        el("review-driver").focus();
      }
      message(data.warning || (post ? "已保存。" : "已归档 "+data.history.length+" 节"),Boolean(data.warning));
    }catch(error) {
      if(seq!==version)return;
      if(data?.detail)el("races").value=data.detail.id;
      message(error.message,true);
    }finally{
      if(seq===version){ busy=false;panel.removeAttribute("aria-busy"); }
    }
  }
  function render(season) {
    const years=new Set([season,data.year,...Object.keys(data.standings).map(Number)]);
    options(el("year"),[...years].sort((a,b)=>b-a).map(y=>[y,y+" 赛季"]),season);
    el("inbox").replaceChildren(...data.reviews.map(r=>button(statusText[r.status]+" · "+r.name+" · "+time(r.at),()=>request(r.race,null,r.row))));
    el("pending").textContent=data.reviews.length ? "· "+data.reviews.length+" 条待处理" : "";
    options(el("races"),data.history.map(item=>[item.id,title(item)]),data.detail?.id);
    if(!data.history.length) options(el("races"),[["","本次更新后结算的场次将列在这里"]]);
    el("detail").hidden=!data.detail;
    el("audit").replaceChildren(...data.audit.map(r=>make("li",[time(r.at),r.actor,names[r.action],r.name,r.driver,r.reason].filter(Boolean).join(" · "))));
    renderSeason();
    if(data.detail)renderRace();
  }
  function renderSeason() {
    const standings=data.standings[year()];
    for(const section of ["drivers","teams"]) {
      const isDriver=section==="drivers", list=standings?.[section]??[];
      el(section).replaceChildren(list.length?table(["名次",isDriver?"车手":"车队","胜场","积分"],
        list.map((r,i)=>[i+1,isDriver?who(r):r.name,r.wins,r.points]),isDriver?"车手排名":"车队排名"):make("p","本赛季暂无积分。"));
    }
    const rounds=data.rounds.filter(r=>Number(beijing(r.at).slice(0,4))===year());
    el("calendar").replaceChildren(...rounds.map(r=>{
      const line=make("div","");line.className="league-line";
      line.append(make("time",time(r.at)),make("strong",r.name));
      if(r.race)line.append(button("查看成绩",()=>request(r.race)));
      else line.append(button("编辑",()=>{
        editing=r.id;
        el("name").value=r.name;
        el("date").value=beijing(r.at).slice(0,16);
        el("save").textContent="保存修改";el("save").nextElementSibling.hidden=false;
        el("name").focus();
      }),button("取消分站",()=>{
        if(confirm("从赛历中移除「"+r.name+"」？"))void request(currentRace(),{action:"league-cancel",round:r.id});
      }));
      return line;
    }));
    options(el("select-round"),[["","选择未计分分站"],...rounds.filter(r=>!r.race).map(r=>[r.id,time(r.at)+" · "+r.name])]);
  }
  function renderRace() {
    const r=data.detail, scored=selectedRound(), edit=r.canScore&&!scored;
    const line=(d,i)=>{
      const team=Object.assign(document.createElement("input"),{maxLength:32,placeholder:"独立车手"});
      team.setAttribute("aria-label",who(d)+" 的车队");
      return [d.dq?"DSQ":d.dnf?"DNF":d.position,who(d),d.laps,d.timeS==null?"—":d.timeS.toFixed(3),
        d.penaltyS? "+"+d.penaltyS+" 秒":"—",edit?team:scored?.teams[i]||"—",
        scored&&d.classified?(scored.points[d.position-1]??0)+(scored.adjustments[i]??0):"—"];
    };
    el("classification").replaceChildren(table(["名次","车手","圈","成绩（秒）","罚时","车队","积分"],r.rows.map(line),"原始成绩"));
    el("note").textContent=scored?"已计入「"+scored.name+"」 · "+time(scored.at):edit?
      "填写车队后选择分站。留空只计车手积分，同名车队的积分相加。DNF、DSQ 得 0 分。":
      "此场次仅存档。联赛计分适用于身份已核验、有有效完赛成绩的真人正赛。";
    el("score").hidden=!edit;el("unscore").hidden=!scored;el("reason").value="";
    el("points").value=data.defaultPoints.join(" ");
    options(el("review-driver"),r.rows.map((d,i)=>[i,who(d)]));
    el("reviews").hidden=!r.rows.length;
    el("decision").value="reviewing";el("response").value="";
    renderReviews();
    const cases=r.cases.map((c,i)=>[i,time(c.at)+" · "+(causes[c.kind]??"赛道事件")+" · "+
      c.drivers.map(s=>r.rows.find(d=>d.peer===s.id)?.name||"车手").join(" / ")]);
    options(el("cases"),cases.length?cases:[["",r.unavailable?"证据文件不可用":"本节没有事故线索"]]);
    renderCase();
    el("log").replaceChildren(...r.log.map(item=>make("li",[new Date(item.at).toLocaleTimeString("zh-CN"),item.name,item.reason || actionLabel(item.action),
      Number.isFinite(item.s)?Math.round(item.s)+" 米":""].filter(Boolean).join(" · "))));
  }
  function renderCase() {
    const r=data.detail;
    renderEvidence(el("evidence"),{results:r},r.cases[el("cases").value]);
  }
  function renderReviews() {
    const row=Number(el("review-driver").value), d=data.detail.rows[row];
    const list=data.detail.reviews.filter(r=>r.row===row);
    el("review-list").replaceChildren(...list.map(r=>make("li",[time(r.at),statusText[r.status],r.actor,r.text,
      r.adjustment?"积分 "+(r.adjustment>0?"+":"")+r.adjustment:""].filter(Boolean).join(" · "))));
    el("adjustment").parentElement.hidden=!(d?.classified && selectedRound() && el("decision").value==="amended");
    el("adjustment").value="0";
  }
  el("year").onchange=()=>{ el("round").reset();renderSeason(); };
  el("races").onchange=()=>request(currentRace());
  el("cases").onchange=renderCase;
  el("decision").onchange=renderReviews;
  el("review-driver").onchange=()=>{ el("response").value="";renderReviews(); };
  el("round").onreset=()=>{ editing=null;el("save").textContent="添加分站";el("save").nextElementSibling.hidden=true; };
  el("round").onsubmit=e=>{
    e.preventDefault();
    const at=Date.parse(el("date").value+"+08:00");
    void request(currentRace(),{action:"league-schedule",name:el("name").value,at,round:editing});
  };
  el("score").onsubmit=e=>{
    e.preventDefault();
    const points=el("points").value.trim().split(/[\s,，]+/).map(Number);
    const teams=Array.from(el("classification").querySelectorAll("input"),node=>node.value);
    const select=el("select-round");
    if(confirm("将「"+data.detail.name+"」计入「"+select.selectedOptions[0].text+"」？"))
      void request(currentRace(),{action:"league-score",round:select.value,points,teams});
  };
  el("unscore").onsubmit=e=>{
    e.preventDefault();
    if(confirm("撤销本站全部车手和车队积分？原始成绩与复核记录将保留。"))
      void request(currentRace(),{action:"league-unscore",round:selectedRound().id,text:el("reason").value});
  };
  el("review").onsubmit=e=>{
    e.preventDefault();
    const row=Number(el("review-driver").value), adjustment=Number(el("adjustment").value);
    if(!confirm("保存对 "+who(data.detail.rows[row])+" 的复核结论"+(adjustment?"，本次积分调整 "+adjustment:"")+"？"))return;
    void request(currentRace(),{action:"league-review",row,round:selectedRound()?.id,status:el("decision").value,text:el("response").value,adjustment},row);
  };
  el("refresh").onclick=()=>request(currentRace());
  panel.ontoggle=()=>{if(panel.open)void request(currentRace());};
  return {notify,clear(){
    version++;busy=false;data=null;panel.open=false;
    for(const id of ["classification","calendar","inbox","evidence","log","review-list","audit","drivers","teams","races","review-driver","cases"])el(id).replaceChildren();
    el("detail").hidden=true;el("round").reset();el("review").reset();
  }};
}
