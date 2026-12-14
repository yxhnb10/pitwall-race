import assert from "node:assert/strict";
import test from "node:test";
import { createPracticeLaunch } from "./practice-launch.mjs";
import { inPit, loadSafetyLayouts, onContactSurface, practiceReturnSurface } from "./race-safety.mjs";

const length = 1000, radius = length / (2 * Math.PI);
const wrap = (s, l) => ((s % l) + l) % l;
function arc(s, side = 0) {
  const a = wrap(s, length) / radius, sin = Math.sin(a), cos = Math.cos(a);
  return { pos: [(radius + side) * sin, 0, radius - (radius + side) * cos], forward: [cos, sin], yawRad: Math.atan2(cos, sin) };
}
const geometry = { length, grid: [[994, -3], [986, 3], [970, -3], [811, 3]].map(([s, side]) => {
  const { pos: [x, y, z], yawRad } = arc(s, side);
  return { s, x, y, z, yawRad, side };
}) };

function fixture() {
  const exercise = createPracticeLaunch(geometry);
  let time = 10_000;
  const pose = (s, t, { side = 0, speed = 170, reverse = false, elevation = 0, ...extra } = {}) => {
    const { pos, forward } = arc(s, side);
    pos[1] = elevation;
    return { t, s: wrap(s, length), pos, speed, forward: reverse ? forward.map(n => -n) : forward, ...extra };
  };
  const sample = (s, { dt = 120, pitLane = false, onRoad = true, id = "one", ...opts } = {}) =>
    exercise.observe(id, pose(s, time += dt, opts), { onRoad, pitLane });
  const begin = id => exercise.begin(id ?? "one", pose(992, time), time + 60);
  const finish = (id = "one") => { begin(id); sample(998, { id }); return sample(2, { id }); };
  const drive = (from, to, id = "one") => {
    let out;
    for (let s = from; s < to; s += 8) out = sample(s, { id });
    return sample(to, { id }) ?? out;
  };
  const arrive = (index, id = "one") => {
    const slot = geometry.grid[index];
    drive(10, slot.s - 3, id);
    return slot;
  };
  function dwell(slot, { id = "one", count = 8, dt = 100, ...opts } = {}) {
    let out;
    for (let i = 0; i < count; i++) out = sample(slot.s, { dt, side: slot.side, speed: 0, id, ...opts });
    return out;
  }
  function launch(slot, id = "one") {
    let sawLaunching = false, out;
    for (let s = slot.s + 1; s <= length + 2; s += 2) {
      out = sample(s, { id, dt: 150, speed: 52, side: slot.side });
      sawLaunching ||= out?.phase === "launching";
    }
    assert.equal(sawLaunching, true);
    return out;
  }
  return { exercise, pose, sample, begin, finish, drive, arrive, dwell, launch, now: () => time };
}

test("authentic first crossing grants exactly one launch crossing after a genuine lap at any free bay", () => {
  for (const idx of [0, 1, 3]) {
    const f = fixture();
    assert.deepEqual(f.finish(), { phase: "return-to-grid" });
    const target = f.arrive(idx);
    assert.deepEqual(f.dwell(target, { count: 4 }), { phase: "return-to-grid" });
    assert.deepEqual(f.dwell(target), { phase: "ready", slot: idx + 1 });
    // The driver can remain stationary in Manual readiness before choosing to go.
    assert.deepEqual(f.dwell(target, { count: 220 }), { phase: "ready", slot: idx + 1 });
    assert.deepEqual(f.launch(target), { phase: "return-to-pit" });
    f.drive(10, 998);
    const violation = f.sample(2);
    assert.equal(violation.offence.reason, "extra-crossing");
    assert.equal(violation.phase, "penalized");
    assert.deepEqual(f.sample(8), violation, "penalty evidence remains available for audit retry");
  }
});

test("visible stationary cars block bays even before they qualify for the exercise", () => {
  const f = fixture();
  f.finish();
  const target = f.arrive(1);
  const occupant = () => ({ id: "another", motion: f.pose(target.s, f.now() + 1,
    { speed: 0, side: target.side, reverse: true }) });
  const all = f.exercise.grid(f.now(), [occupant()]);
  assert.equal(all.length, 4);
  assert.deepEqual(all.map(bay => bay.occupiedBy ?? null), [null, "another", null, null]);
  assert.deepEqual(f.dwell(target), { phase: "return-to-grid" });
  assert.equal(f.exercise.status("another"), null);
  f.sample(target.s, { side: target.side, speed: 0, dt: 1800 });
  assert.notEqual(f.exercise.grid(f.now())[1].occupiedBy, "another", "stale display pose releases the space");
  assert.deepEqual(f.dwell(target), { phase: "ready", slot: 2 });
});

