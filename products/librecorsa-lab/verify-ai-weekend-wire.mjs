import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const release = path.resolve(process.argv[2]);
const reportFile = path.resolve(process.argv[3] ?? path.join(release, 'ai-weekend-wire-result.json'));
const backend = path.resolve(process.argv[4] ?? fileURLToPath(new URL('./racewall/', import.meta.url)));
const fromBackend = file => import(pathToFileURL(path.join(backend,file)));
const [{ createRaceControl, defaults }, { loadSafetyLayouts }] = await Promise.all([fromBackend('control.mjs'),fromBackend('race-safety.mjs')]);
const wire = createRequire(import.meta.url)(path.join(release,'race-runtime.cjs'));
const layouts = loadSafetyLayouts(path.join(release,'web')), trackId = 'sepang_practice', track = layouts[trackId];
const tmp = await mkdtemp(path.join(tmpdir(),'pitwall-ai-weekend-')), file = path.join(tmp,'race.json');
let clock = 1_862_100_000_000, sampleSerial = 0;
const registry = createRaceControl({ file, now:()=>clock });
const relay = registry.attachRelay(wire,layouts);
const OPEN = 1, CLOSED = 3;
const sockets = [];
const server = createServer(async (req,res)=>{
  const url = new URL(req.url, origin);
  if (!await registry.manage(req,res,url) && !registry.public(req,res,url)) res.writeHead(404).end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
server.on('upgrade',(req,socket,head)=>{
  if (!relay.upgrade(req,socket,head,new URL(req.url,origin),origin)) socket.destroy();
});
const get = () => fetch(origin+'/api/racecontrol').then(response=>response.json());
const stageOf = event=>event?.preset.segment ?? event?.preset.sessionType ?? null;
async function until(check, label, max=6000) {
  const end = performance.now()+max;
  do { const answer = await check(); if (answer) return answer; await delay(5); } while (performance.now()<end);
  throw Error(`Timeout ${label}`);
}
async function post(action, extras={}, expected=200) {
  const snapshot = await get();
  const result = await fetch(origin+'/api/racecontrol',{
    method:'POST',headers:{origin,'content-type':'application/json','x-race-control-token':snapshot.csrf},
    body:JSON.stringify({ action, revision:snapshot.event?.revision ?? 0,
      liveRevision:snapshot.live?.revision,raceId:snapshot.live?.raceId ?? null,...extras }),
  });
  const data = await result.json();
  assert.equal(result.status, expected, `${action}: ${data.error ?? result.status}`);
  return data;
}
function dial(route, search) {
  const addr = new URL(route,origin.replace('http:','ws:'));
  addr.search = new URLSearchParams(search);
  const ws = new wire.WebSocket(addr,{origin}), messages=[];
  sockets.push(ws);
  ws.on('error',()=>{});
  ws.on('message',(data,binary)=>{if(!binary)messages.push(JSON.parse(data));});
  return {ws,messages,send:data=>ws.send(JSON.stringify(data)),room:()=>messages.findLast(p=>p.t==='drill')?.room};
}
const runnerUrl = code => ({event:code,peer:'peer_ai_runner',token:randomBytes(18).toString('hex'),v:wire.PROTOCOL_VERSION,pv:'2'});
const seatOf = driver => Number((driver.id ?? driver.peer).slice(3));
const profile = stage => stage.startsWith('FP') ? 'practice' : stage.startsWith('Q') ? 'qualifying' : 'race';
async function openStage(code, watchCode, stage, size) {
  const configuration = await fetch(origin+'/api/race-event?'+new URLSearchParams({code})).then(res=>res.json());
  assert.equal(configuration.segment ?? configuration.sessionType,stage);
  assert.equal(configuration.drillEntries.length,size);
  const r=dial('/api/race-session',runnerUrl(code));
  const watch=dial('/api/race-broadcast',{code:watchCode});
  const room = await until(r.room,`runner attaches ${stage}`);
  await until(()=>watch.messages.some(p=>p.type==='timing' && (p.segment ?? p.sessionType ?? 'race')===stage),`watch attaches ${stage}`);
  assert.deepEqual(room.drivers.map(seatOf),configuration.drillEntries);
  assert.equal(room.phase,'lobby');
  assert.equal(room.raceId,null);
  r.send({t:'drill-ready',count:size});
  await until(()=>r.room()?.drivers.every(row=>row.ready),`${stage} ready`);
  const idle = await get();
  assert.equal(idle.live.phase,'lobby','ready driver roster must not start the next session');
  assert.equal(idle.live.raceId,null);
  return {r,watch,configuration};
}
function road(distance,speed=96) {
  const s=(distance%track.length+track.length)%track.length;
  let lo=0,hi=track.samples.length-1;
  while(lo<hi){const mid=(lo+hi)>>>1;if(track.samples[mid].s<s)lo=mid+1;else hi=mid;}
  const a=track.samples[Math.max(0,lo-1)],b=track.samples[lo];
  const f=a.s===b.s?0:(s-a.s)/(b.s-a.s);
  return {s,pos:a.p.map((v,i)=>v+(b.p[i]-v)*f),forward:[b.t[0],b.t[2]],speed};
}
function grid(target) {
  return {s:target.s,pos:[target.x,target.y,target.z],speed:0,
    forward:[Math.sin(target.yawRad),Math.cos(target.yawRad)],dist:target.s-track.length};
}
function bay(index) {
  const x=track.serviceBoxes[index];
  return {...road(track.entryS+x.m,0),pos:[x.x,x.y,x.z],forward:[x.sin,x.cos]};
}
async function field(wires,raceId,cars,dt=800,mayHandoff=false) {
  clock+=dt;
  const marker=++sampleSerial;
  const send=()=>{wires.r.ws.pong();wires.r.send({t:'drill-frame',id:raceId,nativeFrame:marker,cars});wires.r.send({t:'drill-ping',at:marker});};
  if(wires.watch.ws.readyState===OPEN)wires.watch.ws.pong();
  if(wires.r.ws.readyState===OPEN)send();
  await until(()=>mayHandoff && wires.r.ws.readyState===CLOSED || wires.r.messages.some(p=>p.t==='drill-pong' && p.at===marker),`native wave ${marker}`);
}
const speed = seat => .082 + .00011*seat;
async function timeAndReturn(wires,stage,mode,first=false) {
  const begun = (await post('live-start')).live;
  const rows = begun.drivers.slice().sort((a,b)=>a.grid-b.grid);
  const pose = (driver,at)=>{
    const v=speed(seatOf(driver));
    return {id:driver.id,grid:driver.grid,cmp:'soft',retired:false,...road(-38+at*v,v*3600)};
  };
  clock=begun.startsAt+15;
  // Test the real lap gate and class ordering from one uninterrupted, observed outlap and flying lap.
  for(let offset=100;offset<78_000;offset+=800){
    await field(wires,begun.raceId,rows.map(row=>pose(row,offset)),800);
  }
  const live = relay.inspect();
  if(live.phase!=='finished')await post('live-finish');
  const sealed=await get();
  assert.equal(stageOf(sealed.event),stage);
  assert.equal(sealed.live.phase,'finished');
  const ranked = sealed.live.results.rows.map(seatOf);
  assert.equal(sealed.live.results.rows.length, rows.length);
  assert(sealed.live.results.rows.every(d=>d.bestLapMs!==null && d.entrantId && !d.dq),`${stage} uses real timed lap gates`);
  if (profile(stage)==='qualifying') assert.deepEqual(ranked,ranked.slice().sort((a,b)=>b-a));
  if(first) {
    // A far wrong bay, and a momentary stop shorter than the confirmation dwell, cannot open the next lobby.
    await field(wires,begun.raceId,rows.map(d=>({id:d.id,grid:d.grid,...bay((d.grid+10)%24)})),350);
    assert.equal((await get()).automaticNext.remaining,rows.length);
  }
  const correct=rows.map(d=>({id:d.id,grid:d.grid,...bay(d.grid-1)}));
  for (let i=0;i<4;i++) await field(wires,begun.raceId,correct,350,i===3);
  await until(()=>wires.r.ws.readyState===CLOSED,`${stage} runner handoff`);
  const next=await get();
  assert.equal(next.event.code,sealed.event.code);
  assert.equal(next.watchCode,sealed.watchCode);
  assert.equal(next.event.automaticFromRevision,sealed.event.revision);
  assert.equal(next.live.raceId,null);
  const target=stageOf(next.event);
  const done=wires.r.messages.find(p=>p.t==='pitwall-error' && p.next);
  assert.deepEqual(done?.next,{code:next.event.code,stage:target});
  await until(()=>wires.watch.messages.find(p=>p.type==='closed'&&p.nextWatch?.stage===target),`${stage} spectator handoff`);
  const ledger=next.qualifyingByMode[mode];
  assert.deepEqual((profile(stage)==='practice'?ledger.practices:ledger.segments)[stage].rows.map(row=>row.carNumber),
    sealed.live.results.rows.map(row=>row.carNumber));
  return {next,target,ranked,drivers:rows.map(d=>({id:d.id,number:d.carNumber,skill:d.aiSkill}))};
}

async function run(mode, capacity, stages) {
  const mixed=mode==='solo';
  const created=await post('qualifying-create',{mode,aiSkill:56,name:`${mode}完整赛周`,trackId,vehicle:'lc26',
    practiceSegments:stages.slice(0,stages.indexOf('Q1')),capacity,qualifyingRevision:0});
  const meeting=created.qualifyingByMode[mode];
  const initial=stages[0];
  const pub=await post('publish',{qualifyingRevision:meeting.revision,preset:{...defaults,name:`${mode} ${initial}`,trackId,mode,
    ...(mixed&&{managedSolo:true}),sessionType:profile(initial),segment:initial,durationMinutes:2,qualifyingSeries:meeting.id,
    race:{...defaults.race,opponents:capacity.q1-Number(mixed),damage:'off'},aiSkill:56}});
  const recorded=[];
  let state=pub, traits=null;
  for (const stage of stages) {
    assert.equal(stageOf(state.event),stage);
    const size=stage==='Q2'?capacity.q2:stage==='Q3'?capacity.q3:capacity.q1;
    const stageWires=await openStage(pub.event.code,state.watchCode,stage,size);
    if(mixed) assert.equal(stageWires.r.room().pilotId,['Q2','Q3'].includes(stage)?null:'ai_1');
    const {next,ranked,drivers}=await timeAndReturn(stageWires,stage,mode,!recorded.length);
    traits ??= new Map(drivers.map(d=>[d.id,{number:d.number,skill:d.skill}]));
    for(const d of drivers) assert.deepEqual({number:d.number,skill:d.skill},traits.get(d.id));
    recorded.push({stage,grid:drivers.map(d=>d.id),ranked,skillAndNumberStable:true});
    state=next;
  }
  const provisional=state.qualifyingByMode[mode];
  assert.equal(provisional.nextStage,'grid');
  assert.equal(state.live.gridPending,true);
  assert.equal(state.event.preset.sessionType,'race');
  assert.equal(state.live.phase,'lobby');
  const race=await openStage(pub.event.code,state.watchCode,'race',capacity.q1);
  if(mixed) assert.equal(race.r.room().pilotId,'ai_1','driver cut from Q2 rejoins as classified Q1 driver');
  await post('live-start',{},409);
  const locked=await post('qualifying-lock',{qualifyingId:meeting.id,qualifyingRevision:provisional.revision});
  assert.equal(locked.live.phase,'lobby');
  const started=(await post('live-start')).live;
  const raced=started.drivers.slice().sort((a,b)=>a.grid-b.grid);
  assert.deepEqual(raced.map(d=>d.carNumber),locked.qualifyingByMode[mode].grid.map(d=>d.carNumber));
  assert.notEqual(raced[0].id,'ai_1');
  assert.equal(started.phase,'grid');
  assert(started.warmup?.releaseAt);
  const poses=raced.map((d,i)=>({id:d.id,grid:d.grid,cmp:'soft',retired:false,...grid(track.grid[i])}));
  await field(race,started.raceId,poses,started.warmup.releaseAt-clock);
  for(let step=36;step<track.length-20;step+=36) await field(race,started.raceId,poses.map(d=>({...d,...road(d.s+step)})),1400);
  await field(race,started.raceId,poses,1400);
  await until(()=>relay.inspect().warmup?.canStart,'racing warmup ready');
  const lights=(await post('live-warmup-lights')).live;
  while(clock<=lights.warmup.lightsOutHostMs) await field(race,started.raceId,poses,500);
  const finished=await post('live-finish');
  assert.equal(finished.qualifyingByMode[mode].nextStage,'complete');
  assert.equal(finished.automaticNext,null);
  assert.equal(finished.event.code,pub.event.code);
  assert.equal(finished.live.results.rows.length,capacity.q1);
  assert.equal(race.r.ws.readyState,OPEN);
  const saved=JSON.parse(await readFile(file+'.'+mode+'.qualifying.json','utf8'));
  assert.equal(saved.raceArchive.raceId,started.raceId);
  assert.equal(saved.raceArchive.mode,mode);
  await post('close');
  return {mode,recorded,allClassifiedReturnedToRace:true,grid:raced.map(d=>d.id),archiveRestored:true};
}

try {
  const human=(await post('qualifying-create',{name:'保留正式联机赛周',mode:'multiplayer',trackId,vehicle:'lc26',qualifyingRevision:0})).qualifying;
  const allAi=await run('drill',{q1:24,q2:16,q3:10},['FP1','FP2','FP3','Q1','Q2','Q3']);
  const mixed=await run('solo',{q1:6,q2:4,q3:2},['Q1','Q2','Q3']);
  assert.deepEqual((await get()).qualifying,human);
  const hydrated=createRaceControl({file,now:()=>clock});
  const restored=hydrated.attachRelay(wire,layouts);
  const { loadQualifying } = await fromBackend('qualifying-grid.mjs');
  for (const mode of ['drill','solo']) {
    const archived = JSON.parse(await readFile(file+'.'+mode+'.qualifying.json','utf8'));
    assert.equal(loadQualifying(archived).raceArchive.mode, mode);
  }
  restored.close();
  const proof={ok:true,release,backend,allAi,mixed,humanArchiveUnchanged:true,manualStartEachLobby:true,
    stableRunnerAndViewerInvites:true,returnBayGuard:true,scoredPracticeSessions:3,fullRaceArchivePersists:true};
  await writeFile(reportFile,JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify({ok:true,allAi:allAi.recorded.map(({stage,grid})=>[stage,grid.length]),mixed:mixed.recorded.map(({stage,grid})=>[stage,grid.length]),reportFile}));
} finally {
  for(const ws of sockets)ws.terminate();
  relay.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  for(const entry of await readdir(tmp))await unlink(path.join(tmp,entry));
  await rmdir(tmp);
}
