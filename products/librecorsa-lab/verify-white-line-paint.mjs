import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { whiteLinePaintHooks } from "./racewall/white-line-port.mjs";

const upstream = path.resolve(process.argv[2] ?? ".sites-runtime/librecorsa-study-20261127/port");
const require = createRequire(path.join(upstream, "package.json"));
const { build } = require("esbuild");
const fromUpstream = rel => readFileSync(path.join(upstream, rel), "utf8").replaceAll("\r\n", "\n");
const paintPath = path.join(import.meta.dirname, "racewall/white-line-paint.ts").replaceAll("\\", "/");
const layouts = JSON.parse(readFileSync(path.join(import.meta.dirname, "racewall/white-line-layouts.json"), "utf8")).layouts;
const patched = whiteLinePaintHooks((source, from, to) => {
  assert.equal(source.split(from).length, 2, `unique source anchor: ${from}`);
  return source.replace(from, to);
});
const scene = patched.scene(fromUpstream("src/lib/scene-builder.ts")
  .replace("  sceneGroup.add(fallbackGroup);", "  sceneGroup.add(fallbackGroup);\n  sceneGroup.add(pitwallMarkings);")
  .replace("  const seatRacingLine = (ground: GroundQuery) => {", "  const seatRacingLine = (ground: GroundQuery) => {\n    conformPitwallMarkings(pitwallMarkings, ground);"));
assert.match(scene, /conformPitwallMarkings\(pitwallMarkings, ground\);\s+conformWhiteLinePaint\(whiteLinePaint, ground\)/);
assert.match(scene, /disposeWhiteLinePaint: \(\) => disposeWhiteLinePaint\(whiteLinePaint\)/);
assert.match(patched.driver(fromUpstream("src/lib/drive-session.ts")), /floorSparks.dispose\(\);\s+builtCircuit.disposeWhiteLinePaint\(\);/);
const { outputFiles: [{ text }] } = await build({
  absWorkingDir: upstream,
  tsconfig: path.join(upstream, "tsconfig.json"),
  stdin: { resolveDir: upstream, contents: `
    export { buildWhiteLinePaint, conformWhiteLinePaint, disposeWhiteLinePaint } from ${JSON.stringify(paintPath)};
    export { getActiveTrackData, setActiveTrack } from "./src/lib/track-data.ts";
  ` },
  nodePaths: [path.join(upstream, "node_modules")],
  bundle: true, format: "esm", platform: "node", write: false,
});
const { buildWhiteLinePaint, conformWhiteLinePaint, disposeWhiteLinePaint, getActiveTrackData, setActiveTrack } =
  await import("data:text/javascript;base64," + Buffer.from(text).toString("base64"));
const results = {};

for (const [id, data] of Object.entries(layouts)) {
  setActiveTrack(id, JSON.parse(fromUpstream(`public/tracks/${id}/track_data.json`)));
  const track = getActiveTrackData();
  const group = buildWhiteLinePaint(track);
  assert.equal(group.name, "PitwallWhiteLinePaint");
  assert.equal(group.children.length, 1, "one paint batch and no nominal line reconstruction");
  const parent = group.clone(false);
  parent.add(group);
  const [mesh] = group.children;
  const { geometry, material } = mesh;
  assert.equal(material.color.getHex(), 0xe9e9e3);
  assert.equal(material.polygonOffset, true);
  assert.equal(mesh.castShadow, false);
  const p = geometry.getAttribute("position");
  let vertex = 0, index = 0, links = 0, maxOuterError = 0, maxWidthError = 0;
  for (const [side, sign] of [["left", -1], ["right", 1]]) {
    for (const line of data.authoredLinkPoints[side]) {
      const first = vertex;
      links++;
      for (const [s, x, y, z] of line) {
        const [dx, dz] = [p.getX(vertex + 1) - p.getX(vertex), p.getZ(vertex + 1) - p.getZ(vertex)];
        const { tangent } = track.getSampleAtDistance(s);
        maxOuterError = Math.max(maxOuterError, Math.hypot(p.getX(vertex) - x, p.getZ(vertex) - z));
        maxWidthError = Math.max(maxWidthError, Math.abs(Math.hypot(dx, dz) - .12));
        assert(Math.abs(p.getY(vertex) - (y + .028)) < .00005);
        assert(sign * (dx * tangent.z - dz * tangent.x) / Math.hypot(tangent.x, tangent.z) > .1198,
          "paint width is entirely inside the measured edge");
        if (vertex !== first) {
          assert.deepEqual(Array.from(geometry.index.array.slice(index, index + 6)),
            [vertex - 2, vertex - 1, vertex, vertex, vertex - 1, vertex + 1], "only connect neighboring points in a single link");
          index += 6;
        }
        vertex += 2;
      }
    }
  }
  assert.equal(p.count, vertex);
  assert.equal(geometry.index.count, index);
  assert(maxOuterError < .0001 && maxWidthError < .0002, "edge and width retain sub-millimeter precision");

  const originalY = Array.from({ length: vertex }, (_, i) => p.getY(i));
  let queried = 0;
  const ground = { query(_x, _z, up, hit) {
    const i = queried++ % vertex;
    hit.height = up - 1 + (i % 3 === 1 ? .21 : 2);
    return i % 3 !== 2;
  } };
  conformWhiteLinePaint(group, ground);
  conformWhiteLinePaint(group, ground);
  assert.equal(queried, vertex * 2);
  for (let i = 0; i < vertex; i++) {
    assert(Math.abs(p.getY(i) - originalY[i] - (i % 3 === 1 ? .21 : 0)) < .00005,
      "re-seating is idempotent and another deck or a missing hit cannot move the stripe");
  }

  const disposed = [];
  geometry.addEventListener("dispose", () => disposed.push("geometry"));
  material.addEventListener("dispose", () => disposed.push("material"));
  disposeWhiteLinePaint(group);
  disposeWhiteLinePaint(group);
  assert.deepEqual(disposed, ["geometry", "material"]);
  assert.equal(parent.children.length, 0);
  assert.equal(buildWhiteLinePaint({ ...track, id: "unverified-layout" }).children.length, 0);
  assert.equal(buildWhiteLinePaint({ ...track, totalLengthM: track.totalLengthM + 1 }).children.length, 0);
  results[id] = { links, vertices: vertex, triangles: index / 3, maxOuterErrorM: maxOuterError, maxWidthErrorM: maxWidthError };
}
console.log(JSON.stringify({ ok: true, renderer: results }, null, 2));
