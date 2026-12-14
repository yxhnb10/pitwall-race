import assert from "node:assert/strict";
import { prepareLC26 } from "./lc26.mjs";

const upstream = process.argv[2];
const trackFile = process.argv[3];
const lc = await prepareLC26({ upstream, trackFile });
const edge = lc.track.locate(4085, -6.25);
const center = lc.track.locate(4085, 0);
assert.equal(lc.terrain.query(edge.x, edge.y + 3, edge.z)?.surface, "kerb");
assert.equal(lc.terrain.query(center.x, center.y + 3, center.z)?.surface, "road");
assert.equal(lc.vehicle.massKg, lc.vehicle.massDryKg + lc.vehicle.fuelKg);
assert.equal(lc.vehicle.wheelbaseM, 3.4);

const p = (t, steer, throttle, brake) => ({ t, steer, throttle, brake });
const scenarios = [
  {
    id: "entry-brake-left",
    startS: 697, offsetM: 0, speedMps: 50, durationS: 1.2, assistPreset: "pro",
    inputs: [p(0, 0, 0, 0), p(0.12, 0, 0, 0.58), p(0.32, -0.22, 0, 0.58), p(0.60, -0.24, 0, 0.38),
      p(0.95, -0.10, 0, 0.1), p(1.2, -0.05, 0.22, 0)],
  },
  {
    id: "kerb-left",
    startS: 4085, offsetM: -5.07, speedMps: 27, durationS: 1.1, assistPreset: "pro",
    inputs: [p(0, 0, 0.22, 0), p(0.15, -0.04, 0.22, 0), p(0.38, -0.03, 0.22, 0), p(0.65, 0, 0.22, 0)],
  },
];
const first = lc.run(scenarios);
assert.deepEqual(first, lc.run(scenarios), "LC26 inputs and telemetry should be repeatable");
const [braking, kerb] = first.cases.map(row => row.frames);
assert.equal(first.frameRateHz, 50);
assert.equal(braking.length, 61);
assert(braking.at(-1).speedMps < braking[0].speedMps - 10);
assert(braking.some(frame => frame.accelLatMps2 < -5 && frame.yawRateRadS < -0.1));
assert.equal(kerb[0].onKerb, false);
assert(kerb.slice(1).filter(frame => frame.onKerb).length >= 20);
assert([...braking, ...kerb].every(frame => !frame.offTrack && !frame.stranded));
console.log(JSON.stringify({
  engine: first.engine, track: first.track, provenance: first.provenance, repeatable: true,
  braking: { startMps: braking[0].speedMps, endMps: braking.at(-1).speedMps, leftTurns: true },
  kerb: { contactFrames: kerb.filter(frame => frame.onKerb).length, peakVerticalG: Math.max(...kerb.map(frame => frame.chassisVerticalG)) },
}));
