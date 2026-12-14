import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { prepareLC26 } from "../lc26.mjs";

// Compiles and runs the same active LC26/RISE port and fidelity hook as the
// race-server build. Shadow state is seeded only in isolated fixture cars.
const out = process.argv.find(arg => arg.startsWith("--out="))?.slice(6);
const upstream = process.env.PITWALL_LC26_PORT;
const lc = await prepareLC26({ upstream });
const input = (t, throttle, brake = 0) => ({ t, throttle, brake, steer: 0 });
const dry = { t: 0, waterMm: 0, wetness: 0, ambientC: 22, rain: 0, lowGrip: false };
const wet = { ...dry, waterMm: .8, wetness: .65, rain: .65, lowGrip: true };
const race = { race: "unearned", mode: "RAC", brakeAheadM: 600 };
const base = { startS: 90, offsetM: 0, speedMps: 32, durationS: 1.6, charge: .62, initialGear: 3,
  assistPreset: "pro", steeringMode: "matched-rack", detail: true, inputs: [input(0, 1)], weather: [dry] };
const scenario = (id, { variant = "combined", energy = {}, ...changes } = {}) =>
  ({ ...base, id, variant, ...changes, energy: { ...race, ...energy } });
const speedy = { speedMps: 97.8, initialGear: 8, durationS: .75, charge: .8 };
const cases = [
  scenario("race-exit/stock", { variant: "stock" }),
  scenario("race-exit/combined"),
  scenario("race-exit/power", { variant: "power" }),
  scenario("race-exit/balanced", { energy: { mode: "BAL" } }),
  scenario("race-exit/boost", { energy: { boost: true } }),
  scenario("race-terminal/combined", { energy: { brakeAheadM: 45 } }),
  scenario("race-terminal/boost", { energy: { brakeAheadM: 45, boost: true } }),
  scenario("race-exit/wet", { weather: [wet], compound: "intermediate" }),
  scenario("race-exit/wet-boost", { weather: [wet], compound: "intermediate", energy: { boost: true } }),
  scenario("race-exit/charging", { energy: { mode: "CHR" } }),
  scenario("charging/brake", { charge: .6, energy: { mode: "CHR" }, inputs: [input(0, 0, .35)] }),
  scenario("boost/depletes", { charge: .055, durationS: 3.4, energy: { boost: true } }),
  scenario("boost/starts-empty", { charge: 0, energy: { boost: true } }),
  scenario("cutoff/normal-boost", { ...speedy, energy: { boost: true } }),
  scenario("cutoff/earned-ot-boost", { ...speedy, energy: { race: "earned", boost: true, overtake: true } }),
  scenario("cutoff/355", { ...speedy, speedMps: 100.1, energy: { race: "earned", boost: true, overtake: true } }),
  scenario("aids/lock-unlock", { energy: { race: "earned", boost: true, overtake: true,
    aidChanges: [{ t: .36, locked: true }, { t: 1, locked: false }] } }),
  scenario("lap/crossing", { startS: lc.track.lengthM - 25, speedMps: 25, durationS: 2.4,
    charge: .7, initialGear: 3, energy: { boost: true } }),
  scenario("launch/armed", { speedMps: 5, durationS: 2, initialGear: 1,
    energy: { boost: true, standingStart: true } }),
];
const result = lc.run(cases);
assert.deepEqual(lc.run(cases), result, "Identical fixture runs must produce identical telemetry");
const get = id => {
  const row = result.cases.find(r => r.id === id);
  assert(row, id);
  return row.frames;
};
const last = frames => frames.at(-1);
const kw = watts => Number((watts / 1000).toFixed(2));
const kJ = joules => Number((joules / 1000).toFixed(2));
const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
const stepOf = (frames, predicate) => frames.findIndex((frame, i) => i && predicate(frame, frames[i - 1]));
const speedWindow = (id, min, max = Infinity) => get(id).slice(1).filter(frame => frame.speedMps * 3.6 > min && frame.speedMps * 3.6 < max);
const windowStats = frames => ({ samples: frames.length, peakDcKw: kw(Math.max(0, ...frames.map(frame => frame.detail.energy.dcDeployW))),
  otActiveSamples: frames.filter(frame => frame.detail.energy.overtakeActive).length });
