import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [upstream, releaseArg, reportArg, modeArg, exactArg] = process.argv.slice(2);
const release=path.resolve(releaseArg), out=path.resolve(reportArg??release), mode=modeArg??'solo';
assert(['solo','drill'].includes(mode));
const exact=exactArg?path.resolve(exactArg):import.meta.dirname, mixed=mode==='solo';
const fromBuild=p=>import(pathToFileURL(path.join(exact,p)));
const [{createPreview},{createRaceControl,defaults},{loadSafetyLayouts}]=await Promise.all([
  fromBuild('preview.mjs'),fromBuild('racewall/control.mjs'),fromBuild('racewall/race-safety.mjs'),
]);
const wire=createRequire(import.meta.url)(path.join(release,'race-runtime.cjs'));
const {chromium}=createRequire(path.join(path.resolve(upstream),'package.json'))('playwright-core');
const dist=path.join(release,'web'), layouts=loadSafetyLayouts(dist), trackId='rwanda_official_short', track=layouts[trackId];
const open=(server,port=0)=>new Promise(resolve=>server.listen(port,'127.0.0.1',()=>resolve(server.address().port)));
const close=server=>new Promise(resolve=>server.close(resolve));
const reservation=createServer(), port=await open(reservation);await close(reservation);
const origin='http://127.0.0.1:'+port;
let clock=Date.now();
const tmp=await mkdtemp(path.join(tmpdir(),'pitwall-weekend-browser-'));
const state=createRaceControl({file:path.join(tmp,'state.json'),publicOrigin:origin,now:()=>clock});
const relay=state.attachRelay(wire,layouts);
const game=createPreview(dist,{registry:state}), control=createPreview(dist,{registry:state,controlOnly:true});
await open(game,port);
const controls='http://127.0.0.1:'+await open(control), endpoint=controls+'/api/racecontrol';
console.log(JSON.stringify({origin,controls}));
const get=()=>fetch(endpoint).then(r=>r.json());
const proof={mode,release,exact,stages:[],errors:[],ok:false,
  scope:'Actual packaged Chrome, assets, HTTP/WebSocket handoff and real native grid identity. The loopback fixture substitutes sequenced qualifying and pit poses only after the native field starts.'};
