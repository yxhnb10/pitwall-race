import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Emit the scoring edges and the visible paint from one geometry. These lines
// are authored for the in-game layouts, including the joins beside the pit lane.
const root = path.resolve(import.meta.dirname, "..");
const dest = path.resolve(root, "../racewall/white-line-layouts.json");
const catalog = JSON.parse(readFileSync(dest, "utf8"));
const digest = buffer => createHash("sha256").update(buffer).digest("hex");
const round = v => Number(v.toFixed(5));
const mix = (a, b, t) => a + (b - a) * t;
for (const id of ["sepang_practice", "spa_francorchamps_practice"]) {
  const dirname = path.join(root, id);
  const bytes = readFileSync(path.join(dirname, "track_data.json"));
  const { metadata, samples } = JSON.parse(bytes);
  const lengthM = metadata.lengthMeters;
  const source = [...samples, { ...samples[0], s: lengthM }];
  assert(source[0].s === 0 && source.at(-2).s < lengthM);
  const bands = [], left = [], right = [];
  const gauge = metadata.latProfileOffsets;
  let i = 0;
  const height = (r, d) => {
    const b = gauge.findIndex(x => x >= d);
    if (b <= 0) return b === 0 ? r.yProf[0] : r.yProf.at(-1);
    return mix(r.yProf[b - 1], r.yProf[b], (d - gauge[b - 1]) / (gauge[b] - gauge[b - 1]));
  };
  // Use an even step with a closing sample, so the spatial paint has no seam.
  const divisions = Math.ceil(lengthM / 1.5);
  for (let n = 0; n <= divisions; n++) {
    const s = n * lengthM / divisions;
    while (i + 2 < source.length && s >= source[i + 1].s) i++;
    const a = source[i], b = source[i + 1];
    const f = (s - a.s) / (b.s - a.s);
    const p = a.p.map((v, axis) => mix(v, b.p[axis], f));
    const tx = mix(a.t[0], b.t[0], f), tz = mix(a.t[2], b.t[2], f), mag = Math.hypot(tx, tz);
    const width = round(mix(a.w, b.w, f) / 2 - .045);
    assert(width > 3 && width < 13 && mag > .5);
    for (const [d, edge] of [[-width, left], [width, right]]) {
      edge.push([round(s), round(p[0] - d * tz / mag),
        round(mix(height(a, d), height(b, d), f)), round(p[2] + d * tx / mag)]);
    }
    if (n < divisions) bands.push([round(s), width, width]);
  }
  catalog.layouts[id] = {
    lengthM, geometrySha256: digest(bytes), meshSha256: digest(readFileSync(path.join(dirname, id + ".glb"))),
    markingNodes: [], paintedSamples: { left: 0, right: 0 },
    authoredLinks: { left: [[0, lengthM]], right: [[0, lengthM]] },
    authoredLinkPoints: { left: [left], right: [right] }, samples: bands,
  };
}
const serialized = JSON.stringify(catalog) + "\n";
if (process.argv.includes("--check")) assert.equal(readFileSync(dest, "utf8"), serialized);
else writeFileSync(dest, serialized);
