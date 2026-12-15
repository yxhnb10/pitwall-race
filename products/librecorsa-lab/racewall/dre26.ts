import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { touchInput, resetTouchInput } from '@/lib/input/touch-input';
import { buildHudMap } from '@/components/hud/styles/hud-style-parts';

import { connectedPads, DeviceInputReader } from '@/lib/input/device-input';
import { shapeStick } from '@/lib/input/stick-shape';
import { loadPlayerSettings } from '@/lib/settings/player-settings';

const clamp = T.MathUtils.clamp, mix = T.MathUtils.lerp;
const clock = (ms:number) => ms ? Math.floor(ms/60000)+':'+(ms/1000%60).toFixed(3).padStart(6,'0') : '–:––.–––';
const requested = new URLSearchParams(location.search).get('track');
const spa = requested === 'spa_francorchamps_practice';
const isPark = requested === 'luogang';
const circuit = isPark ? 'luogang' : spa ? 'spa_francorchamps_practice' : 'sepang_practice';
const base = '/drive/tracks/'+circuit+'/';
const bestKey = 'pitwall.dre26.v1.'+circuit;
type Station = {s:number,p:number[],t:number[],w:number,sec?:number,yProf?:number[]};
function ground(a:Station,d:number) {
  const ys=a.yProf, xs=[-12,-8,-5,-2.5,0,2.5,5,8,12];
  if (ys?.length!==9) return a.p[1];
  d=clamp(d,xs[0],xs[xs.length-1]);
  let i=0;
  while(i<7 && d>xs[i+1]) i++;
  return mix(ys[i],ys[i+1],(d-xs[i])/(xs[i+1]-xs[i]));
}
export async function start(canvas:HTMLCanvasElement, update:(snapshot:any)=>void) {
  const renderer = new T.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance'});
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(62,1,.032,1600);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const park = isPark ? (await import('./luogang')).makePark() : null;
  const [info,venue,model]=await Promise.all([
    park ? park.info : fetch(base+'track_data.json').then(r=>r.json()),
    park ? park : loader.loadAsync(base+circuit+'.glb'),loader.loadAsync('/drive/dre26/exterior.glb')
  ]);
  const raw:Station[]=info.samples, length:number=info.metadata.lengthMeters;
  const N=raw.length;
  const stations=[...raw,{...raw[0],s:length}];
  function sample(pos:number,d:number){
    const s=T.MathUtils.euclideanModulo(pos,length);
    let i=Math.min(N-1,Math.floor(s*N/length));
    while(i>0 && stations[i].s>s) i--;
    while(i<N-1 && stations[i+1].s<=s) i++;
    const a=stations[i],b=stations[i+1],q=(s-a.s)/(b.s-a.s);
    const yaw=Math.atan2(-mix(a.t[0],b.t[0],q),-mix(a.t[2],b.t[2],q));
    const height=(off:number)=>mix(ground(a,off),ground(b,off),q);
    return {yaw,index:i,x:mix(a.p[0],b.p[0],q)+d*Math.cos(yaw),z:mix(a.p[2],b.p[2],q)-d*Math.sin(yaw),
      y:height(d),half:mix(a.w,b.w,q)/2,roll:Math.atan((height(d+.6)-height(d-.6))/1.2),
      pitch:Math.asin(clamp(mix(a.t[1],b.t[1],q),-1,1))};
  }
  // Project the car onto the course for timing only. A change of the nearest
  // segment (including the far side of a hairpin) must never move the car.
  function locate(x:number,z:number,near:number,reacquire:boolean){
    let best=Infinity,progress=0,side=1;
    function test(i:number){
      const a=stations[i],b=stations[i+1];
      const dx=b.p[0]-a.p[0],dz=b.p[2]-a.p[2],rx=x-a.p[0],rz=z-a.p[2];
      const q=clamp((rx*dx+rz*dz)/Math.max(1e-8,dx*dx+dz*dz),0,1);
      const d2=(rx-q*dx)**2+(rz-q*dz)**2;
      if(d2>=best)return;
      best=d2;progress=mix(a.s,b.s,q);
      side=dx*rz-dz*rx<0?-1:1;
    }
    for(let j=-5;j<=5;j++)test((near+j+N)%N);
    if(reacquire)for(let i=0;i<N;i++)test(i);
    return {s:progress,offset:side*Math.sqrt(best)};
  }
  const car=model.scene;
  venue.scene.traverse(o=>{if(/Superseded|Collider|Collision/i.test(o.name))o.visible=false});
  car.traverse(o=>{if(o instanceof T.Mesh)o.geometry.computeVertexNormals()});
  car.traverse(o=>{
    if(o instanceof T.Mesh && o.material.map) o.material.map.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
  });
  const wheels=['FL','FR','RL','RR'].map(k=>({hub:car.getObjectByName(k)!,rim:car.getObjectByName(k+'Spin')!}));
  const yoke=car.getObjectByName('Yoke')!;
  const sun=new T.DirectionalLight(0xfff0da,2.1);
  sun.position.set(-60,80,40);
  scene.add(venue.scene,car,new T.HemisphereLight(0xe0edff,0xb6abb0,1.95),sun);
  scene.background=new T.Color(0xb9d6ef);
  scene.fog=new T.FogExp2(0xc6dcf0,.00165);
  function panel(w:number,h:number,sx:number,sy:number,x:number,y:number,z:number) {
    const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
    const map=new T.CanvasTexture(canvas);map.colorSpace=T.SRGBColorSpace;
    const obj=new T.Mesh(new T.PlaneGeometry(sx,sy),new T.MeshBasicMaterial({map,transparent:true,depthWrite:false}));
    obj.position.set(x,y,z);car.add(obj);
    return {ctx:canvas.getContext('2d')!,map,obj};
  }
  const dash=panel(512,196,.19,.074,0,.623,-.536);
  const shade=panel(128,128,2.3,4.3,0,.012,-.2);shade.obj.rotation.x=-Math.PI/2;
  const gradient=shade.ctx.createRadialGradient(64,64,18,64,64,64);
  gradient.addColorStop(0,'#000b');gradient.addColorStop(1,'#0000');shade.ctx.fillStyle=gradient;shade.ctx.fillRect(0,0,128,128);
  const sector=(a:Station)=> a.sec || Math.min(3,1+Math.floor(a.s*3/length));
  const map=buildHudMap({totalLengthM:length,samples:raw.map(a=>({
    position:{x:a.p[0],z:a.p[2]},sector:sector(a)
  }))});
  const ends=[2,3].map(i=>raw.find(a=>sector(a)===i)?.s || length*(i-1)/3);
  let completed=0,previous:number|null=null,previousValid=true;
  let splits:number[]=[],bestSplits:number[]=[],message='',gas=0,brake=0,input=0;
  const powerKey='pitwall.dre26.limitKw';
  let limitKw=80;
  function setLimit(value:number){
    if(![60,70,80].includes(value))return;
    limitKw=value;
    watts=Math.min(watts,value*1000);
    try{localStorage.setItem(powerKey,String(value))}catch{}
  }
  try{setLimit(Number(localStorage.getItem(powerKey)))}catch{}
  const grid=isPark?-1:-12;
  let s=grid,offset=0,v=0,yaw=sample(s,0).yaw,steer=0,watts=0,valid=true,lap=0,best=0,paused=false,cam=0;
  const origin=sample(grid,0);
  let worldX=origin.x,worldZ=origin.z,reacquireIn=0;
  const cycle=()=>{cam=(cam+1)%3};
  let notice=0;
  const keys=new Set<string>();
  const settings=loadPlayerSettings(), devices=new DeviceInputReader();
  let padGas=0,padBrake=0,padSteer=0,hasPad=false;
  let pedal=0,downforce=0;
  let lateralSpeed=0,yawRate=0,acceleration=0,steerCommand=0;
  function pollDevices(dt:number){
    const dev=devices.read(document.hasFocus()?connectedPads():[],settings,dt);
    const tune=settings.padTuning;
    padSteer=dev.analogSteer??shapeStick(dev.padSteer??0,tune.deadzone,tune.outerDeadzone,tune.linearity);
    padGas=dev.throttle;padBrake=dev.brake;
    const disconnected=hasPad&&!dev.source;
    hasPad=!!dev.source;
    if(paused)return; // The native pause menu handles Menu/Start and focus navigation.
    if(dev.pressed.has('pause')||dev.wheelLost||(disconnected&&v>0)){pause();return}
    if(dev.pressed.has('restart'))reset();
    if(dev.pressed.has('camera'))cycle();
  }
  try {best=Number(localStorage.getItem(bestKey))||0} catch {}
  function reset() {
    keys.clear();s=grid;offset=v=watts=lap=steer=0;yaw=sample(s,0).yaw;valid=true;notice=0;
    resetTouchInput();
    worldX=origin.x;worldZ=origin.z;reacquireIn=0;
    pedal=downforce=lateralSpeed=yawRate=acceleration=steerCommand=0;
    completed=gas=brake=input=0;previous=null;splits=[];message='';
  }
  reset();
  let synth: AudioContext | undefined, tone: OscillatorNode, level: GainNode;
  function enableAudio(){
    if(synth || !window.AudioContext)return;
    synth=new AudioContext();tone=synth.createOscillator();level=synth.createGain();
    level.gain.value=0;tone.connect(level).connect(synth.destination);tone.start();
  }
  window.addEventListener('keydown',enableAudio,{once:true});
  window.addEventListener('pointerdown',enableAudio,{once:true});
  function pause(){
    paused=!paused;if(synth&&paused)level.gain.value=0;keys.clear();resetTouchInput();
  }
  window.addEventListener('keydown',e=>{
    if(e.repeat)return;
    if(e.code==='Escape'){e.preventDefault();pause();return}
    if(paused)return;
    if(e.code==='BracketLeft'||e.code==='BracketRight'){
      setLimit(limitKw+(e.code==='BracketRight'?10:-10));
      return;
    }
    if(e.code==='KeyR'||settings.keys.restart.includes(e.code)) reset();
    else if(settings.keys.camera.includes(e.code)) cycle();
    else {if(e.code==='Space')e.preventDefault();keys.add(e.code)}
  });
  window.addEventListener('keyup',e=>keys.delete(e.code));
  window.addEventListener('blur',()=>{keys.clear();if(v>0&&!paused)pause()});
  const down=(binding:string[])=>Number(binding.some(code=>keys.has(code)));
  // Dry Hoosier R20 starting calibration. Grip, CG, tyre stiffness, inertia and aero are estimates.
  const mass=207+68, radius=.202;
  const wheelbase=1.53,frontArm=.81,rearArm=wheelbase-frontArm,inertia=116;
  function step(dt:number) {
    const road=sample(s,offset);
    const digital=down(settings.keys.steerRight)-down(settings.keys.steerLeft)||
      Number(touchInput.steerRight)-Number(touchInput.steerLeft);
    input=digital||touchInput.steer||padSteer;
    brake=Math.max(padBrake,down(settings.keys.brake),Number(keys.has('Space')||touchInput.brakeBtn),touchInput.brake);
    gas=brake>.01?0:Math.max(padGas,down(settings.keys.throttle),Number(touchInput.throttleBtn),touchInput.throttle);
    const verge=Math.abs(offset)-road.half;
    // Approximate dry-car force areas, m². Pitch transfer comes from the tyre
    // contact forces. Drag at CG height does not pitch the car into the ground.
    const pressure=.5*1.225*v*v;
    downforce=pressure*1.8;
    const drag=pressure*1.30,weight=mass*9.81,load=weight+downforce;
    const frontLoad=clamp(weight*rearArm/wheelbase+.47*downforce-mass*.218*acceleration/wheelbase,.28*load,.74*load);
    const frontShare=frontLoad/load;
    // The cones at Luogang divide a continuous paved apron.
    const loose=park?T.MathUtils.smoothstep(Math.max(Math.abs(worldZ)-44,Math.abs(worldX-200)-230),0,2)
      :clamp((verge+.15)/1.25,0,1);
    const mu=mix(1.45,.65,loose)*Math.pow(weight/load,.08);

    // Slow slalom: small corrections around neutral, with full travel for a hairpin.
    // At speed keep enough rack angle for tyre slip in addition to geometric lock.
    const fast=T.MathUtils.smoothstep(v,9,19);
    const progressive=input*mix(.43+.57*input*input,.925+.075*input*input,fast);
    const rate=digital?mix(6.4,15,fast):!input?25:padSteer?clamp((38+12*fast)*settings.padTuning.steeringRate,10,44):19;
    steerCommand=mix(steerCommand,progressive,1-Math.exp(-dt*rate));
    const lock=Math.min(.365,Math.atan(wheelbase*mu*load/(mass*Math.max(v*v,1)))+mix(.006,.081,fast)-.015*T.MathUtils.smoothstep(v,23,36));
    steer=steerCommand*lock;

    // Ramp pressure on application, release promptly for trail braking. Reduce
    // front demand as lock builds and apportion brake torque by dynamic load.
    pedal=mix(pedal,brake,1-Math.exp(-dt*(brake>pedal?26:52)));
    const brakeDemand=pedal*(.82+.18*pedal);
    const turn=Math.min(1,Math.abs(steerCommand)*1.65);
    const frontUsage=brakeDemand*(.976-.21*turn);
    const rearUsage=brakeDemand*(.925-.135*turn);
    const frontLimit=load*mu*frontShare,rearLimit=load*mu*(1-frontShare);
    // Reserve lateral capacity when the driver keeps the accelerator pinned in a corner.
    const driveScale=1-.52*fast*steerCommand*steerCommand;
    const perMotorW=limitKw*1000/4;
    const demand=4*Math.min(880,perMotorW/Math.max(v,.1))*gas*driveScale;
    const frontSlip=steer-Math.atan2(lateralSpeed+frontArm*yawRate,Math.max(4,v));
    const rearSlip=Math.atan2(rearArm*yawRate-lateralSpeed,Math.max(4,v));
    const axle=(limit:number,slip:number,stiffness:number,bias:number)=>{
      const usage=Math.tanh(stiffness*slip);
      const drive=Math.min(demand*.5,limit*Math.sqrt(1-.94*usage*usage));
      const longitudinal=drive-limit*bias;
      return {drive,longitudinal,side:usage*Math.sqrt(Math.max(0,limit*limit-longitudinal*longitudinal))};
    };
    const f=axle(frontLimit,frontSlip,15.6,frontUsage),r=axle(rearLimit,rearSlip,19.2,rearUsage);
    const fy=f.side*Math.cos(steer)+f.longitudinal*Math.sin(steer);
    const fx=f.longitudinal*Math.cos(steer)-f.side*Math.sin(steer)+r.longitudinal;
    const resistance=42+drag+mass*9.81*Math.sin(road.pitch)+loose*650;
    acceleration=mix(acceleration,fx/mass,1-Math.exp(-dt*23));
    const oldV=v;
    v=!gas&&(v===0||(brake&&v<.08))?0:clamp(v+((fx-resistance)/mass+lateralSpeed*yawRate)*dt,0,45);
    watts=Math.min(limitKw*1000,(f.drive+r.drive)*oldV);
    // Blend to rolling geometry near walking pace, where the slip angles are ill-conditioned.
    const dynamic=clamp((v-3)/4,0,1),rolling=v*Math.tan(steer)/wheelbase;
    lateralSpeed=mix(rolling*rearArm,lateralSpeed+((fy+r.side)/mass-oldV*yawRate)*dt,dynamic);
    yawRate=mix(rolling,yawRate+(frontArm*fy-rearArm*r.side)*dt/inertia,dynamic);
    // Stability assist. Limit yaw to the available cornering acceleration after
    // braking and drive torque, so the rear axle can still follow the front.
    const usage=clamp(Math.abs(f.longitudinal+r.longitudinal)/(load*mu),0,1);
    const yawLimit=.99*load*mu*Math.sqrt(1-usage*usage)/(mass*Math.max(v,3));
    yawRate=clamp(yawRate,-yawLimit,yawLimit);
    yaw-=yawRate*dt;
    worldX+=dt*(-v*Math.sin(yaw)+lateralSpeed*Math.cos(yaw));
    worldZ+=dt*(-v*Math.cos(yaw)-lateralSpeed*Math.sin(yaw));
    reacquireIn-=dt;
    const search=verge>0 && reacquireIn<=0;
    if(search)reacquireIn=.08;
    const at=locate(worldX,worldZ,road.index,search);
    const ds=T.MathUtils.euclideanModulo(at.s-s+length/2,length)-length/2;
    offset=at.offset;
    const outside=Math.abs(offset)>road.half+(park?0:.7);
    const jumped=Math.abs(ds)>Math.max(1,dt*v*3);
    if(outside || jumped || ds<-.001){
      if(valid){message=outside?'驶出赛道 · 本圈无效':'本圈无效';notice=2}
      valid=false;
    }
    if(park && valid){
      for(const cone of park.cones){
        const delta=Math.abs(s-cone.s);
        if(Math.min(delta,length-delta)<1.28 && Math.abs(offset-cone.d)<.86){
          valid=false;message='碰桩 · 本圈无效';notice=2;break;
        }
      }
    }
    if(s>=0)lap+=dt*1000;
    const before=s;
    s+=ds;
    if(s>=length && (jumped||outside)){
      s-=length;lap=0;splits=[];
    }
    if(before<0&&s>=0&&ds>0) lap=dt*1000*s/ds;
    if(splits.length<2 && s>=ends[splits.length] && ds>0){
      splits.push(lap-dt*1000*(s-ends[splits.length])/ds-(splits[0]||0));
    }
    if(s>=length){
      s-=length;
      const extra=dt*1000*s/ds,finished=lap-extra;
      if(valid&&(!best||finished<best)){
        best=finished;try{localStorage.setItem(bestKey,String(best))}catch{}
      }
      if(valid && splits.length===2){
        splits.push(finished-splits[0]-splits[1]);
        bestSplits=splits.map((v,i)=>Math.min(bestSplits[i]??Infinity,v));
      }
      previous=finished;previousValid=valid;completed++;splits=[];
      message=valid?'上一圈　'+clock(finished):'上一圈无效';
      notice=4;lap=extra;valid=true;
    }
    if(notice>0&&(notice-=dt)<=0)message='';
    for(const wheel of wheels)wheel.rim.rotation.x-=v*dt/radius;
  }
  let ratio=Math.min(devicePixelRatio,1.4);
  function size(){
    renderer.setPixelRatio(ratio);renderer.setSize(innerWidth,innerHeight,false);
    camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();
  }
  window.onresize=size;size();
  function instruments() {
    if(synth){
      tone.frequency.setTargetAtTime(64+v*12,synth.currentTime,.04);
      level.gain.setTargetAtTime(paused?0:Math.min(1,v/5)*(.012+.035*watts/80000),synth.currentTime,.03);
    }
    const speed=Math.round(v*3.6),kw=Math.round(watts/1000);
    update({map,setLimit,touch:settings.touch,paused,reset,pause,cycle,circuit,message,valid,t:{
      dre26:true,limitKw,downforceN:Math.round(downforce),speedKmh:speed,mgukPowerKw:kw,gear:1,rpm:v/radius*30/Math.PI,
      f12026:{hasErs:false,hasDrs:false},overtakingRules:'none',
      throttle:gas,brake,steering:steer/.365,steerInput:input,steerLockDeg:128,
      trackProgress:T.MathUtils.euclideanModulo(s,length)/length,trackDistanceM:s,
      currentLapTimeMs:lap,lapCount:completed+1,lap:completed+1,lapNumber:completed+1,
      bestLapTimeMs:best||null,lastLapTimeMs:previous,lastLapValid:previousValid,
      currentSector:splits.length+1,sectorTimesMs:[splits[0]??0,splits[1]??0,0],
      bestSectorTimesMs:[0,1,2].map(i=>bestSplits[i]??null),peers:[],
    }});
    const ctx=dash.ctx;
    ctx.fillStyle='#07121d';ctx.fillRect(0,0,512,196);
    ctx.fillStyle='#36f1bd';ctx.font='bold 28px Arial';ctx.fillText('DRe26',22,39);
    ctx.fillText(kw+' / '+limitKw+' kW',307,39);ctx.fillRect(22,54,468*kw/limitKw,7);
    ctx.fillStyle='#fff';ctx.font='bold 95px Arial';ctx.fillText(String(speed),156,158);
    ctx.font='bold 26px Arial';ctx.fillText('KM/H',345,155);ctx.fillText('R20',22,155);dash.map.needsUpdate=true;
  }
  let last=performance.now(),hud=0,average=16,frames=0;
  const eye=new T.Vector3();
  function frame(t:number) {
    const elapsed=Math.max(0,t-last);last=t;
    pollDevices(Math.min(.1,elapsed/1000));
    if(!paused){
      if(elapsed>650 && v>0)pause();
      else for(let left=elapsed/1000;left>0;left-=1/120)step(Math.min(1/120,left));
      average=.94*average+.06*elapsed;
      if(++frames%100===0){
        const next=clamp(ratio+(average>19?-.1:average<17?.05:0),.7,Math.min(devicePixelRatio,1.4));
        if(next!==ratio){ratio=next;size()}
      }
    }
    const r=sample(s,offset);
    car.position.set(worldX,r.y+.003,worldZ);car.rotation.set(r.pitch,yaw,r.roll,'YXZ');
    wheels[0].hub.rotation.y=wheels[1].hub.rotation.y=-steer;yoke.rotation.z=-steer*6.12;
    camera.position.copy(car.localToWorld(cam===0?eye.set(0,1.56,4.45):cam===1?eye.set(0,.87,.146):eye.set(0,1.27,.42)));
    // Seat movement with load. Keep the chassis and wheel contact patches on the road.
    const heave=Math.min(.022,downforce/94000);
    camera.position.y-=heave;
    camera.rotation.set(r.pitch+clamp(acceleration*.00094,-.02,.014)-(cam===0?.177:cam===1?.253:.25),yaw,r.roll*.75,'YXZ');
    if(t>=hud){instruments();hud=t+42}
    renderer.render(scene,camera);requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