let browser, runner, nativeWire, wireCount=0, synthetic=false, seq=0;
const acks=new Set();
await mkdir(out,{recursive:true});
async function wait(getter,label,max=10000){
  const end=performance.now()+max;
  do {const v=await getter();if(v)return v;await delay(10);}while(performance.now()<end);
  throw Error(`Timeout ${label}`);
}
async function command(action,fields={}) {
  const r=await get();
  const response=await fetch(endpoint,{method:'POST',headers:{origin:controls,'content-type':'application/json','x-race-control-token':r.csrf},
    body:JSON.stringify({action,revision:r.event?.revision??0,liveRevision:r.live?.revision,raceId:r.live?.raceId??null,...fields})});
  const v=await response.json();
  assert.equal(response.status,200,`${action}: ${v.error??response.status}`);
  return v;
}
function spot(distance,speed){
  const s=(distance%track.length+track.length)%track.length;
  const i=Math.min(track.samples.length-1, Math.max(1,Math.ceil(s/5)));
  const a=track.samples[i-1],b=track.samples[i],f=Math.max(0,Math.min(1,(s-a.s)/(b.s-a.s)));
  return {s,speed,pos:a.p.map((v,n)=>v+(b.p[n]-v)*f),forward:[b.t[0],b.t[2]]};
}
const course=(driver,t)=>{
  const seat=Number(driver.id.slice(3)), pace=.082+seat*.0008;
  return {id:driver.id,grid:driver.grid,cmp:'soft',retired:false,...spot(-38+t*pace,pace*3600)};
};
async function frame(raceId,rows,dt){
  clock+=dt;
  const at=++seq+2_000_000_000;
  nativeWire.send(JSON.stringify({t:'drill-frame',id:raceId,nativeFrame:at,cars:rows}));
  nativeWire.send(JSON.stringify({t:'drill-ping',at}));
  await wait(()=>acks.delete(at),`authority accepted loopback fixture ${at}`);
}
async function onGrid(segment,num){
  const lobby=await get();
  assert.equal(lobby.event.preset.segment??lobby.event.preset.sessionType,segment);
  assert.equal(lobby.live.phase,'lobby');
  assert.equal(lobby.live.raceId,null);
  assert.equal(lobby.live.drivers.length,num);
  const started=(await command('live-start')).live;
  const drivers=started.drivers.slice().sort((a,b)=>a.grid-b.grid);
  clock=(started.startsAt??started.warmup?.releaseAt)+50;
  await runner.waitForFunction(n=>window.__labDrivingState?.()?.drill?.cars?.length===n,num,{timeout:25000,polling:110});
  const shown=await runner.evaluate(()=>window.__labDrivingState().drill.cars.map(({id,grid,aiSkill})=>({id,grid,aiSkill})).sort((a,b)=>a.grid-b.grid));
  assert.deepEqual(shown,drivers.map(({id,grid,aiSkill})=>({id,grid,aiSkill})));
  const bracket={segment,ids:shown.map(d=>d.id),pilotId:started.pilotId??null,nativeStableSlots:true};
  if (mixed) assert.equal(bracket.pilotId,segment==='Q2'||segment==='Q3'?null:'ai_1');
  proof.stages.push(bracket);
  return {started,drivers};
}
try {
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--no-proxy-server','--enable-gpu','--use-angle=d3d11','--ignore-gpu-blocklist',
    '--disable-renderer-backgrounding','--disable-background-timer-throttling','--disable-backgrounding-occluded-windows']});
  const context=await browser.newContext({viewport:{width:1280,height:780}});
  await context.addInitScript(()=>{
    localStorage.setItem('bugesera.onboarded','1');
    localStorage.setItem('bugesera.settings.v1',JSON.stringify({graphics:{quality:'low'},ui:{language:'en'}}));
  });
  runner=await context.newPage();
  runner.on('pageerror',e=>proof.errors.push(e.message));
  await runner.routeWebSocket('**/api/race-session?*',pageSocket=>{
    const socket=pageSocket.connectToServer();
    nativeWire=socket;wireCount++;
    pageSocket.onMessage(message=>{
      if (!synthetic || typeof message!=='string' || JSON.parse(message).t!=='drill-frame') socket.send(message);
    });
    socket.onMessage(message=>{
      if(typeof message==='string') {
        const packet=JSON.parse(message);
        if(packet.t==='drill-pong' && packet.at>=2_000_000_000){acks.add(packet.at);return;}
      }
      pageSocket.send(message);
    });
  });
  const created=await command('qualifying-create',{mode,aiSkill:52,practiceSegments:[],name:'浏览器赛周验收',
    trackId,vehicle:'lc26',capacity:{q1:4,q2:3,q3:2},qualifyingRevision:0});
  const meet=created.qualifyingByMode[mode];
  const first=await command('publish',{qualifyingRevision:meet.revision,preset:{...defaults,mode,trackId,name:'浏览器 · Q1',
    sessionType:'qualifying',segment:'Q1',qualifyingSeries:meet.id,durationMinutes:2,aiSkill:52,
    ...(mixed&&{managedSolo:true}),race:{...defaults.race,opponents:4-Number(mixed),damage:'off'}}});
  // The spectator connects through the real same-invitation API. Suppress track loading in
  // this passive second tab so it cannot affect the native driving/browser timing checks.
  const watch=await context.newPage();
  await watch.route('**/tracks/**/track_data.json', route=>route.abort());
  watch.on('pageerror',e=>proof.errors.push(e.message));
  const url=origin+'/watch/?'+new URLSearchParams({code:first.watchCode});
  await watch.goto(url,{waitUntil:'domcontentloaded'});
  const watchStage=segment=>watch.locator('.broadcast-kicker').filter({
    hasText:segment==='race'?'实时赛况':segment,
  }).waitFor({timeout:30000});
  await watchStage('Q1');
  await runner.goto(origin+'/drive/?'+new URLSearchParams({event:first.event.code,proof:'1'}),{waitUntil:'domcontentloaded'});
  await runner.waitForFunction(()=>window.__labDrivingState?.()?.assetsReady,null,{timeout:105000,polling:185});
  await runner.keyboard.press('Enter');
  // The drill lobby also renders a disabled copy of the broadcast launcher, so take the live one.
  const enabled=runner.getByRole('button',{name:mixed ? /启用驾驶窗口|进入赛道|准备参赛/ : /启用观赛窗口/}).and(runner.locator(':enabled')).first();
  await enabled.click({timeout:20000});
  for(const [index,segment] of ['Q1','Q2','Q3'].entries()){
    const count=4-index;
    await watchStage(segment);
    await wait(()=>relay.inspect()?.drivers.filter(d=>d.ready).length===count,`${segment} automatically ready`,85000);
    if(index>0)assert.equal(wireCount,index+1,'same browser only connects once per automatic lobby');
    const {started,drivers}=await onGrid(segment,count);
    synthetic=true;
    for(let at=100;at<77_000;at+=800)await frame(started.raceId,drivers.map(d=>course(d,at)),800);
    const classified=await command('live-finish');
    assert(classified.live.results.rows.every(d=>d.bestLapMs!==null));
    const pit=drivers.map(d=>{
      const bay=track.serviceBoxes[d.grid-1];
      return {id:d.id,grid:d.grid,cmp:'soft',retired:false,s:spot(track.entryS+bay.m,0).s,
        speed:0,pos:[bay.x,bay.y,bay.z],forward:[bay.sin,bay.cos]};
    });
    for(let frameNo=0;frameNo<4;frameNo++) await frame(started.raceId,pit,350);
    await wait(()=>relay.inspect()?.phase==='lobby','server prepares next lobby');
    await wait(()=>wireCount===index+2,'runner reloads the same authenticated invitation',105000);
    synthetic=false;
  }
  const finalLobby=await get(),finalMeeting=finalLobby.qualifyingByMode[mode];
  await watchStage('race');
  assert.equal(watch.url(),url);
  proof.watchFollowedSameInvitation=true;
  assert.equal(finalLobby.event.code,first.event.code);
  assert.equal(finalLobby.watchCode,first.watchCode);
  assert.equal(finalLobby.live.phase,'lobby');
  assert.equal(finalLobby.live.gridPending,true);
  await wait(()=>relay.inspect()?.drivers.filter(d=>d.ready).length===4,'race lobby automatically ready',85000);
  await command('qualifying-lock',{qualifyingId:finalMeeting.id,qualifyingRevision:finalMeeting.revision});
  await onGrid('race',4);
  assert.deepEqual(proof.errors,[]);
  proof.autoReloads=wireCount-1;
  proof.ok=true;
  await runner.screenshot({path:path.join(out,`ai-weekend-${mode}-race.png`)});
} finally {
  await writeFile(path.join(out,`ai-weekend-${mode}-browser-result.json`),JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify(proof));
  await browser?.close();
  relay.close();game.closeAllConnections();control.closeAllConnections();
  await Promise.all([close(game),close(control)]);
  for(const entry of await readdir(tmp))await unlink(path.join(tmp,entry));
  await rmdir(tmp);
}
