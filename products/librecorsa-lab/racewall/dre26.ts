import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { touchInput, resetTouchInput } from '@/lib/input/touch-input';
import { buildHudMap } from '@/components/hud/styles/hud-style-parts';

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
    return {yaw,x:mix(a.p[0],b.p[0],q)+d*Math.cos(yaw),z:mix(a.p[2],b.p[2],q)-d*Math.sin(yaw),
      y:height(d),half:mix(a.w,b.w,q)/2,roll:Math.atan((height(d+.6)-height(d-.6))/1.2),
      pitch:Math.asin(clamp(mix(a.t[1],b.t[1],q),-1,1))};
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
  const grid=isPark?-1:-12;
  let s=grid,offset=0,v=0,yaw=sample(s,0).yaw,steer=0,watts=0,valid=true,lap=0,best=0,paused=false,cam=0;
  const cycle=()=>{cam=(cam+1)%3};
  let notice=0;
  const keys=new Set<string>();
  try {best=Number(localStorage.getItem(bestKey))||0} catch {}
  function reset() {
    keys.clear();s=grid;offset=v=watts=lap=steer=0;yaw=sample(s,0).yaw;valid=true;notice=0;
    resetTouchInput();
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
    if(e.code==='KeyR') reset();
    else if(e.code==='KeyC') cycle();
    else {if(e.code==='Space')e.preventDefault();keys.add(e.code)}
  });
  window.addEventListener('keyup',e=>keys.delete(e.code));
  window.addEventListener('blur',()=>{keys.clear();if(v>0&&!paused)pause()});
  const pressed=(a:string,b:string)=>Number(keys.has(a)||keys.has(b));
  // Dry R20 baseline. Mu, mass with driver, torque, load sensitivity and aero are estimates.
  const mass=207+68, radius=.202, motorLimits=[20000,20000,20000,20000];
  function step(dt:number) {
    const road=sample(s,offset);
    brake=pressed('KeyS','ArrowDown')||Number(keys.has('Space')||touchInput.brakeBtn)||touchInput.brake;
    gas=brake?0:pressed('KeyW','ArrowUp')||Number(touchInput.throttleBtn)||touchInput.throttle;
    input=pressed('KeyD','ArrowRight')-pressed('KeyA','ArrowLeft')||
      Number(touchInput.steerRight)-Number(touchInput.steerLeft)||touchInput.steer;
    const verge=Math.abs(offset)-road.half;
    const load=mass*9.81+1.6*v*v;
    const grip=(verge>.4?.55:1.45)*load*Math.pow(mass*9.81/load,.08);
    const lock=Math.min(isPark?.52:.43,Math.atan(1.53*grip/(mass*Math.max(v*v,1)))*1.08);
    steer=mix(steer,input*lock,1-Math.exp(-dt*10));
    const lateral=clamp(v*v*Math.tan(steer)*mass/1.53,-grip,grip);
    const traction=Math.sqrt(Math.max(0,grip*grip-lateral*lateral));
    const demand=motorLimits.reduce((sum,p)=>sum+Math.min(880,p/Math.max(v,.1)),0);
    const force=Math.min(traction,demand*gas);
    watts=Math.min(80000,force*v);
    const resistance=42+.86*v*v+mass*9.81*Math.sin(road.pitch)+(verge>.4?650:0);
    // Hold at rest until the driver applies power, including downhill grids.
    v=!gas && (v===0 || (brake && v<.08)) ? 0 : clamp(v+(force-traction*brake-resistance)*dt/mass,0,45);
    yaw-=lateral*dt/(mass*Math.max(.1,v));
    const angle=T.MathUtils.euclideanModulo(yaw-road.yaw+Math.PI,2*Math.PI)-Math.PI;
    const ds=v*dt*Math.cos(angle);
    offset-=v*dt*Math.sin(angle);
    const edge=road.half+1.5;
    if(Math.abs(offset)>edge){
      offset=Math.sign(offset)*edge;v*=.5;yaw=road.yaw;
    }
    if(verge>(park?0:.7) || ds<-.001) valid=false;
    if(park && valid){
      for(const cone of park.cones){
        const delta=Math.abs(s-cone.s);
        if(Math.min(delta,length-delta)<1.28 && Math.abs(offset-cone.d)<.86){
          valid=false;message='碰桩 · 本圈无效';notice=2;break;
        }
      }
    }
    if(s>=0)lap+=dt*1000;
    const before=s;s=Math.max(grid,s+ds);
    if(before<0&&s>=0) lap=dt*1000*s/ds;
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
    update({map,paused,reset,pause,cycle,circuit,message,valid,t:{
      dre26:true, speedKmh:speed,mgukPowerKw:kw,gear:1,rpm:v/radius*30/Math.PI,
      f12026:{hasErs:false,hasDrs:false},overtakingRules:'none',
      throttle:gas,brake,steering:steer,steerInput:input,steerLockDeg:128,
      trackProgress:T.MathUtils.euclideanModulo(s,length)/length,trackDistanceM:s,
      currentLapTimeMs:lap,lapCount:completed+1,lap:completed+1,lapNumber:completed+1,
      bestLapTimeMs:best||null,lastLapTimeMs:previous,lastLapValid:previousValid,
      currentSector:splits.length+1,sectorTimesMs:[splits[0]??0,splits[1]??0,0],
      bestSectorTimesMs:[0,1,2].map(i=>bestSplits[i]??null),peers:[],
    }});
    const ctx=dash.ctx;
    ctx.fillStyle='#07121d';ctx.fillRect(0,0,512,196);
    ctx.fillStyle='#36f1bd';ctx.font='bold 28px Arial';ctx.fillText('DRe26',22,39);
    ctx.fillText(kw+' kW',375,39);ctx.fillRect(22,54,468*kw/80,7);
    ctx.fillStyle='#fff';ctx.font='bold 95px Arial';ctx.fillText(String(speed),156,158);
    ctx.font='bold 26px Arial';ctx.fillText('KM/H',345,155);ctx.fillText('R20',22,155);dash.map.needsUpdate=true;
  }
  let last=performance.now(),hud=0,average=16,frames=0;
  const eye=new T.Vector3();
  function frame(t:number) {
    const elapsed=Math.max(0,t-last);last=t;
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
    car.position.set(r.x,r.y+.003,r.z);car.rotation.set(r.pitch,yaw,r.roll,'YXZ');
    wheels[0].hub.rotation.y=wheels[1].hub.rotation.y=-steer;yoke.rotation.z=-steer*4.3;
    camera.position.copy(car.localToWorld(cam===0?eye.set(0,1.56,4.45):cam===1?eye.set(0,.87,.146):eye.set(0,1.27,.42)));
    camera.rotation.set(r.pitch-(cam===0?.177:cam===1?.253:.25),yaw,r.roll*.75,'YXZ');
    if(t>=hud){instruments();hud=t+42}
    renderer.render(scene,camera);requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
