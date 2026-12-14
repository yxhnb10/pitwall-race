import assert from "node:assert/strict";
import test from "node:test";
import { inPit, loadSafetyLayouts, onContactSurface } from "./race-safety.mjs";
import { createStewardEvidence, createStewardPenalties } from "./steward-penalties.mjs";

const layout = { length: 1000, entryS: 930, exitS: 120, start: 40, end: 265, merge: 285, halfWidth: 2.25,
  lane: [{ a: 0, b: 0, dx: 300, dz: 0, at: 0, length: 300, y: 0, dy: 0 }],
  serviceBoxes: [{ x: 125, y: 0, z: 6, m: 125, sin: 1, cos: 0, off: 6 },
    { x: 136, y: 0, z: 6, m: 136, sin: 1, cos: 0, off: 6 }] };
const driver = "one";
function penaltyFixture(kind, { remainingLaps = 7, finished = false } = {}) {
  const book = createStewardPenalties(), initial = 3000;
  let t = initial;
  book.issue({ id: "decision", driver, kind, at: t, reason: "recorded by steward" }, { remainingLaps, finished });
  function sample(x, { z = 0, y = 0, speed = 49, s = (945 + x * .49) % 1000, dt = 330,
    flag = "green", onRoad = false, workActive = false, index = 0, held = false } = {}) {
    t += dt;
    return book.observe(driver, { layout, index, motion: { t, s, pos: [x, y, z], speed }, flag, workActive, onRoad, held });
  }
  function travel(from, to, opts = {}) {
    let x = from;
    for (; x < to; x += 4) sample(x, opts);
    return sample(to, opts);
  }
  function intoBox(x = 125) {
    travel(20, x - 2);
    sample(x - 1, { z: 1.4, speed: 15 });
    sample(x, { z: 3.2, speed: 15 });
    sample(x, { z: 4.6, speed: 13 });
    sample(x, { z: 6, speed: 12 });
  }
  function dwell(ms, opts = {}) {
    sample(opts.x ?? 125, { z: 6, speed: 0, ...opts, dt: 200 });
    for (let elapsed = 0; elapsed < ms; elapsed += 200) sample(opts.x ?? 125,
      { z: 6, speed: 0, ...opts, dt: Math.min(200, ms - elapsed) });
  }
  function fromBox(x = 125, opts = {}) {
    sample(x, { z: 4.6, speed: 12, ...opts });
    sample(x, { z: 3.2, speed: 12, ...opts });
    sample(x + 1, { z: 1.4, speed: 15, ...opts });
    travel(x + 3, 284, opts);
  }
  function crossLine(flag) {
    // Use real consecutive motion at the gate, and reset the per-lap guard far from it.
    sample(-23, { s: 400, z: 20, onRoad: true, dt: 5000, flag });
    sample(-20, { s: 405, z: 20, onRoad: true, flag });
    sample(-11, { s: 995, z: 20, onRoad: true, dt: 5000, flag });
    sample(-7, { s: 999, z: 20, onRoad: true, flag });
    sample(-3, { s: 3, z: 20, onRoad: true, flag });
    sample(3, { s: 9, z: 20, onRoad: true, flag });
  }
  return { book, sample, travel, intoBox, dwell, fromBox, crossLine, row: () => book.rows(driver)[0] };
}

test("a time penalty is provisionally included, then served before normal pit work", () => {
  const f = penaltyFixture("plus5");
  assert.equal(f.book.seconds(driver), 5);
  assert.deepEqual(f.book.active(driver), { id: "decision", kind: "plus5", holdMs: 5000, crewBlocked: true });
  f.intoBox();
  f.dwell(4800);
  assert.equal(f.row().status, "serving");
  assert.equal(f.book.active(driver).holdMs, 200);
  f.sample(125, { z: 6, speed: 0, dt: 200 });
  assert.equal(f.row().status, "served");
  assert.equal(f.book.active(driver), null);
  assert.equal(f.book.needsObservation(driver), true, "served in the stall, keep observing this visit until exit");
  assert.equal(f.book.seconds(driver), 0);
  f.fromBox(125, { workActive: true });
  assert.equal(f.book.needsObservation(driver), false, "observed exit cleans up the completed visit");
  assert.equal(f.book.finish(driver).length, 0);
  assert.equal(f.row().status, "served");
});

test("a penalty after a served visit takes effect once the first exit is observed", () => {
  const f = penaltyFixture("plus5");
  f.intoBox(); f.dwell(5000);
  assert.equal(f.book.active(driver), null);
  f.book.issue({ id: "new", driver, kind: "plus10", at: 3500, reason: "later decision" });
  assert.equal(f.book.active(driver), null, "new penalty does not block the crew on an already-cleared visit");
  f.fromBox();
  assert.equal(f.book.needsObservation(driver), true);
  assert.equal(f.book.active(driver)?.kind, "plus10");
  f.sample(20, { dt: 3000 });
  f.intoBox(); f.dwell(10000);
  assert.deepEqual(f.book.rows(driver).map(row => row.status), ["served", "served"]);
});

