import assert from "node:assert/strict";
import { resolve } from "node:path";
import { loadSafetyLayouts } from "./race-safety.mjs";
import { issueSafetyCar, safetyCarStatus } from "./safety-car.mjs";

if (!process.argv[2]) throw Error("Usage: node racewall/verify-safety-car-overrun.mjs <release>");
const layouts = loadSafetyLayouts(resolve(process.argv[2], "web"));
const time = 123456;
function sample(layout, distance) {
  const wrap = x => ((x % layout.length) + layout.length) % layout.length;
  const s = wrap(distance), points = layout.samples;
  const i = points.findIndex(p => p.s > s);
  const b = points[i === -1 ? 0 : i];
  const a = points[i > 0 ? i - 1 : points.length - 1];
  const f = wrap(s - a.s) / wrap(b.s - a.s);
  return { s, pos: a.p.map((x, i) => x + (b.p[i] - x) * f) };
}

function fixture(layout, at, offset, { drill = true, permitted = false } = {}) {
  const trackPos = sample(layout, at + offset);
  const driver = { id: "ai_1", identity: { name: "AI 01" }, motion: { ...trackPos, speed: 99, t: time },
    progress: { distM: layout.length + at + offset, laps: 1 }, ws: { readyState: 1 } };
  const room = { layout, length: layout.length, outAt: 0, flag: "green", timed: false, book: { reports: {} },
    start: { grid: [driver.id], laps: 15 }, drivers: new Map([[driver.id, driver]]), drill, runner: { ws: { readyState: 1 } } };
  issueSafetyCar(room, "deploy", time);
  Object.assign(room.sc, { route: "track", roadM: at, speed: 22, phase: "collecting" });
  if (permitted) room.sc.wave.set(driver.id, { at: time, behind: true });
  const status = safetyCarStatus(room, time);
  return { status, row: status.drivers[0] };
}

const results = [];
for (const [name, layout] of Object.entries(layouts)) {
  for (const at of [0.25, layout.samples.find(p => p.s > 650).s, layout.length - .25]) {
    const on = fixture(layout, at, 0), behind = fixture(layout, at, -.5), crossed = fixture(layout, at, .5);
    const near = fixture(layout, at, 10), far = fixture(layout, at, 48.5), wave = fixture(layout, at, 3, { permitted: true });
    const human = fixture(layout, at, .5, { drill: false });
    assert.equal(behind.row.ahead, "sc");
    assert.equal(behind.row.gapM, .5);
    assert.equal(on.row.gapM, 0);
    assert.equal(crossed.row.ahead, "sc");
    assert.equal(crossed.row.gapM, -.5);
    assert.equal(crossed.row.targetKmh, behind.row.targetKmh);
    assert.equal(near.row.targetKmh, behind.row.targetKmh);
    assert(crossed.row.targetKmh < crossed.status.pose.speed, "P1 leaves room for SC to recover a safe gap");
    assert.equal(far.row.ahead, null, "a distant leader retains its previous race-pace target");
    assert.equal(wave.row.state, "wave-by", "an authorized pass keeps its own state");
    assert.equal(human.row.ahead, null, "human-driver advisory rules stay unchanged");
    for (const snapshot of [on, behind, near, far, wave, human]) assert.deepEqual(snapshot.status.pose, crossed.status.pose);
    results.push({ track: name, at, scKmh: crossed.status.pose.speed, beforeKmh: behind.row.targetKmh, afterKmh: crossed.row.targetKmh });
  }
}
assert(results.length > 0);
console.log(JSON.stringify({ ok: true, realCenterline: true, signedGapAcrossLapWrap: true, scPoseUnchanged: true, results }));
