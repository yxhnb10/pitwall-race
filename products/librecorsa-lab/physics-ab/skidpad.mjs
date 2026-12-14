import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { roadFrame,toIso,toRise,add,mul,dot,unit,rotate,lerp } from './skidpad-road.mjs';

const root=resolve(import.meta.dirname,'../../..');
const commit='5ce7e30e0daac334eb72b31e3cfbd269d969558f';
const repository='https://github.com/CS-Software-LLC/skidpad.git';
const source=resolve(root,'.sites-runtime','skidpad-5ce7e30');
const sha256=b=>createHash('sha256').update(b).digest('hex');
const readJSON=f=>JSON.parse(readFileSync(f,'utf8'));
const g=9.80665;
const dt=.002;
const saveEvery=10;
const names=['road','kerb','runoff','grass','gravel','sausage','pit','other'];

function checkedSource() {
  const git=(args)=>execFileSync('git',args,{cwd:source,windowsHide:true,encoding:'utf8',timeout:20000});
  if(!existsSync(source)) {
    execFileSync('git',['clone','--no-checkout','--filter=blob:none',repository,source],{windowsHide:true,timeout:120000});
    git(['checkout','--detach',commit]);
  }
  if(git(['rev-parse','HEAD']).trim()!==commit || git(['status','--porcelain','--untracked-files=no']).trim()) {
    throw new Error('Skidpad checkout changed. The benchmark requires the pinned, clean upstream sources.');
  }
  const manifest=readJSON(resolve(source,'prebuilt','manifest.json'));
  const wasm=readFileSync(resolve(source,'prebuilt','skidpad.wasm'));
  if(wasm.length!==manifest.bytes || !/^[0-9a-f]{64}$/.test(manifest.sourceHash)) throw new Error('Skidpad prebuilt manifest mismatch');
  const check=execFileSync(process.execPath,['scripts/prebuilt.mjs','--check'],{cwd:source,windowsHide:true,encoding:'utf8',timeout:20000});
  if(!check.includes('prebuilt core matches the Rust sources')) throw new Error('Skidpad prebuilt source check failed');
  return { wasm, manifest };
}

