import assert from "node:assert/strict";
import path from "node:path";
import { observePitService, pitServiceMs } from "./racewall/mandatory-pit.mjs";
import { loadSafetyLayouts, onContactSurface } from "./racewall/race-safety.mjs";

const layouts = loadSafetyLayouts(path.resolve(process.argv[2], "web"));
for (const [id, layout] of Object.entries(layouts)) {
  assert.equal(layout.serviceBoxes.length, 24, `${id}: service geometry covers the entire grid`);
  assert(layout.serviceBoxes.every((b, i, row) => b.off > layout.halfWidth && (!i || b.m > row[i - 1].m + 7)),
    `${id}: the authored service ribbon is separate from the narrow pit lane and bays remain ordered`);
  const box = layout.serviceBoxes[0], neighbor = layout.serviceBoxes[1];
  let now = 0;
  const push = (state, pos, speed = 0, crew = true, delta = 200, s) => {
    const motion = { pos, speed, t: now += delta, s };
    return observePitService(layout, 0, state, motion, crew, Number.isFinite(s) && onContactSurface(layout, motion));
  };
  const lane = (m, offset = 0) => {
    const row = layout.lane.find(p => p.at + p.length >= m);
    const f = (m - row.at) / row.length;
    return [row.a + row.dx * f - row.dz / row.length * offset, row.y + row.dy * f, row.b + row.dz * f + row.dx / row.length * offset];
  };
  const xy = item => [item.x, item.y, item.z];
  const approach = state => {
    for (let m = layout.start - 4; m < box.m - 3; m += 4) push(state, lane(m), 72);
    push(state, lane(box.m - 3), 22);
  };
  const leave = state => {
    for (let m = box.m + 3; m < layout.merge + 1; m += 4) push(state, lane(m), 72);
  };
  const still = (state, at, ms, speed = 0, crew = true) => {
    let credits = 0;
    for (let i = 0; i <= ms / 200; i++) credits += Number(push(state, at, speed, crew));
    return credits;
  };
  const clean = {};
  approach(clean);
  assert.equal(still(clean, xy(box), pitServiceMs - 200), 0, "brief stop receives no credit");
  assert.equal(push(clean, xy(box)), true, "minimum observed dwell credits one stop");
  assert.equal(still(clean, xy(box), 3000, 0, true), 0, "same visit cannot receive another credit");
  assert.equal(push(clean, xy(box), 0, true, 1300), false, "reconnect or silence keeps one-stop latch");
  leave(clean);
  approach(clean);
  assert.equal(still(clean, xy(box), 2500), 1, "a real outbound and return permits the next stop");
  assert.equal(clean.completed, 2);

  const lostExit = {};
  approach(lostExit);
  assert.equal(still(lostExit, xy(box), 2500), 1);
  const road = layout.samples.filter(sample => sample.s >= 1000 && sample.s <= 1020);
  assert(road.length >= 2);
  push(lostExit, road[0].p, 80, true, 11_000, road[0].s);
  assert.equal(lostExit.counted, true, "one isolated observation does not unlock the visit");
  push(lostExit, road[1].p, 80, true, 200, road[1].s);
  assert.equal(lostExit.counted, false, "continuous on-track evidence closes a visit whose exit packets were lost");
  assert.equal(still(lostExit, xy(box), 2600), 0, "re-arm alone does not establish a new pit entry");
  approach(lostExit);
  assert.equal(still(lostExit, xy(box), 2600), 1, "a separately witnessed entry after a lost exit can receive credit");
  assert.equal(lostExit.completed, 2);

  for (const [label, at, speed, crew] of [
    ["another driver's bay", xy(neighbor), 0, true],
    ["driving speed", xy(box), 8, true],
    ["crew closed under red", xy(box), 0, false],
    ["incorrect vertical deck", [box.x, box.y + 5, box.z], 0, true],
  ]) {
    const state = {};
    approach(state);
    assert.equal(still(state, at, 3000, speed, crew), 0, label);
  }
  assert.equal(still({}, xy(box), 3000), 0, "screens, stale data or teleport alone cannot enter the pit lane");
  const interrupted = {};
  approach(interrupted);
  assert.equal(still(interrupted, xy(box), 1200), 0);
  assert.equal(push(interrupted, xy(box), 0, true, 1700), false, "a stalled connection cannot complete dwell");
  assert.equal(still(interrupted, xy(box), 800), 0);
}

console.log("Mandatory stops: 24 assigned bays on each RISE layout, exact dwell, clean repeat, lost pit exit, wrong bay, motion, red, deck, teleport and reconnect verified.");
