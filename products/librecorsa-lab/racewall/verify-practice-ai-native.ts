import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { createLc26Sim, LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { parseRaceSetup, startAiRace } from "@/lib/sim/race-setup";
import { loadGlbGeometry } from "@lc26-ab/glb";
import { fidelityProfile, type Fidelity } from "../physics-ab/fidelity/profile";
import { createPracticeLaunch } from "./practice-launch.mjs";
import { inPit, loadSafetyLayouts, onContactSurface, practiceReturnSurface, safetySample, warmupRows, warmupSample } from "./race-safety.mjs";
import { inServiceBox } from "./steward-penalties.mjs";
import { recordMiniTiming } from "./live-timing.mjs";
import { timingRows } from "./broadcast-feed.mjs";

const known15 = [85,85,97,89,100,90,80,99,99,83,93,88,84,96,98];
const persisted15 = [96,85,92,81,83,96,91,98,94,94,98,91,92,95,97];
function nativeField(web: string, trackId: string, count: number, physics: Fidelity, meshPath?: string, variation = 0) {
  const layout = loadSafetyLayouts(web,[trackId])[trackId];
  setActiveTrack(trackId, JSON.parse(readFileSync(path.join(web,"tracks",trackId,"track_data.json"),"utf8")));
  const track = getTrackData();
  const own = createLc26Sim(track, meshPath ? loadGlbGeometry(meshPath) : null, fidelityProfile(LC26_SIM_PROFILE,physics));
  if (meshPath) assert(own.onTrackColliders);
  const specs = aiDriversFor(count);
  for (let i=specs.length;i<count;i++) specs.push({code:`D${i+1}`,teamColorHex:"#49cfb0",pace:.92,aggression:0,consistencyBias:0});
  const field = new AiOpponentField(track,own,specs,undefined,{spectate:true,learning:false,seed:914+variation});
  field.pitwallManaged = true;
  const skills = variation===3 ? persisted15 : known15.map((n,i)=>i<9?n:80+(n+variation*3)%21);
  field.pitwallSetDriverSkills(Array.from({length:count},(_,i)=>skills[i]??80+(i*13+variation*7)%21));
  startAiRace(field, parseRaceSetup({ laps:50,damage:"off" }),null,true,true);
  const inner = field as any, cars = inner.cars.slice().sort((a,b)=>a.gridSlot-b.gridSlot);
  assert.equal(cars.length,count);
  const ids = cars.map((_,i)=>`ai_${i+1}`), drivers = new Map(ids.map((id,i)=>[id,{id,grid:i+1,motion:null}]));
  const authority = { layout, length:layout.length, start:{grid:ids}, zones:new Map(), drivers };
  const baseRows = () => ids.map((id,i)=>({ id,grid:i+1,name:`AI ${i+1}`,ready:true,dq:false,retired:false,speed:null,penaltyS:0 }));
  const signal = { hostMs:1000, red:false, neutral:false, timed:false, hold:false, epoch:0, vsc:null, untilGoMs:0,
    safetyCar:null,restartLights:0,restart:null,zones:[],drivers:baseRows() };
  function sample(t:number) {
    for (const row of field.pitwallSample().cars) {
      const d = drivers.get(ids[row.grid-1]);
      safetySample(authority,d,{pos:row.pos,trackS:row.s,speedKmh:row.speed,hz:row.hazard,forward:row.forward},t);
    }
  }
  return {layout,field,inner,cars,ids,drivers,authority,baseRows,signal,sample};
}

export function verifyNativePracticeLaunch(web:string, physics:Fidelity, meshPath?:string, layoutId?:string, count=3) {
  const layouts = Object.keys(loadSafetyLayouts(web,layoutId?[layoutId]:undefined)).map(id=>{
    const {layout,field,inner,cars,ids,drivers,baseRows,signal,sample} = nativeField(web,id,count,physics,meshPath);
    const exercise = createPracticeLaunch(layout), parked = new Set<string>();
    const observedInputs = cars.map(()=>({ manual:0, rev:0, fullRelease:0, firstGear:0, lockedAero:true, maxLaunchSpeed:0 }));
    let host=1000,
      gateProof = [...drivers.values()].map(d=>({ at:null as number|null,position:null as number[]|null }));
    inner.phase = "racing";
    // Start immediately after the verified chequered crossing. The remaining
    // circuit tour, braking, stop, clutch launch and pit journey are native.
    for(const [i,c] of cars.entries()) {
      const s = count > 3 ? 9 + Math.floor((count - 1 - i) / 3) * 10 : 15 + (count - i) * 9;
      const lane = count > 3 ? [-3, 0, 3][i % 3] : i % 2 ? -.55 : .55;
      c.sim.teleportToDistance(s, 14, lane);
      c.prevS=c.sim.sMeters;
      c.clock.pitwallNeutral(c.sim.sMeters);
      const step = c.sim.step.bind(c.sim), rec = observedInputs[i];
      c.sim.step = (dt, inputs)=>{
        if(inputs.selectGear===1&&inputs.clutchBound) {
          ++rec.manual;
          if(inputs.clutch>=.9&&Math.abs(c.sim.vxMs)<.12) ++rec.rev;
          if(inputs.clutch===0&&inputs.throttle>.7) ++rec.fullRelease;
          if(c.sim.telemetry.gear===1) ++rec.firstGear;
          rec.maxLaunchSpeed=Math.max(rec.maxLaunchSpeed,Math.abs(c.sim.vxMs));
          assert.equal(c.sim.autoGearbox,false);
          assert.equal(c.sim.autoClutch,false);
        }
        return step(dt,inputs);
      };
    }
    sample(host);
    for(const [driverId,d] of drivers) exercise.begin(driverId,d.motion);
    let last=host, phaseRows=[] as any[];
    const events=new Map(ids.map(id=>[id,new Map()]));
    const trace=new Map(ids.map(id=>[id,[] as any[]]));
    for(let attempt=0;host<(id==="sepang_practice" || count>3 ? 520_000 : 310_000)&&parked.size!==cars.length;attempt++) {
      // Server telemetry/grid decisions arrive at the normal 25 Hz rhythm.
      if(attempt%2===0) {
        sample(host);
        for(const [i,d] of [...drivers.values()].entries()) {
          const pitLane=inPit(layout,d.motion.pos,d.motion.s,true);
          const recent=trace.get(d.id);
          recent.push([host,d.motion.s,pitLane,d.motion.speed]);
          if(recent.length>20) recent.shift();
          const result=exercise.observe(d.id,d.motion,{...practiceReturnSurface(layout,d.motion),drivers:drivers.values()});
          const phases=events.get(d.id);
          if(result?.phase&&!phases.has(result.phase)) phases.set(result.phase,host);
          assert(!result?.offence, `${id} ${d.id} was penalized for a native attempt (${JSON.stringify(result)}) ${JSON.stringify(recent)}`);
          if(result?.phase!=="awaiting-finish") observedInputs[i].lockedAero &&= !Boolean(cars[i].sim.telemetry.drsOpen || cars[i].sim.telemetry.overtakeInUse);
          if(parked.has(d.id) || !["pit-entered","return-to-pit"].includes(result?.phase)) continue;
          const valid=d.motion.speed<=2.5&&inServiceBox(layout.serviceBoxes[i],d.motion.pos);
          const row=gateProof[i];
          if(!valid) gateProof[i]={at:null,position:null};
          else if(row.at===null || Math.hypot(...d.motion.pos.map((n,j)=>n-row.position[j]))>.6) gateProof[i]={at:host,position:d.motion.pos};
          else if(host-row.at>=1000) parked.add(d.id);
        }
        exercise.assignDrill(host,drivers.values(),d=>!parked.has(d.id));
        phaseRows=baseRows().map((d,i)=>{
          const state=exercise.drillStatus(d.id);
          const returning=["return-to-pit","pit-entered","penalized"].includes(state?.phase);
          return {...d,practiceLaunch:parked.has(d.id)?null:state,timedPit:returning?{box:i+1,state:parked.has(d.id)?"parked":"returning"}:null};
        });
      }
      field.pitwallSync({...signal,hostMs:host,timed:true,practiceGrid:exercise.grid(host),drivers:phaseRows});
      field.update(.02);
      host+=20;
      if(host-last>=100_000){
        console.log(JSON.stringify({id,passed:host,phases:phaseRows.map((row,i)=>[row.practiceLaunch?.phase,row.practiceLaunch?.target?.slot,cars[i].sim.sMeters,cars[i].sim.vxMs,observedInputs[i].manual])}));
        last=host;
      }
    }
    assert.equal(parked.size,count,`${id} practice stalled: ${JSON.stringify(phaseRows.map((row,i)=>[row.practiceLaunch,row.timedPit,cars[i].sim.sMeters,cars[i].sim.vxMs,observedInputs[i]]))}`);
    assert(observedInputs.every(r=>r.manual>3&&r.rev>0&&r.firstGear>0&&r.fullRelease>0&&r.maxLaunchSpeed>.3&&r.lockedAero),
      `${id} native launch inputs: ${JSON.stringify(observedInputs)}`);
    assert(cars.every(c=>c.bestLapMs==null&&!(c.clock.completedLaps?.length)));
    assert([...events.values()].every(e=>["ready","launching","return-to-pit","pit-entered"].every(phase=>e.has(phase))),
      `${id} native phases ${JSON.stringify([...events].map(([driver,phase])=>[driver,[...phase.keys()]]))}`);
    return {id,manualLaunches:observedInputs,verifiedHomeBays:parked.size,validLaps:0,fullRoadTour:true,simulationSeconds:host/1000};
  });
  return {ok:true,layouts};
}

export function verifyNaturalWarmupFifteen(web:string, physics:Fidelity, meshPath?:string, variation=0) {
  const id="rwanda_official_short";
  const { layout,field,inner,cars,drivers,authority,signal,baseRows,sample } = nativeField(web,id,15,physics,meshPath,variation);
  const releaseAt=1000, room={...authority,warmup:{stage:"lap",releaseAt},drill:true};
  let host=releaseAt,count=0,nextTelemetry=releaseAt,rows=[] as any[], far=0, diagnostic=[];
  const frameTimes = variation%2 ? [11,14,17,22,29,35,12] : [20];
  for (let frame=0;host<230_000&&(count<15||cars.some(c=>Math.abs(c.sim.vxMs)>2.5/3.6));frame++) {
    if(host>=nextTelemetry) {
      nextTelemetry=host+40;
      sample(host);
      for(const d of drivers.values()) warmupSample(room,d,host);
      rows=warmupRows(room,[...drivers.values()],host);
      count=rows.filter(r=>r.gridReady).length;
    }
    field.pitwallSync({...signal,hostMs:host,untilGoMs:Infinity,warmupLights:0,drivers:baseRows(),
      warmup:{...room.warmup,drivers:rows,canStart:count===15}});
    const dt=frameTimes[frame%frameTimes.length];
    field.update(dt/1000);
    host+=dt;
    if(host-far>=25_000){
      far=host;
      diagnostic=rows.map((r,i)=>[r.order,r.gridStatus,Number(r.progress.toFixed(2)),Number(cars[i].sim.sMeters.toFixed(2)),
        Number(cars[i].sim.vxMs.toFixed(2)),Number(cars[i].sim.lateralOffsetM.toFixed(2)),inner.pitwallWarmupGrid.has(cars[i].id)]);
      console.log(JSON.stringify({warmup:variation,host,count,diagnostic}));
    }
  }
  assert.equal(count,15,`15-car warmup stalled: ${JSON.stringify(diagnostic)}`);
  assert(field.pitwallSample().cars.every(r=>r.speed<=2.5));
  assert(field.pitwallSample().elapsed===0);
  return {ok:true,id,variation,verifiedGrid:count,simulationSeconds:host/1000,unscored:true,
    skills: variation===3 ? persisted15 : known15.map((n,i)=>i<9?n:80+(n+variation*3)%21)};
}

export function verifyNativeEngineerTiming(web:string, physics:Fidelity, meshPath?:string, trackId="rwanda_official_short") {
  const { field,authority,layout,drivers,baseRows,signal,sample } = nativeField(web,trackId,4,physics,meshPath);
  const engineRoom = { ...authority, start:{...authority.start,laps:50}, flag:"green", redAt:null, book:{final:false},
    event:{preset:{sessionType:"race",race:{laps:50}}},trackDiscipline:{} };
  for (const [i,d] of [...drivers.values()].entries()) Object.assign(d,{identity:{name:`AI ${i+1}`,code:`A${i+1}`}});
  let host=1000, latest=[] as any[];
  const watched = [] as any[];
  for(let i=0;host<340_000;i++,host+=20) {
    field.pitwallSync({...signal,hostMs:host,drivers:baseRows()});
    field.update(.02);
    if(i%2!==0 || field.pitwallSample().phase!=="racing") continue;
    sample(host);
    for(const row of field.pitwallSample().cars) {
      const d=drivers.get(`ai_${row.grid}`);
      Object.assign(d,{speed:row.speed,progress:{distM:row.dist,laps:Math.max(0,Math.floor(row.dist/layout.length))}});
      recordMiniTiming(engineRoom,d,host,host-1000);
    }
    latest=timingRows(engineRoom,host);
    for (let j=2;j<latest.length;j++) {
      const a=latest[j-1],b=latest[j];
      if(Number.isFinite(a.gap)&&Number.isFinite(b.gap)&&a.lapDiff===0&&b.lapDiff===0) {
        assert(b.gap>=a.gap,`race order and gap disagree at ${host}: ${JSON.stringify(latest.map(r=>[r.position,r.gap]))}`);
        assert(Math.abs((b.gap-a.gap)-b.interval)<1e-6);
      }
    }
    if(i%1000===0) watched.push(latest.map(row=>[row.position,row.lap,row.gap,row.mini?.lastLapMs,row.mini?.bestLapMs]));
    if(latest.every(d=>d.lap>=3&&d.mini?.lastLapMs>0&&d.mini?.bestLapMs>0)) break;
  }
  assert(latest.every(d=>d.lap>=3&&d.mini?.lastLapMs>0&&d.mini?.bestLapMs>0),`${trackId} incomplete monitor: ${JSON.stringify(watched)}`);
  return {ok:true,trackId,simulationSeconds:host/1000,monotonic:true,
    live:latest.map(d=>({driver:d.id,rank:d.position,lap:d.lap,latest:d.mini.lastLapMs,best:d.mini.bestLapMs})),snapshots:watched};
}
