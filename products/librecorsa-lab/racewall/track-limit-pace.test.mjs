import { test } from "node:test";
import assert from "node:assert/strict";
import { createTrackLimitPace } from "./track-limit-pace.mjs";
import { createTrackDiscipline } from "./track-discipline.mjs";

function scenario({ interval = 75, reference = true, gainPosition = false, interrupt = false, start = 90 } = {}) {
  const pace = createTrackLimitPace(100), steward = createTrackDiscipline();
  let t = 0;
  const outcomes = [];
  function pass(clean) {
    for (let d = 0; d <= 60; d += 2) {
      const outside = !clean && d >= 12 && d <= 24;
      const atS = (start + d) % 100;
      t += clean || d < 12 || d > 26 ? 50 : interval;
      const paceVerdict = pace.sample(t, atS, outside, !(!clean && interrupt && d === 20),
        () => !clean && gainPosition && d >= 20 ? 1 : 2);
      if (!clean) {
        const outcome = steward.observe("car", { t, outside, paceVerdict, countRace: true });
        outcomes.push({ d, paceVerdict, ...outcome });
      }
    }
  }
  if (reference) { pass(true); t += 700; }
  pass(false);
  return { outcomes, strikes: steward.status("car").strikes };
}

test("a slower complete excursion across the start line invalidates its lap but adds no race strike", () => {
  const { outcomes, strikes } = scenario({ interval: 110 });
  assert(outcomes.some(o => o.d === 12 && o.paceVerdict === "pending" && o.lapInvalid));
  assert(outcomes.some(o => o.paceVerdict === "loss"));
  assert.equal(strikes, 0);
});

test("time gains, place gains and interrupted telemetry count, a missing split alone does not", () => {
  for (const options of [{ interval: 50 }, { interval: 35 }, { reference: false }]) {
    const { strikes } = scenario(options);
    assert.equal(strikes, 0, JSON.stringify(options));
  }
  // Cutting the line and losing telemetry cannot be cleared: that departure still counts.
  assert.equal(scenario({ interval: 110, interrupt: true }).strikes, 1);
  for (const options of [{ interval: 110, gainPosition: true }, { reference: false, gainPosition: true }, { interval: 26 }]) {
    const { strikes, outcomes } = scenario(options);
    assert.equal(strikes, 1, JSON.stringify(options));
    assert.equal(outcomes.filter(o => o.struck).length, 1);
  }
});

test("first lap keeps monitoring through missing splits, including a departure before the first gate", () => {
  for (const mode of ["pass", "pit", "outside", "back", "retire"]) {
    const pace = createTrackLimitPace(1000), strikes = [];
    for (let i = 0; i <= 80; i++) {
      const outside = i >= 1 && (mode === "outside" || i < (mode === "back" ? 60 : 15));
      const rivals = () => new Map(i < 8 ? [["a", 4]] : mode === "pass" ? [["a", -3]] : mode === "pit" ? [["b", -1]] : []);
      const verdict = pace.sample(i * 100, i * 5, outside, true, rivals);
      if (verdict === "strike") strikes.push([i, pace.evidence()]);
    }
    const tick = mode === "pass" ? 8 : mode === "outside" ? 61 : null;
    assert.deepEqual(strikes, tick ? [[tick, { s: 5, reason: mode }]] : [], mode);
  }
});

test("a driver who stops just inside the white line without reaching another gate is cleared", () => {
  const pace = createTrackLimitPace(1000);
  const sample = (t, s, outside) => pace.sample(t, s, outside, true, () => 1);
  sample(0, 0, false);
  sample(100, 10, false);
  assert.equal(sample(200, 11, true), "pending");
  for (let i = 3; i < 22; i++) assert.notEqual(sample(i * 100, 12, false), "strike");
  assert.equal(pace.reset(), undefined);
});

test("sealing a pending excursion settles it exactly once and preserves warning and penalty thresholds", () => {
  const steward = createTrackDiscipline();
  for (let i = 0; i < 4; i++) {
    const t = 100 + i * 350;
    assert.equal(steward.observe("car", { t, outside: true, countRace: true, paceVerdict: "pending" }).state.strikes, i);
    const finish = steward.flush("car");
    assert.equal(finish.state.strikes, i + 1);
    assert.equal(finish.actions[0]?.type, i === 2 ? "warning" : undefined);
    assert.equal(steward.flush("car").struck, false);
    steward.observe("car", { t: t + 50, outside: false });
    steward.observe("car", { t: t + 250, outside: false });
  }
});

test("the same pace hint cannot exempt a qualifying lap", () => {
  const steward = createTrackDiscipline();
  const out = steward.observe("car", { t: 100, outside: true, countRace: false, paceVerdict: "loss" });
  assert.equal(out.invalidated, true);
  assert.equal(out.lapInvalid, true);
  assert.equal(out.state.strikes, 0);
});
