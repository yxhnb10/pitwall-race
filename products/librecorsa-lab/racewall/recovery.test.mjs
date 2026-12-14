import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultRecovery, recoveryRules, observeRecovery, recoveryFields, resetRecovery, placeRecoveredCar } from "./recovery.mjs";

const rules = recoveryRules({ holdS: 5 });
const entrant = () => ({ damageRisk: .1, progress: { distM: 3150, laps: 3 },
  motion: { t: 0, pos: [100, 0, 0], speed: 0, s: 150, pit: null } });
function sample(d, t, active = true) {
  d.motion.t = t;
  return observeRecovery(d, t, rules, active);
}
function stand(d, start = 0, end = 5000) {
  let orders = 0;
  for (let t = start; t <= end; t += 100) if (sample(d, t)) orders++;
  return orders;
}
test("validate recovery settings; missing values use event defaults", () => {
  assert.deepEqual(recoveryRules(), defaultRecovery);
  assert.deepEqual(recoveryRules({ enabled: false }), { ...defaultRecovery, enabled: false });
  for (const input of [null, "off", [], { enabled: 1 }, { holdS: 4 }, { holdS: 121 }, { holdS: 5.4 },
    { damageMax: NaN }, { damageMax: 1.01 }, { damageMax: -1 }]) assert.equal(recoveryRules(input), null);
});
test("3 km/h is inclusive, a tow is short-lived and never repeated in the cooldown", () => {
  const d = entrant();
  d.motion.speed = 3;
  assert.equal(stand(d, 0, 4900), 0);
  assert.deepEqual(recoveryFields(d, 4900, rules), { recoveryAt: 5000 });
  assert.equal(sample(d, 5000), true);
  assert.deepEqual(recoveryFields(d, 5000, rules), { autoReset: 1, autoResetUntil: 8000 });
  assert.deepEqual(recoveryFields(d, 8001, rules), {});
  assert.equal(stand(d, 5100, 54900), 0);
  assert.equal(sample(d, 55000), true);
  resetRecovery(d);
  assert.deepEqual(recoveryFields(d, 55001, rules), {});
});
test("service, severe damage, missing risk, retirement and an interrupted stream discard elapsed time", () => {
  for (const change of [{ limitExitProtected: true }, { returnedToPit: true }, { timedDone: true }, { retired: true },
    { dq: true }, { marshalRemoved: true }, { damageRisk: .551 }, { damageRisk: undefined },
    { motion: { ...entrant().motion, pit: 0 } }, { motion: { ...entrant().motion, speed: 3.01 } },
    { progress: { distM: 149, laps: 0 } }, { motion: { ...entrant().motion, pos: [105, 0, 0] } }]) {
    const d = entrant();
    stand(d, 0, 4900);
    Object.assign(d, change);
    assert.equal(sample(d, 5000), false, JSON.stringify(change));
    Object.assign(d, entrant());
    assert.equal(stand(d, 5100, 9900), 0);
  }
  for (const mode of ["stale", "phase", "disabled", "disconnect"]) {
    const d = entrant();
    stand(d, 0, 4900);
    if (mode === "phase") sample(d, 5000, false);
    if (mode === "disconnect") resetRecovery(d);
    if (mode === "disabled") observeRecovery(d, 5000, { ...rules, enabled: false }, true);
    if (mode === "stale") observeRecovery(d, 5800, rules, true);
    assert.deepEqual(recoveryFields(d, 5800, rules), {}, mode);
    assert.equal(stand(d, 5900, 10800), 0, mode);
  }
});
test("only a fresh order can place the correct car at its own box and preserve completed laps", () => {
  const driver = { autoReset: 1, autoResetUntil: 8000, countedLaps: 2 };
  const lane = { boxes: [null, { x: 1, z: 2, laneM: 35 }], pointAt: m => ({ tx: 0, tz: 1 }), trackSAt: m => 980 };
  let pose;
  const sim = { telemetry: {}, vxMs: 0, vyMs: 0, restorePose(data) { pose = data; } };
  const clock = { lapsDone: 2, distM: 2550, pitwallNeutral(s) { this.s = s; } };
  const apply = (t, i = 1) => placeRecoveredCar(driver, t, sim, clock, lane, i, 1000);
  assert(!apply(8100)); assert(!apply(5000, 0));
  sim.telemetry.pitLane = {};
  assert(!apply(5000));
  sim.telemetry.pitLane = null;
  sim.vyMs = 10;
  assert(!apply(5000));
  sim.vyMs = 0;
  assert(apply(5100));
  assert.deepEqual(pose, { x: 1, z: 2, yawRad: 0, speedMs: 0, s: 980, lapCount: 2, pitLane: true, outLap: true });
  assert.equal(clock.s, 980); assert.equal(clock.distM, 1980); assert.equal(clock.lapsDone, 2);
  assert(!apply(5200), "a repeated room packet must not reapply a rescue");
});
