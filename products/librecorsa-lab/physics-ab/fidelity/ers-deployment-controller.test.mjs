import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ersDeploymentSourcePatch } from "./ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch } from "./rise-ers-geography-hook.mjs";
import { sepangStraightModeSourcePatch } from "./sepang-ers-geography-hook.mjs";

const upstream = path.resolve(import.meta.dirname, "../../../..", ".sites-runtime/librecorsa-study-20261127/port");
const require = createRequire(path.join(upstream, "package.json"));
const { outputFiles: [out] } = await require("esbuild").build({
  stdin: { resolveDir: upstream, loader: "ts", contents: `
    export * from '@/lib/sim/f12026-car/ers-2026';
    export { f1EnergyCircuit, pitwallRiseAlt1Region, pitwallSepangLimited } from '@/lib/sim/f1-energy-circuits';
    export { straightModeWindows, mergeLapWindows, inLapWindow } from '@/lib/sim/straight-mode-zones';
    export { getTrackData, setActiveTrack, RWANDA_DRS_ZONES } from '@/lib/track-data';
    export { lc26DeployStrategy } from '@lc26-ab/power';
  ` },
  absWorkingDir: upstream, tsconfig: path.join(upstream, "tsconfig.json"), bundle: true,
  platform: "node", format: "cjs", write: false,
  plugins: [{ name: "race-ers-production-patch", setup(b) {
    b.onResolve({ filter: /^@lc26-ab\/power$/ }, () => ({ path: path.join(import.meta.dirname, "power.ts") }));
    b.onLoad({ filter: /[\\/]f12026-car[\\/]ers-2026\.ts$/ }, async ({ path: file }) => ({
      contents: ersDeploymentSourcePatch(await readFile(file, "utf8")), loader: "ts",
    }));
    b.onLoad({ filter: /[\\/]f1-energy-circuits\.ts$/ }, async ({ path: file }) => ({
      contents: riseErsGeographySourcePatch(await readFile(file, "utf8")), loader: "ts",
    }));
    b.onLoad({ filter: /[\\/]straight-mode-zones\.ts$/ }, async ({ path: file }) => ({
      contents: sepangStraightModeSourcePatch(await readFile(file, "utf8")), loader: "ts",
    }));
  } }],
});
const mod = { exports: {} };
new Function("require", "module", "exports", out.text)(require, mod, mod.exports);
const { Ers2026Control, ersKDeployLimitW, ersValueSPerMJ, lc26DeployStrategy,
  f1EnergyCircuit, pitwallRiseAlt1Region, pitwallSepangLimited, straightModeWindows, mergeLapWindows, inLapWindow,
  getTrackData, setActiveTrack, RWANDA_DRS_ZONES } = mod.exports;
const STEP = 0.01;
const STORE = 4.5e6;

function scenario() {
  const controller = new Ers2026Control();
  return { controller, tick({ mode = "RAC", race = true, speed = 270, brake = 700, soc = 1,
    wet = 0, lowGrip = false, threshold = 0, candidate = true, ...overrides } = {}) {
    const value = ersValueSPerMJ(speed / 3.6, brake, 780);
    const askedW = controller.step({ h: STEP, speedKmh: speed, throttle: 1, shifting: false, soc, overtake: false,
      overtakeShare: 1, curves: "base", alt1Sector: false, cutStepW: 150e3, cutRateWps: 100e3, resetSector: false,
      boost: false, boostCapped: race, boostHoldOnly: lowGrip, share: mode === "CHR" ? 0 : 1, fillShare: 1,
      valueSPerMJ: value, deployAboveSPerMJ: mode === "PSH" ? NaN : threshold,
      superclipBelowSPerMJ: 0.25, superclipRoomJ: 2e6,
      pitwallStrategy: candidate ? lc26DeployStrategy(mode, race, soc, value, threshold, speed, brake, wet, lowGrip) : undefined,
      ...overrides,
    });
    controller.lastDcW = Math.max(0, askedW);
    return askedW;
  } };
}

const oldRace = scenario();
const newRace = scenario();
for (let i = 0; i < 120; i++) {
  assert.equal(newRace.tick(), 300e3);
  assert.equal(oldRace.tick({ candidate: false }), 350e3);
}
let last = 300e3;
const cut = [];
for (let i = 0; i < 235; i++) {
  const power = newRace.tick({ brake: 30, soc: 0.95 });
  if (last > 100e3) assert(last - power <= 100e3 * STEP + 1e-6, `Circuit rate exceeded while above 100 kW: ${last}, ${power}`);
  assert(power <= last, "No spontaneous restoration during a continuous full-pedal cut");
  cut.push(power);
  last = power;
  assert.equal(oldRace.tick({ candidate: false, brake: 30, soc: 0.95 }), 350e3);
}
assert.equal(cut[199], 100e3);
assert.equal(cut[200], -5400);
assert.equal(cut.at(-1), -189e3);

