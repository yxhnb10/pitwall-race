import assert from "node:assert/strict";
import test from "node:test";
import { freshMs, inPit } from "./race-safety.mjs";
import { issueSafetyCar, observeSafetyCar, safetyCarStatus, tickSafetyCar } from "./safety-car.mjs";

const length = 1000, radius = length / (2 * Math.PI);
const wrap = s => ((s % length) + length) % length;
const road = s => [radius * Math.sin(s / radius), 0, radius * (1 - Math.cos(s / radius))];
const pitPath = [road(950), [0, 0, -5], [25, 0, -6], road(50)];
let laneLength = 0;
const lane = pitPath.slice(1).map(([x, , z], i) => {
  const [a, y, b] = pitPath[i], dx = x - a, dz = z - b;
  const part = { a, b, dx, dz, y, dy: 0, at: laneLength, length: Math.hypot(dx, dz) };
  laneLength += part.length;
  return part;
});
const layout = { length, entryS: 950, exitS: 50, start: 5, end: laneLength - 6, merge: laneLength, laneLength, pitKmh: 80, halfWidth: 1.5, lane,
  samples: Array.from({ length: 200 }, (_, i) => ({ s: i * 5, p: road(i * 5), v: 220, w: 12 })) };
const [leader, early, tail] = ["ai_2", "ai_3", "ai_1"];

function createFixture({ enter = true, drill = true } = {}) {
  const grid = [leader, early, tail], drivers = new Map(grid.map(id => [id, { id, identity: { name: id }, ws: { readyState: 1 } }]));
  const room = { length, layout, drivers, start: { laps: 3, grid }, outAt: 1, flag: "green", drill,
    runner: { ws: { readyState: 1 } }, book: { reports: {}, final: false, firstFinishMs: null } };
  const events = [];
  let now = 10_000;
  function sample(id, distM, extra = {}) {
    const s = wrap(distM), driver = drivers.get(id);
    driver.motion = { s, t: now, speed: 135, pos: road(s), pit: null, ...extra };
    // Deliberately keep classification and the physical gate as distinct data.
    driver.progress = { distM, laps: Math.floor(distM / length) };
    observeSafetyCar(room, driver);
  }
  function frame(at, entries = []) {
    now = at;
    for (const args of entries) sample(...args);
    events.push(...tickSafetyCar(room, now));
    return safetyCarStatus(room, now);
  }
  sample(leader, 936);
  sample(early, 922);
  sample(tail, 910);
  assert.equal(issueSafetyCar(room, "deploy", now), "sc-deploy");
  // Place the SC just before its real lane branch with a real recall already
  // issued. The normal tick, rather than the fixture, sets `atPit` on entry.
  Object.assign(room.sc, { route: "track", phase: "collecting", roadM: 900, speed: 18 });
  assert.equal(issueSafetyCar(room, "in-this-lap", now), "sc-in-this-lap");
  assert.equal(room.sc.restartLeader, leader);
  if (enter) {
    room.sc.roadM = 949.9;
    sample(leader, 960);
    sample(early, 951);
    sample(tail, 935);
    const entered = frame(10_100);
    assert.equal(entered.route, "enter");
    assert.equal(room.sc.atPit, 10_100);
  }
  return { room, frame, events, observed: id => room.sc.observed.get(id), row: id => safetyCarStatus(room, now)?.drivers.find(r => r.id === id) };
}

for (const drill of [false, true]) {
  test(`SC restart holds each ${drill ? "AI" : "official"} car behind the next car on track`, () => {
    const f = createFixture({ drill });
    const pos = pitPath[2], pit = inPit(layout, pos, 974);
    assert(pit > layout.start && pit < layout.end);
    assert.equal(inPit(layout, road(995), 995), null, "the same track distance alone cannot confer the pit exemption");
    f.frame(10_300, [[leader, 1010], [early, 995], [tail, 983]]);
    assert.equal(f.row(tail).ahead, early);
    f.frame(10_500, [[leader, 1017], [early, 997, { speed: 45, pos, pit }], [tail, 992]]);
    assert.equal(f.row(early).state, "pit");
    assert.equal(f.row(tail).ahead, leader);
    assert.equal(f.row(tail).state, "hold");
    assert.equal(f.room.flag, "sc");
    assert.deepEqual(f.room.sc.order, [leader, early, tail], "pit traffic does not rewrite the frozen restart order");
  });
}

