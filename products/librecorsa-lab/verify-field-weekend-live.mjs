import { createRequire } from "node:module";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { managedContactVersion } from "./racewall/contact-sync.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

// Native protocol test clients on the real server clock. Coordinates are sampled
// from the shipped road and pit boxes, no browser physics or human input here.
const dir=path.resolve(process.argv[2]);
const wire=createRequire(import.meta.url)(path.join(dir,"race-runtime.cjs"));
const trackId="rwanda_official_short",layouts=loadSafetyLayouts(path.join(dir,"web"),[trackId]), track=layouts[trackId];
const tmp=await mkdtemp(path.join(tmpdir(),"race-weekend-live-")),file=path.join(tmp,"rooms.json");
const registry=createRaceControl({file,now:()=>Date.now()}),relay=registry.attachRelay(wire,layouts);
const http=createServer(async (req,res)=>{
  const url=new URL(req.url,origin);
  if(!await registry.manage(req,res,url)&&!registry.public(req,res,url))res.writeHead(404).end();
});
await new Promise(ok=>http.listen(0,"127.0.0.1",ok));
const origin="http://127.0.0.1:"+http.address().port, endpoint=origin+"/api/racecontrol";
const get=()=>fetch(endpoint).then(r=>r.json());
const field=Array.from({length:24},(_,i)=>({id:"peer_grid_real_"+i,name:"R"+String(i+1).padStart(2,"0"),
  key:randomBytes(18).toString("hex"),subject:randomBytes(32).toString("base64url"),carNumber:i===0?"003":i===1?"03":String(i+101)}));
