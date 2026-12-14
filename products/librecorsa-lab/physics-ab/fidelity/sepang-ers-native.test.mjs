import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import path from "node:path";
import {prepareLC26} from "../lc26.mjs";
import {sepangOvertake, sepangStraightsM} from "./sepang-ers-geography-hook.mjs";

const folder = path.resolve(process.env.PITWALL_SEPANG_TRACK ??
  path.join(import.meta.dirname,"../../practice-circuits/sepang_practice"));
const trackFile=path.join(folder,"track_data.json");
const L=JSON.parse(readFileSync(trackFile,"utf8")).metadata.lengthMeters;
const detection=sepangOvertake.detectionM*L/sepangOvertake.lengthM;
const activation=sepangOvertake.activationM*L/sepangOvertake.lengthM;
const defaults={variant:"combined",offsetM:0,speedMps:63,charge:.95,initialGear:5,
  assistPreset:"pro",steeringMode:"matched-rack",detail:true,
  inputs:[{t:0,throttle:1,brake:0,steer:0}]};
const energy={mode:"RAC",brakeAheadM:900,race:"earned",overtake:true};
const sim=await prepareLC26({trackFile,meshFile:path.join(folder,"sepang_practice.glb")});
const dry=sim.run([
  {...defaults,id:"powerNormal",startS:5300,durationS:.52,energy:{...energy,overtake:false,race:"unearned",boost:true}},
  ...[640, 1120, 2690, 5300].map((s,i)=>({...defaults,id:"power"+i,startS:s,durationS:.52,energy:{...energy,boost:true}})),
  ...[.8,1,1.2,null].map((gap,i)=>({...defaults,id:"gap"+i,// Turn through T15 to cross both timing loops on the road.
    startS:detection-6,speedMps:24,initialGear:3,durationS:2.55,
    inputs:[{t:0,throttle:.25,brake:0,steer:-.42},{t:1.40,throttle:.35,brake:0,steer:-.42},
      {t:1.48,throttle:.8,brake:0,steer:0}],energy:{...energy,detectionGapS:gap}})),
  {...defaults,id:"regen",startS:640,durationS:.35,energy,inputs:[{t:0,throttle:0,brake:.72,steer:0}]},
  ...sepangStraightsM.flatMap(({id,start,end,lowGripM})=>[
    {...defaults,id:id+"-enter",startS:start-6,durationS:.25,energy},
    {...defaults,id:id+"-exit",startS:end-6,durationS:.25,energy},
    {...defaults,id:id+"-wet",startS:start+lowGripM-6,durationS:.25,energy,
      weather:[{t:0,waterMm:.7,wetness:.6,ambientC:19,rain:.6,lowGrip:true}]},
  ]),
]);
const report={power:{},detection:{},boundaries:{}};
for(const {id,frames} of dry.cases){
  const rows=frames.filter(f=>f.t>.04);
  const peak=seq=>Math.max(...seq.map(f=>f.detail.energy.dcDeployW));
  if(id.startsWith("power")) {
    report.power[id]=Math.round(peak(rows));
    if(id==="power0") assert(peak(rows)>120e3 && peak(rows)<=250002, JSON.stringify(report));
    else {
      const expected = id==="powerNormal" ? 300e3 : 350e3;
      assert(Math.abs(peak(rows)-expected) < 2, JSON.stringify(report));
    }
  } else if(id.startsWith("gap")) {
    const before=rows.filter(f=>f.s<detection-.5), between=rows.filter(f=>f.s>detection+.5&&f.s<activation-.5), after=rows.filter(f=>f.s>activation+.5);
    assert(before.length && between.length && after.length,id);
    assert(before.every(f=>!f.detail.energy.overtakeDetection && !f.detail.energy.overtakeAvailable), id+" before both lines");
    assert(between.some(f=>f.detail.energy.overtakeDetection?.earned === (id==="gap0")), id+" verdict at detection");
    assert(between.every(f=>!f.detail.energy.overtakeAvailable && f.detail.energy.haloOvertake==="off"), id+" before activation");
    assert(after.at(-1).detail.energy.overtakeAvailable === (id==="gap0"), id+" active after the second line");
    assert.equal(after.at(-1).detail.energy.haloOvertake, id==="gap0" ? "available" : "off", id+" HUD on activation");
    report.detection[id]=after.at(-1).detail.energy.overtakeAvailable;
  } else if(id==="regen") {
    assert(rows.some(f=>f.detail.energy.dcHarvestW>5e3));
  } else {
    const exiting=id.endsWith("exit"), before=rows.slice(0,2), after=rows.slice(-2);
    assert(before.every(f=>f.detail.energy.straightModeZone===exiting), id+" before boundary");
    assert(after.every(f=>f.detail.energy.straightModeZone===!exiting), id+" after boundary");
    assert(peak(exiting?after:before)<=250002, id+" boundary power");
    report.boundaries[id]=true;
  }
}
console.log(JSON.stringify({ok:true, detectionM:detection, activationM:activation, ...report}));
