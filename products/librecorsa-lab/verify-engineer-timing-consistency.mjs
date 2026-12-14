import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { timingRows } from "./racewall/broadcast-feed.mjs";
import { miniTimingFor, recordMiniTiming } from "./racewall/live-timing.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const results = [];
for (const [trackId, layout] of Object.entries(loadSafetyLayouts(process.argv[2]))) {
  const mini = times => ({ times:new Map(times), furthestGate:12, lap:1, cells:[], sectorMs:[null,null,null] });
  const drivers = [
    { dist:1500, speed:200, times:[[10,6300],[11,7800],[12,9000]] },
    { dist:1380, speed:70, times:[[10,8800]] },
    { dist:1350, speed:180, times:[[9,8500]] },
    { dist:1320, speed:280, times:[[8,8700]] },
  ].map((row, index) => ({ id:`d${index}`, identity:{name:`Driver ${index}`,code:`D${index}`},
    progress:{ distM:row.dist,laps:0 }, motion:{ t:1000 }, speed:row.speed, miniTiming:mini(row.times) }));
  const room = { event:{preset:{sessionType:"race",race:{laps:9}}}, trackDiscipline:{}, layout, length:layout.length,
    drivers:new Map(drivers.map(d=>[d.id,d])),start:{laps:9,grid:drivers.map(d=>d.id)},flag:"green",redAt:null,book:{final:false} };
  const estimate = timingRows(room,1000);
  assert(estimate.slice(1).every(r=>r.liveGap&&r.intervalLiveGap));
  assert.deepEqual(estimate.slice(1).map(r=>r.gap.toFixed(2)),["2.16","2.70","3.24"]);
  assert.deepEqual(estimate.slice(1).map(r=>r.interval.toFixed(2)),["2.16","0.54","0.54"]);
  [6300,6900,7200,7450].forEach((at,i)=>drivers[i].miniTiming.times.set(10,at));
  const measured = timingRows(room,1000);
  assert.deepEqual(measured.slice(1).map(r=>r.gap),[.6,.9,1.15]);
  assert.deepEqual(measured.slice(1).map(r=>r.interval.toFixed(2)),["0.60","0.30","0.25"]);
  assert(measured.every(r=>!r.liveGap));
  drivers[2].miniTiming.times.set(10,6800); // Recent overtake after the shared gate.
  assert.deepEqual(timingRows(room,1000).slice(1).map(r=>r.gap),estimate.slice(1).map(r=>r.gap));

  const managed = {...room,miniTrack:undefined}, runner = {};
  const length = layout.length;
  let tick = 1000;
  function sample(dist, inPit = false) {
    const s = ((dist % length)+length)%length;
    const p = (layout.samples.find(point=>point.s>=s) ?? layout.samples.at(-1)).p;
    runner.motion={s,pos:p,t:tick,pit:inPit?0:null};
    runner.progress={distM:dist};
    recordMiniTiming(managed,runner,tick,tick);
    tick+=180;
  }
  for(let dist=-9;dist<length+15;dist+=10) sample(dist,dist>=.42*length && dist<.42*length+10);
  const clean = miniTimingFor(managed,runner);
  assert(clean.lastLapMs>0 && clean.bestLapMs===clean.lastLapMs);
  let pos = Math.ceil((length+24)/10)*10+1;
  managed.flag="vsc";
  for(;pos<2*length+15;pos+=10) sample(pos);
  assert(miniTimingFor(managed,runner).lastLapMs>0);
  assert.equal(miniTimingFor(managed,runner).bestLapMs,clean.bestLapMs);
  managed.flag="green";
  for(;pos<3*length+15;pos+=10) sample(pos,pos>=2.4*length&&pos<2.4*length+190);
  assert.equal(miniTimingFor(managed,runner).lastLapMs,null,"a big telemetry/road gap cannot prove a lap");
  assert.equal(miniTimingFor(managed,runner).bestLapMs,clean.bestLapMs);
  runner.miniTiming.invalidLap=true;
  for(;pos<4*length+15;pos+=10) sample(pos);
  assert.equal(miniTimingFor(managed,runner).lastLapMs,null,"an explicitly invalid managed lap does not become a best");
  assert.equal(miniTimingFor(managed,runner).bestLapMs,clean.bestLapMs);
  room.result={rows:drivers.map((d,i)=>({peer:d.id,position:i+1,timeS:300+i/2}))};
  room.book.final=true;
  assert.deepEqual(timingRows(room,1000).slice(1).map(r=>r.gap),[.5,1,1.5]);
  results.push({ trackId, commonGate:true, reorderedGateFallsBack:true, monotonicEstimates:true, officialFinishUnaffected:true,
    lastAndBestWhenShortSplitLost:true, neutralLastOnly:true, rejectedLargeGap:true, rejectedDeletedLap:true });
}
const proof={ok:true,results};
if(process.argv[3]) await writeFile(resolve(process.argv[3]),JSON.stringify(proof,null,2)+"\n");
console.log(JSON.stringify(proof));
