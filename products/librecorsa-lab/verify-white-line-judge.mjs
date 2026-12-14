import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.argv[2]) throw new Error("Usage: node verify-white-line-judge.mjs /path/to/release [proof.json] [backend]");
const release = path.resolve(process.argv[2]), web = path.join(release, "web");
const output = path.resolve(process.argv[3] ?? path.join(release, "white-line-judge-result.json"));
const backend = path.resolve(process.argv[4] ?? fileURLToPath(new URL("./racewall/", import.meta.url)));
const fromBackend = name => import(pathToFileURL(path.join(backend, name)));
const [{ inPit, loadSafetyLayouts }, { judgeWhiteLine, whiteLineProfile }] = await Promise.all([
  fromBackend("race-safety.mjs"), fromBackend("white-line-judge.mjs"),
]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const mesh = sha256(readFileSync(path.join(web, "tracks", "rwanda_official", "rwanda_official.glb")));
const tracks = Object.values(loadSafetyLayouts(web));
const liveryCases = [["lc26", "soft"], ["lc25", "medium"], ["amg-gt3", "soft"]];
const legal = { outside: false, wheelsOutside: 0 }, allOut = { outside: true, wheelsOutside: 4 };
const result = { ok: true, release, backend, meshSha256: mesh, trackCount: tracks.length, layouts: {} };

function pose(s, pos, yaw) {
  return { trackS: s, pos,
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], forward: [Math.sin(yaw), Math.cos(yaw)] };
}
function add(p, direction, metres, extraY = 0) {
  return [p[0] + direction[0] * metres, p[1] + extraY, p[2] + direction[2] * metres];
}
function centres(nodes, side) {
  const sign = side === "left" ? -1 : 1;
  return nodes.flatMap(link => link.slice(2, -2).map(([s, x, y, z], i) => {
    const first = link[i], end = link[i + 4], dx = end[1] - first[1], dz = end[3] - first[3];
    const span = Math.hypot(dx, dz);
    const tx = dx / span, tz = dz / span;
    const outside = [-tz * sign, 0, tx * sign];
    const points = link.slice(i, i + 5);
    const deviation = Math.max(...points.map(pt => Math.abs((pt[1] - x) * outside[0] + (pt[3] - z) * outside[2])));
    return { s, p: [x, y, z], outside, yaw: Math.atan2(tx, tz), deviation, span };
  })).filter(ref => ref.span >= 7.4);
}

// Independent local oracle. The surveyed white GLB gives the actual outside
// edge in world coordinates. Project the rectangular tyre patches on the
// outward normal of an 8m near-straight stripe. No judge results are used to
// select the points or to establish each tyre's distance from white paint.
function patchThresholds(spec, ref, yaw, steer) {
  const [ox, , oz] = ref.outside, carForward = ox * Math.sin(yaw) + oz * Math.cos(yaw);
  const carLeft = ox * Math.cos(yaw) - oz * Math.sin(yaw);
  return spec.wheels.map(([x, z, width, halfLength, turns]) => {
    const angle = turns ? steer : 0, c = Math.cos(angle), s = Math.sin(angle);
    const halfPatch = width / 2 * Math.abs(carLeft * c - carForward * s) +
      halfLength * Math.abs(carLeft * s + carForward * c);
    return halfPatch - carLeft * x - carForward * z;
  }).sort((a, b) => a - b);
}

function closest(layout, point) {
  let best = Infinity, sample = null;
  for (const candidate of layout.samples) {
    const d = Math.hypot(point[0] - candidate.p[0], point[2] - candidate.p[2], (point[1] - candidate.p[1]) * .707);
    if (d < best) { best = d; sample = candidate; }
  }
  return { distance: best, sample };
}

