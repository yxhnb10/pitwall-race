import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChampionship, defaultPoints } from "./championship.mjs";

const now = () => Date.UTC(2026,11,31,17), subject = "e".repeat(43), rival = "t".repeat(43);
const preset = {name:"雪邦",trackId:"sepang",sessionType:"race"};
const roster = new Map([["a",{ passIdentity:{subject} }],["b",{ passIdentity:{subject:rival} }]]);
function book(id="aaaaaaaaaaaaaaaa", mode="multiplayer") {
  return { mode, at:now(), raceId:id, log:[{driver:"a",reason:"第 5 次",at:now(),s:120},{driver:"b",reason:"另一位的私密判罚"}],
    cases:[{id:"c1"}],results:{id,final:true,rows:[
      { peer:"a", name:"阿甲",carNumber:"003",position:1,timeS:98.04,laps:3,penaltyS:5 },
      { peer:"b", name:"乙",carNumber:"03",position:2,timeS:101.7,laps:3 },
    ]} };
}
function setup(file=null) {
  const league=createChampionship({file,now,saveFile:(file,d)=>{if(file)writeFileSync(file,JSON.stringify(d));}});
  const change=(action,patch)=>league.change({action:"league-"+action,leagueRevision:league.read().revision,...patch},"测试裁判");
  const add=(name="揭幕战")=>change("schedule",{at:now(),name}).rounds.at(-1).id;
  const score=(race,round,teams=["A","A"])=>change("score",{race,round,teams,points:defaultPoints});
  return {league,change,score,add};
}
test("post-flag grid penalties append to the correct private record and archive exactly once",()=>{
  for(const session of ["practice","qualifying"]){
    const {league}=setup(), e=book(), p={...preset,sessionType:session};
    league.record(e,p,roster);
    e.log.push({at:now()+5000,action:session+"-extra-crossing",driver:"a",reason:"二次冲线，正赛罚退五位"});
    e.results.rows[0].position=2;
    league.record(e,p,roster); league.record(e,p,roster);
    const archived=league.read(e.raceId);
    assert.equal(archived.revision,2);
    assert.equal(archived.detail.log.length,3);
    assert.equal(archived.detail.rows[0].position,1);
    assert.equal(league.mine(subject).entries[0].row.notices.at(-1).reason,e.log.at(-1).reason);
    assert.equal(league.mine(rival).entries[0].row.notices.length,1);
  }
});

test("only verified multiplayer races score once, classify by stable pass, not nickname, AI/qualifying and DSQ do not score",()=>{
  const {league,add,score}=setup(), e=book();
  league.record({...e,results:null},preset,roster);
  league.record({...e,raceId:"zzzzzzzzzzzzzzzz"},preset,roster);
  assert.equal(league.read().history.length,0);
  league.record(e,preset,roster); league.record(e,preset,roster);
  const r1=add(), s=score(e.raceId,r1);
  assert.equal(s.history.length,1);
  assert.deepEqual(s.standings[2027].drivers.map(r=>r.number),["003","03"]);
  assert.equal(s.standings[2027].teams[0].points,43);
  assert.equal(s.standings[2027].teams[0].starts,1);
  assert.throws(()=>score(e.raceId,add()),/一次/);
  for(const [id,mode,timed] of [["b","drill"],["c","solo"],["d","multiplayer",true],["f","multiplayer"]]){
    const x=book(id.repeat(16),mode);
    league.record(x,timed?{...preset,sessionType:"qualifying"}:preset,id==="f"?new Map():roster);
    assert.throws(()=>score(x.raceId,add()),/真人/);
  }
  const next=book("eeeeeeeeeeeeeeee");
  next.results.rows[0].name="已改名"; next.results.rows[1].dq=true;
  league.record(next,preset,roster);
  const second=score(next.raceId,add(),["B","C"]).standings[2027];
  assert.deepEqual(second.drivers.map(r=>[r.name,r.points]),[["已改名",50],["乙",18]]);
  assert.deepEqual(second.teams.map(r=>r.points),[43,25,0]);
});
test("appeals are driver-scoped, reviewed with revision control, original results and audit survive restarts",t=>{
  const root=mkdtempSync(join(tmpdir(),"pitwall-championship-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,"event"), {league,add,change,score}=setup(file), e=book(),race=e.raceId;
  league.record(e,preset,roster);
  const round=add(),first=score(race,round);
  const personal=league.mine(subject);
  assert.equal(personal.entries.length,1);
  assert(!JSON.stringify(personal).includes("另一位的私密判罚"));
  assert(!JSON.stringify(first).includes(subject));
  assert.throws(()=>league.appeal("x".repeat(43),{race,text:"请求"}),/参赛/);
  league.appeal(subject,{race,text:"第 3 圈进站",row:1});
  assert.equal(league.pending,1);
  assert.throws(()=>league.appeal(subject,{race,text:"重复"}),/已有/);
  assert.throws(()=>change("cancel",{round,leagueRevision:first.revision}),/刷新/);
  change("review",{race,row:0,status:"reviewing",text:"调取轨迹"});
  assert.equal(league.pending,1);
  const next=change("review",{race,row:0,round,status:"amended",adjustment:-2,text:"记录更正"});
  assert.equal(league.pending,0);
  assert.equal(next.standings[2027].teams[0].points,41);
  const restored=setup(file);
  assert.equal(restored.league.read(race).detail.rows[0].timeS,98.04);
  assert.equal(restored.league.read(race).detail.cases[0].id,"c1");
  assert.equal(restored.league.mine(subject).entries[0].points,23);
  assert.equal(restored.league.mine(rival).entries[0].reviews.length,0);
  assert.equal(restored.league.mine(subject).entries[0].reviews[0].text,"第 3 圈进站");
  assert.throws(()=>restored.change("unscore",{race,round,text:""}),/说明/);
  const undone=restored.change("unscore",{race,round,text:"分站有误"});
  assert.equal(undone.standings[2027].teams.length,0);
  assert.equal(undone.audit[0].reason,"分站有误");
});
test("secondary archive errors do not interrupt primary settlement or overwrite malformed data",()=>{
  const league=createChampionship({file:null,now,saveFile:()=>{throw Error("storage unavailable");}});
  league.record(book(),preset,roster);
  assert.match(league.warning,/档案/);
  assert.equal(league.read().history.length,0);
});