function definition(vehicle={}) {
  const d=readJSON(resolve(source,'packages','presets','src','vehicles','open-wheeler.json'));
  d.name='PITWALL matched chassis / Skidpad open-wheeler';
  const pick=(fallback,...vals)=>vals.find(x=>Number.isFinite(x)&&x>0)??fallback;
  const c=d.chassis;
  c.mass=pick(768,vehicle.massKg,vehicle.mass);
  c.wheelbase=pick(3.4,vehicle.wheelbaseM);
  const weightFrontFrac=pick(.454,vehicle.weightFrontFrac,vehicle.frontWeightFraction,vehicle.frontWeightFrac);
  c.cgToFrontAxle=c.wheelbase*(1-weightFrontFrac);
  c.cgHeight=pick(c.cgHeight,vehicle.cgHeightM);
  c.rollInertia=pick(c.rollInertia,vehicle.rollInertiaKgM2,vehicle.inertiaKgM2?.roll,vehicle.inertia?.roll);
  c.pitchInertia=pick(c.pitchInertia,vehicle.pitchInertiaKgM2,vehicle.inertiaKgM2?.pitch,vehicle.inertia?.pitch);
  c.yawInertia=pick(c.yawInertia,vehicle.yawInertiaKgM2,vehicle.inertiaKgM2?.yaw,vehicle.inertia?.yaw);
  d.axles[0].trackWidth=pick(1.55,vehicle.trackFrontM,vehicle.frontTrackM);
  d.axles[1].trackWidth=pick(1.476,vehicle.trackRearM,vehicle.rearTrackM);
  d.axles[0].tire.radius=pick(d.axles[0].tire.radius,vehicle.frontTireRadiusM,vehicle.tyreGeometry?.front?.radiusM);
  d.axles[1].tire.radius=pick(d.axles[1].tire.radius,vehicle.rearTireRadiusM,vehicle.tyreGeometry?.rear?.radiusM);
  d.axles[0].wheelInertia=pick(d.axles[0].wheelInertia,vehicle.wheelInertiaKgM2?.front);
  d.axles[1].wheelInertia=pick(d.axles[1].wheelInertia,vehicle.wheelInertiaKgM2?.rear);
  d.axles[0].suspension.unsprungMass=pick(d.axles[0].suspension.unsprungMass,vehicle.unsprungMassKg?.front);
  d.axles[1].suspension.unsprungMass=pick(d.axles[1].suspension.unsprungMass,vehicle.unsprungMassKg?.rear);
  d.axles[0].maxBrakeTorque=pick(d.axles[0].maxBrakeTorque,vehicle.brakes?.fullPedalFrontWheelNm);
  d.axles[1].maxBrakeTorque=pick(d.axles[1].maxBrakeTorque,vehicle.brakes?.fullPedalRearWheelNm);
  d.steering.maxWheelAngleDeg=pick(19.2857,vehicle.lockDeg,vehicle.maxRoadWheelDeg);
  d.steering.ratio=pick(14,vehicle.steeringRatio,vehicle.steerRatio);
  d.steering.mechanicalTrail=pick(d.steering.mechanicalTrail,vehicle.frontMechanicalTrailM);
  d.steering.powerAssist=Number.isFinite(vehicle.powerAssist)?vehicle.powerAssist:d.steering.powerAssist;
  const authoredRoll=c.rollInertia;
  const unsprungRoll=d.axles.reduce((sum,axle)=>sum+2*axle.suspension.unsprungMass*(axle.trackWidth/2)**2,0);
  // Upstream validates a minimum 10% of roll inertia left to the body.
  // 10.5% allows the neutral working margin to survive parameter rounding.
  c.rollInertia=Math.max(c.rollInertia,unsprungRoll/.895);
  d.benchmarkRollInertiaAdjustmentKgM2=c.rollInertia-authoredRoll;
  const near=(curve,load,fallback)=>{
    if(!Array.isArray(curve)||curve.length<2) return fallback;
    let i=1;
    while(i<curve.length-1&&load>curve[i][0]) i++;
    const [a,b]=[curve[i-1],curve[i]];
    return lerp(a[1],b[1],Math.max(0,Math.min(1,(load-a[0])/(b[0]-a[0]))));
  };
  for(const [i,axle] of d.axles.entries()) {
    const tire=axle.tire, v=vehicle.tyreGeometry?.[i===0?'front':'rear'];
    const load=pick((i===0?weightFrontFrac:1-weightFrontFrac)*c.mass*g/2,v?.referenceLoadN);
    tire.nominalLoad=load;
    if(!v) continue;
    tire.peakFriction=near(v.lateralGripCurve,load,v.lateralGripAtReferenceLoad);
    tire.longitudinalFrictionRatio=near(v.longitudinalGripCurve,load,v.longitudinalGripAtReferenceLoad)/tire.peakFriction;
    const left=near(v.lateralGripCurve,load-500,tire.peakFriction),right=near(v.lateralGripCurve,load+500,tire.peakFriction);
    tire.loadSensitivity=Math.max(0,Math.min(.4,(left-right)*load/(1000*tire.peakFriction)));
    tire.peakSlipAngleDeg=pick(tire.peakSlipAngleDeg,v.peakSlipAngleDeg);
    tire.peakSlipRatio=pick(tire.peakSlipRatio,v.peakSlipRatio);
    tire.relaxationLengthLat=pick(tire.relaxationLengthLat,v.relaxationLengthM?.lateral);
    tire.relaxationLengthLong=pick(tire.relaxationLengthLong,v.relaxationLengthM?.longitudinal);
  }
  const aero=vehicle.aero?.equivalents?.find(e=>e.speedMps===30);
  if(aero) {
    d.aero.frontalArea=1;
    d.aero.airDensity=aero.airDensityKgM3;
    d.aero.dragCoefficient=aero.dragAreaM2;
    d.aero.liftCoefficientFront=-aero.downforceAreaM2*aero.frontDownforceShare;
    d.aero.liftCoefficientRear=-aero.downforceAreaM2*(1-aero.frontDownforceShare);
  }
  for(const aid of Object.values(d.assists)) aid.enabled=false;
  return d;
}

