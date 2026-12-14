import assert from "node:assert/strict";
import test from "node:test";
import { RaceQualityGovernor } from "./race-quality.mjs";

function simulate(floor = 3, initial = 0) {
  const governor = new RaceQualityGovernor(floor, initial);
  let time = 0;
  function run(seconds, ms, target = 60) {
    const events = [];
    const stop = time + seconds * 1000;
    let i = 0;
    while (time < stop) {
      const step = Array.isArray(ms) ? ms[i++ % ms.length] : ms;
      const event = governor.frame(time += step, step, 1000 / target);
      if (event) events.push(event.kind);
    }
    return events;
  }
  return { run, governor };
}

test("a slow pack lowers graphics within two seconds then restores each step in clean air", () => {
  const { run, governor } = simulate();
  assert.deepEqual(run(2, 28), ["step"]);
  assert.deepEqual(run(4, 29), ["step", "step", "floor"]);
  assert.deepEqual(run(2, 29), []);
  assert.deepEqual(run(26, 11), ["restore", "restore", "restore"]);
  assert.equal(governor.level, 0);
});

test("stable vsync and brief pauses preserve the chosen graphics on 60, 90, 120 and capped 30 Hz", () => {
  for (const [ms, target] of [[16.68,60], [[11.11,22.22],60], [8.33,60], [33.34,30]]) {
    const { run } = simulate();
    assert.deepEqual(run(7,ms,target), []);
    assert.deepEqual(run(.4,750,target), []);
    assert.deepEqual(run(12,ms,target), []);
  }
});

test("a rejected quality increase backs off, then can recover on a steady 60 Hz display", () => {
  const { run, governor } = simulate(3, 1);
  assert.deepEqual(run(11, 1000 / 60), ["restore"]);
  assert.deepEqual(run(2, 26), ["step"]);
  assert.deepEqual(run(10, 11), []);
  assert.deepEqual(run(4, 11), ["restore"]);
  governor.reset(0);
  assert.deepEqual(run(7,25), ["floor"]);
  assert.equal(governor.level, 0);
});

test("an isolated long frame or a hidden window does not trigger a change", () => {
  const { run, governor } = simulate();
  run(2,16);
  assert.deepEqual(run(.1,130), []);
  assert.deepEqual(run(4,16), []);
  governor.interrupt();
  assert.deepEqual(run(.8,30), []);
  assert.deepEqual(run(4,16), []);
});