test("AI reserves distinct free bays and a physically occupied space takes precedence", () => {
  const f = fixture(), { exercise } = f;
  for (const id of ["a", "b", "c", "pilot"]) {
    f.finish(id);
    f.drive(12, 760, id);
  }
  const lead = geometry.grid[0];
  const ai = id => ({ id, motion: f.pose(770, f.now(), { speed: 80 }) });
  const pilot = { id: "pilot", motion: f.pose(lead.s, f.now() + 1, { side: lead.side, speed: 0 }) };
  const fleet = [ai("a"), ai("b"), ai("c"), pilot];
  exercise.assignDrill(f.now(), fleet, d => d.id !== "pilot");
  assert.equal(exercise.drillStatus("pilot").target, undefined);
  const chosen = fleet.slice(0,3).map(d => exercise.drillStatus(d.id).target.slot);
  assert.deepEqual(chosen, [2,3,4]);
  assert.equal(exercise.grid(f.now())[0].occupiedBy, "pilot");
  const blocked = geometry.grid[1];
  // The pilot may choose an AI's provisional target before it arrives.
  exercise.assignDrill(f.now() + 20, [ai("a"), ai("b"), ai("c"), { ...pilot,
    motion: f.pose(blocked.s, f.now() + 20, { side: blocked.side, speed: 0 }) }], d => d.id !== "pilot");
  assert.equal(exercise.drillStatus("a").target.slot, 1);
  assert.equal(exercise.drillStatus("b").target.slot, 3);
  assert.equal(exercise.drillStatus("c").target.slot, 4);
});

test("proximity, stale dwell, garage placement, wrong heading and reverse movement never mint a launch", () => {
  const falseGrid = fixture();
  falseGrid.finish();
  const target = geometry.grid[0];
  falseGrid.sample(target.s, { side: target.side, dt: 3500, speed: 0 });
  assert.deepEqual(falseGrid.dwell(target), { phase: "return-to-grid" });

  const f = fixture();
  f.finish();
  f.arrive(0);
  for (const opts of [{ reverse: true }, { elevation: 6 }, { side: target.side + 2 }, { dt: 500 }]) {
    assert.deepEqual(f.dwell(target, opts), { phase: "return-to-grid" });
  }
  assert.deepEqual(f.dwell(target), { phase: "ready", slot: 1 });
  assert.deepEqual(f.sample(target.s - 3, { side: target.side, speed: 20 }), { phase: "return-to-grid" });
  f.sample(998, { speed: 70 });
  assert.equal(f.sample(2).offence.reason, "extra-crossing");
});

test("crossings without launch retain the clean-lap detection, including backwards and pre-flag movements", () => {
  const f = fixture();
  f.exercise.begin("one", f.pose(997, f.now()), f.now() + 500);
  assert.deepEqual(f.sample(3), { phase: "awaiting-finish" });
  assert.deepEqual(f.sample(998, { dt: 500 }), { phase: "awaiting-finish" });
  assert.deepEqual(f.sample(2), { phase: "return-to-grid" });
  f.sample(998, { dt: 500 });
  assert.deepEqual(f.sample(2), { phase: "return-to-grid" }, "jitter around the line does not complete another lap");
  f.drive(10, 998);
  assert.equal(f.sample(3).offence.reason, "extra-crossing");
});

test("forward travel after verified pit ingress results in one pit exit offence, even before the first line", () => {
  for (const phase of ["awaiting-finish", "return-to-grid", "return-to-pit"]) {
    const f = fixture();
    if (phase === "awaiting-finish") f.begin(); else f.finish();
    if (phase === "return-to-pit") {
      const target = f.arrive(0);
      f.dwell(target);
      f.launch(target);
    }
    const origin = phase === "awaiting-finish" ? 998 : 30;
    f.sample(origin);
    assert.deepEqual(f.sample(origin + 4, { pitLane: 0, speed: 45, side: 0 }), { phase: "pit-entered" });
    assert.deepEqual(f.sample(origin + 8, { pitLane: 4, speed: 55 }), { phase: "pit-entered" });
    assert.deepEqual(f.sample(origin + 12, { speed: 62 }), { phase: "pit-entered" }, "exit requires a coherent second road sample");
    const result = f.sample(origin + 16, { speed: 65 });
    assert.equal(result.offence.reason, "pit-exit");
    assert.deepEqual(f.sample(origin + 20), result);
  }
});