http.on("upgrade",(req,socket,head)=>{
  const url=new URL(req.url,origin),driver=field.find(d=>d.id===url.searchParams.get("peer"));
  if(!relay.upgrade(req,socket,head,url,origin,{driver,requireDriver:true}))socket.destroy();
});
const connections=new Set(), started=Date.now(), stages=[],roundTrip=[];
const log=(...args)=>console.log(Math.round((Date.now()-started)/1000),...args);
const phase=s=>s.event?.preset.segment??s.event?.preset.sessionType;
async function post(action,fields={}){
  const s=await get(),t=performance.now();
  const res=await fetch(endpoint,{method:"POST",headers:{origin,"content-type":"application/json","x-race-control-token":s.csrf},
    body:JSON.stringify({action,revision:s.event?.revision??0,liveRevision:s.live?.revision,raceId:s.live?.raceId??null,
      qualifyingRevision:s.qualifying?.revision??0,...fields})});
  const json=await res.json();roundTrip.push(performance.now()-t);
  assert.equal(res.status,200,action+" "+json.error);
  return json;
}
async function wait(label,check,ms=15000){
  const end=Date.now()+ms;
  do {const res=await check();if(res)return res;await delay(60);}while(Date.now()<end);
  throw Error(label+" timed out");
}
function connect(pathname,params){
  const ws=new wire.WebSocket(origin.replace("http:","ws:")+pathname+"?"+new URLSearchParams(params),{origin});
  connections.add(ws);ws.on("close",()=>connections.delete(ws));
  ws.on("error",err=>log("transport",err.message));
  ws.on("message",(data,binary)=>{
    if(binary)return;
    const msg=JSON.parse(data);
    if(msg.type==="timing")ws.timing=msg;
    if(msg.t==="pitwall")ws.room=msg.room;
    if(msg.ctl?.type==="lobby")ws.start=msg.ctl.lobby.race;
    if(msg.t==="pitwall-error"&&!msg.next)log("room",msg.text);
  });
  return ws;
}
function join(d,event){
  const ws=connect("/api/race-session",{event,token:d.key,peer:d.id,v:String(wire.PROTOCOL_VERSION),pv:managedContactVersion});
  d.ws=ws;
  d.send=ctl=>ws.send(JSON.stringify({from:d.id,ctl}));
  ws.on("open",()=>d.send({type:"hello",name:d.name,code:d.name,color:"#729bce",proto:wire.PROTOCOL_VERSION,sim:wire.SIM_VERSION}));
}
function road(m,speed=80){
  const s=(m%track.length+track.length)%track.length;
  let lo=0,hi=track.samples.length-1;
  while(lo<hi){const mid=(lo+hi)>>>1;if(track.samples[mid].s<s)lo=mid+1;else hi=mid;}
  const a=track.samples[Math.max(0,lo-1)],b=track.samples[lo],f=a.s===b.s?0:(s-a.s)/(b.s-a.s);
  const yaw=Math.atan2(b.t[0],b.t[2]);
  return {s,speed:speed*3.6,dist:m,pos:a.p.map((v,i)=>v+f*(b.p[i]-v)),quat:[0,Math.sin(yaw/2),0,Math.cos(yaw/2)]};
}
function grid(i){
  const {s,x,y,z,yawRad}=track.grid[i];
  return {s,dist:s-track.length,speed:0,pos:[x,y,z],quat:[0,Math.sin(yawRad/2),0,Math.cos(yawRad/2)]};
}
function pit(i){
  const box=track.serviceBoxes[i];
  return {...road(track.entryS+box.m,0),pos:[box.x,box.y,box.z],dist:0};
}
let serial=0;
function pose(d,p,id){
  if(d.ws.readyState!==1)return;
  const pkt={peerId:d.id,name:d.name,driverCode:d.name,teamColorHex:"#729bce",vehicle:"lc26",trackId,
    timestampMs:Date.now(),seq:++serial,pos:p.pos,quat:p.quat,speedKmh:p.speed,trackS:p.s,linVel:[0,0,p.speed/3.6],
    angVel:[0,0,0],steerAngle:0,wheelRPMs:[0,0,0,0],brake:0,throttle:.6,
    race:{id,dist:p.dist,fin:null,best:null,pitWork:false,damageRisk:0}};
  d.ws.send(wire.encodeState(pkt,wire.stateInfoJson(pkt)));
}
// Match the managed room's 28 Hz target. A sparse source is an explicit stress case.
const cadence=process.argv.includes("--sparse")?180:Math.round(1000/28),samples=[];
async function run(players,id,ms,fn,interval=cadence) {
  const t=Date.now();
  let previous=t;
  while(Date.now()-t<ms){
    const now=Date.now(),dt=now-t;
    if(ms>3000&&dt>0)samples.push(now-previous);
    previous=now;
    for(const [i,d] of players.entries())pose(d,fn(i,dt),id);
    await delay(Math.max(1,interval-(Date.now()-now)));
  }
}
async function reconnectOnTow(){
  const {event}=await post("publish",{newLink:true,preset:{...defaults,name:"回站救援重连",trackId,mode:"multiplayer",
    sessionType:"practice",segment:"FP1",durationMinutes:3,autoReset:{enabled:true,holdS:6,damageMax:.55}}});
  const players=field.slice(0,2),p=players[0],mine=()=>relay.inspect().drivers.find(d=>d.id===p.id);
  for(const d of players)join(d,event.code);
  await wait("connected",()=>players.every(d=>d.ws.room?.self===d.id));
  players.forEach(d=>d.send({type:"ready",ready:true}));
  await wait("ready",()=>relay.inspect().drivers.filter(d=>d.ready).length===2);
  const {raceId:id}=(await post("live-start")).live;
  await wait("green",()=>relay.inspect().phase==="racing");
  await run(players,id,47000,(i,dt)=>road(30+dt*(.024+i*.004),24+i*4));
  const stationary=(i,dt)=>i===0?road(1158,0):road(1346+dt*.03,30);
  await run(players,id,4100,stationary);
  const old=mine().recoveryAt;
  assert(old>Date.now(),"tow has started counting");
  p.ws.terminate();
  await wait("disconnected",()=>!mine().connected);
  assert(!mine().recoveryAt);
  await delay(2450);
  join(p,event.code); await wait("resume",()=>p.ws.room?.raceId===id);
  assert.equal(p.ws.room.self,p.id);
  assert(!mine().autoReset&&!mine().recoveryAt);
  await run([p],id,2700,stationary);
  assert(mine().recoveryAt>old+5000&&!mine().autoReset);
  await run([p],id,4100,stationary);
  assert.equal(mine().autoReset,1);
  const slot=p.ws.room.drivers.find(d=>d.id===p.id);
  assert.equal(slot.autoReset,1);
  await run([p],id,800,()=>pit(0));
  assert(!mine().autoReset&&!mine().recoveryAt);
  const log=relay.inspect().log.filter(e=>e.driver===p.id).map(e=>e.action);
  assert.equal(log.filter(a=>a==="auto-reset").length,1);
  assert.equal(log.filter(a=>a==="recovery-complete").length,1);
  const out={ok:true,realClock:true,staleCountdownCancelled:true,reconnected:true,oneTow:true};
  await writeFile(process.argv[3],JSON.stringify(out));console.log(JSON.stringify(out));
}
async function runWeekend(){
  const practiceSegments=["FP1","FP2","FP3"];
  const capacity={q1:24,q2:16,q3:10};
  const meeting=(await post("qualifying-create",{name:"24 车赛周",trackId,vehicle:"lc26",practiceSegments,capacity})).qualifying;
  const pub=await post("publish",{newLink:true,preset:{...defaults,mode:"multiplayer",trackId,name:"联调 FP1",qualifyingSeries:meeting.id,
    sessionType:"practice",segment:"FP1",durationMinutes:2}});
  const {code}=pub.event, watchCode=pub.watchCode;
  for(const stage of [...practiceSegments,"Q1","Q2","Q3","race"]){
    const state=await wait(stage+" lobby",async()=>{const s=await get();return phase(s)===stage&&s.live.phase==="lobby"&&s;});
    assert.equal(state.event.code,code);assert.equal(state.watchCode,watchCode);
    let players=field.slice(0,stage==="Q2"?16:stage==="Q3"?10:24);
    const audience=connect("/api/race-broadcast",{code:watchCode}),engineer=connect("/api/race-broadcast",{code:watchCode,timing:"1"});
    for(const p of players)join(p,code);
    await wait(stage+" joined",()=>players.every(p=>p.ws.room?.self===p.id)&&audience.timing&&engineer.timing);
    players.forEach(d=>d.send({type:"ready",ready:true}));
    await wait(stage+" ready",()=>relay.inspect().drivers.filter(v=>v.ready).length===players.length);
    const ready=await get();assert.equal(ready.live.phase,"lobby");assert.equal(ready.live.raceId,null);
    if(stage==="race") {
      assert(ready.live.gridPending);
      await post("qualifying-lock",{qualifyingId:meeting.id});
    }
    const live=(await post("live-start")).live,id=live.raceId;
    await wait(stage+" native positions",()=>players.every(p=>p.ws.start?.id===id));
    // Timed standings have null grid numbers. Use the native allocation for garage slots.
    const slots=players[0].ws.start.grid;
    for(const p of players)assert.deepEqual(p.ws.start.grid,slots);
    assert.equal(slots.length,players.length);
    players=slots.map(peer=>field.find(p=>p.id===peer));
    log(stage,"ready",players.length);
    if(stage==="race"){
      await delay(Math.max(0,live.warmup.releaseAt-Date.now()+100));
      await run(players,id,700,grid);
      await run(players,id,93000,(i,dt)=>road(track.grid[i].s+track.length*dt/93000,track.length/93));
      await run(players,id,2500,grid);
      assert(relay.inspect().warmup.canStart,"24 drivers back on grid");
      await post("live-warmup-lights");
      while(relay.inspect().phase!=="racing")await run(players,id,250,grid);
      log("warmup complete");
    }
    await wait(stage+" green",()=>relay.inspect().phase==="racing"&&audience.timing?.raceId===id&&engineer.timing?.raceId===id);
    for(const viewer of [audience,engineer])assert.equal(viewer.timing.segment??viewer.timing.sessionType??"race",stage);
    if(stage==="race"){
      const stamp=Date.now(),laps=live.laps||state.event.preset.race.laps,done=new Set();
      while(Date.now()-stamp<390000 && relay.inspect().phase!=="finished") {
        const elapsed=Date.now()-stamp;
        for (const [i,p] of players.entries()){
          if(done.has(i))continue;
          const v=85-i*.1,dist=grid(i).dist+elapsed*v/1000;
          pose(p,road(dist,v),id);
          if(dist>=track.length*laps+3) {
            p.send({type:"finish",id,timeS:elapsed/1000,laps,bestLapMs:Math.round(track.length*1000/v),penaltyS:0});
            done.add(i);
          }
        }
        await delay(Math.max(1,cadence-(Date.now()-stamp-elapsed)));
      }
      const end=await get();
      assert.equal(end.live.phase,"finished");
      assert.equal(end.live.results.rows.length,24);
      assert.equal(end.live.results.rows.filter(r=>!r.dnf&&!r.dq&&r.timeS!=null).length,24);
      assert.equal(end.qualifying.nextStage,"complete");
      for(const v of [audience,engineer])await wait("final timing",()=>v.timing?.phase==="finished");
      stages.push([stage,24]);log("race finished");
      break;
    }
    if(stage==="FP1"){
      const p=players.at(-1);
      p.ws.terminate();
      await wait("disconnected",()=>relay.inspect().drivers.some(row=>row.id===p.id&&!row.connected));
      await delay(1100);
      join(p,code);
      await wait("resume",()=>p.ws.room?.raceId===id);
      assert.equal(relay.inspect().drivers.length,24);
      assert.equal(p.ws.room.self,p.id);
      log("reconnect",stage);
    }
    const qualifying=stage.startsWith("Q");
    const wave=(i,dt)=>{
      const v=86-Number(players[i].name.slice(1))*.115;
      return road(-36+dt*v/1000,v);
    };
    await run(players,id,qualifying||stage==="FP1"?67800:3200,wave);
    const end=await post("live-finish");
    const rows=end.live.results.rows;
    log(stage,"laps",rows.filter(r=>r.bestLapMs!=null).length,"worst sample gap ms",Math.max(...samples));
    if(qualifying||stage==="FP1")assert(rows.every(r=>r.bestLapMs!=null));
    if(qualifying)assert.deepEqual(rows.map(r=>r.name),field.slice(0,players.length).map(d=>d.name));
    assert.equal(end.live.phase,"finished");
    assert.equal(end.automaticNext.remaining,players.length);
    const n=players.length;
    async function park(group,expected){
      const startAt=Date.now();
      do {
        await run(group,id,250,pit);
        if(relay.awaitingPitCount()===expected) {
          log(stage,"parked",group.length,"remaining",expected,"in",Date.now()-startAt,"ms");
          return;
        }
      } while(Date.now()-startAt<15000);
      throw Error(stage+" parking timed out, remaining "+relay.awaitingPitCount());
    }
    if(stage==="FP2") {
      const p=players.at(-1);
      p.ws.terminate();
      await park(players.slice(0,-1),1);
      assert.equal((await get()).automaticNext.remaining,1);
      join(p,code);await wait("return after disconnect",()=>p.ws.room?.raceId===id);
    }
    await park(players,0);
    stages.push([stage,n]);
    await wait(stage+" handoff",()=>players.every(p=>p.ws.readyState===3));
  }
  const history=await fetch(endpoint+"?league=").then(r=>r.json());
  assert.equal(history.history.length,7);
  assert.equal(history.history.filter(r=>r.canScore).length,1);
  const summary={ok:true,stages,archived:history.history.length,realClock:true,transport:"loopback with 24 scripted WebSocket clients and sampled road positions",commandMedianMs:roundTrip.sort((a,b)=>a-b)[Math.floor(roundTrip.length/2)]};
  samples.sort((a,b)=>a-b);
  summary.packetIntervalMs={target:cadence,p50:samples[Math.floor(samples.length*.5)],p95:samples[Math.floor(samples.length*.95)],max:samples.at(-1)};
  await writeFile(process.argv[3]||path.join(dir,"weekend-live.json"),JSON.stringify(summary));
  console.log(JSON.stringify(summary));
}
try{
  if(process.argv.includes("--reconnect-on-tow"))await reconnectOnTow();
  else await runWeekend();
}catch(e){
  const s=await get();
  log("failed",phase(s),s.live.phase,s.live.drivers.length,s.live.drivers.slice(0,1),s.live.warmup?.drivers?.slice(-2),s.live.results?.rows?.slice(0,1));
  throw e;
}finally{
  for(const ws of connections)ws.terminate();
  relay.close?.();http.closeAllConnections();http.close();await rm(tmp,{recursive:true,force:true});
}
