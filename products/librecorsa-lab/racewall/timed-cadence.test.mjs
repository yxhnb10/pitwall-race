import assert from "node:assert/strict";
import test from "node:test";
import { observeTimedCadence, recordMiniTiming } from "./live-timing.mjs";

const layout = { length: 600, sectors: [{ id: 1, startS: 0, endS: 600 }],
  samples: Array.from({ length: 601 }, (_, s) => ({ s, p: [s, 0, 0], w: 12 })) };
const frame = (s, t, speed = 288) => ({ s, pos: [s, 0, 0], t, speed, pit: null });

test("timed sessions keep each measured gate through a short delayed packet followed by a burst", () => {
  const room = { start: { laps: 3 }, layout, event: { preset: { sessionType: "practice", durationMinutes: 5 } } };
  const driver = {};
  const tick = (m, distance) => {
    observeTimedCadence(layout, driver.motion, m);
    driver.motion = m;
    driver.progress = { distM: distance };
    recordMiniTiming(room, driver, m.t, m.t);
  };
  tick(frame(596, 0), -4);
  for (let d = 0; d <= 600; d += 4) {
    const delivered = d === 184 ? 300 : d > 184 && d < 212 ? null : 0;
    if (delivered == null) continue;
    tick(frame(d % 600, (d + 4) * 12.5 + delivered), d);
  }
  assert.equal(driver.miniTiming.validLaps, 1);
  assert.equal(driver.miniTiming.bestLapMs, 7500);
  assert.equal(driver.miniTiming.lastCrossAt, 7550);
});

test("one intervening packet consumes distance from a short delivery stall, without extending the allowance", () => {
  const delayed = frame(104, 340);
  observeTimedCadence(layout, frame(100, 0), delayed);
  const intermediate = frame(108, 350);
  observeTimedCadence(layout, delayed, intermediate);
  assert.equal(intermediate.deferredMs, 250);
  const caughtUp = frame(128, 360);
  observeTimedCadence(layout, intermediate, caughtUp);
  assert.equal(caughtUp.timingSpanMs, 260);
  assert.equal(caughtUp.deferredMs, undefined);
  const extra = frame(112, 360);
  observeTimedCadence(layout, intermediate, extra);
  assert.equal(extra.deferredMs, undefined);
  const jumped = frame(145, 360);
  observeTimedCadence(layout, intermediate, jumped);
  assert.equal(jumped.timingSpanMs, undefined);
});

test("never borrow time from a stop, an expired sample, a pit visit, reverse travel or an unmatched displacement", () => {
  const queued = () => {
    const m = frame(104, 340);
    observeTimedCadence(layout, frame(100, 0), m);
    return m;
  };
  const ok = frame(128, 350);
  observeTimedCadence(layout, queued(), ok);
  assert.equal(ok.timingSpanMs, 300);
  const jump = frame(152, 360);
  observeTimedCadence(layout, ok, jump);
  assert.equal(jump.timingSpanMs, undefined);
  for (const v of [frame(128, 350, 0), frame(128, 980), frame(128, 340), frame(148, 350), frame(80, 351),
    { ...frame(128, 350), pit: 30 }, { ...frame(128, 350), pos: [128, 0, 27] }]) {
    observeTimedCadence(layout, queued(), v);
    assert.equal(v.timingSpanMs, undefined);
  }
  const stopped = frame(100, 340);
  observeTimedCadence(layout, frame(100, 0), stopped);
  assert.equal(stopped.deferredMs, undefined);
});
