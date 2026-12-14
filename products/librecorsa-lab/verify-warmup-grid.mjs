import assert from "node:assert/strict";
import path from "node:path";
import { loadSafetyLayouts, safetySample, warmupRows, warmupSample } from "./racewall/race-safety.mjs";

const layouts = loadSafetyLayouts(path.join(path.resolve(process.argv[2]), "web"));
const results = [];
for (const [id, layout] of Object.entries(layouts)) {
  const { grid: [slot, other], length } = layout;
  const pose = (target, along = 0, across = 0, heading = 0, speedKmh = 0) => {
    const sin = Math.sin(target.yawRad), cos = Math.cos(target.yawRad);
    const yaw = target.yawRad + heading;
    return { trackS: target.s + along, pos: [target.x + along * sin + across * cos, target.y, target.z + along * cos - across * sin],
      quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], speedKmh };
  };
  const road = (distance) => {
    const trackS = (slot.s + distance) % length;
    return { trackS, pos: layout.samples.find(s => s.s >= trackS).p, speedKmh: 86 };
  };
  const scenario = () => {
    let now = 100_000;
    const room = { layout, length, start: { grid: ["car"] }, warmup: { stage: "lap", releaseAt: now }, outAt: null };
    const driver = { id: "car" };
    return {
      send(sample, elapsed = 1000) { now += elapsed; safetySample(room, driver, sample, now); warmupSample(room, driver, now); },
      car(later = 0) { return warmupRows(room, [driver], now + later)[0]; },
    };
  };
  const edge = scenario();
  edge.send(pose(slot));
  for (let travel = 24; travel < length - 12; travel += 24) edge.send(road(travel));
  edge.send(pose(slot, -2.8, 1.15));
  assert.equal(edge.car().gridStatus, "ready", id + " parked at the edge of the grid marking");

  const gap = scenario();
  gap.send(pose(slot));
  for (let travel = 24; travel < length - 12; travel += 24) {
    if (travel === 840 || travel === 864) continue;
    gap.send(road(travel), travel === 888 ? 3000 : 1000);
  }
  gap.send(pose(slot));
  assert.equal(gap.car().gridReady, true, id + " one 3-second telemetry gap must not invalidate the completed lap");
  assert.equal(gap.car(2000).gridStatus, "telemetry", id + " a stale car cannot arm the lights");
  gap.send(pose(slot, 0, 0, 0, 7));
  assert.equal(gap.car().gridStatus, "stop", id + " still rolling");
  gap.send(pose(slot, 0, 0, Math.PI));
  assert.equal(gap.car().gridStatus, "heading", id + " facing the wrong direction");
  gap.send(pose(other));
  assert.equal(gap.car().gridStatus, "position", id + " parked in the wrong slot");
  gap.send(pose(slot, 0, -2));
  assert.equal(gap.car().gridStatus, "position", id + " parked outside the sides of the slot");
  gap.send(pose(slot, -2.5, -1.0));
  assert.equal(gap.car().gridReady, true, id + " parking again after a correction does not require a new lap");

  const incomplete = scenario();
  incomplete.send(pose(slot), 50_000);
  incomplete.send(road(895), 3000);
  incomplete.send(pose(slot, -2.5, 1.15));
  assert.equal(incomplete.car().gridReady, false, id + " cannot take a shortcut or stop without doing a warmup lap");

  const recovery = scenario();
  recovery.send(pose(slot));
  recovery.send(road(24));
  recovery.send(road(528), 9000);
  recovery.send(road(552));
  assert.equal(recovery.car().progress, 48, id + " resumes tracking without counting the missing segment");
  recovery.send(road(576));
  assert.equal(recovery.car().progress, 72, id + " local tracking keeps advancing after a long gap");
  results.push(id);
}
console.log("Warmup grid verified on " + results.join(", "));
