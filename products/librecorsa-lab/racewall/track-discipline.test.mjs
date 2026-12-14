import assert from "node:assert/strict";
import test from "node:test";
import { createTrackDiscipline } from "./track-discipline.mjs";

const unflagged = strikes => ({ strikes, flag: null });
const repair = (remainingLaps, repairStatus = "required", strikes = 0) => ({
  strikes, flag: "black-orange", remainingLaps, repairStatus,
});
const dsq = { type: "disqualified", flag: "black", reason: "repair-overdue" };

function fixture(id = "one") {
  let t = 1000;
  const ledger = createTrackDiscipline();
  const observe = (sample, dt = 66, driver = id) => ledger.observe(driver, { t: t += dt, ...sample });
  const road = sample => observe({ pit: "road", countRace: true, ...sample });
  const inside = () => {
    for (let i = 0; i < 4; i++) road({ outside: false });
  };
  // A departure only strikes when the adjudicator proved a time gain.
  const leave = additional => road({ outside: true, paceVerdict: "strike", ...additional });
  const damage = extra => road({ outside: false, confirmedDamage: true, ...extra });
  const crossing = extra => observe({ pit: "road", lineCrossing: true, ...extra }, 75_000);
  const pit = sample => observe({ pit: "lane", ...sample });
  const status = () => ledger.status(id);
  return { ledger, observe, road, inside, leave, damage, crossing, pit, status };
}

test("timed invalidation only begins on a confirmed four-tyre departure", () => {
  const f = fixture();
  assert.deepEqual(f.status(), unflagged(0));
  assert.deepEqual(f.road({ outside: false, countRace: false }), {
    invalidated: false, lapInvalid: false, exempt: false, actions: [], state: unflagged(0),
  });
  assert.equal(f.road({ countRace: false }).invalidated, false, "unknown painted-line geometry");
  assert.equal(f.leave({ countRace: false }).invalidated, true);
  assert.deepEqual(f.leave({ countRace: false }), {
    invalidated: false, lapInvalid: true, exempt: false, actions: [], state: unflagged(0),
  });
  f.inside();
  assert.equal(f.leave({ countRace: false }).invalidated, true, "subsequent timed lap or departure can invalidate independently");
  assert.deepEqual(f.status(), unflagged(0));
});

test("one strike for sustained outside across jitter and reconnect gaps; stable inside rearms", () => {
  const f = fixture();
  assert.equal(f.leave().state.strikes, 1);
  f.road({ outside: false });
  f.road({ outside: false });
  assert.equal(f.leave().invalidated, false, "two brief inside frames do not rearm");
  f.observe({ valid: false, outside: false }, 30_000);
  assert.equal(f.leave().state.strikes, 1, "loss of telemetry cannot reload a strike");
  f.road({ outside: false });
  f.observe({ pit: "road", outside: false }, 11_000);
  assert.equal(f.leave().state.strikes, 1, "sparse named inside frames do not prove continuous re-entry");
  f.inside();
  assert.equal(f.leave().state.strikes, 2);
});

test("third strike warns once and further separate episodes cost +5 from the fifth", () => {
  const f = fixture();
  for (let n = 1; n <= 7; n++) {
    const res = f.leave();
    assert.equal(res.state.strikes, n);
    assert.deepEqual(res.actions, n < 3 ? [] : n === 3 ? [{ type: "warning", flag: "black-white", strikes: 3 }]
      : n < 5 ? [] : [{ type: "time-penalty", kind: "plus5", strikes: n, seconds: 5 }]);
    assert.deepEqual(f.leave().actions, []);
    f.inside();
  }
  assert.deepEqual(f.status(), { strikes: 7, flag: "black-white" });
  assert.deepEqual(f.ledger.status("two"), unflagged(0));
  assert.equal(f.observe({ pit: "road", outside: true, countRace: true }, 66, "two").state.strikes, 1);
  assert.equal(f.status().strikes, 7);
});

test("pit travel and invalid, repeated or older samples cannot strike or rearm", () => {
  const f = fixture();
  f.leave();
  for (const pit of ["lane", "box", "lane"]) {
    const verdict = f.observe({ pit, outside: true, countRace: true });
    assert.equal(verdict.lapInvalid, false);
    assert.equal(verdict.state.strikes, 1);
  }
  for (const dt of [0, -3, 180]) {
    const verdict = f.observe({ valid: false, outside: false, countRace: true, confirmedDamage: true,
      pitEntry: true, pit: "lane" }, dt);
    assert.deepEqual(verdict.state, unflagged(1));
    assert.deepEqual(verdict.actions, []);
  }
  assert.equal(f.leave().state.strikes, 1);
});

