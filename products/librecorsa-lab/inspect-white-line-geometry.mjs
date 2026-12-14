import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { extendedGridJSON } from "./racewall/official-grid.mjs";

const upstream = path.resolve(process.argv[2] ?? ".sites-runtime/librecorsa-study-20261127/port");
const { MeshoptDecoder } = createRequire(path.join(upstream, "package.json"))("meshoptimizer");
await MeshoptDecoder.ready;
const nodes = ["Track_Markings", "Track_Markings_Alt"];
const tracks = ["rwanda_official", "rwanda_official_short"];
const asset = path.join(upstream, "public/tracks", tracks[0], "rwanda_official.glb");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function paintQuads(glb) {
  assert.equal(glb.toString("ascii", 0, 4), "glTF");
  assert.equal(glb.readUInt32LE(4), 2);
  const jsonEnd = 20 + glb.readUInt32LE(12), doc = JSON.parse(glb.toString("utf8", 20, jsonEnd));
  const bin = glb.subarray(jsonEnd + 8);
  const cache = new Map();
  function view(id) {
    if (cache.has(id)) return cache.get(id);
    const m = doc.bufferViews[id], ext = m.extensions?.EXT_meshopt_compression;
    if (!ext) return bin.subarray(m.byteOffset ?? 0, (m.byteOffset ?? 0) + m.byteLength);
    assert.equal(ext.buffer, 0);
    const decoded = Buffer.alloc(ext.count * ext.byteStride), start = ext.byteOffset ?? 0;
    MeshoptDecoder.decodeGltfBuffer(decoded, ext.count, ext.byteStride,
      bin.subarray(start, start + ext.byteLength), ext.mode, ext.filter);
    cache.set(id, decoded);
    return decoded;
  }
  function points(id) {
    const a = doc.accessors[id], v = doc.bufferViews[a.bufferView];
    assert.equal(a.type, "VEC3");
    assert.equal(a.componentType, 5126);
    assert.equal(v.byteStride ?? 12, 12);
    const bytes = view(a.bufferView), offset = a.byteOffset ?? 0;
    return Array.from({ length: a.count }, (_, n) => [0, 4, 8].map(i => bytes.readFloatLE(offset + n * 12 + i)));
  }
  function indices(id) {
    const a = doc.accessors[id], bytes = view(a.bufferView), offset = a.byteOffset ?? 0;
    assert.equal(a.type, "SCALAR");
    assert.equal(a.componentType, 5123);
    return Array.from({ length: a.count }, (_, n) => bytes.readUInt16LE(offset + n * 2));
  }
  return nodes.flatMap(name => {
    const node = doc.nodes.find(n => n.name === name);
    assert(node && !["matrix", "translation", "rotation", "scale"].some(key => key in node) &&
      !doc.nodes.some(n => n.children?.includes(doc.nodes.indexOf(node))), name + " must use layout world coordinates");
    const { primitives } = doc.meshes[node.mesh];
    return primitives.flatMap(primitive => {
      assert.equal(doc.materials[primitive.material].name, "Paint_White");
      const p = points(primitive.attributes.POSITION), face = indices(primitive.indices);
      const parents = p.map((_, i) => i), root = i => parents[i] === i ? i : parents[i] = root(parents[i]);
      for (let i = 0; i < face.length; i += 3) {
        parents[root(face[i + 1])] = root(face[i]);
        parents[root(face[i + 2])] = root(face[i]);
      }
      const groups = new Map();
      for (let i = 0; i < face.length; i += 3) {
        const key = root(face[i]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(face.slice(i, i + 3));
      }
      return [...groups.values()].flatMap(faces => {
        const points = [...new Set(faces.flat())].map(i => p[i]);
        if (points.length !== 4 || faces.length !== 2) return [];
        const pairs = [];
        for (let i = 0; i < 3; i++) for (let j = i + 1; j < 4; j++) {
          pairs.push({ i, j, span: Math.hypot(points[i][0] - points[j][0], points[i][2] - points[j][2]) });
        }
        pairs.sort((a, b) => a.span - b.span);
        const [a,b,c] = pairs;
        if (a.span < .035 || b.span > .42 || c.span < .65 || c.span < 2.8 * b.span ||
            [a.i, a.j].some(i => i === b.i || i === b.j)) return [];
        const tx = (points[a.i][0] + points[a.j][0] - points[b.i][0] - points[b.j][0]) / 2;
        const tz = (points[a.i][2] + points[a.j][2] - points[b.i][2] - points[b.j][2]) / 2;
        const mag = Math.hypot(tx,tz);
        return [{ name, points, tx:tx / mag, tz:tz / mag, width:(a.span+b.span)/2, span:mag }];
      });
    });
  });
}

const bucketSize = 16;
function indexing(quads) {
  const buckets = new Map();
  for (const q of quads) {
    const xs = q.points.map(p=>p[0]), zs = q.points.map(p=>p[2]);
    for(let x=Math.floor(Math.min(...xs)/bucketSize);x<=Math.floor(Math.max(...xs)/bucketSize);x++) {
      for(let z=Math.floor(Math.min(...zs)/bucketSize);z<=Math.floor(Math.max(...zs)/bucketSize);z++) {
        const k=`${x},${z}`; if(!buckets.has(k))buckets.set(k,[]); buckets.get(k).push(q);
      }
    }
  }
  return buckets;
}

/** Linear course-spine interpolation used by both the cut trace and the link points. */
function layoutSample(track, s) {
  const { samples,metadata:{lengthMeters:length} }=track;
  let lo=0,hi=samples.length;
  while(lo<hi) {
    const mid=(lo+hi)>>>1;
    if(samples[mid].s<=s)lo=mid+1;else hi=mid;
  }
  const a=samples[Math.max(0,lo-1)],b=samples[lo]??{...samples[0],s:length};
  const f=(s-a.s)/(b.s-a.s||1),p=a.p.map((v,i)=>v+(b.p[i]-v)*f);
  const t=a.t.map((v,i)=>v+(b.t[i]-v)*f),m=Math.hypot(t[0],t[2]);
  return {p,tx:t[0]/m,tz:t[2]/m,width:a.w+(b.w-a.w)*f};
}

function scan(track, buckets, { step = 2, tolerance = .22, align = .90, ambiguity = .06 } = {}) {
  const { metadata: { lengthMeters: length } } = track;
  const result = [], magnitudes = [], nodes = {};
  for (let s=0;s<length;s+=step) {
    const {p,tx,tz,width}=layoutSample(track,s);
    const cx=Math.floor(p[0]/bucketSize),cz=Math.floor(p[2]/bucketSize);
    const candidates = new Set();
    for(let x=cx-1;x<=cx+1;x++) for(let z=cz-1;z<=cz+1;z++) {
      for (const quad of buckets.get(`${x},${z}`)??[]) candidates.add(quad);
    }
    const edges=[[],[]];
    for(const q of candidates) {
      if(Math.abs(q.tx*tx+q.tz*tz)<align) continue;
      const points=q.points.map(([x,y,z])=>[(x-p[0])*tx+(z-p[2])*tz, (z-p[2])*tx-(x-p[0])*tz,y-p[1]]);
      const hits=[];
      // All vertex pairs includes the polygon diagonals, whose intersections
      // are internal. The two extreme intersections still come from its edges.
      for(let i=0;i<3;i++) for(let j=i+1;j<4;j++) {
        const a=points[i],b=points[j];
        if(a[0]*b[0]>0 || Math.abs(a[0]-b[0])<1e-10) continue;
        const t=a[0]/(a[0]-b[0]);
        hits.push([a[1]+t*(b[1]-a[1]),a[2]+t*(b[2]-a[2])]);
      }
      if(hits.length<2) continue;
      hits.sort((a,b)=>a[0]-b[0]);
      const a=hits[0],b=hits.at(-1), span=b[0]-a[0], middle=(a[0]+b[0])/2;
      const outer=middle<0?-a[0]:b[0], error=Math.abs(outer-width/2);
      if(span<.03||span>.47||error>tolerance||Math.abs(a[1])>2.8||Math.abs(b[1])>2.8)continue;
      edges[middle<0?0:1].push({outer,error,name:q.name,span});
    }
    const choose = list => {
      list.sort((a,b)=>a.error-b.error);
      if(!list[0]) return null;
      // Adjacent triangulated quads can share an edge. Distinct nearby lines
      // of similar plausibility are unknown instead of choosing the wrong layout.
      if (list.slice(1).some(item => item.error-list[0].error<ambiguity && Math.abs(item.outer-list[0].outer)>.09)) return null;
      nodes[list[0].name]=(nodes[list[0].name]??0)+1;
      magnitudes.push(list[0].outer-width/2);
      return list[0].outer;
    };
    result.push([s,...edges.map(choose)]);
  }
  return { result, magnitudes, nodes };
}
function missing(samples, side, spacing) {
  const gaps=[];
  for(const item of samples) if(item[side]===null) {
    const s=item[0],previous=gaps.at(-1);
    if(previous&&s===previous[1]+spacing)previous[1]=s;
    else gaps.push([s,s]);
  }
  return gaps;
}

function boundaryHeight(track, side, s) {
  const { metadata:{lengthMeters:length}, boundaries }=track;
  const path=boundaries[side], spacing=boundaries.spacingM;
  assert(path?.length&&spacing>0,"authored road boundary has heights for link overlay");
  const i=Math.min(path.length-1,Math.floor(s/spacing)), next=(i+1)%path.length;
  const f=(s-i*spacing)/(next===0?length-i*spacing:spacing);
  return path[i][1]+(path[next][1]-path[i][1])*f;
}

/** Missing marks become explicit new white lines, not an invisible scoring fallback. */
function completeEdge(trace, track, step) {
  const samples=trace.map(row=>row.slice()),authoredLinks={left:[],right:[]},authoredLinkPoints={left:[],right:[]};
  for(const [side,j,sign] of [["left",1,-1],["right",2,1]]) for(const [from,to] of missing(trace,j,step)) {
    assert(from>0 && to<trace.at(-1)[0], `${side} missing paint wraps the control line; author an explicit link before building`);
    const i=(from-step)/step,k=(to+step)/step;
    const start=trace[i][j],end=trace[k][j],lo=trace[i][0],hi=trace[k][0];
    assert(Number.isFinite(start) && Number.isFinite(end) && hi-lo<=140,`${side} link ${lo}–${hi} lacks close painted anchors`);
    const a=start-layoutSample(track,lo).width/2,b=end-layoutSample(track,hi).width/2;
    const points=[];
    for(let n=i;n<=k;n++) {
      const s=trace[n][0], {p,tx,tz,width}=layoutSample(track,s);
      const offset=n===i?start:n===k?end:width/2+a+(b-a)*(s-lo)/(hi-lo);
      assert(Number.isFinite(offset)&&Math.abs(offset-width/2)<=.23,"link follows the authored layout's own road");
      samples[n][j]=offset;
      const x=p[0]-sign*tz*offset,z=p[2]+sign*tx*offset,y=boundaryHeight(track,side,s);
      assert(Math.abs(((z-p[2])*tx-(x-p[0])*tz)-sign*offset)<1e-6,"world boundary matches scoring cut");
      if(points.length) {
        const prior=points.at(-1),ratio=Math.hypot(x-prior[1],z-prior[3])/step;
        assert(ratio>.55&&ratio<1.60,"link has continuous forward geometry");
      }
      points.push([s,x,y,z]);
    }
    assert.equal(samples[i][j],trace[i][j],"measured entry anchor unchanged");
    assert.equal(samples[k][j],trace[k][j],"measured exit anchor unchanged");
    authoredLinks[side].push([lo,hi]);
    authoredLinkPoints[side].push(points.map(([s,...p])=>[s,...p.map(v=>Number(v.toFixed(3)))]));
  }
  assert(samples.every((row,i)=>row[0]===i*step&&row.slice(1).every(n=>Number.isFinite(n)&&n>0)),"white boundary covers a full lap");
  return {samples,authoredLinks,authoredLinkPoints};
}

const glb=readFileSync(asset), quads=paintQuads(glb), grid=indexing(quads);
const diagnostics = { meshSha256:sha(glb), quads:quads.length, maxQuadSpan:Math.max(...quads.map(q=>q.span)),
  meshes:Object.fromEntries(nodes.map(n=>[n,quads.filter(q=>q.name===n).length])), layouts:{} };
const output = { version: 1, reference: "Outer edge of native Paint_White; missing paint completed by explicit authored white links, horizontal metres from layout spine",
  stepM: 2, layouts: {} };
for(const id of tracks) {
  const adjusted=extendedGridJSON(path.join(upstream,"public/tracks",id,"track_data.json"));
  const track=JSON.parse(adjusted);
  const {result,magnitudes,nodes}=scan(track,grid);
  const relaxed = scan(track,grid,{tolerance:1.4,align:.75,ambiguity:0}).result;
  const interleaved = scan(track,grid,{step:1}).result;
  magnitudes.sort((a,b)=>a-b);
  const span = (f) => magnitudes[Math.floor(f*(magnitudes.length-1))];
  const lengthM=track.metadata.lengthMeters,geometrySha256=sha(adjusted);
  const coverage=result.map(row=>row.slice(1).map(value=>value!==null));
  const covered=[1,2].map(side=>coverage.filter(found=>found[side-1]).length);
  const completed=completeEdge(result,track,2);
  const interpolation=[],interiorDrops=[];
  for (const [s,...limits] of interleaved) if(s%2===1 && s<result.at(-1)[0]) {
    const lo=result[(s-1)/2],hi=result[(s+1)/2];
    limits.forEach((actual,i)=>{
      if(lo[i+1]===null||hi[i+1]===null)return;
      if(actual===null)interiorDrops.push([s,i===0?"left":"right"]);
      else interpolation.push(Math.abs(actual-(lo[i+1]+hi[i+1])/2));
    });
  }
  interpolation.sort((a,b)=>a-b);
  const errors={compared:interpolation.length,p95:interpolation[Math.floor((interpolation.length-1)*.95)],maximum:interpolation.at(-1),interiorDrops};
  assert(errors.p95<.04&&errors.maximum<.16,"between-node white boundary matches independently sampled native paint");
  const qa={lengthM,geometrySha256,samples:result.length,covered,nodes,
    leftMissing:missing(result,1,2),rightMissing:missing(result,2,2),sample:result[0],
    evenRelaxedMissing:[missing(relaxed,1,2),missing(relaxed,2,2)],outerOffsetFromRoadEdgeM:[0,.05,.5,.95,1].map(span),
    authoredLinks:completed.authoredLinks,interleavedPaintResidualM:errors};
  diagnostics.layouts[id]=qa;
  output.layouts[id]={lengthM,geometrySha256,meshSha256:diagnostics.meshSha256,markingNodes:Object.keys(nodes).sort(),
    paintedSamples:{left:covered[0],right:covered[1]},authoredLinks:completed.authoredLinks,authoredLinkPoints:completed.authoredLinkPoints,
    samples:completed.samples.map(([s,...offsets])=>[s,...offsets.map(value=>Number(value.toFixed(3)))])};
}
const serialized=JSON.stringify(output)+"\n";
if(process.argv[3]==="--verify") {
  const saved = JSON.parse(readFileSync(new URL("./racewall/white-line-layouts.json",import.meta.url),"utf8"));
  saved.layouts = Object.fromEntries(tracks.map(id => [id, saved.layouts[id]]));
  assert.deepEqual(saved, output,
    "checked-in boundary must agree with exact paint geometry and visible authored links");
} else if(process.argv[3]) writeFileSync(path.resolve(process.argv[3]),serialized);
console.log(JSON.stringify(diagnostics,null,2));
