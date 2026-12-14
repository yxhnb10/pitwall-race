import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const root = path.resolve(process.env.PITWALL_LC26_PORT || ".sites-runtime/librecorsa-study-20261127/port");
const req = createRequire(path.join(root,"package.json"));
const bytes = readFileSync(new URL("../practice-circuits/sepang_practice/sepang_practice.glb",import.meta.url));
const doc = JSON.parse(bytes.toString("utf8",20,20+bytes.readUInt32LE(12)));
const nodes = doc.nodes.find(n=>n.name==="Track_Model").children.map(i=>doc.nodes[i]);
const primitive = key => doc.meshes[nodes.find(n=>n.name==="Sepang_"+key).mesh].primitives[0];

test("Sepang weekend detail stays visual, with shared plant prototypes",()=>{
  for (const name of ["GarageCrew","PitEngineers","RaceOperations","SupporterFlags"]) {
    const mesh = primitive(name);
    const extra = nodes.find(n=>n.name==="Sepang_"+name).extras;
    assert.deepEqual(extra,{castShadow:false});
    const a = doc.accessors[mesh.attributes.POSITION];
    assert.equal(a.count,doc.accessors[mesh.attributes.COLOR_0].count);
    assert.ok(a.count>50);
  }
  for (const name of ["OilPalm","Understorey"]) {
    const batches=nodes.filter(n=>n.name.startsWith("Sepang_"+name+"_"));
    assert.equal(new Set(batches.map(n=>n.mesh)).size,1);
    let count=0;
    for (const n of batches) {
      const attr=n.extensions.EXT_mesh_gpu_instancing.attributes;
      const t=doc.accessors[attr.TRANSLATION];
      assert.equal(t.count,doc.accessors[attr.SCALE].count);
      assert.equal(t.count,doc.accessors[attr.ROTATION].count);
      assert.ok(t.min[1]>-100);
      count+=t.count;
    }
    assert.ok(count>80);
  }
});

test("Shared crowd UVs, LED rotation, late frames, old assets and teardown",()=>{
  const code=req("esbuild").buildSync({entryPoints:[path.join(import.meta.dirname,"sepang-weekend.ts")],
    platform:"node",format:"cjs",write:false,bundle:true});
  const mod={exports:{}};
  new Function("module","exports",code.outputFiles[0].text)(mod,mod.exports);
  const tex=()=>({offset:{y:0}});
  const crowd=tex(),screen=tex(),light=tex();
  const root={getObjectByName(name){
    const key=name.slice(7);
    const mat=doc.materials[primitive(key).material];
    return {material:{userData:mat.extras,map:key==="VideoBoard"?screen:crowd,emissiveMap:light}};
  }};
  const stage=mod.exports.createSepangWeekend(root);
  for(const t of [0,209,210,420,630,840,11999,12000,24000,36000,180000]){
    stage.update(t);
    assert.equal(crowd.offset.y,Math.floor(t/210)%4/4);
    assert.equal(screen.offset.y,Math.floor(t/12000)%3/3);
    assert.equal(light.offset.y,screen.offset.y);
  }
  stage.update(12200);
  stage.dispose();
  stage.update(24600);
  assert.deepEqual([crowd.offset.y,screen.offset.y,light.offset.y],[0,0,0]);
  mod.exports.createSepangWeekend({getObjectByName:()=>({material:{map:crowd}})}).update(420);
  assert.equal(crowd.offset.y,0);
});