function drain(candidate, mode, race = true) {
  const s = scenario();
  const capacity = candidate ? STORE : 4e6;
  let energy = capacity;
  for (let i = 0; i < 3000; i++) {
    const power = s.tick({ candidate, mode, race, speed: 170, brake: 450, soc: energy / capacity });
    energy -= power * STEP;
    assert(energy >= -1e-6 && energy <= STORE);
  }
  return Math.round(energy / 1e3);
}
const stockReserveKJ = drain(false, "RAC");
const raceReserveKJ = drain(true, "RAC");
const balancedReserveKJ = drain(true, "BAL");
const flyingLapReserveKJ = drain(true, "RAC", false);
assert(raceReserveKJ >= 440 && balancedReserveKJ > raceReserveKJ && flyingLapReserveKJ < raceReserveKJ);
assert(stockReserveKJ < raceReserveKJ / 4);

const standard = [290, 310, 327.5, 345, 350].map(speed => scenario().tick({ speed, mode: "PSH" }));
const held = scenario();
for (let i = 0; i < 20; i++) last = held.tick({mode:"PSH", boost:true});
assert.equal(last, 300e3);
assert.equal(scenario().tick({ mode: "PSH", overtake: true, overtakeShare: .5 }), 325e3);
assert.equal(scenario().tick({ mode: "PSH", overtake: true, pitwallSepangLimited: true }), 250e3);
assert.equal(scenario().tick({ mode: "PSH", overtake: true, speed: 346.25 }), 175e3);
assert.deepEqual(standard, [300e3, 300e3, 150e3, 0, 0]);
assert.equal(scenario().tick({ speed: 350, mode: "PSH", boost: true }), 0, "Boost must never confer Overtake");
assert.equal(scenario().tick({ speed: 337.5, mode: "PSH", overtake: true }), 350e3);
assert.equal(scenario().tick({ speed: 355, mode: "PSH", overtake: true }), 0);
assert.equal(ersKDeployLimitW(295, false, "rev1"), 17_500);
assert.equal(ersKDeployLimitW(305, true, "rev1"), 75_000);
const austria = scenario();
for (let i = 0; i < 105; i++) austria.tick({ mode: "PSH", speed: 280, alt1Sector: true });
assert.equal(austria.tick({ mode: "PSH", speed: 280, alt1Sector: true }), 250e3);
const austriaOt = scenario();
for (let i = 0; i < 105; i++) austriaOt.tick({ mode: "PSH", speed: 280, alt1Sector: true, overtake: true });
assert.equal(austriaOt.tick({ mode: "PSH", speed: 280, alt1Sector: true, overtake: true }), 350e3);