test("staying in the lane or parking is allowed; a connection gap cannot prove a pit exit or launch", () => {
  const f = fixture();
  f.finish();
  f.sample(10);
  f.sample(15, { pitLane: 25 });
  assert.deepEqual(f.sample(19, { pitLane: 29 }), { phase: "pit-entered" });
  assert.deepEqual(f.sample(19, { dt: 10_000, pitLane: 29, speed: 0 }), { phase: "pit-entered" });
  assert.deepEqual(f.sample(120, { dt: 4000 }), { phase: "pit-entered" });
  assert.deepEqual(f.sample(128), { phase: "pit-entered" });

  const launch = fixture();
  launch.finish();
  launch.dwell(launch.arrive(0));
  assert.equal(launch.sample(996, { side: -3, speed: 25 }).phase, "launching");
  assert.deepEqual(launch.sample(998, { side: -3, speed: 30, dt: 2000 }), { phase: "return-to-grid" });
  assert.equal(launch.sample(2, { side: -3, speed: 45 }).offence.reason, "extra-crossing");
});

test("drive through Short's actual pit-exit merge does not start a pit visit", { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
  const { rwanda_official_short: layout } = loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT);
  const overlap = layout.lane.find(segment => segment.at > layout.merge + 10);
  const roadS = layout.exitS - 6;
  const mergePose = { s: roadS, pos: [overlap.a, overlap.y, overlap.b] };
  assert(inPit(layout, mergePose.pos, mergePose.s, true) > layout.merge);
  assert.deepEqual(practiceReturnSurface(layout, mergePose), { pitLane: null, onRoad: true });
  const controlledLane = layout.lane.find(segment => segment.at > layout.start + 2);
  const entryPose = { s: layout.entryS, pos: [controlledLane.a, controlledLane.y, controlledLane.b] };
  const result = practiceReturnSurface(layout, entryPose);
  assert.equal(result.onRoad, false);
  assert(result.pitLane >= layout.start && result.pitLane < layout.merge);
});

test("authored full and short layouts expose every native launch bay with exact pose and short-window occupancy",
  { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
    for (const track of Object.values(loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT))) {
      const exercise = createPracticeLaunch(track), t = 4000;
      const markers = exercise.grid(t);
      assert.equal(markers.length, 24);
      for (const slot of [1, 12, 24]) {
        const { s, x, y, z, yawRad } = track.grid[slot - 1];
        assert.deepEqual(markers[slot - 1], { slot, s, x, y, z, yawRad });
        const parked = { id: `car-${slot}`, motion: { t, s, speed: 0, pos: [x, y, z] } };
        assert.equal(exercise.grid(t, [parked])[slot - 1].occupiedBy, parked.id);
      }
      assert.ok(exercise.grid(t + 2000).every(slot => !slot.occupiedBy));
    }
  });

test("authoritative road surface reaches the first and last grid bay and validates the launch around S0 on both layouts",
  { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
    for (const track of Object.values(loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT))) {
      const L = track.length;
      function nativePosition(s) {
        s = wrap(s, L);
        const next = Math.max(0, track.samples.findIndex(sample => sample.s >= s));
        const a = track.samples[(next - 1 + track.samples.length) % track.samples.length], b = track.samples[next];
        const f = wrap(s - a.s, L) / wrap(b.s - a.s, L);
        return a.p.map((v, i) => v + (b.p[i] - v) * f);
      }
      for (const index of [0, 23]) {
        const exercise = createPracticeLaunch(track), slot = track.grid[index];
        const forward = [Math.sin(slot.yawRad), Math.cos(slot.yawRad)], origin = [slot.x, slot.y, slot.z];
        let t = 10_000;
        const raw = (s, speed, pos = nativePosition(s)) => ({ t, s: wrap(s, L), speed, pos, forward });
        const send = (s, speed, pos, dt = 140) => {
          t += dt;
          const m = raw(s, speed, pos);
          assert.equal(onContactSurface(track, m), true, `${track.id} bay ${index + 1} s=${s}`);
          return exercise.observe("one", m, { onRoad: true });
        };
        exercise.begin("one", raw(L - 9, 80), t + 100);
        send(L - 3, 80);
        assert.equal(send(3, 80).phase, "return-to-grid");
        for (let s = 10; s < slot.s - 2; s += 9) send(s, 180);
        let state;
        for (let i = 0; i < 8; i++) state = send(slot.s, 0, origin, 100);
        assert.deepEqual(state, { phase: "ready", slot: index + 1 });
        const offset = origin.map((v, i) => v - nativePosition(slot.s)[i]);
        let launched = false;
        for (let d = 1; d <= L - slot.s + 3; d += 2) {
          const s = slot.s + d, scale = Math.max(0, 1 - d / 40);
          state = send(s, 52, nativePosition(s).map((v, i) => v + offset[i] * scale));
          launched ||= state.phase === "launching";
        }
        assert.equal(launched, true);
        assert.deepEqual(state, { phase: "return-to-pit" });
      }
    }
  });
