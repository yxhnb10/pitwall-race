import assert from "node:assert/strict";
import test from "node:test";
import { loadSafetyLayouts } from "./race-safety.mjs";
import { issueSafetyCar, leagueSafetyCarLines, observeSafetyCar, safetyCarStatus, tickSafetyCar } from "./safety-car.mjs";

const length = 1000, radius = length / (Math.PI * 2);
const mod = s => ((s % length) + length) % length;
const road = s => [radius * Math.sin(s / radius), 0, radius * (1 - Math.cos(s / radius))];
const lane = [road(950), [0, 0, -3], road(50)].slice(0, -1).map((p, i) => {
  const q = i === 0 ? [0, 0, -3] : road(50), dx = q[0] - p[0], dz = q[2] - p[2];
  return { a: p[0], b: p[2], dx, dz, y: 0, dy: 0, length: Math.hypot(dx, dz), at: 0 };
});
lane[1].at = lane[0].length;
// Supply a third tiny surveyed segment as the native SC deploy gate requires.
const last = lane.at(-1), merge = last.at + last.length;
lane.push({ a: last.a + last.dx, b: last.b + last.dz, dx: .3, dz: .3, y: 0, dy: 0, length: Math.hypot(.3, .3), at: merge });
const layout = { length, entryS: 950, exitS: 50, start: 5, end: merge - 3, merge, laneLength: merge + lane.at(-1).length, pitKmh: 60, lane,
  samples: Array.from({ length: 200 }, (_, i) => ({ s: i * 5, p: road(i * 5), v: 250, w: 12 })) };

function fixture({ lappedOffset = length, staleLeader = false } = {}) {
  const ids = ["leader", "same-lap", "lapped"], events = [];
  const drivers = new Map(ids.map(id => [id, { id, ws: { readyState: 1 }, identity: { name: id } }]));
  const room = { length, layout, drivers, start: { laps: 30, grid: ids }, outAt: 0, flag: "green",
    book: { reports: {}, final: false, firstFinishMs: null }, drill: false };
  let t = 4000, leaderDist = 4910, lappedDist = leaderDist - lappedOffset - 32;
  assert.deepEqual(leagueSafetyCarLines(layout), { sc1: 950, control: 0, sc2: 50 });
  issueSafetyCar(room, "deploy", t);
  room.sc.route = "track";
  room.sc.phase = "collecting";
  function frame({ advance = 8, lappedAdvance = advance, lose = false, pit = false, offRoad = false } = {}) {
    t += lose ? 2900 : 340;
    leaderDist += advance; lappedDist += lappedAdvance;
    room.sc.roadM = leaderDist + 14;
    room.sc.speed = advance / .34;
    room.sc.updatedAt = t;
    for (const [index, dist] of [leaderDist, leaderDist - 16, lappedDist].entries()) {
      const driver = drivers.get(ids[index]), s = mod(dist);
      const speed = (index === 2 ? lappedAdvance : advance) / .34 * 3.6;
      driver.motion = { s, t: staleLeader && index === 0 ? t - 500 : t, pos: road(s), speed, pit: pit && index === 2 ? 50 : null };
      if (offRoad && index === 2) driver.motion.pos[1] = 40;
      // A counter artificially one lap low still isn't proof of being caught.
      driver.progress = { distM: dist, laps: Math.floor(dist / length) - Number(index === 1) };
    }
    for (const driver of drivers.values()) observeSafetyCar(room, driver);
    events.push(...tickSafetyCar(room, t));
    return safetyCarStatus(room, t);
  }
  function qualify() {
    for (let i = 0; i < 190; i++) {
      if (frame().canUnlap) return;
    }
  }
  function authorize() { return issueSafetyCar(room, "unlap", t); }
  function makePass() {
    for (let i = 0; i < 20; i++) {
      if (frame({ advance: 4, lappedAdvance: 12 }).drivers.find(row => row.id === "lapped").state === "unlap-return") return;
    }
    assert.fail("test driver did not pass the physical SC");
  }
  return { room, frame, authorize, qualify, makePass, events, t: () => t, state: () => safetyCarStatus(room, t),
    relativeToTail: () => mod(leaderDist - 16 - lappedDist) };
}

