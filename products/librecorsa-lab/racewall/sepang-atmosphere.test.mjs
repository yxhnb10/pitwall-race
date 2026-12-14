import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const root = path.resolve(process.env.PITWALL_LC26_PORT || ".sites-runtime/librecorsa-study-20261127/port");
const req = createRequire(path.join(root, "package.json"));
const THREE = req("three");
const code = req("esbuild").buildSync({entryPoints:[path.join(import.meta.dirname,"sepang-atmosphere.ts")],
  platform:"node",format:"cjs",write:false,bundle:true});
const mod = {exports:{}};
new Function("module","exports",code.outputFiles[0].text)(mod,mod.exports);
const {heatStrength, createSepangAtmosphere} = mod.exports;
const bytes = readFileSync(new URL("../practice-circuits/sepang_practice/sepang_practice.glb",import.meta.url));
const doc = JSON.parse(bytes.toString("utf8",20,20+bytes.readUInt32LE(12)));
const nodes = doc.nodes.find(n=>n.name==="Track_Model").children.map(i=>doc.nodes[i]);
const wx = {trackTempC:47,sun:{elevationDeg:38},waterMm:0,rainIntensity:0,windVxMs:3,windVzMs:4};

test("Sepang lights keep independent signal groups and pinned flag edges",()=>{
  const counts=doc.materials.map(m=>m.extras?.emitters).filter(Boolean);
  assert.equal(counts.length,7);
  assert.equal(counts.reduce((a,b)=>a+b),1220);
  const node=nodes.find(n=>n.name==="Sepang_SupporterFlags");
  const attrs=doc.meshes[node.mesh].primitives[0].attributes;
  const a=doc.accessors[attrs._FLEX], v=doc.bufferViews[a.bufferView];
  assert.equal(a.count,doc.accessors[attrs.POSITION].count);
  const start=28+bytes.readUInt32LE(12)+(v.byteOffset||0)+(a.byteOffset||0);
  const weights=new Float32Array(bytes.buffer,bytes.byteOffset+start,a.count);
  assert.deepEqual([...weights.subarray(0,4)],[0,0,.25,.25]);
  assert.deepEqual([...weights.subarray(-4)],[.75,.75,1,1]);
});

test("Hot dry pavement shimmers in daylight only",()=>{
  assert.equal(heatStrength(wx),1);
  for(const patch of [{waterMm:.2},{rainIntensity:.2},{sun:{elevationDeg:-1}},{trackTempC:32}])
    assert.equal(heatStrength({...wx,...patch}),0);
});

test("Wind, pause, reduced motion and thermal budget share one clock",()=>{
  const mesh=new THREE.Mesh();
  mesh.name="Sepang_SupporterFlags";
  mesh.geometry.setAttribute("_flex",new THREE.Float32BufferAttribute([0,1],1));
  const original=mesh.material.onBeforeCompile;
  const stage=createSepangAtmosphere(mesh);
  const shader={uniforms:{},vertexShader:"#include <project_vertex>"};
  mesh.material.onBeforeCompile(shader);
  assert.match(shader.vertexShader,/attribute float _flex/);
  const air=shader.uniforms.pwSepangAir.value;
  stage.update(0,wx,false,false,false);
  assert.deepEqual(Array.from(air,x=>+x.toFixed(3)),[0,.6,.8,1]);
  stage.update(1000,wx,true,false,true);
  assert.equal(air[0],0);
  stage.update(1100,wx,false,false,true);
  assert.equal(air[3],0);
  assert.ok(air[0]>0 && air[1]<.6);
  stage.update(1200,wx,false,true,false);
  assert.deepEqual([...air],[0,0,0,0]);
  stage.dispose();
  assert.equal(mesh.material.onBeforeCompile,original);
});

test("Both service loops run continuously across turnarounds and reset on teardown",()=>{
  for(const id of [0,1]){
    const n=nodes.find(n=>n.name==="Sepang_Shuttle"+id);
    const cart=new THREE.Mesh();
    cart.name=n.name;
    cart.position.fromArray(n.translation);
    cart.userData=n.extras;
    assert.equal(n.extras.castShadow,false);
    assert.ok(n.extras.serviceLoop.every(p=>p.length===4 && Math.abs(p[3])<.2));
    const stage=createSepangAtmosphere(cart), before=cart.position.clone();
    stage.update(0,wx,false,false,false);
    stage.update(8000,wx,true,false,false);
    stage.update(8100,wx,false,true,false);
    assert.ok(cart.position.equals(before));
    let travel=0;
    for(let i=0;i<1200;i++){
      const prev=cart.position.clone();
      stage.update(9000+i*100,wx,false,false,false);
      const delta=cart.position.distanceTo(prev);
      assert.ok(delta>.1 && delta<.44);
      travel+=delta;
    }
    assert.ok(travel>300);
    stage.dispose();
    assert.ok(cart.position.equals(before));
  }
});