for (const layout of tracks) {
  const { id, whiteLines } = layout;
  assert(whiteLines && whiteLines.meshSha256 === mesh, `${id}: matches its immutable real painted mesh`);
  assert.equal(whiteLineProfile(id, layout.length, "0".repeat(64)), null, `${id}: fail closed for a different geometry`);
  const coverage = { geometrySha256: layout.geometrySha256, paintedSideChecks: {}, branches: {}, pit: {} };
  result.layouts[id] = coverage;
  for (const side of ["left", "right"]) {
    const refs = centres(whiteLines.authoredLinkPoints[side], side)
      .filter(ref => inPit(layout, ref.p, ref.s, true) === null).sort((a, b) => a.deviation - b.deviation);
    const flat = refs[0], curved = refs.at(-1);
    assert(flat?.deviation < .003, `${id} ${side}: independent edge chord within 3mm`);
    const cases = [];
    for (const [vehicle, compound] of liveryCases) {
      const spec = wire.raceTyreSpec(vehicle, compound);
      assert(spec?.wheels.length === 4, `native tyre footprint: ${vehicle} ${compound}`);
      for (const steer of [0, .16]) {
        const yaw = flat.yaw + .31;
        const thresholds = patchThresholds(spec, flat, yaw, steer), outer = thresholds.at(-1);
        const packet = offset => ({ ...pose(flat.s, add(flat.p, flat.outside, offset, spec.cgHeight), yaw), steerAngle: steer });
        const positions = [thresholds[0] - .1, ...thresholds.slice(1).map((v, i) => (v + thresholds[i]) / 2), outer + .07];
        const counts = positions.map((offset, count) => {
          const expected = { outside: count === 4, wheelsOutside: count }, p = packet(offset);
          assert.deepEqual(judgeWhiteLine(layout, p, spec), expected, `${id} ${side} ${vehicle} (${steer}): ${count} tyres`);
          const { quat, ...drillPose } = p;
          assert.deepEqual(judgeWhiteLine(layout, drillPose, spec), expected, `${id} ${side} ${vehicle}: heading-only drill pose`);
          return count;
        });
        for (const overlap of [.02, 0]) assert.deepEqual(judgeWhiteLine(layout, packet(outer - overlap), spec),
          { outside: false, wheelsOutside: 3 }, `${id} ${side} ${vehicle}: last tyre touching paint is legal`);
        assert.deepEqual(judgeWhiteLine(layout, packet(outer + .02), spec), allOut, `${id} ${side} ${vehicle}: 20mm fully clear`);
        cases.push({ vehicle, compound, steer, counts, sliverMm: 20, edgeTouchLegal: true, clearMm: 20 });
      }
    }
    const spec = wire.raceTyreSpec("lc26", "soft"), onCurve = closest(layout, curved.p).sample;
    assert(curved.deviation >= .02 || flat.deviation < .001, "authored curve coverage is selected from actual painted links");
    assert.deepEqual(judgeWhiteLine(layout, pose(onCurve.s, add(onCurve.p, [0, 0, 0], 0, spec.cgHeight),
      Math.atan2(onCurve.t[0], onCurve.t[2])), spec), legal, `${id} ${side}: center of authored section`);
    assert.deepEqual(judgeWhiteLine(layout, pose(curved.s, add(curved.p, curved.outside, 3, spec.cgHeight), curved.yaw), spec),
      allOut, `${id} ${side}: retaining the correct branch around bend or taper`);
    coverage.paintedSideChecks[side] = { straightStationM: flat.s, maxChordDeviationMm: flat.deviation * 1000,
      curvedStationM: curved.s, curvedChordDeviationMm: curved.deviation * 1000, cases };
  }

  const spec = wire.raceTyreSpec("lc26", "soft");
  const sibling = tracks.find(track => track !== layout);
  const branch = layout.samples.find(p => p.s === (id.endsWith("_short") ? 2665 : 3195));
  const nearby = closest(sibling, branch.p);
  assert(nearby.distance >= 10 && nearby.distance < 13 && Math.abs(nearby.sample.p[1] - branch.p[1]) < 2,
    `${id}: genuine neighbor branch on the same deck`);
  const location = (station, p, y = spec.cgHeight) => pose(station, add(p.p, [0, 0, 0], 0, y), Math.atan2(p.t[0], p.t[2]));
  assert.deepEqual(judgeWhiteLine(layout, location(branch.s, branch), spec), legal);
  assert.deepEqual(judgeWhiteLine(sibling, location(nearby.sample.s, nearby.sample), spec), legal);
  assert.deepEqual(judgeWhiteLine(layout, location(branch.s, nearby.sample), spec), allOut, "only current layout's road is legal");
  assert.equal(judgeWhiteLine(layout, location(branch.s, branch, spec.cgHeight + 45), spec), null, "wrong deck must remain unknown");
  coverage.branches = { ownStationM: branch.s, otherTrack: sibling.id, otherStationM: nearby.sample.s,
    segmentSeparationM: nearby.distance, ownLegal: true, alternateAllOut: true, wrongDeckUnknown: true };

  const lane = layout.lane.find(row => row.at > layout.start + 40 && row.at < layout.end - 40);
  const lanePoint = [lane.a + .5 * lane.dx, lane.y + .5 * lane.dy, lane.b + .5 * lane.dz];
  const laneS = closest(layout, lanePoint).sample.s;
  const lanePose = pose(laneS, add(lanePoint, [0, 0, 0], 0, spec.cgHeight), Math.atan2(lane.dx, lane.dz));
  assert(inPit(layout, lanePose.pos, laneS) !== null, `${id}: real occupied speed-limited pit corridor`);
  assert.deepEqual(judgeWhiteLine(layout, lanePose, spec), allOut, `${id}: pit must be exempted by the relay before this geometric judgement`);
  const box = layout.serviceBoxes[0], point = [box.x, box.y, box.z], boxS = closest(layout, point).sample.s;
  assert.deepEqual(judgeWhiteLine(layout, pose(boxS, add(point, [0, 0, 0], 0, spec.cgHeight), Math.atan2(box.sin, box.cos)), spec), allOut);
  coverage.pit = { laneStationM: laneS, firstBoxStationM: boxS, laneAndStallOutsideMainPaint: true,
    note: "Geometry only. Pit exemption is adjudicated by relay visit and service-box logic." };
}

writeFileSync(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok: true, tracks: Object.keys(result.layouts), cases: liveryCases.length * tracks.length * 2 * 2,
  proof: output }));