test("stacked time penalties need the entire quiet stationary hold", () => {
  const f = penaltyFixture("plus5");
  f.book.issue({ id: "next", driver, kind: "plus10", at: 3001, reason: "second decision" });
  f.intoBox();
  f.dwell(14000);
  assert.equal(f.book.active(driver).holdMs, 1000);
  assert.equal(f.book.seconds(driver), 15);
  for (let k = 0; k < 5; k++) f.sample(125, { z: 6, speed: 0, dt: 200 });
  assert.deepEqual(f.book.rows(driver).map(r => r.status), ["served", "served"]);
});

test("a telemetry stall during a verified stationary time penalty restarts the hold in the same box", () => {
  const f = penaltyFixture("plus5");
  f.intoBox(); f.dwell(4400);
  assert.equal(f.book.active(driver).holdMs, 600);
  f.sample(125, { z: 6, speed: 0, dt: 900 });
  assert.equal(f.row().status, "serving");
  assert.equal(f.book.active(driver).holdMs, 5000);
  assert.equal(f.book.seconds(driver), 5);
  f.dwell(4800);
  assert.equal(f.row().status, "served");
  assert.equal(f.book.seconds(driver), 0);
});

test("wrong boxes, absent work evidence, early work, motion gaps and red return can never serve", () => {
  for (const mode of ["wrong-box", "unknown", "early-work", "gap", "red"]) {
    const f = penaltyFixture("plus5");
    const x = mode === "wrong-box" ? 136 : 125;
    f.intoBox(x);
    if (mode === "early-work") f.dwell(700, { workActive: true });
    if (mode === "gap") f.sample(x, { z: 6, speed: 0, dt: 2500 });
    if (mode === "red") f.sample(x, { z: 6, speed: 0, held: true, flag: "red" });
    const work = mode === "unknown" ? null : false;
    f.dwell(6000, { x, workActive: work });
    f.fromBox(x);
    assert.equal(f.book.seconds(driver), 5, mode);
    assert.equal(f.book.finish(driver)[0].status, "post-race", mode);
    if (mode === "early-work") assert.equal(f.row().issue, "crew-work");
  }
});

test("stop-and-go needs ten observed seconds at the assigned box plus the full exit, crew stays barred until exit", () => {
  const f = penaltyFixture("stop-go");
  f.intoBox();
  f.dwell(10000);
  assert.equal(f.row().status, "serving");
  assert.deepEqual(f.book.active(driver), { id: "decision", kind: "stop-go", holdMs: 0, crewBlocked: true });
  f.fromBox();
  assert.equal(f.row().status, "served");
  assert.equal(f.book.active(driver), null);
  const early = penaltyFixture("stop-go");
  early.intoBox(); early.dwell(9800); early.fromBox();
  assert.equal(early.row().status, "pending");
  assert.equal(early.row().issue, "hold-incomplete");
});

test("drive-through needs both authentic gates, uninterrupted forward motion and no stop", () => {
  const clean = penaltyFixture("drive-through");
  clean.travel(20, 205);
  assert.equal(clean.row().status, "serving");
  clean.travel(209, 284);
  assert.equal(clean.row().status, "served");
  const stopped = penaltyFixture("drive-through");
  stopped.travel(20, 100);
  for (let i = 0; i < 5; i++) stopped.sample(100, { speed: 0, dt: 200 });
  stopped.travel(104, 284);
  assert.equal(stopped.row().issue, "stopped-drive-through");
  const invalid = penaltyFixture("drive-through");
  invalid.travel(20, 63);
  invalid.sample(277);
  invalid.sample(284);
  assert.equal(invalid.row().status, "pending");
  for (const flag of ["sc", "vsc"]) {
    const barred = penaltyFixture("drive-through");
    barred.travel(20, 284, { flag });
    assert.equal(barred.row().status, "pending");
  }
  const alreadyIn = penaltyFixture("drive-through");
  alreadyIn.travel(20, 65);
  alreadyIn.travel(69, 284, { flag: "vsc" });
  assert.equal(alreadyIn.row().status, "served");
});

