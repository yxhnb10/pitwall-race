import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { preferLandscape } from './mobile-landscape';

const el = (id:string) => document.getElementById(id)!;
const clamp = T.MathUtils.clamp, mix = T.MathUtils.lerp;
const clock = (ms:number) => ms ? Math.floor(ms/60000)+':'+(ms/1000%60).toFixed(3).padStart(6,'0') : '–:––.–––';
const spa = new URLSearchParams(location.search).get('track') === 'spa_francorchamps_practice';
const circuit = spa ? 'spa_francorchamps_practice' : 'sepang_practice';
const base = '../tracks/'+circuit+'/';
const bestKey = 'pitwall.dre26.v1.'+circuit;
el('track').textContent = spa ? '斯帕 · 计时' : '雪邦 · 计时';
el('change').textContent = spa ? '雪邦' : '斯帕';
(el('change') as HTMLAnchorElement).href = spa ? './' : '?track=spa_francorchamps_practice';
type Station = {s:number,p:number[],t:number[],w:number,yProf?:number[]};
function ground(a:Station,d:number) {
  const ys=a.yProf, xs=[-12,-8,-5,-2.5,0,2.5,5,8,12];
  if (ys?.length!==9) return a.p[1];
  let i=0;
  while(i<7 && d>xs[i+1]) i++;
  return mix(ys[i],ys[i+1],(d-xs[i])/(xs[i+1]-xs[i]));
}
async function start() {
  preferLandscape();
  const renderer = new T.WebGLRenderer({canvas:el('road'),antialias:true,powerPreference:'high-performance'});
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(62,1,.032,1600);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const [info,venue,model]=await Promise.all([
    fetch(base+'track_data.json').then(r=>r.json()),
    loader.loadAsync(base+circuit+'.glb'),loader.loadAsync('./exterior.glb')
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
  const map=(el('map') as HTMLCanvasElement).getContext('2d')!;
  const min=(k:number)=>Math.min(...raw.map(a=>a.p[k]));
  const span=(k:number)=>Math.max(...raw.map(a=>a.p[k]))-min(k);
  const x0=min(0),z0=min(2),scale=Math.min(420/span(0),270/span(2));
  const mx=(x:number)=>20+(x-x0)*scale,mz=(z:number)=>20+(z-z0)*scale;
  const path=new Path2D();raw.forEach(a=>path.lineTo(mx(a.p[0]),mz(a.p[2])));path.closePath();
  let s=-12,offset=0,v=0,yaw=sample(s,0).yaw,steer=0,watts=0,valid=true,lap=0,best=0,paused=false,cam=0;
  let notice=0;
  const keys=new Set<string>();
  try {best=Number(localStorage.getItem(bestKey))||0} catch {}
  function reset() {
    keys.clear();s=-12;offset=v=watts=lap=steer=0;yaw=sample(s,0).yaw;valid=true;notice=0;
    paused=false;el('pause').textContent='暂停';
    el('message').innerHTML='踩下油门，过线开始计时<small id="help">W / S 加速与刹车　 A / D 转向　 C 切换视角　 Esc 暂停</small>';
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
    paused=!paused;if(synth&&paused)level.gain.value=0;keys.clear();el('pause').textContent=paused?'继续':'暂停';
    el('message').textContent=paused?'计时暂停 · 点击继续':'';
  }
  el('pause').onclick=pause;el('cam').onclick=()=>{cam=(cam+1)%3;document.querySelector('footer')!.hidden=cam===1};el('reset').onclick=reset;
  window.addEventListener('keydown',e=>{
    if(e.repeat)return;
    if(e.code==='KeyR') reset();
    else if(e.code==='KeyC') el('cam').click();
    else if(e.code==='Escape') pause();
    else if(!paused){if(e.code==='Space')e.preventDefault();keys.add(e.code)}
  });
  window.addEventListener('keyup',e=>keys.delete(e.code));
  document.querySelectorAll<HTMLButtonElement>('[data-key]').forEach(b=>{
    b.onpointerdown=e=>{if(!paused){b.setPointerCapture(e.pointerId);keys.add(b.dataset.key!);b.classList.add('held')}};
    b.onlostpointercapture=()=>{keys.delete(b.dataset.key!);b.classList.remove('held')};
  });
  window.addEventListener('blur',()=>{keys.clear();if(v>0&&!paused)pause()});
  const pressed=(a:string,b:string)=>Number(keys.has(a)||keys.has(b));
  // Dry R20 baseline. Mu, mass with driver, torque, load sensitivity and aero are estimates.
  const mass=207+68, radius=.202, motorLimits=[20000,20000,20000,20000];
  function step(dt:number) {
    const road=sample(s,offset);
    const brake=pressed('KeyS','ArrowDown')||Number(keys.has('Space'));
    const gas=brake?0:pressed('KeyW','ArrowUp');
    const input=pressed('KeyD','ArrowRight')-pressed('KeyA','ArrowLeft');
    const verge=Math.abs(offset)-road.half;
    const load=mass*9.81+1.6*v*v;
    const grip=(verge>.4?.55:1.45)*load*Math.pow(mass*9.81/load,.08);
    const lock=Math.min(.43,Math.atan(1.53*grip/(mass*Math.max(v*v,1)))*1.08);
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
    if(verge>.7 || ds<-.001) valid=false;
    if(v>.1 && s<0 && el('message').textContent) el('message').textContent='';
    if(s>=0)lap+=dt*1000;
    const before=s;s=Math.max(-12,s+ds);
    if(before<0&&s>=0) lap=dt*1000*s/ds;
    if(s>=length){
      s-=length;
      const extra=dt*1000*s/ds,finished=lap-extra;
      if(valid&&(!best||finished<best)){
        best=finished;try{localStorage.setItem(bestKey,String(best))}catch{}
      }
      el('message').textContent=valid?'上一圈　'+clock(finished):'上一圈无效';
      notice=4;lap=extra;valid=true;
    }
    if(notice>0&&(notice-=dt)<=0)el('message').textContent='';
    for(const wheel of wheels)wheel.rim.rotation.x-=v*dt/radius;
  }
  let ratio=Math.min(devicePixelRatio,1.4);
  function size(){
    renderer.setPixelRatio(ratio);renderer.setSize(innerWidth,innerHeight,false);
    camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();
  }
  window.onresize=size;size();
  function instruments(r:ReturnType<typeof sample>) {
    if(synth){
      tone.frequency.setTargetAtTime(64+v*12,synth.currentTime,.04);
      level.gain.setTargetAtTime(paused?0:Math.min(1,v/5)*(.012+.035*watts/80000),synth.currentTime,.03);
    }
    const speed=Math.round(v*3.6),kw=Math.round(watts/1000);
    el('speed').textContent=String(speed);el('kw').textContent=String(kw);
    (el('power') as HTMLMeterElement).value=kw;
    el('label').textContent=valid?'当前圈':'本圈无效';
    el('label').style.color=valid?'':'#ff596d';
    el('lap').textContent=clock(lap);el('best').textContent=clock(best);
    const ctx=dash.ctx;
    ctx.fillStyle='#07121d';ctx.fillRect(0,0,512,196);
    ctx.fillStyle='#36f1bd';ctx.font='bold 28px Arial';ctx.fillText('DRe26',22,39);
    ctx.fillText(kw+' kW',375,39);ctx.fillRect(22,54,468*kw/80,7);
    ctx.fillStyle='#fff';ctx.font='bold 95px Arial';ctx.fillText(String(speed),156,158);
    ctx.font='bold 26px Arial';ctx.fillText('KM/H',345,155);ctx.fillText('R20',22,155);dash.map.needsUpdate=true;
    map.clearRect(0,0,460,310);map.lineJoin='round';
    map.strokeStyle='#121826';map.lineWidth=14;map.stroke(path);
    map.strokeStyle='#fafafa';map.lineWidth=6;map.stroke(path);
    map.fillStyle='#ff2c43';map.beginPath();map.arc(mx(r.x),mz(r.z),11,0,Math.PI*2);map.fill();map.stroke();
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
    if(t>=hud){instruments(r);hud=t+42}
    renderer.render(scene,camera);requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
start().catch(error=>{console.error(error);el('message').textContent='加载失败，请刷新重试或返回车库'});

