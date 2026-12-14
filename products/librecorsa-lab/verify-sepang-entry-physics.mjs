import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pitEntryCaptureSourcePatch } from "./racewall/sepang-pit-entry-hook.mjs";

const [upstream,track] = process.argv.slice(2,4).map(p=>path.resolve(p));
const require = createRequire(path.join(upstream,"package.json"));
const bundle = await require("esbuild").build({
  absWorkingDir:upstream, tsconfig:path.join(upstream,"tsconfig.json"), bundle:true,
  write:false, format:"cjs", platform:"node",
  plugins:[{ name:"entry-capture", setup(b) {
    b.onLoad({filter:/[\\/]pit-lane\.ts$/},({path:file})=>({loader:"ts",contents:pitEntryCaptureSourcePatch(readFileSync(file,"utf8"))}));
  } }],
  stdin:{resolveDir:upstream,loader:"ts",contents:`
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import {readFileSync} from 'node:fs';
    import {loadGlbGeometry} from './scripts/lib/glb-geometry';
    import {setActiveTrack,getTrackData} from '@/lib/track-data';
    import {trackColliders} from '@/lib/sim/track-colliders';
    import {createLc25Sim} from '@/lib/sim/f12025-car/Lc25Sim';
    import {createLc26Sim} from '@/lib/sim/f12026-car/Lc26Sim';
    import {createGroundHit} from '@/lib/sim/f12026-car/TrackColliderQuery';
    import {PitLaneTracker} from '@/lib/sim/pit/pit-lane';
    import {PitStopManager} from '@/lib/sim/pit/pit-stop';
    export function verify(dir:string, measure:boolean) {
      setActiveTrack('sepang_practice',JSON.parse(readFileSync(path.join(dir,'track_data.json'),'utf8')));
      const track=getTrackData(), lane=track.pitLane!;
      const mesh=loadGlbGeometry(path.join(dir,'sepang_practice.glb'));
      const {ground}=trackColliders(mesh);
      const hit=createGroundHit(), paths=[];
      function pt(m:number,d:number) {
        const p=lane.pointAt(m);
        return {x:p.x+p.tz*d,y:p.y,z:p.z-p.tx*d};
      }
      for(const profile of [-3,-2,0,2,3.8,'from-left','from-right']) {
        const hits=[], steps=[];
        for(let m=9;m<=390;m+=.25) {
          const d=typeof profile==='number' ? profile : Number(profile==='from-left'?-5.5:4.7)*(1-Math.min(1,Math.max(0,(m-20)/50)));
          const p=pt(m,d), ok=ground!.query(p.x,p.z,p.y+2,hit);
          hits.push(ok ? [m,+hit.height.toFixed(4),hit.surface] : [m,null,'missing']);
        }
        for(let i=1;i<hits.length;i++) {
          const prior=hits[i-1], current=hits[i];
          if(prior[1]!=null && current[1]!=null) steps.push([+Math.abs(current[1]-prior[1]).toFixed(4),prior,current]);
        }
        steps.sort((a,b)=>b[0]-a[0]);
        paths.push({profile,max:steps.slice(0,3),missing:hits.filter(h=>h[1]===null).length});
      }
      const tracker=new PitLaneTracker(lane);
      const sample=(m:number,d=0) => {
        const p=pt(m,d), q=track.projectWorldToTrack(p.x,p.z,lane.trackSAt(m));
        return tracker.update(p.x,p.z,Math.abs(q.lateralOffset)-q.sample.width*.5,q.s);
      };
      const limit=new PitStopManager(lane,'soft');
      limit.enabled=true;
      const labels=[];
      const frame=(m:number) => {
        const laneSpot=sample(m);
        const result=limit.update({dtS:.02,speedMs:32,trackS:lane.trackSAt(m),lane:laneSpot,canService:false,damage:0,punctures:0});
        const pedals={throttle:1,brake:0};
        limit.filterInputs(pedals,32);
        labels.push([m,laneSpot?.laneM,laneSpot?.inLimitZone,pedals]);
        return {laneSpot,pedals,result};
      };
      if (!measure) {
        assert(paths.every(p=>p.missing===0),'no gaps on normal entrance paths');
        const main=track.getSampleAtDistance(lane.trackSAt(350));
        assert.equal(tracker.update(main.position.x,main.position.z,-main.width/2,lane.trackSAt(350)),null,'main straight stays clear');
        assert.equal(frame(120).laneSpot?.inLimitZone,false,'first turn into entry');
        tracker.reset(); // briefly lost the old early capture corridor
        assert.equal(frame(349).laneSpot?.inLimitZone,false,'reacquire before the painted line');
        assert.equal(frame(351).laneSpot?.inLimitZone,true,'auto limit at 350 m');
        assert(frame(355).pedals.brake>0,'limiter applies braking to the native input');
        tracker.reset();
        assert.equal(frame(900).laneSpot,null,'running wide further down does not count as entry');
        assert.equal(lane.limitKmh,80);
        assert.equal(lane.limitEndM,818);
        frame(350);
        for (const m of [370,440,500,620,730,810]) assert(frame(m).laneSpot?.inLimitZone);
        assert(frame(817.9).pedals.brake>0);
        assert.equal(frame(818.1).result.telemetry.limiterAuto,false);
        assert.equal(frame(820).pedals.throttle,1);
        assert.equal(lane.boxes.length,33);
        for (const box of lane.boxes) {
          tracker.reset();
          assert(sample(345), 'approach detected');
          for (let d=-45;d<=32;d+=.5) {
            const a=Math.min(1,Math.max(0,d<0 ? (45+d)/32 : 1-d/32));
            const offset=-Math.abs(box.offsetM)*a*a*(3-2*a);
            const observed=sample(box.laneM+d,offset);
            assert(observed,'lost pit lane near box '+(1+box.index)+' at '+d+' m');
            assert.equal(observed.inLimitZone,observed.laneM <= 818);
          }
          const spot=lane.locate(box.x,box.z,12);
          assert(spot?.inLimitZone,'all garage aprons must remain in the lane');
          assert(ground!.query(box.x,box.z,box.y+1,hit));
          assert(Math.abs(hit.height-box.y)<.08, 'garage deck contact');
          const service=new PitStopManager(lane,'soft');
          service.enabled=true;
          service.boxIndex=box.index;
          const stopped={dtS:.02,speedMs:0,trackS:spot.trackS,lane:spot,canService:true,damage:0,punctures:0};
          service.update({...stopped,lane:{...spot,offsetM:0}});
          assert.equal(service.phase,'lane');
          service.update(stopped);
          assert.equal(service.phase,'servicing');
          for(let j=0;j<1000 && !service.stopsMade;j++) service.update(stopped);
          assert.equal(service.stopsMade,1);
        }
        const segments=trackColliders(mesh).walls.toBuffers().segments;
        for(let m=352;m<435;m+=2) {
          const p=pt(m,3.8);
          let closest=Infinity;
          for(let i=0;i<segments.length;i+=6) {
            const dx=segments[i+2]-segments[i], dz=segments[i+3]-segments[i+1];
            const x=p.x-segments[i], z=p.z-segments[i+1];
            const t=Math.max(0,Math.min(1,(x*dx+z*dz)/(dx*dx+dz*dz)));
            closest=Math.min(closest,Math.hypot(x-t*dx,z-t*dz));
          }
          assert(closest<.08,'missing STING wall at '+m+' m, offset '+closest);
        }
      }
      // Give the native car one initial pose on the shared asphalt; then use
      // the actual wheel contacts, steering and speed limiter all the way in.
      function drive(){
        const car=createLc26Sim(track,mesh);
        const manager=new PitStopManager(lane,'soft');
        manager.enabled=true;
        const start=lane.pointAt(9);
        (car as any).resetVehicle(start.x,start.z,Math.atan2(start.tx,start.tz),11);
        (car as any).afterPlacement();
        let station=9, activated=null, speedAtLimit=null, peakRideM=0, wallContact=false;
        for(let f=0;f<1850&&station<405;f++){
          const p=car.worldPosition;
          let best=Infinity,next=station;
          for(let delta=-1.5;delta<=5;delta+=.1){
            const m=station+delta;
            const q=lane.pointAt(m);
            const d=(q.x-p.x)**2+(q.z-p.z)**2;
            if(d<best){best=d;next=m;}
          }
          station=next;
          const t=lane.pointAt(station+6), dx=t.x-p.x,dz=t.z-p.z;
          const yaw=Math.atan2(dx,dz)-(car as any).yaw();
          const target=station<100 ? 14 : 26;
          const pedals={throttle:Math.max(0,Math.min(1,(target-car.vxMs)*.19)),brake:Math.max(0,Math.min(1,(car.vxMs-target)*.13)),
            analogSteer:Math.max(-1,Math.min(1,-1.65*Math.atan2(Math.sin(yaw),Math.cos(yaw))))};
          const spot=car.telemetry.pitLane;
          manager.update({dtS:.02,speedMs:car.vxMs,trackS:car.sMeters,lane:spot,canService:false,damage:0,punctures:0});
          if(activated===null&&spot?.inLimitZone){activated=spot.laneM;speedAtLimit=car.vxMs*3.6;}
          manager.filterInputs(pedals,car.vxMs);
          const y=p.y;
          car.step(.02,pedals);
          if(f>8)peakRideM=Math.max(peakRideM,Math.abs(car.worldPosition.y-y));
          wallContact ||= car.vehicle.telemetry.wallContact;
          if(wallContact||best>100) break;
        }
        return {station,activated,speedAtLimit,endingSpeed:car.vxMs*3.6,peakRideM,wallContact};
      }
      // Resolve the visible lip independently of the collision mesh. Check the
      // whole footprint after each step, including frames after the initial touch.
      function testRail(createCar:typeof createLc26Sim){
        const red=mesh.getObjectByName('Sepang_PitRed');
        const xyz=red.geometry.attributes.position;
        const [ox,oz,tx,tz]=lane.garageApron;
        const local=(x,z)=>[(x-ox)*tx+(z-oz)*tz,(z-oz)*tx-(x-ox)*tz];
        const profile=[];
        for(let i=0;i<xyz.count;i++){
          const p=local(xyz.getX(i),xyz.getZ(i));
          if(p[0]>-.02&&p[0]<350&&p[1]>-18&&p[1]<-8)profile.push(p);
        }
        profile.sort((a,b)=>a[0]-b[0]);
        const lip=[];
        for(const [s,d] of profile){
          const last=lip.at(-1);
          if(last && Math.abs(s-last[0])<.02) last[1]=Math.max(last[1],d);
          else lip.push([s,d]);
        }
        assert(lip.length>=110,'missing visible pit wall');
        function edge(u){
          const i=Math.max(0,Math.min(lip.length-2,Math.floor(u*(lip.length-1)/lip.at(-1)[0])));
          const [s,d]=lip[i],[t,e]=lip[i+1];
          return d+(e-d)*(u-s)/(t-s);
        }
        const rows=[];
        for(const m of [462,510,610,684,737,779])for(const [angle,speed] of [[.24,15],[.53,6],[-.29,-5]]){
          const car=createCar(track,mesh), start=lane.pointAt(m), v=car.vehicle;
          car.resetVehicle(start.x,start.z,Math.atan2(start.tx,start.tz)+angle,Math.abs(speed));
          car.afterPlacement();
          if(speed<0){
            v.gear=-1;
            v.velocity.multiplyScalar(-1);
            for(const wheel of v.wheels)wheel.omega*=-1;
          }
          let contact=false,min=Infinity,reverse=false;
          for(let i=0;i<85;i++){
            car.step(.02,{throttle:contact?0:.24,brake:contact ? .65 : 0,analogSteer:0});
            reverse ||= v.gear===-1 && v.velocity.x*tx+v.velocity.z*tz<0;
            contact ||= v.telemetry.wallContact;
            for(const point of v.wallProbePoints){
              const p=point.clone().applyQuaternion(v.quaternion).add(v.position);
              const [u,d]=local(p.x,p.z);
              if(u>=0&&u<=lip.at(-1)[0]) min=Math.min(min,d-edge(u));
            }
          }
          rows.push({m,speed,contact,reverse,min:+min.toFixed(3)});
        }

        if(!measure) for(const row of rows) {
          assert(row.contact && row.min>.03 && (row.speed>0 || row.reverse),JSON.stringify(row));
        }
        return {cases:rows.length, minClearanceM:Math.min(...rows.map(r=>r.min))};
      }
      const pitRail={lc26:testRail(createLc26Sim),lc25:testRail(createLc25Sim)};
      const driving=drive();
      if(!measure){
        assert(driving.station>=405 && !driving.wallContact,"native car enters and drives down the straight");
        assert(driving.activated>=350 && driving.activated<351 && driving.speedAtLimit>85);
        assert(driving.endingSpeed>77 && driving.endingSpeed<=80.1,"car settles on the 80 km/h limiter");
        assert(driving.peakRideM<.025,"no vertical discontinuity on the driven entry");
      }
      return {limitKmh:lane.limitKmh,paths,labels,driving,pitRail};
    }
  `},
});
const mod={exports:{}};
new Function("require","module","exports",bundle.outputFiles[0].text)(require,mod,mod.exports);
console.log(JSON.stringify(mod.exports.verify(track,process.argv.includes("--measure"))));
