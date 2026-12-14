import assert from "node:assert/strict";
import test from "node:test";
import { pitwallVscPaceCap } from "./vsc-pace-guard.mjs";

function chase({ guarded, initialGap = 12, initialFollowerMs = 44, durationS = 2 }) {
  const dt = .01;
  let follower = 0, leader = initialGap, speed = initialFollowerMs, closest = initialGap;
  for (let i = 0; i < durationS / dt; i++) {
    const aheadMs = 33 + Math.max(0, 1 - i * dt * 2);
    const referenceMs = 44;
    const cap = guarded ? Math.min(referenceMs, pitwallVscPaceCap(leader - follower, speed, aheadMs, i < 50 ? -2 / 9.81 : 0)) : referenceMs;
    speed += Math.max(-12, Math.min(6, (cap - speed) * 3)) * dt;
    follower += speed * dt;
    leader += aheadMs * dt;
    closest = Math.min(closest, leader - follower);
  }
  return { gap: leader - follower, closest };
}

test("an independently varying VSC target can pass, but the longitudinal cap keeps a gap", () => {
  assert(chase({ guarded: false }).gap < -7);
  const guarded = chase({ guarded: true });
  assert(guarded.closest >= 4, `minimum gap ${guarded.closest.toFixed(2)} m`);
  assert(guarded.gap > 7);
});

test("already alongside drops back with pace, no pose snap", () => {
  const guarded = chase({ guarded: true, initialGap: -1.5, initialFollowerMs: 34, durationS: 3 });
  assert(guarded.gap > 5, `returned gap ${guarded.gap.toFixed(2)} m`);
  assert(pitwallVscPaceCap(8, 38, 33, -.6) < pitwallVscPaceCap(8, 38, 33, 0));
});

test("distant or invalid positions leave native VSC alone", () => {
  for (const gap of [NaN, Infinity, 94, -100]) assert.equal(pitwallVscPaceCap(gap, 38, 33, 0), Infinity);
});