const caseStats = (frames, row) => ({
  speedStartKmh: Number((frames[0].speedMps * 3.6).toFixed(2)),
  speedEndKmh: Number((last(frames).speedMps * 3.6).toFixed(2)),
  peakDcKw: kw(Math.max(...frames.map(frame => frame.detail.energy.dcDeployW))),
  meanPostRampDcKw: kw(mean(frames.filter(frame => frame.t >= .25).map(frame => frame.detail.energy.dcDeployW))),
  batteryStartKJ: kJ(frames[0].detail.batteryJ), batteryEndKJ: kJ(last(frames).detail.batteryJ),
  deployKJ: kJ(last(frames).detail.deployedJ), harvestKJ: kJ(last(frames).detail.harvestedJ),
  boostSamples: frames.filter(frame => frame.detail.energy.boostActive).length, safety: row.safety,
});
const report = {
  engine: result.engine, track: result.track.id, provenance: result.provenance, repeatable: true,
  runScope: "Simulation on native RISE collider. Brake horizon and pre-earned OT are explicit fixture state.",
  cases: Object.fromEntries(result.cases.map(row => [row.id, caseStats(row.frames, row)])),
  speedWindows: {
    normalAbove345: windowStats(speedWindow("cutoff/normal-boost", 345.15)),
    otBetween345And355: windowStats(speedWindow("cutoff/earned-ot-boost", 345.15, 354.5)),
    otAbove355: windowStats(speedWindow("cutoff/355", 355.15)),
  },
};
if (process.argv.includes("--observe")) {
  if (out) await writeFile(out, JSON.stringify(report, null, 2) + "\n");
  else console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

for (const row of result.cases) {
  assert.equal(row.safety.offTrackFrames, 0, row.id + " off track");
  assert.equal(row.safety.wallContactFrames, 0, row.id + " wall contact");
  assert.equal(row.safety.strandedFrames, 0, row.id + " stranded");
  const frames = row.frames;
  for (const [i, frame] of frames.entries()) {
    const d = frame.detail, prev = frames[i - 1]?.detail;
    assert(d.batteryJ >= 0 && d.batteryJ <= d.batteryMaxJ, row.id + " valid SOC");
    assert(d.harvestedJ <= d.energy.rechargeLimitJ + 1e-4, row.id + " recharge cap");
    if (row.variant !== "stock") {
      assert.equal(d.batteryMaxJ, 4.5e6);
      assert(d.energy.dcDeployW <= (d.energy.overtakeActive ? 350_000 : 300_000) + 1, row.id + " mechanical/DC cap");
    }
    if (prev && d.deployedJ >= prev.deployedJ && d.harvestedJ >= prev.harvestedJ) {
      const dcLedgerJ = d.harvestedJ - prev.harvestedJ - (d.deployedJ - prev.deployedJ);
      assert(Math.abs(d.batteryJ - prev.batteryJ - dcLedgerJ) <= 1e-3, row.id + " battery energy conservation");
    }
  }
}

const peak = id => report.cases[id].peakDcKw;
const postRamp = id => report.cases[id].meanPostRampDcKw;
assert(peak("race-exit/combined") > 30, "normal race energy available on exit");
assert(postRamp("race-terminal/combined") < postRamp("race-exit/combined") * .65, "less on approach to braking");
assert(postRamp("race-exit/balanced") <= postRamp("race-exit/combined"), "Balanced prioritizes charge reserve");
assert(get("race-exit/boost").slice(1).every(frame => frame.detail.energy.boostActive), "manual Boost remains engaged across the loaded exit");
assert(postRamp("race-terminal/boost") > postRamp("race-terminal/combined"), "manual Boost bypasses the normal race reserve near braking");
assert(postRamp("race-exit/wet") < postRamp("race-exit/combined"), "race mode uses less in Low Grip");
assert(get("race-exit/wet-boost").slice(1).every(frame => frame.detail.energy.lowGrip && !frame.detail.energy.overtakeActive),
  "Low Grip rules block Overtake even during Boost");
assert.equal(peak("race-exit/charging"), 0, "charge mode does not deploy");
assert(report.cases["charging/brake"].harvestKJ > 10, "charge mode regenerates");

const depleted = get("boost/depletes");
assert(depleted.some(frame => frame.detail.energy.boostActive && frame.detail.energy.dcDeployW > 5000));
assert(!last(depleted).detail.energy.boostAllowed && !last(depleted).detail.energy.boostActive &&
  last(depleted).detail.energy.dcDeployW < 1000, "empty battery cannot sustain Boost");
assert(get("boost/starts-empty").slice(1).every(frame => !frame.detail.energy.boostActive && frame.detail.energy.dcDeployW < 1000));
const { normalAbove345, otBetween345And355, otAbove355 } = report.speedWindows;
assert(normalAbove345.samples >= 4 && normalAbove345.peakDcKw < 1, "standard cut at 345: " + JSON.stringify(normalAbove345));
assert(otBetween345And355.samples >= 4 && otBetween345And355.otActiveSamples > 0 && otBetween345And355.peakDcKw > 2.5,
  "earned Overtake still deploys between 345 and 355: " + JSON.stringify(otBetween345And355));
assert(otAbove355.samples >= 4 && otAbove355.peakDcKw < 1, "Overtake cuts off at 355: " + JSON.stringify(otAbove355));

const locked = get("aids/lock-unlock");
assert(locked.some(frame => frame.t < .36 && frame.detail.energy.overtakeActive));
assert(locked.filter(frame => frame.detail.energy.aidsLocked).every(frame => !frame.detail.energy.overtakeActive &&
  !frame.detail.energy.overtakeAvailable), "SC-type aid lock disables OT");
assert(locked.some(frame => frame.t > 1 && frame.detail.energy.overtakeActive), "driver can use OT after the aid lock clears");
const lap = get("lap/crossing"), wrapIndex = stepOf(lap, (now, prior) => prior.s > lc.track.lengthM * .9 && now.s < lc.track.lengthM * .1);
assert(wrapIndex > 1, "native distance wrapped across the start line");
// The integration step uses the position at its start. Frame s is sampled after motion.
const resetIndex = stepOf(lap, (now, prior) => now.detail.deployedJ < prior.detail.deployedJ);
assert(resetIndex === wrapIndex || resetIndex === wrapIndex + 1, "energy budget resets at the crossing or its next sample");
assert(lap[resetIndex].detail.deployedJ <= 300e3 * (lap[resetIndex].t-lap[resetIndex-1].t) + 1, "new-lap energy within sample bound");
assert(Math.abs(lap[resetIndex].detail.batteryJ - lap[resetIndex - 1].detail.batteryJ) < 8000);
assert(Math.abs(lap[wrapIndex].detail.batteryJ - lap[wrapIndex - 1].detail.batteryJ) < 8000, "lap starts without a SOC refill");
const launch = get("launch/armed");
assert(launch.some(frame => frame.speedMps * 3.6 > 50), "standing-start threshold is exercised");
assert(launch.filter(frame => frame.speedMps * 3.6 < 49.9).every(frame => frame.detail.energy.dcDeployW < 1000),
  "armed standing start keeps deployment off below 50");
if (out) await writeFile(out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
