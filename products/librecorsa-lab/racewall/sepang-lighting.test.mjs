import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { sepangLightingPort } from "./sepang-lighting-port.mjs";

const root = path.resolve(process.env.PITWALL_LC26_PORT || ".sites-runtime/librecorsa-study-20261127/port");
const req = createRequire(path.join(root, "package.json"));
const source = name => readFileSync(path.join(root, "src/lib/render", name + ".ts"), "utf8").replaceAll("\r\n","\n");
const port = sepangLightingPort((text, a, b) => {
  assert.equal(text.split(a).length, 2, a);
  return text.replace(a,b);
});
const bytes = readFileSync(new URL("../practice-circuits/sepang_practice/sepang_practice.glb",import.meta.url));
const asset = JSON.parse(bytes.toString("utf8",20,20+bytes.readUInt32LE(12)));
const find = key => asset.nodes.find(n=>n.name === "Sepang_"+key);
const mesh = key => asset.meshes[find(key).mesh].primitives[0];

test("Sepang sky visibility, receiver geometry and moving shadows",()=>{
  for(const key of ["Membrane","Canopy","Pit_Back","RoofBrace","BeamFlange"]) assert.equal(find(key).extras.castShadow,true);
  for(const key of ["PaintRed","PaintWhite","Tyremarks"]) assert.equal(find(key).extras.castShadow,false);
  for(const key of ["Seats_Gold","GrandstandFans","PitDeck","Pit_Glass","PaintRed","PaintWhite"]) {
    const a=mesh(key).attributes;
    assert.equal(asset.accessors[a.COLOR_0].count,asset.accessors[a.POSITION].count);
    assert.equal(asset.accessors[a.COLOR_0].normalized,true);
  }
  assert.equal(asset.materials[mesh("Tyremarks").material].alphaMode,"BLEND");
});

test("Authored glass and roof retain PBR values, generic scans still use normal cleanup",()=>{
  const code=req("esbuild").buildSync({
    absWorkingDir:root,tsconfig:path.join(root,"tsconfig.json"),platform:"node",bundle:true,format:"cjs",
    write:false,external:["three"],stdin:{contents:port.material(source("scan-materials")),loader:"ts",resolveDir:path.join(root,"src/lib/render")}
  }).outputFiles[0].text;
  const mod={exports:{}};
  new Function("require","module","exports",code)(req,mod,mod.exports);
  const { MeshStandardMaterial }=req("three");
  for(const key of ["Pit_Glass","Chrome","Armco","Canopy","PaintWhite"]){
    const raw=asset.materials[mesh(key).material],p=raw.pbrMetallicRoughness;
    const m=new MeshStandardMaterial({name:raw.name,roughness:p.roughnessFactor,metalness:p.metallicFactor});
    m.userData=raw.extras;
    mod.exports.cleanScanMaterial(m);
    assert.deepEqual([m.roughness,m.metalness,m.envMapIntensity],[p.roughnessFactor,p.metallicFactor,raw.extras.pitwallSepangReflection]);
  }
  const plain=new MeshStandardMaterial({name:"Other_Glass",roughness:.25,metalness:.35});
  mod.exports.cleanScanMaterial(plain);
  assert.deepEqual([plain.roughness,plain.metalness],[.65,0]);
});

test("Clear, aerial, night and rain attenuation stays scoped to Sepang",()=>{
  const src=port.environment(source("golden-hour-environment"));
  const body=src.split("const syncFogDensity = () => {")[1].split("\n  };")[0];
  const compute=new Function("options","physicalSky","current","nightShareOf","FOG_DENSITY","const fog={};"+body+";return fog.density");
  const density=(sepangHaze,aerialActive=false,rain=0,night=0)=>compute({sepangHaze},{aerialActive},{rain,cloud:0,elevationDeg:2},()=>night,.00035);
  assert.equal(density(false),.00035);
  assert.equal(density(true),.001);
  assert(density(true,true)<density(true));
  assert(density(true,false,0,1)<density(true));
  assert.equal(density(true,false,1),density(false,false,1));
});