test("SC/VSC exclude crossings, two green laps are allowed and a third marks review", () => {
  const f = penaltyFixture("drive-through");
  for (const flag of ["green", "vsc", "sc", "green"]) f.crossLine(flag);
  assert.equal(f.row().crossings, 2);
  assert.equal(f.row().status, "pending");
  for (const s of [999, 3, 999, 5]) f.sample(-2, { s, z: 20, onRoad: true });
  assert.equal(f.row().crossings, 2, "oscillation across the gate cannot add laps");
  f.crossLine("green");
  assert.equal(f.row().crossings, 3);
  assert.equal(f.row().status, "overdue");
  assert.equal(f.book.seconds(driver), 0, "early noncompliance is for a steward decision, not an automatic late conversion");
});

test("late/post-race conversion and rollback preserve exact score arithmetic", () => {
  for (const [kind, seconds] of [["drive-through", 20], ["stop-go", 30]]) {
    const f = penaltyFixture(kind, { remainingLaps: 3 });
    assert.equal(f.book.active(driver), null);
    assert.equal(f.row().status, "post-race");
    assert.equal(f.book.seconds(driver), seconds);
    assert.equal(f.book.remove("decision"), true);
    assert.equal(f.book.seconds(driver), 0);
  }
  const f = penaltyFixture("plus10", { finished: true });
  assert.equal(f.row().status, "post-race");
  assert.equal(f.book.seconds(driver), 10);
  const retired = penaltyFixture("stop-go");
  assert.equal(retired.book.finish(driver, { retired: true })[0].status, "lapsed");
  assert.equal(retired.book.seconds(driver), 0);
});

function pass(evidence, flag, { zone = "S2", secondZone = zone, lane = null, sky = 0, reset = false, t0 = 4500 } = {}) {
  const append = (id, x, t, z, y, activeZone, speed) => evidence.observe({ id, length: 1000,
    motion: { t, s: 250 + x, pos: [x, y, z], speed, pit: lane === id ? 30 : null }, flag, zone: activeZone,
    epoch: 2000, onRoad: true });
  for (let i = 0; i <= 10; i++) {
    const t = t0 + 100 * i;
    append("a", 3.2 * i + (reset && i >= 5 ? 30 : 0), t, 0, sky, zone, 115);
    append("b", 9 + 1.35 * i, t + 22, 1, 0, secondZone, 49);
  }
}
test("only continuous, spatially close overtakes within the same restriction generate evidence", () => {
  for (const [flag, kind] of [["green", "yellow-pass"], ["vsc", "vsc-pass"]]) {
    const evidence = createStewardEvidence();
    pass(evidence, flag);
    const rows = evidence.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, kind);
    assert.equal(rows[0].detail.overtakerId, "a");
    assert.equal(rows[0].detail.passedId, "b");
    assert.equal(rows[0].zone, flag === "vsc" ? null : "S2");
    assert.equal(rows[0].drivers[0].sampleAt, rows[0].drivers[1].sampleAt);
    rows[0].drivers[0].position[0] = 999;
    assert.notEqual(evidence.rows()[0].drivers[0].position[0], 999);
  }
  for (const opts of [{ zone: null }, { secondZone: "S1" }, { lane: "a" }, { sky: 6 }, { reset: true }]) {
    const evidence = createStewardEvidence();
    pass(evidence, "green", opts);
    assert.deepEqual(evidence.rows(), [], JSON.stringify(opts));
  }
});

test("VSC pass detection excludes both being passed in the pit lane and overtaking from the pit lane", () => {
  for (const lane of ["a", "b"]) {
    const evidence = createStewardEvidence();
    pass(evidence, "vsc", { lane });
    assert.deepEqual(evidence.rows(), []);
  }
});

test("VSC distinguishes a surveyed pit-lane pass from an overtake next to that lane", { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
  for (const track of Object.values(loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT))) {
    const pathMeters = (track.exitS - track.entryS + track.length) % track.length;
    const append = (evidence, id, s, t, speed, inLane) => {
      let pos;
      if (inLane) {
        const m = (s - track.entryS + track.length) % track.length / pathMeters * track.merge;
        const lane = track.lane.find(row => row.at + row.length >= m);
        const f = (m - lane.at) / lane.length;
        pos = [lane.a + lane.dx * f, lane.y + lane.dy * f, lane.b + lane.dz * f];
      } else {
        const next = track.samples.findIndex(row => row.s >= s);
        const a = track.samples[next - 1], b = track.samples[next], f = (s - a.s) / (b.s - a.s);
        pos = a.p.map((v, i) => v + (b.p[i] - v) * f);
      }
      const pit = inPit(track, pos, s), motion = { t, s, pos, speed, pit };
      const onRoad = onContactSurface(track, motion);
      assert.equal(pit != null, inLane, track.id);
      assert.equal(onRoad, !inLane, track.id);
      evidence.observe({ id, length: track.length, motion, flag: "vsc", epoch: 2000, onRoad });
    };
    for (const pitEntry of [Infinity, 0, 4]) {
      const evidence = createStewardEvidence();
      for (let i = 0; i <= 10; i++) {
        const t = 4500 + 100 * i;
        append(evidence, "road", 100 + 3.2 * i, t, 115, false);
        append(evidence, "passed", 109 + 1.35 * i, t + 22, 49, i >= pitEntry);
      }
      assert.deepEqual(evidence.rows().map(row => row.kind), pitEntry === Infinity ? ["vsc-pass"] : [], track.id);
    }
  }
});

