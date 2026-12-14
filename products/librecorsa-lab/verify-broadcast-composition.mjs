import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { waitForNoObserverWheel, waitForObserverWheel } from './racewall/verify-broadcast-browser-motion.mjs';

const [upstream, exact, output] = process.argv.slice(2).map(arg=>path.resolve(arg));
assert(upstream && exact && output, 'Pass upstream, exact extracted release, and report folder');
const load = p => import(pathToFileURL(path.join(exact,p)));
const [{createPreview},{createRaceControl,defaults},{loadSafetyLayouts}] = await Promise.all([
  load('preview.mjs'),load('racewall/control.mjs'),load('racewall/race-safety.mjs'),
]);
const wire=createRequire(import.meta.url)(path.join(exact,'race-runtime.cjs'));
const {chromium}=createRequire(path.join(upstream,'package.json'))('playwright-core');
const dist=path.join(exact,'web'), layouts=loadSafetyLayouts(dist), trackId='rwanda_official_short', track=layouts[trackId];
const open=(server,port=0)=>new Promise(resolve=>server.listen(port,'127.0.0.1',()=>resolve(server.address().port)));
const close=server=>new Promise(resolve=>server.close(resolve));
const reservation=createServer(), port=await open(reservation);await close(reservation);
const origin='http://127.0.0.1:'+port;
const tmp=await mkdtemp(path.join(tmpdir(),'pitwall-broadcast-ui-'));
const report={ok:false,release:exact,origin,scope:'Exact local package and native Watch canvas; loopback runner supplies deterministic car positions, cockpit telemetry, overtake evidence and a surveyed pit visit.',snapshots:{},errors:[]};
let now=Date.now(), serial=0, runner, browser;
await mkdir(output,{recursive:true});
const services=createRaceControl({file:path.join(tmp,'state.json'),publicOrigin:origin,now:()=>now});
const relay=services.attachRelay(wire,layouts);
const game=createPreview(dist,{registry:services}), control=createPreview(dist,{registry:services,controlOnly:true});
await open(game,port);
const controlOrigin='http://127.0.0.1:'+await open(control), endpoint=controlOrigin+'/api/racecontrol';
console.log(JSON.stringify({origin,control:controlOrigin}));
const get=()=>fetch(endpoint).then(r=>r.json()), acks=new Set();
async function until(getter,label,max=10000){
  const end=performance.now()+max;
  do {const v=await getter();if(v)return v;await delay(10);}while(performance.now()<end);
  throw Error('Timeout '+label);
}
async function post(action,extra={}){
  const state=await get();
  const response=await fetch(endpoint,{method:'POST',headers:{origin:controlOrigin,'content-type':'application/json','x-race-control-token':state.csrf},
    body:JSON.stringify({action,revision:state.event?.revision??0,liveRevision:state.live?.revision,raceId:state.live?.raceId??null,...extra})});
  const next=await response.json();
  assert.equal(response.status,200,`${action}: ${next.error??response.status}`);
  return next;
}
function road(distance,speed,lateral=0){
  const s=(distance%track.length+track.length)%track.length;
  let lo=0,hi=track.samples.length-1;
  while(lo<hi){const mid=(lo+hi)>>>1;if(track.samples[mid].s<s)lo=mid+1;else hi=mid;}
  const a=track.samples[Math.max(0,lo-1)],b=track.samples[lo];
  const f=a.s===b.s?0:(s-a.s)/(b.s-a.s);
  const vector=a.t.map((v,i)=>v+(b.t[i]-v)*f), length=Math.hypot(...vector);
  const forward=vector.map(v=>v/Math.max(length,1e-9)), [x,,z]=forward;
  const horizontal=Math.max(Math.hypot(x,z),1e-9);
  const p=a.p.map((v,i)=>v+(b.p[i]-v)*f);
  p[0]-=z/horizontal*lateral;p[2]+=x/horizontal*lateral;
  return {s,speed,pos:p,forward};
}
function pit(m,speed=58){
  const p=track.lane.find(point=>point.at+point.length>=m)??track.lane.at(-1);
  const f=(m-p.at)/p.length,dist=track.entryS+m,s=(dist%track.length+track.length)%track.length;
  const vector=[p.dx,p.dy,p.dz],length=Math.hypot(...vector);
  return {dist,s,speed,pos:[p.a+f*p.dx,p.y+f*p.dy,p.b+f*p.dz],forward:vector.map(v=>v/Math.max(length,1e-9))};
}
function roadOrientation([x,y,z]){
  const halfYaw=Math.atan2(x,z)*.5,halfPitch=-Math.atan2(y,Math.hypot(x,z))*.5;
  const sy=Math.sin(halfYaw),cy=Math.cos(halfYaw),sp=Math.sin(halfPitch),cp=Math.cos(halfPitch);
  return [cy*sp,sy*cp,-sy*sp,cy*cp];
}
const palette=['#367cff','#f8b742','#e33434','#58d6bc','#ff8965','#76a6ef','#cf8ffc','#db73be','#f4ef63','#a0e77b','#e6eaf0','#d78a67'];
const compounds=['soft','medium','hard','intermediate','wet'];
let focusedHalo;
async function frame(raceId,drivers,ms,pick,{posesOnly=false}={}){
  now+=ms;
  const seq=++serial;
  const rows=drivers.map(d=>{
    const sample=pick(d.grid);
    return {id:d.id,grid:d.grid,cmp:compounds[(d.grid-1)%5],retired:false,dist:sample.s,...sample};
  });
  for(const d of rows) {
    const index=d.grid-1, code='A'+String(d.grid).padStart(2,'0');
    const p={peerId:d.id,name:'AI '+code.slice(1),driverCode:code,vehicle:'lc26',trackId,timestampMs:now,seq,
      teamColorHex:palette[index%palette.length],pos:d.pos,quat:roadOrientation(d.forward),
      linVel:d.forward.map(v=>v*d.speed/3.6),angVel:[0,0,0],speedKmh:d.speed,trackS:d.s,steerAngle:0,
      wheelRPMs:[d.speed*9,d.speed*9,d.speed*9,d.speed*9],throttle:d.pitWork ? 0 : .6,brake:d.pitWork ? .9 : .125,
      rpm:d.pitWork ? 2600 : 9520,gear:d.pitWork ? 0 : 5,
      ...(focusedHalo && d.grid===2 ? {halo:focusedHalo} : {}),
      race:{id:raceId,dist:d.s,fin:null,best:null,cmp:d.cmp}};
    runner.send(wire.encodeState(p,wire.stateInfoJson(p)));
  }
  if(!posesOnly)runner.send(JSON.stringify({t:'drill-frame',id:raceId,nativeFrame:seq,cars:rows}));
  runner.send(JSON.stringify({t:'drill-ping',at:seq}));
  await until(()=>acks.delete(seq),'runner telemetry acknowledged');
}
try {
  const published=await post('publish',{preset:{...defaults,name:'PITWALL · AI 比赛演练',mode:'drill',trackId,
    race:{...defaults.race,opponents:24,aiStart:'direct',laps:15,pitStops:0,damage:'off'}}});
  const runnerUrl=new URL('/api/race-session',origin.replace(/^http:/,'ws:'));
  runnerUrl.search=new URLSearchParams({event:published.event.code,peer:'peer_ai_runner',token:randomBytes(18).toString('hex'),
    v:wire.PROTOCOL_VERSION,pv:'2'});
  runner=new wire.WebSocket(runnerUrl,{origin});
  runner.on('error',()=>{});
  runner.on('message',(data,binary)=>{if(!binary){const p=JSON.parse(data);if(p.t==='drill-pong')acks.add(p.at);}});
  await until(()=>runner.readyState===wire.WebSocket.OPEN,'runner connects');
  runner.send(JSON.stringify({t:'drill-ready',count:24}));
  await until(()=>relay.inspect()?.drivers.every(d=>d.ready),'full grid ready');
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--no-proxy-server','--enable-gpu','--use-angle=d3d11','--ignore-gpu-blocklist']});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.on('pageerror',error=>report.errors.push(error.message));
  await page.addInitScript(()=>localStorage.setItem('bugesera.settings.v1',JSON.stringify({graphics:{quality:'low'},ui:{language:'en'}})));
  await page.goto(origin+'/watch/?'+new URLSearchParams({code:published.watchCode,proof:'1'}),{waitUntil:'domcontentloaded'});
  const tower=page.locator('.race-pylon-scroll');
  const rows=page.locator('.broadcast-board tbody tr');
  await rows.last().waitFor({timeout:45000});
  await page.locator('.broadcast-scene[data-view-ready=true]').waitFor({timeout:105000});
  report.snapshots.logo=await page.locator('.race-pylon-top img.race-pylon-wordmark').evaluate(async el=>{
    await el.decode();
    const box=el.getBoundingClientRect();
    return {path:new URL(el.currentSrc).pathname,naturalWidth:el.naturalWidth,naturalHeight:el.naturalHeight,width:box.width,height:box.height};
  });
  const logo=report.snapshots.logo;
  assert(logo.path==='/branding/pitwall-wordmark.webp'&&logo.naturalWidth===704&&logo.naturalHeight===123&&logo.width>50&&
    Math.abs(logo.width/logo.height-704/123)<.025,JSON.stringify(logo));
  const started=(await post('live-start')).live, d=started.drivers;
  now=started.startsAt+50;
  const positioning=(grid,offset=0)=>road(grid===1?393+offset:grid===2?404+offset:373-(grid-3)*9+offset,
    grid===1?137:grid===2?68:105,grid%2 ? -1.1 : 1.1);
  let offset=0;
  async function whileMoving(task){
    let done=false, result, failure;
    const tested=task().then(value=>{result=value;},error=>{failure=error;}).finally(()=>{done=true;});
    while(!done){await frame(started.raceId,d,135,grid=>positioning(grid,offset));offset+=1.35;await delay(100);}
    await tested;
    if(failure)throw failure;
    return result;
  }
  for(let i=0;i<5;i++){await frame(started.raceId,d,100,grid=>positioning(grid,offset));offset+=2.3;await delay(80);}
  await whileMoving(()=>page.waitForFunction(()=>window.__labDrivingState?.()?.broadcast?.rendered,
    null,{timeout:28_000,polling:120}));
  await page.waitForFunction(()=>document.querySelector('.broadcast-flag[data-flag=green]')?.textContent==='绿旗');
  assert.equal(await page.locator('.race-tv-control').count(),0,'steady green leaves the top of the picture open');
  assert.equal(await page.locator('.race-pylon-flag-visual').count(),0,'steady green does not use a visible status row');
  assert(await page.locator('.race-pylon-session').evaluate(el=>
    Math.abs(el.getBoundingClientRect().bottom-el.parentElement.querySelector('tbody tr').getBoundingClientRect().top)<2),
    'the first driver row immediately follows the lap line under steady green');
  report.steadyGreenFrame=true;
  assert.equal(await rows.count(),24);
  const desktop=await page.evaluate(()=>{
    const scene=document.querySelector('.broadcast-stage'),pylon=document.querySelector('.broadcast-stage-pylon'),
      scroll=document.querySelector('.race-pylon-scroll'), ar=scene.getBoundingClientRect(), br=pylon.getBoundingClientRect();
    return {sceneW:ar.width,sceneH:ar.height,pylonW:br.width,x:br.x-ar.x,y:br.y-ar.y,
      pylonH:br.height, scrollH:scroll.scrollHeight, scrollVisibleH:scroll.clientHeight,
      computedRowHeight:getComputedStyle(scroll.querySelector('tbody .race-pylon-driver')).minBlockSize,
      lastRowVisible:scroll.scrollHeight<=scroll.clientHeight+1,leftOverlay:br.top>=ar.top&&br.bottom<=ar.bottom};
  });
  report.snapshots.desktop=desktop;
  await page.screenshot({path:path.join(output,'broadcast-pylon-layout.png')});
  assert(desktop.leftOverlay && desktop.sceneW>=1300 && desktop.pylonW<210 && desktop.lastRowVisible,JSON.stringify(desktop));
  assert(Math.abs(desktop.x/desktop.sceneW-.047)<.006 && Math.abs(desktop.y/desktop.sceneH-.04)<.008,
    `timing tower follows the inset of the broadcast frame: ${JSON.stringify(desktop)}`);
  assert.deepEqual(await page.getByRole('group',{name:'转播镜头'}).getByRole('button').allTextContents(),['赛道镜头','车载','座舱','追车','空中']);
  await whileMoving(async()=>{
    await page.getByRole('button',{name:'跟拍 AI 02',exact:true}).click();
    await page.waitForFunction(()=>window.__labDrivingState?.()?.broadcast?.rendered==='ai_2',null,{timeout:18000,polling:140});
    await page.getByRole('button',{name:'车载',exact:true}).click();
    const cockpit=page.getByRole('region',{name:'车载仪表'});
    const halo=cockpit.locator('svg.broadcast-halo');
    await halo.waitFor();
    await page.waitForFunction(()=>Boolean(document.querySelector('.broadcast-stage')?.style.getPropertyValue('--halo-camera-width')));
    if(process.env.PITWALL_VERIFY_LOCAL_F1_FONT==='1'){
      await page.evaluate(async()=>{
        await Promise.all([400,700,900].map(weight=>document.fonts.load(`${weight} 18px "PITWALL Local Broadcast"`,'AB12')));
      });
      const cdp=await page.context().newCDPSession(page);
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      const doc=await cdp.send('DOM.getDocument');
      const actualFont=async selector=>{
        const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector});
        return (await cdp.send('CSS.getPlatformFontsForNode',{nodeId})).fonts;
      };
      const fonts={speed:await actualFont('.broadcast-halo-kmh'),pedal:await actualFont('.broadcast-halo .broadcast-halo-label'),
        rank:await actualFont('.race-pylon-rank span')};
      for(const [role,cut] of [['speed','Bold'],['pedal','Regular'],['rank','Bold']])
        assert(fonts[role].some(font=>font.postScriptName===`Formula1-Display-${cut}`),JSON.stringify(fonts));
      report.snapshots.localBroadcastFont=fonts;
      await cdp.detach();
    }
    const semanticReading=await cockpit.locator('.broadcast-halo-a11y').textContent();
    for(const value of ['13%','68','9,520','60%'])assert(semanticReading.includes(value),semanticReading);
    const trace=await halo.evaluate(el=>{
      const stage=el.closest('.broadcast-stage').getBoundingClientRect(),box=el.getBoundingClientRect();
      const value=selector=>el.querySelector(selector)?.textContent?.trim();
      const pieces=Array.from(el.querySelectorAll('[data-halo-piece]'),piece=>piece.getAttribute('data-halo-piece'));
      const speed=value('[data-halo-value=kmh]'),mph=value('[data-halo-value=mph]');
      const live={
        brake:el.querySelector('[data-halo-piece=brake]')?.getAttribute('data-percent'),
        throttle:el.querySelector('[data-halo-piece=throttle]')?.getAttribute('data-percent'),
        rpm:el.querySelector('[data-halo-value=rpm]')?.getAttribute('data-rpm'),
      };
      const unavailable=['recharge','deploy','aero','battery'].every(name=>
        el.querySelector(`[data-halo-piece=${name}]`)?.getAttribute('data-telemetry')==='unavailable') &&
        !el.querySelector('[data-halo-value=turn],.broadcast-halo-turn-mark');
      const projected=el.closest('.broadcast-stage').style.getPropertyValue('--halo-camera-width');
      return {viewBox:el.getAttribute('viewBox'),pieces,pathCount:el.querySelectorAll('path').length,projected,
        x:(box.left-stage.left)/stage.width,y:(box.top-stage.top)/stage.height,width:box.width/stage.width,
        speed,mph,activeGear:value('[data-gear-active=true]'),focused:value('[data-halo-piece=drivers]'),live,unavailable};
    });
    assert.equal(trace.viewBox,'0 0 1340 476');
    for(const name of ['speed','brake','recharge','deploy','throttle','turn','drivers','aero','gears','rpm','battery'])
      assert(trace.pieces.includes(name),`missing reference Halo geometry ${name}`);
    assert(trace.pathCount>=10&&trace.x>.2&&trace.x<.43&&trace.y>.27&&trace.y<.51&&
      trace.width>.36&&trace.width<.7&&trace.projected.endsWith('%'),JSON.stringify(trace));
    assert.equal(trace.speed,'68');
    assert.equal(trace.mph,'42');
    assert.equal(trace.activeGear,'5');
    assert.deepEqual(trace.live,{brake:'13',throttle:'60',rpm:'9520'});
    assert(trace.unavailable,'unsupported telemetry remains explicitly inactive');
    assert.match(trace.focused,/AI 02/);
    const rank=Number(await halo.locator('[data-halo-value=position]').textContent());
    assert(rank>0,'the followed tab prints the actual race position');
    if(rank>1)assert.equal(Number(await halo.locator('[data-halo-value=ahead-position]').textContent()),rank-1);
    else assert.equal(await halo.locator('[data-halo-driver=ahead]').count(),0,'leader has no placeholder front tab');
    const entryLayers=['.broadcast-halo-arch','.broadcast-halo-hub-shell','.broadcast-halo-meters','.broadcast-halo-speed-readings'];
    const animationStyles=()=>halo.evaluate((el,selectors)=>selectors.map(s=>{
      const style=getComputedStyle(el.querySelector(s));return [style.animationName,parseFloat(style.animationDelay)];
    }),entryLayers);
    const sequence=await animationStyles();
    assert(sequence.every(([name,wait],i)=>name!=='none'&&(i===0||wait>sequence[i-1][1])),JSON.stringify(sequence));
    await page.emulateMedia({reducedMotion:'reduce'});
    assert((await animationStyles()).every(([name])=>name==='none'),'reduced motion renders final state without the entrance');
    await page.emulateMedia({reducedMotion:'no-preference'});
    report.snapshots.halo=trace;
    const meterPaint=()=>halo.evaluate(async el=>{
      const nodes=['.broadcast-halo-boost','.broadcast-halo-overtake','.broadcast-halo-boost-marks'].map(s=>el.querySelector(s));
      nodes.forEach(node=>getComputedStyle(node).fill);
      await Promise.allSettled(nodes.flatMap(node=>node.getAnimations().map(animation=>animation.finished)));
      return nodes.map((node,i)=>{const style=getComputedStyle(node);return i===2?style.stroke:style.fill;});
    });
    focusedHalo=[-140,64,22,3,-1,165];
    await page.locator('[data-halo-piece=recharge][data-active=true][data-energy-percent="40"]').waitFor();
    assert.equal(await halo.locator('[data-halo-piece=deploy]').getAttribute('data-active'),'false');
    assert.equal(await halo.locator('[data-halo-piece=battery]').getAttribute('data-battery-percent'),'64');
    assert.equal(await halo.locator('[data-halo-value=turn]').textContent(),'3');
    assert.equal(await halo.locator('[data-halo-piece=turn]').getAttribute('data-turn-direction'),'-1');
    const hairpinArrow=await halo.locator('.broadcast-halo-turn-mark').getAttribute('d');
    const grey=await meterPaint();
    assert.equal(grey[0],grey[1],'unactivated Boost and Overtake use the same base');
    focusedHalo=[210,63,26,4,1,35];
    await page.locator('[data-halo-piece=deploy][data-active=true][data-energy-percent="60"]').waitFor();
    assert.equal(await halo.locator('[data-halo-piece=recharge]').getAttribute('data-active'),'false');
    assert.equal(await halo.locator('[data-halo-piece=boost]').getAttribute('data-active'),'true');
    assert.equal(await halo.locator('[data-halo-piece=overtake]').getAttribute('data-mode'),'off');
    assert.equal(await halo.locator('[data-halo-piece=aero]').getAttribute('data-active'),'true');
    assert.notEqual(await halo.locator('.broadcast-halo-turn-mark').getAttribute('d'),hairpinArrow,'tight and fast curves use distinct arrows');
    const boostOnly=await meterPaint();
    assert(boostOnly[0]!==grey[0]&&boostOnly[1]===grey[1]&&boostOnly[2]!==grey[2],JSON.stringify(boostOnly));
    await page.screenshot({path:path.join(output,'broadcast-halo-boost-only.png')});
    focusedHalo=[-140,62,38,5,-1,90];
    await halo.locator('[data-halo-piece=overtake][data-mode=available][data-active=true]').waitFor();
    const activatedAtLine=await meterPaint();
    assert(activatedAtLine[0]===grey[0]&&activatedAtLine[1]!==grey[1]&&activatedAtLine[2]===grey[2],JSON.stringify(activatedAtLine));
    await page.screenshot({path:path.join(output,'broadcast-halo-overtake-activation-line.png')});
    focusedHalo=[-140,62,53,5,-1,90];
    await halo.locator('[data-halo-piece=overtake][data-mode=active]').waitFor();
    const otOnly=await meterPaint();
    assert(otOnly[0]===grey[0]&&otOnly[1]!==grey[1]&&otOnly[2]===grey[2],JSON.stringify(otOnly));
    assert.deepEqual(otOnly,activatedAtLine,'manual use keeps the green display already shown at activation');
    await page.screenshot({path:path.join(output,'broadcast-halo-overtake-only.png')});
    focusedHalo=[210,61,58,4,1,35];
    await halo.locator('[data-halo-piece=boost][data-active=true]').waitFor();
    const both=await meterPaint();
    assert.deepEqual(both,[boostOnly[0],otOnly[1],boostOnly[2]]);
    report.snapshots.halo.richWire={rechargeKw:-140,deployKw:210,batteryPercent:61,turn:4,
      entrySequence:sequence,rank,modePaint:{grey,boostOnly,activatedAtLine,otOnly,both}};
    await waitForNoObserverWheel(page);
    await page.screenshot({path:path.join(output,'broadcast-cockpit-desktop.png')});
    await page.getByRole('button',{name:'座舱',exact:true}).click();
    await page.waitForFunction(()=>{
      const view=window.__labDrivingState?.()?.broadcast;
      return view?.camera==='cockpit' && view.rendered==='ai_2';
    });
    await cockpit.waitFor({state:'detached'});
    await page.waitForFunction(()=>!document.querySelector('.broadcast-stage')?.style.getPropertyValue('--halo-camera-width'));
    const wheel=await waitForObserverWheel(page,'ai_2');
    focusedHalo=undefined;
    await page.screenshot({path:path.join(output,'broadcast-first-person-desktop.png')});
    await page.getByRole('button',{name:'车载',exact:true}).click();
    await halo.waitFor();
    await waitForNoObserverWheel(page);
    await page.getByRole('button',{name:'座舱',exact:true}).click();
    await cockpit.waitFor({state:'detached'});
    await waitForObserverWheel(page,'ai_2');
    await page.getByRole('button',{name:'追车',exact:true}).click();
    await cockpit.waitFor({state:'detached'});
    await waitForNoObserverWheel(page);
    report.cockpit={fromWire:true,tvPodOnly:true,hiddenInFirstPerson:true,hiddenOnOtherViews:true,wheel,
      wheelHidesOnTvPod:true,wheelHidesOnChase:true};
    await page.getByRole('button',{name:'赛道镜头',exact:true}).click();
  });
  report.nativeFollow=true;
  await page.locator('.broadcast-timing-detail summary').click();
  await page.locator('.broadcast-timing-detail table').first().waitFor();
  await page.locator('.broadcast-timing-detail summary').click();
  await page.locator('.race-broadcast').evaluate(el=>{el.scrollTop=0;});
  await post('live-flag',{flag:'vsc'});
  for(let i=0;i<=15;i++)await frame(started.raceId,d,100,grid=>
    grid===1?road(396+offset+i*4.2,151,-1.1):grid===2?road(404+offset+i*1.7,61,1.1):positioning(grid,offset+i));
  const item=await until(()=>relay.inspect()?.cases.find(row=>row.kind==='vsc-pass'),'native race authority detects VSC overtake');
  const vscSlot=page.locator('.race-pylon-session + .race-pylon-flag[data-tone=vsc]');
  await vscSlot.waitFor();
  assert.deepEqual(await vscSlot.locator('.race-pylon-vsc b span').allTextContents(),['VIRTUAL','SAFETY','CAR']);
  const referenceVsc=await vscSlot.evaluate(el=>({
    color:getComputedStyle(el).backgroundColor,
    height:el.getBoundingClientRect().height/el.getBoundingClientRect().width,
    emblem:el.querySelector('.race-pylon-vsc-icon').getBoundingClientRect().width,
    gapToP1:el.parentElement.querySelector('tbody tr').getBoundingClientRect().top-el.getBoundingClientRect().bottom,
  }));
  assert(referenceVsc.emblem>=28&&referenceVsc.height>=.35&&Math.abs(referenceVsc.gapToP1)<2,JSON.stringify(referenceVsc));
  assert.equal(await page.locator('.race-tv-control').count(),0,'only a public investigation can use the top stripe');
  assert.equal(await page.locator('.race-strap[data-tone=investigation]').count(),0,'evidence stays private by default');
  await post('live-bulletin',{caseId:item.id});
  const investigation=page.locator('.race-strap[data-tone=investigation]');
  await investigation.getByText(/调查中 · VSC（全场） · AI 01 \/ AI 02/).waitFor();
  const frozenAt=now;
  const noticeTimeout=investigation.evaluate(el=>new Promise(resolve=>{
    const started=performance.now(), parent=el.parentElement;
    const complete=value=>{watcher.disconnect();clearTimeout(timeout);resolve(value);};
    const watcher=new MutationObserver(()=>{
      if(!el.isConnected||el.getAttribute('data-tone')!=='investigation')complete(performance.now()-started);
    });
    watcher.observe(parent,{childList:true,subtree:true,attributes:true,attributeFilter:['data-tone']});
    const timeout=setTimeout(()=>complete(null),6_300);
  })).catch(()=>null);
  const direction=await investigation.evaluate(el=>{
    const stage=el.closest('.broadcast-stage').getBoundingClientRect(), box=el.getBoundingClientRect();
    return {count:el.parentElement.querySelectorAll('.race-tv-control').length,
      center:(box.left+box.width/2-stage.left)/stage.width,top:(box.top-stage.top)/stage.height,
      width:box.width/stage.width,signal:el.querySelector('.race-tv-control-signal')?.textContent};
  });
  assert(direction.count===1 && Math.abs(direction.center-.5)<.038 && Math.abs(direction.top-.04)<.008 &&
    direction.width>=.37 && direction.width<=.65 && direction.signal==='!',JSON.stringify(direction));
  report.snapshots.direction=direction;
  const toggle=page.getByRole('button',{name:'显示距前车'});
  const gapRow=rows.nth(3).locator('td').nth(1);
  const toLeader=await gapRow.textContent();
  await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  assert.match(await toggle.textContent(),/距前车/);
  assert.notEqual(await gapRow.textContent(),toLeader,'gap mode uses the interval rather than leader gap');
  await toggle.press('Enter');
  assert.equal(await gapRow.textContent(),toLeader);
  report.gapModes={leader:true,interval:true,keyboard:true};
  await page.screenshot({path:path.join(output,'broadcast-pylon-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  const mobile=await page.evaluate(()=>{
    const screen=document.querySelector('.race-broadcast'),scene=document.querySelector('.broadcast-stage').getBoundingClientRect(),
      timing=document.querySelector('.broadcast-stage-pylon').getBoundingClientRect();
    return {hasHorizontalOverflow:screen.scrollWidth>screen.clientWidth+1,sceneW:scene.width,
      pylonBelow:timing.top>=scene.bottom,pylonH:timing.height};
  });
  assert(!mobile.hasHorizontalOverflow && mobile.pylonBelow && mobile.sceneW>=345,JSON.stringify(mobile));
  await page.screenshot({path:path.join(output,'broadcast-pylon-390.png')});
  await page.locator('.broadcast-stage-pylon').evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest'}));
  await tower.focus();
  await tower.press('End');
  await until(()=>tower.evaluate(el=>el.scrollTop+el.clientHeight>=el.scrollHeight-1),'keyboard reaches the end of timing rows');
  const nested=await tower.evaluate(el=>{
    const r=el.getBoundingClientRect(), h=el.querySelector('thead').getBoundingClientRect(),
      d=el.querySelector('tbody tr:last-child').getBoundingClientRect();
    return {scrollTop:el.scrollTop,top:r.top,bottom:r.bottom,headerTop:h.top,headerBottom:h.bottom,lastTop:d.top,lastBottom:d.bottom};
  });
  report.snapshots.mobile={...mobile,nested};
  assert(Math.abs(nested.headerTop-nested.top)<2 && nested.headerBottom<nested.lastTop &&
    nested.lastBottom<=Math.min(nested.bottom+1,845),JSON.stringify(nested));
  report.snapshots.mobile.lastRowReachable=true;
  report.snapshots.mobile.stickyHeader=true;
  await page.screenshot({path:path.join(output,'broadcast-pylon-390-last-row.png')});
  const displayTime=await noticeTimeout;
  assert.equal(now,frozenAt,'the browser HUD must retire the ticker independently of new authority time');
  assert(displayTime>=4_350 && displayTime<=5_500,`expected about five seconds of public display, observed ${displayTime}`);
  assert.equal(await investigation.count(),0);
  await frame(started.raceId,d,12_100,grid=>positioning(grid,35));
  await investigation.waitFor({state:'detached'});
  await post('live-flag',{flag:'green'});
  const ending=vscSlot.and(page.locator('[data-vsc-ending=true]'));
  await ending.waitFor();
  assert.deepEqual(await ending.locator('.race-pylon-vsc b span').allTextContents(),['VSC','ENDING']);
  assert(await ending.locator('.race-pylon-vsc-icon').isVisible());
  await tower.evaluate(el=>{el.scrollTop=0;el.blur();});
  await page.screenshot({path:path.join(output,'broadcast-vsc-ending-390.png')});
  report.snapshots.vscEnding={emblem:true,lines:['VSC','ENDING']};
  await frame(started.raceId,d,Math.ceil(wire.VSC_ENDING_MAX_S*1000)+500,grid=>positioning(grid,36));
  await until(()=>relay.inspect()?.flag==='green','VSC ends before the fixture pit visit');

  const pitCard=page.locator('.race-pit-card');
  assert.equal(await pitCard.count(),0,'no card before an observed limiter entry');
  await page.getByRole('button',{name:'车载',exact:true}).click();
  const bay=track.serviceBoxes[1], boxPos=[bay.x,bay.y,bay.z], center=pit(bay.m,19);
  const interpolate=(a,b,f)=>a.map((x,i)=>x+(b[i]-x)*f);
  let otherTravel=40;
  async function pitFrame(pose,ms=200){
    otherTravel+=ms*.012;
    await frame(started.raceId,d,ms,grid=>grid===2?pose:positioning(grid,otherTravel));
  }
  async function pitRoute(from,to){
    for(let m=from;m<to;m+=8)await pitFrame(pit(m),380);
    await pitFrame(pit(to),380);
  }
  await pitRoute(track.start-17,bay.m);
  for(let i=1;i<=5;i++)await pitFrame({...center,pos:interpolate(center.pos,boxPos,i/5)});
  const stopped={...center,pos:boxPos,speed:0,pitWork:true};
  for(let i=0;i<10;i++)await pitFrame(stopped);
  const service=pitCard.locator('[data-pit-service]'), lane=pitCard.locator('[data-pit-lane]');
  await lane.waitFor({timeout:10_000});
  await until(async()=>await service.textContent()==='1.8 s','observed stationary service duration');
  assert.equal(await pitCard.getAttribute('data-pit-driver'),'ai_2');
  assert.equal(await pitCard.getAttribute('data-pit-phase'),'service');
  const serviceLane=Number.parseFloat(await lane.textContent());
  assert(serviceLane>1.8,'the whole observed lane visit exceeds stationary work');
  const cockpit=page.getByRole('region',{name:'车载仪表'});
  await page.locator('.race-broadcast').evaluate(el=>{el.scrollTop=0;});
  const combined={};
  let captureFailure, captured=false;
  const capture= (async()=>{
    for(const [size,width,height] of [['390',390,844],['844',844,390],['desktop',1440,900]]){
      await page.setViewportSize({width,height});
      await page.locator('.race-broadcast').evaluate(el=>{el.scrollTop=0;});
      await tower.evaluate(el=>{el.scrollTop=0;});
      await until(async()=>/90%/.test(await cockpit.locator('.broadcast-halo-a11y').textContent()),'90 percent braking is current',6_000);
      await page.locator('.race-pylon-session + .race-pylon-flag:is([data-tone=yellow],[data-tone=double-yellow])').waitFor({timeout:6_000});
      assert.equal(await page.locator('.race-tv-control').count(),0,'local yellows belong entirely in the pylon');
      const layout=await page.evaluate(()=>{
        const stage=document.querySelector('.broadcast-stage').getBoundingClientRect(),
          panel=document.querySelector('.race-pit-card').getBoundingClientRect(),
          instrument=document.querySelector('.broadcast-cockpit').getBoundingClientRect(),
          pylon=document.querySelector('.broadcast-stage-pylon').getBoundingClientRect(),
          pylonSession=document.querySelector('.race-pylon-session').getBoundingClientRect(),
          alert=document.querySelector('.race-pylon-flag').getBoundingClientRect(),
          table=document.querySelector('.race-pylon-scroll').getBoundingClientRect(),
          root=document.querySelector('.race-broadcast');
        const inside=(r)=>r.left>=stage.left&&r.right<=stage.right+1&&r.top>=stage.top&&r.bottom<=stage.bottom+1;
        const disjoint=(a,b)=>a.right<=b.left+1||a.left>=b.right-1||a.bottom<=b.top+1||a.top>=b.bottom-1;
        return {stageWidth:stage.width,pitWidth:panel.width,cockpitWidth:instrument.width,pitInside:inside(panel),
          cockpitInside:inside(instrument),separated:disjoint(panel,instrument),pylonClear:disjoint(pylon,instrument),
          alertInPylon:alert.left>=pylon.left&&alert.right<=pylon.right+1&&alert.top>=pylonSession.bottom-1&&alert.bottom<=table.top+1,
          alertMatchesSession:Math.abs(alert.width-pylonSession.width)<1,
          overflow:root.scrollWidth>root.clientWidth+1,
          pitAtRight:(stage.right-panel.right)/stage.width<.07,pitAtBottom:(stage.bottom-panel.bottom)/stage.height<.07};
      });
      assert(layout.pitInside && layout.cockpitInside && layout.separated && layout.pylonClear && !layout.overflow &&
        layout.pitAtRight && layout.pitAtBottom && layout.alertInPylon && layout.alertMatchesSession,JSON.stringify({size,...layout}));
      combined[size]=layout;
      await page.screenshot({path:path.join(output,`broadcast-pit-cockpit-${size}.png`)});
    }
    await page.setViewportSize({width:390,height:844});
  })().catch(error=>{captureFailure=error;}).finally(()=>{captured=true;});
  while(!captured){
    // Refresh the spectator's pose packets during the capture without adding
    // extra authoritative service samples to the pinned 1.8 s measurement.
    await frame(started.raceId,d,4,grid=>grid===2?stopped:positioning(grid,otherTravel),{posesOnly:true});
    await delay(90);
  }
  await capture;
  if(captureFailure)throw captureFailure;

  for(let i=1;i<=5;i++)await pitFrame({...center,pos:interpolate(boxPos,center.pos,i/5)});
  await pitRoute(bay.m+8,track.end+4);
  const exited=page.locator('.race-pit-card[data-pit-driver=ai_2][data-pit-phase=exited]');
  await exited.waitFor();
  const total=Number.parseFloat(await lane.textContent());
  assert(total>serviceLane&&await service.textContent()==='1.8 s');
  await page.screenshot({path:path.join(output,'broadcast-pit-exit-390.png')});
  await pitFrame(pit(track.end+10),8100);
  await pitCard.waitFor({state:'detached'});
  report.pitClock={entryGate:true,serviceS:1.8,exitedLaneS:total,expires:true,mobileCombined:combined['390'],combined};
  assert.deepEqual(report.errors,[]);
  report.ok=true;
  report.publicBulletin={genuine:true,privateUntilPublished:true,expired:true,displayTime};
} catch(error) {
  report.failure=String(error.stack??error);
  throw error;
} finally {
  await writeFile(path.join(output,'broadcast-composition-result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
  await browser?.close();
  runner?.terminate();relay.close();game.closeAllConnections();control.closeAllConnections();
  await Promise.all([close(game),close(control)]);
  await rm(tmp,{recursive:true});
}