function surfaceTable(track) {
  const specs=track.metadata.surfaceTable ?? {};
  const fallback=track.metadata.surfaces ?? {};
  const nominal={road:fallback.roadGrip,kerb:fallback.kerbGrip,runoff:fallback.tarmacGrip};
  return names.map(name=>{
    const p=specs[name] ?? specs.road ?? {};
    return {grip:nominal[name]??p.grip??1,rollingResistance:Number.isFinite(p.rollingResistanceMult)?p.rollingResistanceMult:1,drag:0};
  });
}

function axesAt(t,keys) {
  let n=1;
  while(n<keys.length-1&&t>keys[n].t) n++;
  const a=keys[n-1], b=keys[n];
  const f=Math.min(1,Math.max(0,(t-a.t)/(b.t-a.t)));
  return ['steer','throttle','brake'].map(k=>lerp(a[k],b[k],f));
}

export async function runSkidpad({ trackFile, cases, vehicle={}, terrain, trackLocator }) {
  const track=readJSON(trackFile);
  for(const c of cases) {
    if(!c.id || ![c.startS,c.offsetM,c.speedMps,c.durationS].every(Number.isFinite) || c.durationS<=0 || c.durationS>120 || c.speedMps<0 ||
      c.inputs?.length<2 || c.inputs?.[0]?.t!==0 || !c.inputs.every((f,i)=>[f.t,f.steer,f.throttle,f.brake].every(Number.isFinite) &&
        (i===0 || f.t>c.inputs[i-1].t) && Math.abs(f.steer)<=1 && f.throttle>=0 && f.throttle<=1 && f.brake>=0 && f.brake<=1)) {
      throw new Error(`Invalid benchmark inputs for Skidpad scenario ${c.id ?? '(missing id)'}`);
    }
  }
  const {wasm,manifest}=checkedSource();
  const sp=(await WebAssembly.instantiate(wasm,{})).instance.exports;
  const string=(p,n)=>new TextDecoder().decode(new Uint8Array(sp.memory.buffer,p,n));
  const v=string(sp.sp_version_ptr(),sp.sp_version_len());
  if(sp.sp_abi_version()!==6 || !v.endsWith('+'+manifest.sourceHash.slice(0,16))) {
    throw new Error('Skidpad WASM build version or ABI does not match the pinned source manifest');
  }
  const status=(r)=>{ if(r<0) throw new Error(`Skidpad (${r}) ${string(sp.sp_last_error_ptr(),sp.sp_last_error_len())}`); return r; };
  const write=(obj,fn)=>{
    const data=new TextEncoder().encode(JSON.stringify(obj)), p=sp.sp_alloc(data.length);
    try { new Uint8Array(sp.memory.buffer,p,data.length).set(data); return status(fn(p,data.length)); }
    finally { sp.sp_free(p,data.length); }
  };
  const def=definition(vehicle);
  const layout=JSON.parse(string(sp.sp_telemetry_layout_ptr(),sp.sp_telemetry_layout_len()));
  const channels=new Map(layout.map((c,i)=>[c.name,i]));
  const rec=[];
  for(const c of cases) {
    const curve=roadFrame(track,c.startS);
    const query=terrain?.query?.bind(terrain)??curve.query;
    const world=sp.sp_world_new(1);
    const allocs=[];
    const alloc=n=>{const p=sp.sp_alloc(n);allocs.push([p,n]);return p;};
    const slice=(p,n)=>new Float64Array(sp.memory.buffer,p,n);
    try {
      const car=write(def,(p,n)=>sp.sp_world_add_vehicle(world,p,n));
      const surfaces=surfaceTable(track);
      const uniqueSurfaces=new Map();
      write(surfaces,(p,n)=>sp.sp_world_set_surfaces(world,p,n));
      status(sp.sp_world_set_host_mode(world,car,1));
      const n=sp.sp_wheel_count()*sp.sp_wheel_ray_stride(), pRays=alloc(n*8);
      status(sp.sp_world_wheel_rays(world,car,pRays,n));
      const rays=Array.from(slice(pRays,n));
      const stateBytes=status(sp.sp_world_snapshot_len(world,car));
      const pState=alloc(stateBytes), pHealth=alloc(4*8);
      const readPose=()=>{
        status(sp.sp_world_snapshot(world,car,pState,stateBytes));
        const dv=new DataView(sp.memory.buffer,pState,stateBytes);
        if(dv.getUint32(0,true)!==0x44494b53 || dv.getUint32(4,true)!==6 || dv.getUint32(8,true)<43) throw new Error('Unexpected Skidpad snapshot');
        const range=(a,b)=>Array.from({length:b-a},(_,i)=>dv.getFloat64(12+(i+a)*8,true));
        return { p:range(1,4), q:range(4,8), v:range(8,11), omega:range(11,14), dv };
      };
      const located=trackLocator?.locate?.(c.startS,c.offsetM) ?? terrain?.locate?.(c.startS,c.offsetM);
      const at=located?[located.x,located.y,located.z]:add(curve.point,mul(curve.left,-c.offsetM));
      const ground=query(at[0], at[1]+3, at[2]);
      if(!ground) throw new Error(`No RISE starting ground for ${c.id}`);
      const axis=located?located.yawRad:Math.atan2(curve.forward[0],curve.forward[2]);
      const adjusted=axis-(c.yawOffsetRad??0), f=toIso([Math.sin(adjusted),0,Math.cos(adjusted)]), yaw=Math.atan2(f[1],f[0]);
      const initial=[at[0],-at[2],ground.y+def.chassis.cgHeight];
      let body={p:initial.slice(),q:[0,0,Math.sin(yaw/2),Math.cos(yaw/2)],v:[0,0,0],omega:[0,0,0]};
      const contactCounts=Object.fromEntries(names.map(k=>[k,0]));
      let misses=0, wheelSurfaces=[];
      const frame=()=>{
        const p=sp.sp_world_telemetry_ptr(world), telemetry=slice(p,sp.sp_telemetry_stride());
        const val=(name)=>channels.has(name)?telemetry[channels.get(name)]:null;
        return { raw:telemetry, val };
      };
      const push=(axes,collect)=>{
        wheelSurfaces=[];
        let surfaceUpdate=false;
        const arr=slice(sp.sp_world_inputs_ptr(world),sp.sp_input_stride());
        arr.set([...axes,0,0,0]);
        const record=slice(sp.sp_world_host_in_ptr(world),sp.sp_host_in_stride());
        record.set([...body.p,...body.q,...body.v,...rotate(body.q,body.omega)],0);
        for(let w=0;w<4;w++) {
          const ri=w*sp.sp_wheel_ray_stride(), si=sp.sp_host_in_body_len()+w*sp.sp_host_contact_stride();
          const origin=add(body.p,rotate(body.q,rays.slice(ri,ri+3))), dir=rotate(body.q,rays.slice(ri+3,ri+6));
          const rayLen=rays[ri+6];
          if(dir[2]>-.1) { record[si]=0; wheelSurfaces.push('air'); if(collect) misses++; continue; }
          let t=.45*rayLen,h;
          // Iterating the vertical road query along the tilted strut also handles camber and roll.
          for(let i=0;i<3;i++) {
            const [x,_,z]=toRise(add(origin,mul(dir,t)));
            h=query(x,origin[2]+.15,z);
            if(!h) break;
            t=(h.y-origin[2])/dir[2];
          }
          if(!h || t<-.025 || t>rayLen+.035) { record[si]=0; wheelSurfaces.push('air'); if(collect) misses++; continue; }
          const point=add(origin,mul(dir,t)); point[2]=h.y;
          const label=names.includes(h.surface)?h.surface:'other';
          let id=names.indexOf(label);
          if(Number.isFinite(h.grip) && Math.abs(surfaces[id].grip-h.grip)>1e-7) {
            const key=label+':'+h.grip.toFixed(7);
            if(!uniqueSurfaces.has(key)) {
              if(surfaces.length===16) throw new Error('RISE query returned more than 16 distinct surfaces');
              uniqueSurfaces.set(key,surfaces.length);surfaces.push({...surfaces[id],grip:h.grip});surfaceUpdate=true;
            }
            id=uniqueSurfaces.get(key);
          }
          const normal=unit(toIso(h.normal));
          record.set([1,...point,...normal,0,0,0,id],si);
          wheelSurfaces.push(h.surface);
          if(collect) contactCounts[label]++;
        }
        if(surfaceUpdate) write(surfaces,(p,n)=>sp.sp_world_set_surfaces(world,p,n));
        status(sp.sp_world_step(world,dt));
        // Re-use the exact native proxy pose already integrated by Skidpad.
        // A new ground query against RISE is all this external host supplies.
        body=readPose();
      };
      // Settle without translational drift. Seed the actual rolling wheel and
      // gearbox state afterwards using the pinned v6 snapshot schema/set_speed.
      for(let i=0;i<200;i++) { push([0,0,1],false); body.p[0]=initial[0];body.p[1]=initial[1];body.v=[0,0,body.v[2]]; }
      const put=(i,x)=>body.dv.setFloat64(12+i*8,x,true);
      put(0,0);
      body.p.forEach((x,i)=>put(1+i,x));
      body.v=mul(f,c.speedMps);
      body.v.forEach((x,i)=>put(8+i,x));
      body.omega=[0,0,0];
      body.omega.forEach((x,i)=>put(11+i,x));
      for(let w=0;w<4;w++) {
        const o=23+w*4;
        put(o,c.speedMps/def.axles[w>>1].tire.radius);put(o+1,0);put(o+2,0);
      }
      const {powerUnit,transmission}=def.drivetrain, carrier=c.speedMps/def.axles[1].tire.radius;
      let gear=transmission.gears.findIndex(r=>r*transmission.finalDrive*carrier<=transmission.shiftUpAt*powerUnit.redlineRpm*2*Math.PI/60);
      if(gear<0) gear=transmission.gears.length-1;
      put(39,Math.max(powerUnit.idleRpm*2*Math.PI/60,carrier*transmission.gears[gear]*transmission.finalDrive));
      put(40,gear+1);put(41,0);put(42,1);
      status(sp.sp_world_restore(world,car,pState,stateBytes));
      const [x0,y0,z0]=toRise(body.p), near0=curve.advance(x0,z0);
      const frames=[{t:0,speedMps:Math.hypot(body.v[0],body.v[1]),accelLatMps2:null,accelLongMps2:null,yawRateRadS:0,
        steeringTorqueNm:null,upMps:body.v[2],rollRad:null,s:near0.s,offsetM:near0.offsetM,position:[x0,y0,z0],
        steer:c.inputs[0].steer,brake:c.inputs[0].brake,throttle:c.inputs[0].throttle,wheelSurfaces:wheelSurfaces.slice()}];
      let previous={t:0,v:body.v.slice()};
      for(let step=1;step<=Math.round(c.durationS/dt);step++) {
        const t=step*dt, axes=axesAt(t-dt/2,c.inputs);
        push(axes,true);
        const [x,up,z]=toRise(body.p);
        const near=curve.advance(x,z);
        if(step%saveEvery!==0&&step!==Math.round(c.durationS/dt)) continue;
        const {val}=frame();
        const forward=rotate(body.q,[1,0,0]), right=rotate(body.q,[0,-1,0]);
        const dv=mul(add(body.v,mul(previous.v,-1)),1/(t-previous.t));
        previous={t,v:body.v.slice()};
        frames.push({t,speedMps:Math.hypot(body.v[0],body.v[1]),accelLatMps2:dot(dv,right),accelLongMps2:dot(dv,forward),
          yawRateRadS:-rotate(body.q,body.omega)[2],steeringTorqueNm:val('SteeringTorque'),upMps:body.v[2],rollRad:val('Roll'),
          s:near.s,offsetM:near.offsetM,position:[x,up,z],steer:axes[0],throttle:axes[1],brake:axes[2],
          tireLoadN:['FL','FR','RL','RR'].map(k=>val('TireLoad_'+k)),
          wheelSlipRatio:['FL','FR','RL','RR'].map(k=>val('SlipRatio_'+k)),actualSteerRad:-val('SteerAngle'),
          bodySlipRad:-val('BodySlipAngle'),gear:val('Gear'),wheelSurfaces:wheelSurfaces.slice(),
          offTrack:wheelSurfaces.every(k=>!['road','kerb','pit','air'].includes(k))});
      }
      status(sp.sp_world_health(world,car,pHealth,4));
      const health=Array.from(slice(pHealth,4));
      if(health[0]!==0 || frames.some(row=>Object.values(row).some(v=>typeof v==='number'&&!Number.isFinite(v)))) {
        throw new Error(`Skidpad recovered from unstable state in ${c.id}: ${health.join(',')}`);
      }
      rec.push({id:c.id,frames,contactCounts,missedRayQueries:misses,healthResetCount:health[0],lastStateHash:sp.sp_world_hash(world).toString(16),
        actualInitialSpeedMps:c.speedMps, actualInitialRoadS:curve.advance(initial[0],-initial[1]).s});
    } finally {
      for(const [p,n] of allocs) sp.sp_free(p,n);
      sp.sp_world_free(world);
    }
  }
  const {chassis,steering,axles}=def;
  return {engine:'Skidpad fourWheel (Rust WASM)',version:v,sourceCommit:commit,wasmSha256:sha256(wasm),
    roadModel:terrain?'Shared RISE native collider, one contact per wheel':'RISE 5 m samples only, one contact per wheel; kerb is proxy only',
    road:terrain?'使用同一 RISE 原生碰撞网格，每轮单点接触。':'使用 RISE 采样高度近似，每轮单点接触。',
    dt,frameRate:1/(dt*saveEvery),vehicle:{massKg:chassis.mass,wheelbaseM:chassis.wheelbase,
      weightFrontFrac:1-chassis.cgToFrontAxle/chassis.wheelbase, cgHeightM:chassis.cgHeight,
      inertiaKgM2:{roll:chassis.rollInertia,pitch:chassis.pitchInertia,yaw:chassis.yawInertia},
      trackFrontM:axles[0].trackWidth,trackRearM:axles[1].trackWidth,lockDeg:steering.maxWheelAngleDeg,
      steeringRatio:steering.ratio,frontTireRadiusM:axles[0].tire.radius,rearTireRadiusM:axles[1].tire.radius,
      wheelInertiaKgM2:{front:axles[0].wheelInertia,rear:axles[1].wheelInertia},
      unsprungMassKg:{front:axles[0].suspension.unsprungMass,rear:axles[1].suspension.unsprungMass},
      brakes:{fullPedalFrontWheelNm:axles[0].maxBrakeTorque,fullPedalRearWheelNm:axles[1].maxBrakeTorque},
      rollInertiaAdjustmentKgM2:def.benchmarkRollInertiaAdjustmentKgM2,
      staticAero:{...def.aero},tireModel:{front:axles[0].tire,rear:axles[1].tire},
      aids:'off',unmatched:'curve shape, damping/kinematics, constant aero fit and ~180 kW non-hybrid drivetrain' },cases:rec};
}
