import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createPreview} from './preview.mjs';
import {createRaceControl,defaults} from './racewall/control.mjs';
import {managedContactVersion} from './racewall/contact-sync.mjs';
import {loadSafetyLayouts} from './racewall/race-safety.mjs';

const [upstream,releaseArg]=process.argv.slice(2);
assert(upstream&&releaseArg,'Usage: node verify-timed-handoff-browser.mjs <Playwright dependency directory> <release>');
const {chromium}=createRequire(path.resolve(upstream,'package.json'))('playwright-core');
const release=path.resolve(releaseArg), web=path.join(release,'web');
const codec=createRequire(import.meta.url)(path.join(release,'race-runtime.cjs'));
const report={ok:false,errors:[]};
const listen=(server,port=0)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>resolve(server.address().port));});
const close=server=>new Promise(resolve=>server.close(resolve));
const socket=createServer(), port=await listen(socket);await close(socket);
const origin='http://127.0.0.1:'+port;
let advance=0;
const now=()=>Date.now()+advance;
const registry=createRaceControl({publicOrigin:origin,now});
const game=createPreview(web,{registry,now});
const control=createPreview(web,{registry,controlOnly:true,now});
await listen(game,port);
const controlOrigin='http://127.0.0.1:'+await listen(control);
const api=controlOrigin+'/api/racecontrol';
const state=()=>fetch(api).then(reply=>reply.json());
const trackId='rwanda_official_short';
const driverName='FR Pit Probe';
const blockerId='peer_handoff_blocker', blockerName='Grid Return Probe';
const sentActions=[];
async function send(action,extra={}) {
  sentActions.push(action);
  const old=await state();
  const response=await fetch(api,{method:'POST',headers:{origin:controlOrigin,'content-type':'application/json','x-race-control-token':old.csrf},
    body:JSON.stringify({action,revision:old.event?.revision??0,qualifyingRevision:old.qualifying?.revision??0,
      liveRevision:old.live?.revision,raceId:old.live?.raceId,...extra})});
  const value=await response.json();assert.equal(response.status,200,value.error??action);return value;
}
async function until(read,label,ms=12_000) {
  const stop=performance.now()+ms;
  while(performance.now()<stop){const value=await read();if(value)return value;await wait(65);}
  throw Error('Timed out: '+label);
}
let browser,driver,blocker,oldDriverId;
let blockerSeq=0;
const wire=[];
const blockerControl=ctl=>blocker.send(JSON.stringify({from:blockerId,ctl}));
async function admitBlocker(eventCode) {
  const ws=new URL('/api/race-session',origin.replace('http','ws'));
  ws.search=new URLSearchParams({event:eventCode,peer:blockerId,token:randomBytes(18).toString('hex'),
    v:String(codec.PROTOCOL_VERSION),pv:managedContactVersion});
  blocker=new codec.WebSocket(ws,{origin});
  blocker.on('error',error=>report.errors.push('second driver: '+error.message));
  await until(()=>blocker.readyState===1,'second test driver connects');
  blockerControl({type:'hello',name:blockerName,vehicle:'lc26',color:'#abdfe9',proto:codec.PROTOCOL_VERSION,sim:codec.SIM_VERSION});
  await until(async()=> (await state()).live.drivers.some(d=>d.id===blockerId&&d.connected),'second test driver is admitted');
  blockerControl({type:'ready',ready:true});
  await until(async()=> (await state()).live.drivers.some(d=>d.id===blockerId&&d.ready),'second test driver is ready');
}
function stopBlocker(layout,index,raceId) {
  const bay=layout.serviceBoxes[index];
  assert(bay,'the short layout has both assigned pit boxes');
  const yaw=Math.atan2(bay.sin,bay.cos);
  const packet={peerId:blockerId,name:blockerName,driverCode:'GRP',teamColorHex:'#abdfe9',vehicle:'lc26',trackId,
    timestampMs:Date.now(),seq:++blockerSeq,pos:[bay.x,bay.y,bay.z],speedKmh:0,trackS:(layout.entryS+bay.m)%layout.length,
    quat:[0,Math.sin(yaw/2),0,Math.cos(yaw/2)],linVel:[0,0,0],angVel:[0,0,0],steerAngle:0,
    wheelRPMs:[0,0,0,0],throttle:0,brake:1,race:{id:raceId,dist:0,fin:0,best:null}};
  blocker.send(codec.encodeState(packet,codec.stateInfoJson(packet)));
}
try {
  const setup=await send('qualifying-create',{name:'居留同一座舱',trackId,vehicle:'lc26',practiceSegments:['FP1']});
  const qualifyingSeries=setup.qualifying.id;
  const preset={...defaults,name:'FP1 停稳交接',trackId,sessionType:'practice',segment:'FP1',durationMinutes:1,qualifyingSeries};
  const fp=await send('publish',{preset});
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--no-proxy-server','--enable-gpu','--use-angle=d3d11','--ignore-gpu-blocklist',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']});
  driver=await browser.newPage({viewport:{width:390,height:844}});
  driver.on('pageerror',error=>report.errors.push(error.message));
  driver.on('websocket',socket=>{
    function frame(dir,{payload}) {
      if(typeof payload!=='string'||payload.length>120_000)return;
      try {
        const data=JSON.parse(payload);
        const event=data.t??data.type??data.ctl?.type;
        if(typeof event==='string'&&!['state','ping','pong','clock','clock-sync','snap','pitwall-timing','pitwall-frame'].includes(event)) {
          const row=[dir,event,data.phase??data.room?.phase??null,data.segment??data.room?.segment??null];
          if(JSON.stringify(row)!==JSON.stringify(wire.at(-1)))wire.push(row);
          if(wire.length>80)wire.shift();
        }
      } catch {}
    }
    socket.on('framesent',packet=>frame('send',packet));
    socket.on('framereceived',packet=>frame('recv',packet));
  });
  driver.setDefaultTimeout(25_000);
  await driver.addInitScript(()=>{
    localStorage.setItem('bugesera.onboarded','1');
    localStorage.setItem('bugesera.settings.v1',JSON.stringify({graphics:{quality:'low'},ui:{language:'zh-CN'}}));
  });
  await driver.goto(origin+'/drive/?'+new URLSearchParams({proof:'1',pitQa:'1',event:fp.event.code}),{waitUntil:'domcontentloaded'});
  await driver.waitForFunction(()=>window.__labDrivingState?.()?.assetsReady,null,{timeout:110_000});
  if(!await driver.locator('[data-title-menu]').isVisible())await driver.keyboard.press('Enter');
  await driver.getByLabel('参赛车手名',{exact:true}).fill(driverName);
  await driver.getByRole('button',{name:'进入候场',exact:true}).click();
  await driver.getByRole('button',{name:'准备出站',exact:true}).click();
  await driver.getByRole('button',{name:'取消准备',exact:true}).waitFor();
  const earlier=await state(), theDriver=earlier.live.drivers[0];
  oldDriverId=theDriver.id;
  assert.equal(theDriver.name,driverName);
  await admitBlocker(fp.event.code);
  await send('live-start');
  await driver.locator('[data-timed-session="practice"][data-timed-phase="open"]').waitFor();
  await driver.waitForFunction(()=>{
    const r=window.__labDrivingState?.();
    const bay=r?.pitBox?.assignment;
    return r?.phase==='driving'&&bay?.index===0&&r.pitBox.pitLaneM!==null&&Math.abs(r.speed)<.2&&
      Math.hypot(r.position[0]-bay.x,r.position[2]-bay.z)<2;
  });
  const openingPit=await driver.evaluate(()=>window.__labPitState?.());
  // Native pit service is legitimate while the practice clock is open. Observe
  // a stable baseline before the chequered flag so only fresh work is counted.
  const original=await until(async()=>{
    const snapshot=await driver.evaluate(()=>window.__labPitState?.());
    if(!snapshot?.pit||snapshot.pit.phase==='servicing')return null;
    await wait(1100);
    const settled=await driver.evaluate(()=>window.__labPitState?.());
    return settled?.pit&&settled.pit.phase!=='servicing'&&settled.compound===snapshot.compound&&settled.pit.stopsMade===snapshot.pit.stopsMade&&settled;
  },'crew completes any work started while the practice clock is still open');
  assert(typeof original?.compound==='string','Native proof has a current compound');
  assert(Number.isInteger(original.pit?.stopsMade),'Native proof has the real pit stop counter');
  report.beforeFlag={opening:[openingPit?.compound,openingPit?.pit?.phase,openingPit?.pit?.stopsMade],settled:[original.compound,original.pit.phase,original.pit.stopsMade]};
  await driver.evaluate(()=>{
    window.__timedHandoffPits=[];
    window.setInterval(()=>{
      const pit=window.__labPitState?.(), room=window.__labDrivingState?.()?.room;
      if(pit&&room?.timedPhase==='finished')window.__timedHandoffPits.push([pit.compound,pit.pit.phase,pit.pit.stopsMade]);
    },55);
  });
  // Approach the cutoff without leaping over either driver's connection heartbeat.
  // The actual closure and parked dwell use ordinary cadence.
  const liveBefore=await state();
  for(let remaining=Math.max(0,liveBefore.live.remainingMs-2200);remaining>0;) {
    const step=Math.min(12_000,remaining);
    advance+=step;
    remaining-=step;
    blocker.pong();
    await wait(180);
  }
  const returned=await until(async()=>{
    const s=await state();
    return s.live.phase==='finished'&&s.live.drivers.find(d=>d.id===theDriver.id)?.returnedToPit&&s.qualifying.nextStage==='Q1'&&s;
  },'native stopped driver is confirmed in own box');
  assert.equal(returned.live.drivers.find(d=>d.id===blockerId)?.returnedToPit,undefined);
  assert.deepEqual(returned.automaticNext,{stage:'Q1',remaining:1,status:'awaiting-pit'});
  const nativeBeforeHandoff=driver.url();
  const ended=driver.locator('[data-timed-finish="parked"]');
  await ended.getByRole('heading',{name:'本节结束',exact:true}).waitFor();
  assert.match(await ended.textContent(),/等待其他车手归站/);
  await wait(1300);
  const parkedSamples=await driver.evaluate(()=>window.__timedHandoffPits);
  assert(parkedSamples.length>=8,'stable sampling after chequered flag');
  report.afterFlag=[...new Set(parkedSamples.map(sample=>JSON.stringify(sample)))].map(sample=>JSON.parse(sample));
  assert(parkedSamples.every(([compound,phase,stops])=>compound===original.compound&&phase!=='servicing'&&stops===original.pit.stopsMade),
    'Already parked after flag must not call the tyre crew or count a stop');
  await ended.screenshot({path:path.join(release,'timed-handoff-parked.png')});
  assert.equal(driver.url(),nativeBeforeHandoff,'native driver did not advance while the other driver had not parked');
  report.parked={verifiedOwnBox:true,waitsForOtherDriver:true,tyreCompoundUnchanged:true,noServiceAfterFlag:true,samples:parkedSamples.length};

  const layout=loadSafetyLayouts(web)[trackId];
  // The blocker deliberately parks in an unassigned bay first. Even a complete
  // standstill there must leave the native driver waiting in the old session.
  for(let i=0;i<5;i++) { stopBlocker(layout,2,returned.live.raceId); await wait(310); }
  const wrongBay=await state();
  assert.equal(wrongBay.live.segment,'FP1');
  assert.equal(wrongBay.live.drivers.find(d=>d.id===blockerId)?.returnedToPit,undefined);
  assert.equal(wrongBay.automaticNext?.remaining,1);
  report.parked.wrongBayBlockedHandoff=true;

  const awaitingNavigation=driver.waitForEvent('framenavigated',{predicate:f=>f===driver.mainFrame(),timeout:15_000});
  for(let i=0;i<7&&blocker.readyState===1;i++) { stopBlocker(layout,1,returned.live.raceId); await wait(310); }
  const q1=await until(async()=>{
    const s=await state();
    return s.event?.preset.segment==='Q1'&&s.live?.phase==='lobby'&&s;
  },'server publishes the next lobby after the last assigned driver parks');
  assert.equal(q1.event.code,fp.event.code,'same invite URL means the handoff must actually reload');
  assert.equal(q1.event.automaticFromRevision,fp.event.revision);
  assert.deepEqual(sentActions,['qualifying-create','publish','live-start'],'no action publishes or starts the next lobby');
  await awaitingNavigation;
  await driver.waitForFunction(()=>window.__labDrivingState?.()?.assetsReady,null,{timeout:110_000});
  const qRoom=await until(async()=>{
    const s=await state();return s.live.phase==='lobby'&&s.live.segment==='Q1'&&s.live.drivers.some(d=>d.connected&&d.id===theDriver.id)&&s;
  },'same browser seat admitted in the new Q1 room',25_000);
  const qDriver=qRoom.live.drivers.find(d=>d.id===theDriver.id);
  assert.equal(qRoom.live.raceId,null,'new session still requires Race Control to open it');
  assert.equal(qDriver.name,driverName);
  assert.equal(qDriver.ready,false,'new lobby retains manual Ready');
  const ready=driver.getByRole('button',{name:'准备出站',exact:true});
  await ready.waitFor();
  assert.match(await driver.locator('.league-lobby header p').textContent(),/Q1/);
  assert.equal(await driver.getByLabel('参赛车手名',{exact:true}).count(),0);
  assert.equal(await driver.evaluate(()=>sessionStorage.getItem('pitwall-timed-handoff')),null,'handoff entry is one-shot');
  assert.deepEqual(report.errors,[]);
  await driver.locator('.league-lobby').screenshot({path:path.join(release,'timed-handoff-q1-lobby.png')});
  report.handoff={automaticStage:'Q1',sameBrowser:true,sameInvite:true,sameEntrant:true,sameName:true,
    joinedWithoutTyping:true,readyRemainsManual:true,stewardStartRemainsManual:true};
  report.ok=true;
} catch(error) {
  report.failure=error.stack??String(error);
  report.wire=wire;
  try {
    const last=await state();
    report.server={phase:last.live?.phase,segment:last.live?.segment,stage:last.qualifying?.nextStage,
      drivers:last.live?.drivers.map(d=>({name:d.name,connected:d.connected,ready:d.ready,sameEntrant:oldDriverId===d.id}))};
  } catch {}
  try {
    report.browser=await driver?.evaluate(()=>{
      const native=window.__labDrivingState?.(), raw=sessionStorage.getItem('pitwall-timed-handoff');
      const queued=raw?JSON.parse(raw):null;
      return {ready:window.__lcRaceRoomScene?.(),phase:native?.phase,assetsReady:native?.assetsReady,
        roomPhase:native?.room?.phase,roomOnline:native?.roomOnline,title:!!document.querySelector('[data-title-menu]'),speed:native?.speed,
        timedStaging:native?.room?.timedStaging,pitLaneM:native?.pitBox?.pitLaneM,
        assignedBay:native?.pitBox?.assignment?.index,
        bayDistance:native?.pitBox?.assignment&&Math.hypot(native.position[0]-native.pitBox.assignment.x,native.position[2]-native.pitBox.assignment.z),
        input:document.querySelector('.league-lobby input')?.value??null,lobby:document.querySelector('.league-lobby')?.innerText.slice(0,600),
        handoff:queued&&{stage:queued.stage,hasName:!!queued.nickname,hasSeries:!!queued.series}};
    });
    await driver?.screenshot({path:path.join(release,'timed-handoff-failure.png'),timeout:2200});
  } catch {}
  process.exitCode=1;
} finally {
  blocker?.terminate();
  await browser?.close();
  await Promise.all([close(control),close(game)]);
  await writeFile(path.join(release,'timed-handoff-browser-result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
}
