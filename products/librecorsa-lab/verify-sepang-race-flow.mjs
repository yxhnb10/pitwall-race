import path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { loadSafetyLayouts, inPit, forwardPitEntry } from "./racewall/race-safety.mjs";
import { issueSafetyCar, tickSafetyCar } from "./racewall/safety-car.mjs";
import { judgeWhiteLine } from "./racewall/white-line-judge.mjs";

const dist = path.resolve(process.argv[2]);
const layout = loadSafetyLayouts(path.join(dist,"web")).sepang_practice;
const spec = createRequire(import.meta.url)(path.join(dist,"race-runtime.cjs")).raceTyreSpec("lc26");
const {length,exitS,samples,lane} = layout;
const nearest = s => samples.reduce((a,b)=>Math.abs(a.s-s)<Math.abs(b.s-s)?a:b);
function runMerge(stopped, blocking, speed = 0) {
  const driver = { id:"p1", ws:{readyState:1}, progress:{laps:1, distM:0} };
  const room = { layout, length, flag:"green", outAt:0, start:{grid:["p1"], laps:15},
    drivers:new Map([["p1",driver]]), book:{reports:{}} };
  let t=10_000;
  issueSafetyCar(room,"deploy",t);
  const start = room.sc.pitM;
  for (let i=1; i<=250; ++i) {
    t+=100;
    const s = blocking && i<=100 ? exitS : stopped + i*.1*speed/3.6;
    driver.motion = { t,pos:nearest(s).p,s,pit:null,speed };
    driver.progress.distM = length+s;
    tickSafetyCar(room,t);
    if(blocking && i<=100) assert.equal(room.sc.route,"exit","wait while road physically occupied");
    if(room.sc.route==="track"){
      assert(room.sc.roadM > s,"SC merges in front of P1");
      return {seconds:i/10, gapM:+(room.sc.roadM-s).toFixed(1)};
    }
  }
  throw Error("safety car stalled at "+(room.sc.pitM-start));
}
const results = {stopped:runMerge(exitS-50,false), crossing:runMerge(exitS-55,true), direct:runMerge(14,false,105)};
let seen=false,last=null,protectedSamples=0,trackChecks=0;
for(const seg of lane) {
  if(seg.at>=layout.start)break;
  const pos=[seg.a,seg.y,seg.b], forward=[seg.dx/seg.length,seg.dz/seg.length];
  const s = layout.entryS + seg.at;
  const route=inPit(layout,pos,s,true);
  const ok=forwardPitEntry(layout,{pos, forward},route,last,seen);
  assert(ok,"lost pit entry at "+seg.at);
  assert(!forwardPitEntry(layout,{pos,forward:forward.map(x=>-x)},route,last,seen));
  last=route;seen=ok;protectedSamples++;
}
for(const row of samples.filter(p=>p.s>=4750 && p.s<=5100)){
  const forward=[row.t[0],row.t[2]];
  assert.equal(judgeWhiteLine(layout,{pos:row.r,trackS:row.s,forward},spec).outside,false);
  const d=row.w/2+2;
  const pos=[row.p[0]+row.t[2]*d,row.p[1],row.p[2]-row.t[0]*d];
  assert.equal(judgeWhiteLine(layout,{pos,trackS:row.s,forward},spec).outside,true);
  trackChecks++;
}
console.log(JSON.stringify({...results,protectedSamples,trackChecks}));
