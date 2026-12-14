// Offline authoring pass. All colliders, vertices, buffers, paint, textures and
// metadata are reused. Run this on the output of build-sepang-verges.py before pinning it.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const [input,output]=process.argv.slice(2);
assert(input && output && resolve(input)!==resolve(output), "Supply a source GLB and a separate output GLB.");
const digest=b=>createHash("sha256").update(b).digest("hex");
const source=readFileSync(input);
assert.equal(source.toString("ascii",0,4),"glTF");
assert.equal(source.readUInt32LE(4),2);
assert.equal(source.length,source.readUInt32LE(8));
assert.equal(source.toString("ascii",16,20),"JSON");
const end=20+source.readUInt32LE(12), data=source.subarray(end);
const model=JSON.parse(source.toString("utf8",20,end));
const applied=new Set();

// Linear albedos. Preserve the restrained seat, kerb, marker and warning-light colours.
// Metal has a much tighter highlight than the powder-coated roof or the concrete plinth.
function finish(names,roughness,metallic=0,rgb){
  for(const name of names.split(" ")){
    const mat=model.materials.find(m=>m.name==="Sepang_"+name);
    assert(mat&&!applied.has(name),name);
    const p=mat.pbrMetallicRoughness;
    p.roughnessFactor=roughness;
    p.metallicFactor=metallic;
    if(rgb)p.baseColorFactor=[...rgb,p.baseColorFactor[3]];
    applied.add(name);
  }
}
finish("Pit_Glass",.24,.32,[.048,.134,.18]);
finish("Pit_Glass_Band",.27,.27,[.122,.25,.308]);
finish("MarshalGlass WindowGlass PaddockGlass ParkingGlass",.25,.3);
finish("GantryMetal Steel BarrierSteel Barrier_Rail Mesh_Rail",.43,.58);
finish("FenceMetal FenceWire Dark_Steel SupportShutter CanopyBeam VenuePole",.54,.46);
finish("Pit_Trim PitWallCap Barrier_Top BarrierTop",.5,.24);
finish("PitWallConcrete",.93,0,[.425,.419,.39]);
finish("Concrete PaddockWall SeatDeck Pit_Back",.95);
finish("Membrane_Light",.68,0,[.81,.84,.829]);
finish("Membrane CanopyWhite VenueCanopy",.74);
finish("StandRoof PaddockRoof",.6,.21);
finish("Asphalt PitAsphalt PitMergeAsphalt VenueServiceRoad",.79);
finish("SharedTerrain",.97,0,[.064,.139,.049]);
finish("GrassL GrassR",.98,0,[.069,.149,.054]);
finish("GravelFine",.965,0,[.396,.316,.23]);
finish("PalmCrown PalmLight PalmLeaf ForestLight ForestMid ForestDark",.91);
finish("BarrierTyre TyreRubber",.96);
const json=Buffer.from(JSON.stringify(model));
const header=Buffer.from(source.subarray(0,20));
const padded=(json.length+3)&~3;
header.writeUInt32LE(20+padded+data.length,8);
header.writeUInt32LE(padded,12);
const out=Buffer.concat([header,json,Buffer.alloc(padded-json.length,32),data]);
const before=JSON.parse(source.toString("utf8",20,end)),after=JSON.parse(out.toString("utf8",20,20+padded));
for(const object of [before,after])for(const m of object.materials){
  if(!applied.has(m.name.slice(7))||!m.name.startsWith("Sepang_"))continue;
  const p=m.pbrMetallicRoughness;
  assert(p.baseColorFactor.every(c=>c>=0&&c<=1));
  delete p.roughnessFactor;delete p.metallicFactor;
  p.baseColorFactor=p.baseColorFactor.slice(3);
}
assert.deepEqual(before,after);
assert(data.equals(out.subarray(20+padded)));
writeFileSync(output,out);
console.log(JSON.stringify({materials:applied.size,meshes:model.meshes.length,original:digest(source),result:digest(out),
  binary:digest(data),sizeDifference:out.length-source.length}));