test("a corroborated immediate damage excursion is exempt once, even with a persistent flag", () => {
  const f = fixture();
  const issued = f.leave({ confirmedDamage: true, lineCrossing: true });
  assert.deepEqual(issued, { invalidated: false, lapInvalid: false, exempt: true,
    actions: [{ type: "repair-required", flag: "black-orange", remainingLaps: 2 }], state: repair(2) });
  assert.equal(f.leave().exempt, true);
  f.inside();
  const later = f.leave({ confirmedDamage: true });
  assert.equal(later.exempt, false);
  assert.equal(later.invalidated, true);
  assert.deepEqual(later.state, repair(2, "required", 1));
  assert.deepEqual(later.actions, []);
});

test("incident grace expires and later damage does not retroactively erase a previous violation", () => {
  const f = fixture();
  f.damage();
  assert.equal(f.observe({ pit: "road", outside: true, countRace: true }, 2000).state.strikes, 1);
  const late = fixture();
  late.leave();
  const event = late.leave({ confirmedDamage: true });
  assert.equal(event.exempt, false);
  assert.equal(event.lapInvalid, true);
  assert.equal(event.state.strikes, 1);
  late.inside();
  assert.equal(late.leave().state.strikes, 2);
});

test("repair deadline uses only two subsequent real crossings, DSQ only once", () => {
  const f = fixture();
  assert.deepEqual(f.damage().state, repair(2));
  assert.deepEqual(f.observe({ pit: "road" }, 500_000).state, repair(2), "elapsed time alone has no sporting effect");
  assert.deepEqual(f.observe({ valid: false, lineCrossing: true }).state, repair(2));
  assert.deepEqual(f.crossing().state, repair(1));
  assert.deepEqual(f.observe({ lineCrossing: true }, 0).state, repair(1));
  assert.deepEqual(f.observe({ lineCrossing: true }, -1).state, repair(1));
  const overdue = f.crossing();
  assert.deepEqual(overdue.state, { strikes: 0, flag: "black" });
  assert.deepEqual(overdue.actions, [dsq]);
  assert.deepEqual(f.crossing().actions, []);
  assert.deepEqual(f.observe({ pit: "box", repairVerified: true }).state, { strikes: 0, flag: "black" });
});

test("verified entry before deadline permits finishing repairs, even after the pit crossing", () => {
  const f = fixture();
  f.damage();
  f.crossing();
  assert.deepEqual(f.pit().state, repair(1, "in-pit"), "consecutive road and lane positions establish a visit");
  assert.deepEqual(f.crossing({ pit: "lane" }).state, repair(0, "in-pit"));
  assert.deepEqual(f.observe({ pit: "box" }, 2700).state, repair(0, "in-pit"), "stationary location alone is not repair proof");
  assert.deepEqual(f.observe({ valid: false, pit: "road" }, 60_000).state, repair(0, "in-pit"), "unknown exit does not classify the driver");
  const serviced = f.observe({ pit: "box", repairVerified: true });
  assert.deepEqual(serviced.state, unflagged(0));
  assert.deepEqual(serviced.actions, [{ type: "repair-cleared" }]);
  assert.deepEqual(f.road({}).state, unflagged(0));
});

test("pit visit buys a chance to repair, not a free exit after the deadline", () => {
  const f = fixture();
  f.damage();
  f.crossing();
  assert.deepEqual(f.pit({ pitEntry: true }).state, repair(1, "in-pit"));
  assert.deepEqual(f.crossing({ pit: "lane" }).state, repair(0, "in-pit"));
  assert.deepEqual(f.observe({ pit: "box", repairVerified: false }).state, repair(0, "in-pit"));
  const out = f.road({ repairVerified: true });
  assert.deepEqual(out.state, { strikes: 0, flag: "black" });
  assert.deepEqual(out.actions, [dsq]);
});

test("unknown ingress or an entry at the second crossing cannot extend the deadline", () => {
  for (const second of [{ pit: "box" }, { pit: "lane" }, { pit: "lane", pitEntry: true }]) {
    const f = fixture();
    f.damage();
    f.crossing();
    assert.deepEqual(f.crossing(second).actions, [dsq]);
  }
});

test("unrepaired early pit exit leaves one opportunity, and new damage after valid repair works", () => {
  const f = fixture();
  f.damage();
  f.crossing();
  f.pit();
  assert.deepEqual(f.road({}).state, repair(1));
  f.pit();
  assert.deepEqual(f.observe({ pit: "box", repairVerified: true }).actions, [{ type: "repair-cleared" }]);
  f.road({});
  const another = f.damage();
  assert.equal(another.actions.length, 1);
  assert.deepEqual(another.state, repair(2));
});