const sepangId = "sepang_practice";
const sepangRaw = JSON.parse(await readFile(path.resolve(import.meta.dirname, "../../practice-circuits/sepang_practice/track_data.json"), "utf8"));
setActiveTrack(sepangId, sepangRaw);
const sepangTrack = getTrackData();
const zones = straightModeWindows(sepangTrack);
const sepang = f1EnergyCircuit(sepangId, sepangTrack.samples, sepangTrack.totalLengthM, zones, []);
assert.equal(zones.length, 4);
assert.deepEqual(sepang.pitwallSepangZones.windows, zones);
for (let i=0; i<=1000; i++) {
  const p = i / 1000;
  assert.equal(pitwallSepangLimited(sepang, p, false), !zones.some(z=>inLapWindow(p, z.start, z.end)));
}
const riseZones = {};
for (const id of ["rwanda_official", "rwanda_official_short"]) {
  const raw = JSON.parse(await readFile(path.join(upstream, "public/tracks", id, "track_data.json"), "utf8"));
  setActiveTrack(id, raw);
  const track = getTrackData();
  const straights = straightModeWindows(track);
  const circuit = f1EnergyCircuit(id, track.samples, track.totalLengthM, straights, RWANDA_DRS_ZONES);
  const main = mergeLapWindows([...RWANDA_DRS_ZONES, ...straights]);
  // Retired tracks have no live power sectors. Exercise the legacy helper on an explicit fixture.
  assert.equal(circuit.pitwallRiseMainZones, undefined);
  const legacy = { ...circuit, pitwallRiseMainZones: main };
  assert(main.some(({ start, end }) => start > end), id + ": has a main straight across S/F");
  const classified = p => pitwallRiseAlt1Region(legacy, "race", p, false);
  const wrap = x => (x + 1) % 1;
  for (const { start, end } of main) {
    assert.equal(classified(start), false, id + ": exact entrance is in the main zone");
    assert.equal(classified(end), false, id + ": exact exit is in the main zone");
    assert.equal(classified(wrap(start - 1e-6)), true, id + ": before main zone");
    assert.equal(classified(wrap(end + 1e-6)), true, id + ": after main zone");
  }
  for (let step = 0; step <= 1000; step++) {
    const p = step / 1000;
    assert.equal(classified(p), !main.some(w => inLapWindow(p, w.start, w.end)), id);
  }
  const outside = wrap(main[0].end + 1e-5);
  assert.equal(classified(outside), true);
  assert.equal(classified(0), false);
  assert.equal(classified(1), false);
  for (const progress of [NaN, Infinity, -0.1, 1.1]) assert.equal(classified(progress), false);
  assert.equal(pitwallRiseAlt1Region(legacy, "practice", outside, false), undefined);
  assert.equal(pitwallRiseAlt1Region(legacy, "timeTrial", outside, false), undefined);
  assert.equal(pitwallRiseAlt1Region(legacy, "race", outside, true), undefined, "low-grip fallback retained");
  assert.equal(pitwallRiseAlt1Region(legacy, "race", outside, false, true), false, "multiplayer practice/qualifying");

  const ctl = scenario();
  const tick = ({ p = outside, speed = 280, session = "race", timed = false, ...overrides } = {}, target = ctl) =>
    target.tick({ mode: "PSH", speed, pitwallRiseAlt1Sector: pitwallRiseAlt1Region(legacy, session, p, false, timed), ...overrides });
  const fixed = options => {
    const target = scenario();
    let askedW;
    for (let i = 0; i < 110; i++) askedW = tick(options, target);
    return askedW;
  };
  for (let i = 0; i < 95; i++) assert.equal(tick(), 300e3, "geography alone cannot reduce deployment");
  for (let i = 0; i < 10; i++) tick();
  assert.equal(tick(), 250e3, "Alt 1 in an eligible sector with sustained full pedal");
  assert.equal(tick({ speed: 280, overtake: true }), 250e3, "Alt 1 has priority while Overtake is active");
  assert.equal(tick({ speed: 280, overtake: true, overtakeShare: 0.3 }), 250e3, "no partial Overtake blend in Alt 1");
  const crossingW = tick({ p: 0 });
  assert(crossingW > 250e3 && crossingW <= 300e3, "main straight releases the Alt 1 ceiling; native deployment state still applies");
  assert.equal(fixed({ speed: 327.5, p: 0 }), 150e3, "main straight, base speed curve");
  assert.equal(fixed({ speed: 325, p: 0, overtake: true }), 350e3, "main straight, Overtake speed curve");
  assert.equal(fixed({ speed: 327.5, overtake: true }), 150e3, "Alt 1 taper and cutoff remain active");
  assert(fixed({ speed: 340, overtake: true }) < 20e3 && fixed({ speed: 340, overtake: true }) > 0);
  assert.equal(fixed({ speed: 345, overtake: true }), 0);
  assert.equal(fixed({ session: "practice" }), 300e3);
  assert.equal(fixed({ session: "timeTrial" }), 300e3);
  assert.equal(fixed({ timed: true }), 300e3);
  ctl.controller.release();
  assert.equal(tick(), 300e3, "lifting resets the power-limited threshold");

  const otherCircuit = f1EnergyCircuit("unrelated", track.samples, track.totalLengthM, straights, RWANDA_DRS_ZONES);
  assert.equal(otherCircuit.pitwallRiseMainZones, undefined);
  assert.equal(pitwallRiseAlt1Region(otherCircuit, "race", outside, false), undefined);
  riseZones[id] = { lapM: track.totalLengthM, mainM: main.map(w => [w.start, w.end].map(p => Math.round(p * track.totalLengthM))) };
}

const start = scenario();
start.controller.armStandingStart();
assert.equal(start.tick({ mode: "PSH", speed: 49, boost: true, overtake: true }), 0);
assert(start.tick({ mode: "PSH", speed: 50, boost: true, overtake: true }) > 0);
const wetExit = scenario().tick({ speed: 150, wet: 0.8, lowGrip: true });
assert(wetExit > 0 && wetExit < 0.78 * scenario().tick({ speed: 150 }));

const boost = scenario();
for (let i = 0; i < 500; i++) boost.tick({ speed: 285, brake: 5, soc: 0.7 });
for (let i = 0; i < 15; i++) last = boost.tick({ speed: 285, brake: 5, soc: 0.7, boost: true });
assert.equal(last, 150e3);
boost.controller.release(false);
assert.equal(boost.controller.boosting, false);
const charge = scenario();
for (let i = 0; i < 90; i++) last = charge.tick({ mode: "CHR", speed: 270, brake: 2, soc: 0.75 });
assert.equal(last, -375e3);

console.log(JSON.stringify({ ok: true, standardDcKw: standard.map(w => w / 1e3), boostDcKw: 150,
  terminalDcKw: cut.at(-1) / 1e3, priorTerminalDcKw: 350,
  wetExitDcKw: wetExit / 1e3, stockReserveKJ, raceReserveKJ, balancedReserveKJ, flyingLapReserveKJ, riseZones }));
