import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { prepareLC26 } from "../lc26.mjs";

const makeWeather = (t, waterMm, wetness) => ({ t, waterMm, wetness, ambientC: 24, rain: waterMm > 0 ? .5 : 0 });
const incoming = makeWeather(0, 0, 0);
const scenarios = {
  dry: [incoming],
  damp: [makeWeather(0, .25, .35)],
  standing: [makeWeather(0, 1.25, 1)],
  patch: [incoming, makeWeather(.46, 1.25, 1), makeWeather(.98, 0, 0)],
};
const compounds = ["soft", "intermediate", "wet"];
const r = await (await prepareLC26({})).run(compounds.flatMap(compound =>
  Object.entries(scenarios).map(([name, weather]) => ({
    id: compound + "/" + name, weather, startS: 90, durationS: 1.5, offsetM: 0, speedMps: 45,
    charge: .75, steeringMode: "matched-rack", assistPreset: "pro", detail: true, variant: "combined",
    compound, tyreStartC: 75, inputs: [
      { t: 0, steer: 0, throttle: 0, brake: 0 },
      { t: .15, steer: 0, throttle: 0, brake: 0 },
      { t: .25, steer: 0, throttle: 0, brake: .7 },
    ],
  }))));
const precision = (x, decimals = 3) => Number(x.toFixed(decimals));
const results = r.cases.map(run => {
  assert(Object.values(run.safety).every(n => n === 0), run.id + " leaves test path");
  assert.equal(run.assistDials.abs, 0);
  const [compound, surface] = run.id.split("/");
  const ending = run.frames.at(-1);
  const peakSlipIn = (from, to) => precision(Math.max(...run.frames
    .filter(f => f.t >= from && f.t <= to).flatMap(f => f.wheelSlipRatios.map(Math.abs))));
  const brakeStart = run.frames.find(f => f.t === .24);
  return { compound, surface, beforeBrakeKmh: precision(brakeStart.speedMps * 3.6),
    endSpeedKmh: precision(ending.speedMps * 3.6),
    peakSlip: peakSlipIn(.26, 1.5),
    peakSlipEnteringPatch: peakSlipIn(.46, .72), peakSlipAfterPatch: peakSlipIn(1.06, 1.32),
    safety: run.safety };
});
const value = (compound, surface) => results.find(r => r.compound === compound && r.surface === surface);
assert(value("soft", "standing").endSpeedKmh > value("soft", "dry").endSpeedKmh + 10, "Slick failed to lose braking grip in standing water");
assert(value("wet", "standing").endSpeedKmh < value("soft", "standing").endSpeedKmh - 5, "Wet tyre did not improve standing-water braking");
assert(value("soft", "patch").endSpeedKmh > value("soft", "dry").endSpeedKmh + 3, "Wet patch did not affect braking");
const output = path.resolve(process.argv[2] ?? "work/physics-ab/lc26-track-validation");
await mkdir(output, { recursive: true });
const data = { track: r.track, provenance: r.provenance, weather: scenarios, cases: results,
  limits: "Physics-only water-film fixture. No real tyre construction or on-track wet stopping data was fitted." };
await writeFile(path.join(output, "wet-braking.json"), JSON.stringify(data, null, 2) + "\n");
console.table(results.map(({ compound, surface, endSpeedKmh, peakSlip }) => ({ compound, surface, endSpeedKmh, peakSlip })));
