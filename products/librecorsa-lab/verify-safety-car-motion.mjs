import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createSafetyCarMotion } from "./racewall/safety-car-motion.ts";

const epoch = 1_860_000_000_000;
const fps = 60, stepMs = 1000 / fps;
function source(t, z = 0) {
  return { x: t * .03, y: .05, z, s: t * .03, speed: 108, yaw: Math.PI / 2, at: epoch + t };
}
// Reproduce the previous render's restart at each early or late arrival.
function oldMotion() {
  let arrival = 0, interval = 200, previous, current;
  return (p, now) => {
    if (p !== current) {
      previous = current ?? p;
      interval = Math.min(385, Math.max(70, now - arrival));
      arrival = now;
      current = p;
    }
    return previous.x + (p.x - previous.x) * Math.min(1, (now - arrival) / interval);
  };
}
function stats(xs) {
  const diffs = xs.slice(1).map((x, i) => x - xs[i]);
  return { nearlyStillFrames: diffs.filter(dx => dx >= -.0001 && dx < .05).length,
    largestFrameM: +Math.max(...diffs).toFixed(3), smallestFrameM: +Math.min(...diffs).toFixed(3),
    backwardFrames: diffs.filter(dx => dx < -.0001).length };
}
function noisyTraffic(cadence, omit) {
  const jitter = [34, 129, 26, 80, 40, 92, 22, 70, 48, 101, 22];
  const packets = [];
  for (let i = 0; i * cadence <= 4600; i++) {
    if (omit.includes(i)) continue;
    const t = i * cadence;
    const arrives = Math.max(t + jitter[i % jitter.length], (packets.at(-1)?.arrives ?? -1) + 1);
    packets.push({ arrives, pose: source(t) });
  }
  return packets;
}
function run(packets) {
  const before = oldMotion(), after = createSafetyCarMotion();
  const old = [], current = [];
  let p, index = 0;
  for (let now = 0; now <= 4500; now += stepMs) {
    while (index < packets.length && packets[index].arrives <= now) p = packets[index++].pose;
    if (!p) continue;
    const was = before(p, now), is = after.update(p, now).x;
    if (now > 500) { old.push(was); current.push(is); }
  }
  return { old: stats(old), current: stats(current), count: current.length };
}
const broadcast = run(noisyTraffic(120, [9, 19]));
const driver = run(noisyTraffic(240, []));
for (const [name, result] of Object.entries({ broadcast, driver })) {
  assert(result.old.largestFrameM >= .8, `${name}: old motion has a visible fast frame`);
  assert(result.old.nearlyStillFrames >= 6, `${name}: old motion repeatedly stops`);
  assert.equal(result.current.backwardFrames, 0, `${name}: no backwards steps`);
  assert.equal(result.current.nearlyStillFrames, 0, `${name}: no stop during moving section`);
  assert(result.current.largestFrameM < .65, `${name}: no frame-speed jump`);
}

const motion = createSafetyCarMotion();
motion.update(source(0), 20);
motion.update(source(240), 260);
motion.update(source(480), 520);
const predicted = motion.update(source(480), 910).x;
const frozen = motion.update(source(480), 990).x;
assert.equal(frozen, predicted, "bounded pose projection stops under a long outage");
assert(frozen - source(480).x <= .03 * 85 + .001);
const wheel = motion.update(source(480), 1100).wheelRadians;
assert.equal(motion.update(source(480), 1150).wheelRadians, wheel, "stalled pose freezes its wheel rotation");
assert.equal(motion.update(source(210), 1190).x, frozen, "out of order pose does not rewind");
assert.equal(motion.update(source(1300), 1330).x, 39, "long outage recovers from a new timestamp without chasing the old pose");
motion.reset();
assert.equal(motion.update(source(0, 175), 1900).z, 175, "a new deployment never blends with the previous safety car");
assert.equal(motion.update(source(0, 175), 1910).wheelRadians, 0);

const turn = createSafetyCarMotion();
const left = { ...source(0), yaw: 3.12 };
const right = { ...source(120), yaw: -3.12 };
turn.update(left, 0);
turn.update(right, 120);
assert(Math.abs(turn.update(right, 370).yaw) > 3.1, "yaw follows the short arc across ±π");

const legacy = createSafetyCarMotion();
const a = { ...source(0), at: undefined }, b = { ...source(120), at: undefined };
legacy.update(a, 40); legacy.update(b, 160);
assert(legacy.update(b, 400).x > 1 && legacy.update(b, 400).x < b.x, "older wire snapshots play on their receipt clock");
const result = { fps, broadcast, driver, handlesPoseDrop: true, outOfOrderIgnored: true, yawWrap: true, legacyWithoutStamp: true };
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
