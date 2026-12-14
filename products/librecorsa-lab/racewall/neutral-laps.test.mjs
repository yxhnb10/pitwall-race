import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleNeutralLap, startNeutralLap } from "./neutral-laps.mjs";
import { inPit, loadSafetyLayouts } from "./race-safety.mjs";

const root = process.env.PITWALL_TEST_TRACKS_ROOT;
// Native LC26 positions at 40 ms from the Short course rebuild, with full GLB colliders.
const poses = [
  [5333, 270, [477.12, 43.22, -5.72]], [5336, 270, [474.20, 43.30, -6.41]],
  [5339, 270, [471.28, 43.37, -7.11]], [2, 271, [468.36, 43.45, -7.82]],
  [5, 271, [465.44, 43.52, -8.54]], [8, 272, [462.53, 43.60, -9.27]],
];

function replay(layout, points) {
  const [first, ...rest] = points;
  const run = startNeutralLap(layout, { laps: 0, distM: first.s }, first, first.t);
  for (const sample of rest) sampleNeutralLap(layout, run, sample, 10);
  return run;
}

test("the rolling restart follows the native control plane even when projected S lags", { skip: !root }, () => {
  const layout = loadSafetyLayouts(root).rwanda_official_short;
  const native = poses.map(([s, speed, pos], i) => ({ s, speed, pos, t: i * 40 }));
  assert.equal(replay(layout, native).lastOnTrackForwardGateAt, 120);

  // Isolate the projection delay while preserving every captured world point and its timestamp.
  const delayed = native.map(motion => ({ ...motion, s: (motion.s + layout.length - 7) % layout.length }));
  const checked = replay(layout, delayed);
  assert.equal(checked.lastOnTrackForwardGateAt, 120);
  assert.equal(checked.lastForwardGateAt, undefined, "no lap-credit wrap was verified");
  assert.equal(checked.laps, 0, "the restart gate cannot invent lap credit");
});

test("road restart proof rules out stale samples, reverse passage and off-surface motion", { skip: !root }, () => {
  const layout = loadSafetyLayouts(root).rwanda_official_short;
  const native = poses.map(([s, speed, pos], i) => ({ s, speed, pos, t: i * 40 }));
  const stale = native.map(m => ({ ...m, t: m.t < 120 ? m.t : m.t + 2_000 }));
  const reverse = native.slice().reverse().map((m, i) => ({ ...m, t: i * 40 }));
  const airborne = native.map(m => ({ ...m, pos: [m.pos[0], m.pos[1] + 4, m.pos[2]] }));
  const projectedOnly = native.map(m => ({ ...m, pos: native[0].pos }));
  const realPit = [
    { t: 0, s: 5338.5, speed: 72, pos: [467.078, 43.074, 9.149] },
    { t: 50, s: 1.5, speed: 72, pos: [466.104, 43.098, 8.929] },
  ];
  assert(realPit.every(m => inPit(layout, m.pos, m.s, true) !== null));
  for (const samples of [stale, reverse, airborne, projectedOnly, realPit]) {
    assert.equal(replay(layout, samples).lastOnTrackForwardGateAt, undefined);
  }
});
