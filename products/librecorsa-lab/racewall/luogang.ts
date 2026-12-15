import * as T from 'three';
import line from './luogang-line.json';

// 2023 FSC competition handbook, printed p.30. Approximate scale and facilities.
// Smoothed centre path in millimetres, sampled every half metre. +Z down on the plan.
export function makePark(){
  const stations=line.map(([x,z],i)=>{
    const before=line[(i+line.length-1)%line.length],after=line[(i+1)%line.length];
    const dx=after[0]-before[0], dz=after[1]-before[1], len=Math.hypot(dx,dz);
    return {s:i*.5,p:[x/1000,0,z/1000],t:[dx/len,0,dz/len],w:5.6};
  });
  const scene=new T.Group();
  let state=468;
  const random=()=>((state=Math.imul(1664525,state)+1013904223>>>0)/4294967296);
  const batches=new Map<string,{geo:T.BufferGeometry,mat:T.Material,items:T.Matrix4[]}>();
  const shapes={box:new T.BoxGeometry(),cone:new T.CylinderGeometry(.05,.5,1,16),
    band:new T.CylinderGeometry(.34,.5,1,16),roof:new T.CylinderGeometry(.04,.72,1,4,1,false,Math.PI/4),
    leaf:new T.IcosahedronGeometry(.5,1),pole:new T.CylinderGeometry(.5,.5,1,10)};
  const place=(x:number,y:number,z:number,w:number,h:number,d:number,color:number,yaw=0,shape:keyof typeof shapes='box')=>{
    const id=shape+'-'+color;
    if(!batches.has(id))batches.set(id,{geo:shapes[shape],mat:new T.MeshStandardMaterial({color,roughness:.8}),items:[]});
    const m=new T.Matrix4().makeRotationY(yaw).scale(new T.Vector3(w,h,d)).setPosition(x,y,z);
    batches.get(id)!.items.push(m);
  };
  const white=0xf8f7ef,navy=0x172945,teal=0x028e90,red=0xe73c32,metal=0xa2abb3;
  function decal(label:string,bg:string,fg:string,x:number,y:number,z:number,w:number,h:number,yaw=0){
    const cvs=document.createElement('canvas');cvs.width=1024;cvs.height=160;
    const c=cvs.getContext('2d')!;c.fillStyle=bg;c.fillRect(0,0,1024,160);c.fillStyle=fg;
    c.font='900 italic 89px Arial, sans-serif';c.textBaseline='middle';c.textAlign='center';
    c.fillText(label,512,82,960);
    const map=new T.CanvasTexture(cvs);map.colorSpace=T.SRGBColorSpace;
    const face=new T.Mesh(new T.PlaneGeometry(w,h),new T.MeshBasicMaterial({map}));
    face.position.set(x,y,z);face.rotation.y=yaw;scene.add(face);
  }
  // Old airport apron, poured slabs and expansion joints.
  const canvas=document.createElement('canvas');canvas.width=canvas.height=512;
  const c=canvas.getContext('2d')!,pixels=c.createImageData(512,512);
  for(let i=0;i<pixels.data.length;i+=4){
    const v=122+Math.round((random()-.5)*38);
    pixels.data.set([v+3,v+2,v,255],i);
  }
  c.putImageData(pixels,0,0);
  c.fillStyle='#17181266';c.fillRect(0,0,512,2);c.fillRect(0,0,2,512);
  const road=new T.CanvasTexture(canvas);road.colorSpace=T.SRGBColorSpace;
  road.wrapS=road.wrapT=T.RepeatWrapping;road.repeat.set(78,18);road.anisotropy=4;
  const ground=new T.Mesh(new T.PlaneGeometry(468,108),new T.MeshStandardMaterial({map:road,roughness:.97}));
  ground.rotation.x=-Math.PI/2;ground.position.set(200,0,0);scene.add(ground);
  place(200,-.14,0,2800,.26,2800,0x67864b);
  for(const side of [-1,1]){
    place(200,.004,side*44,461,.006,.16,white);
    for(let k=0;k<145;k++)place(-16+3*k,.36,side*45,2.94,.72,.42,k%6<3?red:white);
    for(let k=0;k<27;k++){
      const x=k*16;
      place(x,5.65,side*56,.17,11.3,.17,metal,0,'pole');
      place(x,11.3,side*56,1.8,.48,.42,navy);place(x,11.33,side*55.76,1.72,.34,.46,white);
    }
    for(let i=0;i<175;i++){
      const x=random()*620-110,z=side*(78+random()*30),h=4+random()*7;
      place(x,h*.27,z,.32,h*.58,.32,0x594436,0,'pole');
      place(x,h*.77,z,4+h*.22,h*.7,4+h*.27,[0x356744,0x4c763a,0x557e4f,0x245939][i%4],i,'leaf');
    }
    for(let i=0;i<44;i++){
      const x=random()*900-250,z=side*(230+random()*350),h=22+random()*75;
      place(x,h/2,z,14+random()*24,h,23,i%3?0xa7b3bf:0x8f9eaa);
      place(x,h+1,z,11,2,10,0x87949e);
    }
    for(let i=0;i<66;i++){
      const z=random()*164-82,x=200+side*(244+random()*28);
      place(x,2,z,.3,4,.3,0x594436);
      place(x,5,z,6,5+random()*4,5,i%2?0x447544:0x325237,i,'leaf');
    }
  }
  // Shelters, crew, control tower and spectator stands behind the perimeter.
  function crew(x:number,z:number,y:number,color:number){
    place(x,y+.36,z,.32,.69,.24,navy);
    place(x,y+1,z,.46,.65,.32,color);place(x,y+1.47,z,.29,.31,.29,0xc78b64,0,'leaf');
    place(x,y+1.62,z,.32,.09,.34,white);
  }
  for(let i=0;i<16;i++){
    const x=24+i*7,z=-49;
    for(const d of [-1,1])for(const k of [-1,1])place(x+d*2.8,1.38,z+k*2.8,.085,2.76,.085,metal);
    place(x,3.42,z,6.5,1.38,6.5,i%3?white:teal,0,'roof');
    place(x,2.71,z,6.5,.22,6.5,i%3?white:teal);
    crew(x+1,z,0,red);crew(x-1,z+1,0,teal);
  }
  for(const x of [18,30,42,54,66,78,90]){
    for(let i=0;i<6;i++){
      place(x,.4+i*.2,47+i,12,.8+i*.4,1,0x515968);
      for(let k=0;k<20;k++){
        place(x-5.6+k*.58,1.04+i*.4,47+i,.43,.26,.48,teal);
        if(random()>.7)continue;
        place(x-5.6+k*.58,1.5+i*.4,47+i,.4,.62,.33,[red,navy,white,0xf1a337][k%4]);
        place(x-5.6+k*.58,1.93+i*.4,47+i,.28,.3,.28,0xb17f57,0,'leaf');
      }
    }
    place(x,3.5,52,.26,7,.26,metal);place(x,7,49,11.9,.24,8,white);
  }
  place(130,8,82,5,16,5,0xd9d7cc);
  for(const y of [15,18])place(130,y,82,10,.6,9,white);
  place(130,16.5,82,9,2.7,8,0x345770);place(130,20,82,.16,4,.16,metal);
  place(145,2.3,39,29,4.6,6,navy);place(145,5,39,30,1,7,white);
  place(145,6.8,39,28,2.8,6,0x316576);place(145,8.4,39,31,.4,7,white);
  decal('LUOGANG   /   合肥骆岗公园','#102646','#ffffff',145,3,35.97,18,2.1,Math.PI);
  decal('PITWALL    /    AUTOCROSS','#dd293a','#ffffff',27,1.23,44.69,10,1.6,Math.PI);
  const cones:{s:number,d:number}[]=[];
  function cone(s:number,d:number,big=false){
    const {p,t}=stations[(Math.round(s*2)+stations.length)%stations.length];
    const x=p[0]-d*t[2],z=p[2]+d*t[0],h=big?.59:.43;
    cones.push({s,d});
    place(x,.024,z,.33,.048,.33,0x272930);
    place(x,h*.5+.045,z,.265,h,.265,big?0xee3326:0xff6114,0,'cone');
    place(x,h*.58+.044,z,.158,.082,.158,white,0,'band');
  }
  function mark(s:number,d:number,w:number,h:number,color:number){
    const {p,t}=stations[(Math.round(s*2)+stations.length)%stations.length];
    place(p[0]-d*t[2],.007,p[2]+d*t[0],w,.009,h,color,Math.atan2(-t[0],-t[2]));
  }
  for(let i=0;i<1040;i+=4){
    if(i<48||i>94){cone(i,-2.8);cone(i,2.8)}
    if(i%8===0)mark(i,0,.115,1,0xdbdbcf);
  }
  // The stand-alone alternating cones in the bottom-left slalom.
  for(const s of [54,65,78,92]){
    const sign=stations[s*2].p[2]>30?1:-1;
    cone(s,-sign*1.8,true);
  }
  for(let j=0;j<22;j++)for(const k of [0,1])mark(k*.5,(j-10.5)*.25,.25,.5,(j+k)%2?white:navy);
  for(const side of [-1,1]){
    place(side*3.35,.68,0,.085,1.36,.085,metal);
    place(side*3.35,1.15,0,.23,.22,.25,navy);
    place(side*3.35,1.18,-.13,.13,.1,.03,0x45ffd8);
    place(side*3.35,.09,0,.44,.18,.4,navy);
    place(side*4,1.45,1,.065,2.9,.065,metal);
    place(side*4.37,2.22,1,.72,1.32,.045,side===1?red:teal);
  }
  decal('合肥骆岗公园    /    AUTOCROSS','#10283b','#ffffff',0,1.7,44.68,11,1.9,Math.PI);
  for(let i=0;i<5;i++)decal('‹  ‹  ‹','#172945','#f4e952',-6+i*3,1.15,44.65,2.6,1.1,Math.PI);
  for(const [x,z] of [[-10,-8],[22,-37],[48,-36],[77,-38],[140,-36],[230,-36],[318,-36],[387,-36],[32,15],[79,40],[155,2],[207,34],[249,0],[308,40],[381,9]]){
    if(stations.some(s=>Math.hypot(s.p[0]-x,s.p[2]-z)<6))continue;
    crew(x,z,0,0xf95c1b);crew(x+1,z,0,0xf95c1b);
    place(x,1.4,z,.04,2.8,.04,metal);
    place(x+.29,2.46,z,.54,.36,.035,teal);
  }
  for(const {geo,mat,items} of batches.values()){
    const batch=new T.InstancedMesh(geo,mat,items.length);
    items.forEach((m,i)=>batch.setMatrixAt(i,m));scene.add(batch);
  }
  return {scene,cones,info:{samples:stations,metadata:{lengthMeters:1040}}};
}