function spinPose(x, z, deg, wheelsOutside = 0, extra = {}) {
  const rad = deg * Math.PI / 180;
  return { pit: wheelsOutside < 4 ? "road" : null, countRace: true, outside: wheelsOutside === 4,
    spinMotion: { pos: [x, 0, z], forward: [Math.sin(rad), Math.cos(rad)], wheelsOutside }, ...extra };
}
const driftPoses = [spinPose(0, 0, 0), spinPose(0, 1.6, 0), spinPose(-.6, 3, 22),
  spinPose(-1.6, 4.1, 50, 2), spinPose(-2.8, 5, 75, 4)];

test("a verified spin before a four-tyre exit invalidates the lap but carries no race strike, warning or time penalty", () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) {
    f.leave();
    f.inside();
  }
  const result = driftPoses.map(pose => f.observe(pose, 100)).at(-1);
  assert.deepEqual(result, { invalidated: true, lapInvalid: true, exempt: true, actions: [],
    state: { strikes: 3, flag: "black-white" } });
  assert.equal(f.observe(spinPose(-3.9, 5.8, 106, 4), 100).state.strikes, 3);
  f.inside();
  assert.deepEqual(f.leave().actions, [], "a fourth strike only warns; time starts at the fifth");
});

test("practice and qualifying retain their lap deletion when the same spin exits the painted line", () => {
  const f = fixture();
  const result = driftPoses.map(pose => f.observe({ ...pose, countRace: false }, 100)).at(-1);
  assert.deepEqual(result, { invalidated: true, lapInvalid: true, exempt: false, actions: [], state: unflagged(0) });
});

test("heading rotation following the car's actual curve never earns a spin exemption", () => {
  let x = 0, z = 0, previousAngle = 0;
  const f = fixture();
  for (const [i, angle] of [0, 0, 22, 50, 75].entries()) {
    const rad = (previousAngle + angle) * Math.PI / 360;
    x += 1.6 * Math.sin(rad); z += 1.6 * Math.cos(rad);
    const result = f.observe(spinPose(x, z, angle, i === 4 ? 4 : 0), 100);
    if (i === 4) assert.deepEqual(result.state, unflagged(1));
    previousAngle = angle;
  }
});

test("reverse travel and a heading change observed only after the exit do not earn exemptions", () => {
  const reverse = fixture();
  let x = 0, z = 0, previousAngle = 0;
  for (const [i, angle] of [0, 0, 22, 50, 75].entries()) {
    const rad = (previousAngle + angle) * Math.PI / 360;
    x -= 1.6 * Math.sin(rad); z -= 1.6 * Math.cos(rad);
    const result = reverse.observe(spinPose(x, z, angle, i === 4 ? 4 : 0), 100);
    if (i === 4) assert.deepEqual(result.state, unflagged(1));
    previousAngle = angle;
  }
  const late = fixture();
  for (const pose of [spinPose(0, 0, 0), spinPose(0, 1.6, 0), spinPose(0, 3, 0, 4),
    spinPose(-.7, 4.2, 30, 4), spinPose(-1.7, 5.2, 65, 4)]) {
    assert.equal(late.observe(pose, 100).exempt, false);
  }
  assert.deepEqual(late.status(), unflagged(1));
});

test("a single yaw jump, stale samples, a teleport and repeated clock samples cannot turn an exit into a spin", () => {
  for (const kind of ["yaw-jump", "stale", "teleport", "clock-replay"]) {
    const f = fixture();
    const poses = structuredClone(driftPoses);
    if (kind === "yaw-jump") poses.splice(2, 2);
    if (kind === "teleport") poses.at(-2).spinMotion.pos[0] -= 40;
    const result = poses.map((pose, index) => {
      if (kind === "clock-replay") pose.spinMotion.sampledAt = index === 3 ? 200 : index * 100;
      return f.observe(pose, kind === "stale" && index === 3 ? 420 : 100);
    }).at(-1);
    assert.equal(result.exempt, false, kind);
    assert.deepEqual(result.state, unflagged(1), kind);
  }
});

test("an ordinary exit after a verified but recovered spin still strikes", () => {
  const f = fixture();
  for (const pose of [...driftPoses.slice(0, -1), spinPose(-.5, 5, 50),
    spinPose(.6, 5.9, 50), spinPose(1.7, 6.8, 50, 4)]) f.observe(pose, 100);
  assert.deepEqual(f.status(), unflagged(1));
});