test("unlap is separately authorized only after physical gate qualification and true full-lap deficit", () => {
  const f = fixture();
  for (let i = 0; i < 45; i++) assert.equal(f.frame().canUnlap, false, "one SC1 crossing does not qualify");
  assert.throws(() => f.authorize(), { status: 409 });
  f.qualify();
  assert.equal(f.state().canUnlap, true);
  assert.equal(f.state().canWaveBy, false);
  const order = [...f.room.drivers.values()].map(d => [d.id, { ...d.progress }]);
  assert.equal(f.authorize(), "sc-unlap");
  assert.deepEqual(f.state().unlap, ["lapped"]);
  assert.deepEqual(f.state().waveBy, []);
  assert.equal(f.state().drivers.find(d => d.id === "lapped").state, "unlap-pass");
  assert.deepEqual([...f.room.drivers.values()].map(d => [d.id, d.progress]), order, "a permit never modifies race distance or laps");
  assert.throws(() => f.authorize(), { status: 409 }, "cannot grant duplicate permits");
  const sameLap = fixture({ lappedOffset: 0 });
  sameLap.qualify();
  assert.equal(sameLap.state().canUnlap, false, "a lap-counter wrap within the same physical lap must not qualify");
  const stale = fixture({ staleLeader: true });
  stale.qualify();
  assert.equal(stale.state().canUnlap, false, "leader motion too old for a same-time comparison");
});

test("passing the SC is distinct from a complete forward lap and observed tail rejoin", () => {
  const f = fixture();
  f.qualify(); f.authorize(); f.makePass();
  assert.deepEqual(f.state().unlap, ["lapped"]);
  assert.deepEqual(f.state().unlapComplete, []);
  for (let i = 0; i < 80; i++) {
    const state = f.frame({ advance: 4, lappedAdvance: 13 });
    assert.deepEqual(state.unlapComplete, [], "gate traversal alone, without tail rejoin, cannot complete");
  }
  for (let i = 0; i < 80 && f.state().unlap.length; i++) {
    f.frame({ advance: 4, lappedAdvance: f.relativeToTail() > 24 ? 13 : 4 });
  }
  assert.deepEqual(f.state().unlap, []);
  assert.deepEqual(f.state().unlapComplete, ["lapped"]);
  const completions = f.events.filter(e => e?.action === "sc-unlap-complete");
  assert.equal(completions.length, 1);
  const proof = completions[0], gates = Object.values(proof.lines);
  assert.deepEqual(Object.keys(proof.lines).sort(), ["control", "sc1", "sc2"]);
  assert(proof.passedAt < gates[0] && gates[0] < gates[1] && gates[1] < gates[2] && gates[2] <= proof.rejoinedAt);
  assert(proof.distanceM >= .84 * length);
  assert.equal(f.events.filter(e => e?.action === "sc-suspected-pass" && e.driver === "lapped").length, 0);
});

test("teleport, off-course motion and entry to pit do not complete an unlap; recall stays discretionary", () => {
  for (const options of [{ lappedAdvance: 480 }, { offRoad: true }, { pit: true }, { lose: true }]) {
    const f = fixture();
    f.qualify(); f.authorize(); f.makePass();
    f.frame(options);
    assert.deepEqual(f.state().unlap, []);
    assert.deepEqual(f.state().unlapComplete, []);
  }
  const f = fixture();
  f.qualify(); f.authorize();
  assert.equal(f.state().canCallIn, true, "Race Control retains recall while an unlap is outstanding");
  assert.equal(issueSafetyCar(f.room, "in-this-lap", f.t()), "sc-in-this-lap");
  assert.equal(f.state().phase, "in-this-lap");
  assert.deepEqual(f.state().unlap, []);
  assert.deepEqual(f.state().unlapComplete, []);
});

test("the two authored league SC timing boundaries are valid on both official layouts", { skip: !process.env.PITWALL_TEST_TRACKS_ROOT }, () => {
  const full = loadSafetyLayouts(process.env.PITWALL_TEST_TRACKS_ROOT);
  assert.deepEqual(leagueSafetyCarLines(full.rwanda_official), { sc1: 5641, control: 0, sc2: 345 });
  assert.deepEqual(leagueSafetyCarLines(full.rwanda_official_short), { sc1: 5086, control: 0, sc2: 346 });
  assert.equal(leagueSafetyCarLines({ ...full.rwanda_official, exitS: 1500 }), null, "invalid line location declines unlapping");
});