test("when the recall leader pits, the next driver remains held behind the physical safety car", () => {
  const f = createFixture({ enter: false });
  const pos = pitPath[2], pit = inPit(layout, pos, 887);
  assert(pit > layout.start && pit < layout.end);
  const view = f.frame(10_200, [[leader, 887, { speed: 45, pos, pit }], [early, 868], [tail, 851]]);
  assert.equal(view.route, "track");
  assert.equal(f.row(early).ahead, "sc");
  assert.equal(f.row(early).state, "hold");
  assert(f.row(early).targetKmh > 0);
  assert.equal(f.row(tail).ahead, early);
});

test("a follower legitimately across the line after SC pit entry releases on green without waiting an extra lap", () => {
  const f = createFixture();
  f.frame(10_300, [[leader, 980], [early, 992], [tail, 958]]);
  const pending = f.frame(10_600, [[leader, 994], [early, 1003], [tail, 976]]);
  assert.equal(pending.phase, "restart");
  assert.equal(f.room.flag, "sc");
  assert.equal(f.row(early).state, "hold", "a follower's earlier crossing cannot turn the race green");
  const earlyCross = f.observed(early).line;
  assert(earlyCross > f.room.sc.atPit);
  const green = f.frame(10_900, [[leader, 1005], [early, 1014], [tail, 984]]);
  assert.equal(f.room.flag, "green");
  assert(green.releaseAt > earlyCross);
  assert.equal(f.row(leader).state, "clear");
  assert.equal(f.row(early).state, "clear", "valid post-entry crossing must not require another full lap");
  assert.equal(f.row(tail).state, "hold", "an un-crossed car stays under restart rules");
  assert.equal(f.frame(11_200, [[leader, 1015], [early, 1024], [tail, 993]]).phase, "restart");
  assert.equal(f.frame(11_500, [[leader, 1025], [early, 1034], [tail, 1004]]), null, "all cars cleared after a valid tail crossing");
  assert.deepEqual(f.events.filter(e => typeof e === "string"), ["sc-restart", "sc-green", "sc-clear"]);
});

const invalidCases = {
  "stale position pair": { before: 990, after: 1002, wait: freshMs + 10 },
  "position jump": { before: 990, after: 1160 },
  "away from the measured road": { before: 990, after: 1001, extra: { pos: [1, 12, 0] } },
  "moving on a different road at the same claimed S coordinates": {
    before: 990, after: 1002,
    beforeExtra: { pos: road(990).map((v, i) => i === 2 ? v + 50 : v) },
    extra: { pos: road(2).map((v, i) => i === 2 ? v + 50 : v) },
  },
  "parallel pit lane": { before: 990, after: 1002, beforeExtra: { pit: 20 }, extra: { pit: 24 } },
  "reverse crossing": { before: 1003, after: 991 },
};
for (const [name, { before, after, wait = 300, beforeExtra, extra }] of Object.entries(invalidCases)) {
  test(`green retains the follower restriction after ${name}`, () => {
    const f = createFixture();
    const t = 10_300 + wait;
    f.frame(10_300, [[leader, 980], [early, before, beforeExtra], [tail, 958]]);
    f.frame(t, [[leader, 994], [early, after, extra], [tail, 972]]);
    assert.equal(f.observed(early).line, undefined);
    const view = f.frame(t + 300, [[leader, 1005], [tail, 984]]);
    assert.equal(f.room.flag, "green");
    assert.equal(view.drivers.find(r => r.id === early)?.cleared, false, "counted progress alone cannot release the car");
    assert.equal(f.row(tail).state, "hold");
  });
}

test("an otherwise valid crossing from before the physical pit-branch entry cannot clear a follower", () => {
  const f = createFixture();
  // Keep the real entry time from the SC model while submitting valid track
  // packets with sample times bracketing a prior crossing.
  f.frame(10_200, [[early, 997, { t: 10_010 }]]);
  f.frame(10_300, [[leader, 983], [early, 1004, { t: 10_090 }], [tail, 965]]);
  assert(f.observed(early).line < f.room.sc.atPit);
  f.frame(10_600, [[leader, 993], [early, 1020], [tail, 979]]);
  f.frame(10_900, [[leader, 1004], [early, 1030], [tail, 989]]);
  assert.equal(f.room.flag, "green");
  assert.equal(f.row(early).state, "hold");
});

test("a leader's invalid crossing does not release the field even when a follower crossed properly", () => {
  const f = createFixture();
  f.frame(10_300, [[leader, 980], [early, 992], [tail, 958]]);
  f.frame(10_600, [[leader, 994], [early, 1003], [tail, 976]]);
  f.frame(10_900, [[leader, 1075], [early, 1014], [tail, 984]]);
  assert.equal(f.room.flag, "sc");
  assert.equal(f.observed(leader).line, undefined);
  assert.equal(f.row(early).state, "hold");
});