test("steward trajectories preserve the actual, asynchronously sampled overtake and clone its points", () => {
  const evidence = createStewardEvidence();
  const source = new Map([["a", new Map()], ["b", new Map()]]);
  for (let i = 0; i <= 78; i++) {
    for (const id of source.keys()) {
      const isA = id === "a", t = 4200 + 32 * i + (isA ? 0 : 7), x = isA ? i * 1.2 : 16 + i * .5;
      const motion = { t, s: 250 + x, pos: [x, 0, isA ? 0 : 1], speed: isA ? 135 : 56, pit: null };
      source.get(id).set(t, motion);
      evidence.observe({ id, length: 1000, motion, flag: "vsc", epoch: 4000, onRoad: true });
    }
  }
  const [row] = evidence.rows();
  assert.equal(row.detail.overtakerId, "a");
  assert.equal(row.detail.passedId, "b");
  const { trace } = row;
  assert(trace.beforeAt < trace.reversalAt && trace.reversalAt < trace.afterAt);
  assert.equal(trace.afterAt, row.at);
  for (const driver of trace.drivers) {
    assert(driver.samples.length > 2 && driver.samples.length <= 12);
    const times = driver.samples.map(sample => sample.sampleAt);
    assert.deepEqual(times, [...new Set(times)].sort((a, b) => a - b));
    assert(times[0] <= trace.beforeAt && times.at(-1) >= trace.reversalAt);
    for (const sample of driver.samples) {
      const original = source.get(driver.id).get(sample.sampleAt);
      assert(original, "each chart point must originate in that driver's source samples");
      assert.equal(sample.trackS, Math.round(original.s * 100) / 100);
      assert.equal(sample.position[0], Math.round(original.pos[0] * 100) / 100);
      assert.equal(sample.speedKmh, original.speed);
    }
  }
  trace.drivers[0].samples[0].position[0] = 999;
  assert.notEqual(evidence.rows()[0].trace.drivers[0].samples[0].position[0], 999);
});

test("collision evidence is time-bounded, deduplicated and has no automatic verdict", () => {
  const evidence = createStewardEvidence();
  const driverSet = t => ["a", "b"].map((id, i) => ({ id, motion: { t: t - i * 45, pos: [i, 0, 2], s: 3 + i, speed: 120 } }));
  assert.equal(evidence.recordContact({ id: "position-only", at: 1000, flag: "green", drivers: driverSet(1000), closingMs: 0 }), null);
  assert.equal(evidence.recordContact({ id: "old", at: 1500, flag: "green", drivers: driverSet(1000), closingMs: 8 }), null);
  for (let i = 0; i < 100; i++) {
    const at = 2000 + i * 100;
    const frame = { id: "contact-" + i, at, flag: "green", drivers: driverSet(at), closingMs: 8.123 };
    assert.equal(evidence.recordContact(frame)?.detail.closingMs, 8.12);
    assert.equal(evidence.recordContact(frame), null);
  }
  const rows = evidence.rows();
  assert.equal(rows.length, 72);
  assert.equal(rows.at(-1).kind, "collision");
  assert.equal(Object.hasOwn(rows.at(-1), "culprit"), false);
  assert.equal(rows[0].trace.version, 1);
  assert(rows.at(-1).trace.drivers.every(driver => driver.samples.length <= 12));
});

test("official authored pit geometry proves a full drive-through on both layouts", { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
  for (const road of Object.values(loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT))) {
    const book = createStewardPenalties();
    book.issue({ id: "drive", driver, kind: "drive-through", at: 10 });
    let t = 20;
    for (let m = Math.max(0, road.start - 17); m <= road.merge; m += 3) {
      const lane = road.lane.find(row => row.at + row.length >= m) ?? road.lane.at(-1);
      const f = (m - lane.at) / lane.length, trackAlong = (road.exitS - road.entryS + road.length) % road.length;
      const s = (road.entryS + trackAlong * m / road.merge) % road.length;
      const pos = [lane.a + lane.dx * f, lane.y + lane.dy * f, lane.b + lane.dz * f];
      book.observe(driver, { layout: road, index: 0, motion: { t, pos, s, speed: 60 }, flag: "green", workActive: false });
      t += 180;
    }
    assert.equal(book.rows(driver)[0].status, "served", road.id);
  }
});
