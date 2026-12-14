import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { powerFidelitySourcePatch } from "./power-hook.mjs";
import { ersDeploymentSourcePatch } from "./ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch } from "./rise-ers-geography-hook.mjs";
import { sepangStraightModeSourcePatch } from "./sepang-ers-geography-hook.mjs";

// Run with node products/librecorsa-lab/physics-ab/fidelity/power-verify.mjs.
// Real LC26 equations, matched flat ground. No tyre or aero fidelity variant, driver aids, or hardware.
async function loadNative() {
  const upstream = path.resolve(import.meta.dirname, "../../../..", ".sites-runtime/librecorsa-study-20261127/port");
  const vehiclePath = path.join(upstream, "src/lib/sim/f12026-car/VehiclePhysics.ts");
  const require = createRequire(path.join(upstream, "package.json"));
  const result = await require("esbuild").build({
    stdin: {
      contents: `export { VehiclePhysics } from '@/lib/sim/f12026-car/VehiclePhysics';
        export { FlatGroundQuery } from '@/lib/sim/f12026-car/TrackColliderQuery';
        export { LC26_TUNED_CONFIG } from '@/lib/sim/f12026-car/Lc26Tune';
        export * from '@lc26-ab/power';`,
      loader: "ts", resolveDir: upstream, sourcefile: "power-probe.ts",
    },
    absWorkingDir: upstream, platform: "node", format: "cjs", target: ["node22"], write: false, bundle: true,
    plugins: [{ name: "power-flat-probe", setup(build) {
      build.onResolve({ filter: /^@lc26-ab\/power$/ }, () => ({ path: path.join(import.meta.dirname, "power.ts") }));
      build.onLoad({ filter: /VehiclePhysics\.ts$/ }, async ({ path: filename }) => filename === vehiclePath ? {
        contents: powerFidelitySourcePatch(await readFile(filename, "utf8")), loader: "ts",
      } : undefined);
      build.onLoad({ filter: /[\\/]f12026-car[\\/]ers-2026\.ts$/ }, async ({ path: filename }) => ({
        contents: ersDeploymentSourcePatch(await readFile(filename, "utf8")), loader: "ts",
      }));
      build.onLoad({ filter: /[\\/]f1-energy-circuits\.ts$/ }, async ({ path: filename }) => ({
        contents: riseErsGeographySourcePatch(await readFile(filename, "utf8")), loader: "ts",
      }));
      build.onLoad({ filter: /[\\/]straight-mode-zones\.ts$/ }, async ({ path: filename }) => ({
        contents: sepangStraightModeSourcePatch(await readFile(filename, "utf8")), loader: "ts",
      }));
    } }],
  });
  const tmp = await mkdtemp(path.join(os.tmpdir(), "lc26-power-probe-"));
  const adapter = path.join(tmp, "physics.cjs");
  try {
    await writeFile(adapter, result.outputFiles[0].contents);
    return require(adapter);
  } finally {
    delete require.cache[adapter];
    await unlink(adapter).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(tmp);
  }
}

const { VehiclePhysics, FlatGroundQuery, LC26_TUNED_CONFIG, withPowerFidelity, harvestFidelityCeilingW, rearHydraulicFidelityNm } = await loadNative();
const base = { id: "lc26", config: LC26_TUNED_CONFIG };
const trial = withPowerFidelity(base);
assert.equal(withPowerFidelity(trial), trial);
assert.equal(base.config.pitwallPowerFidelity, undefined);
assert.equal(base.config.ers.ERS_MAX_CHARGE, 4e6);
assert.equal(trial.config.ers.ERS_MAX_CHARGE, 4.5e6);
assert.equal(Math.max(...trial.config.engine.powerCurve.map(p => p[1])), 420);
assert.equal(trial.config.ers.maxHarvestW * trial.config.ers.harvestEfficiency, 375e3);
assert.equal(trial.config.ers.ERS_MAX_DEPLOY / trial.config.ers.deployEfficiency, 350e3);
const { ERS_MAX_CHARGE: capacityJ, harvestPerLapJ: lapCapJ, harvestEfficiency, deployEfficiency, maxHarvestW } = trial.config.ers;
const maxDcW = maxHarvestW * harvestEfficiency;
const dt = 0.002;
const ground = new FlatGroundQuery();
const close = (actual, expected, tolerance = 1e-7) => assert(Math.abs(actual - expected) <= tolerance, `${actual} vs ${expected} (±${tolerance})`);

// Test the pure envelope at its axis limits and the pressure bound at different pad temperatures.
const recoveryW = (soc, speed, roomJ = lapCapJ) => harvestFidelityCeilingW(maxHarvestW, soc * capacityJ, capacityJ, roomJ, speed, harvestEfficiency, dt);
close(recoveryW(0.5, 100), maxHarvestW);
close(recoveryW(0.98, 100), maxHarvestW / 2);
close(recoveryW(0.5, 17.5), maxHarvestW / 2);
close(recoveryW(1, 100), 0);
close(recoveryW(0.5, 100, 0), 0);
close(recoveryW(0.5, 5), 0);
for (const roomJ of [0, 10, 1000, 20_000, 80_000, 200_000]) assert(recoveryW(0.5, 100, roomJ) * harvestEfficiency * dt <= roomJ);
for (const regenNm of [0, 240, 400, 650]) close(rearHydraulicFidelityNm(650, regenNm, 650, 0.9, 0.3) + regenNm, 650);
close(rearHydraulicFidelityNm(650, 0, 650, 0.6, 0.3), 468);
close(rearHydraulicFidelityNm(650, 0, 650, 0.6, 0.8), 390);
close(rearHydraulicFidelityNm(1_000, 0, 100, 0.9, 0.8), 108);

function run(profile, { speed, gear, soc = 0.5, lapFill = 0, seconds = 0.5, brake = 0, throttle = 0, steer = 0 }) {
  const v = new VehiclePhysics({ ground, config: structuredClone(profile.config), performanceMode: "RAC" });
  v.reset(0, 0, 0, speed);
  // Controlled rolling start in the specified gear. Initialize the coupled crank explicitly to match axle speed.
  if (gear !== undefined) {
    v.gear = gear;
    v.engineOmega = v.drivenOmega() * v.totalRatio();
  }
  const firstGear = v.gear;
  const startJ = v.ersEnergyJ = soc * profile.config.ers.ERS_MAX_CHARGE;
  const startHarvestJ = v.lapHarvestJ = lapFill * lapCapJ;
  let mgukDcPeakW = 0;
  let rearSlipPeak = 0, icePeakW = 0;
  for (let i = 0; i < Math.round(seconds / dt); i++) {
    v.step(dt, { throttle, brake, steer });
    assert(v.stateIsSane(), `Unstable state at sample ${i}`);
    assert(v.ersEnergyJ >= 0 && v.ersEnergyJ <= capacityJ);
    assert(v.lapHarvestJ <= lapCapJ);
    icePeakW = Math.max(icePeakW, v.iceMechanicalPowerW);
    if (profile === trial) assert(icePeakW <= 420_000.01, "ICE mechanical ceiling: " + icePeakW);
    const shaftW = v.telemetry.MGUK_POWER;
    const dcW = shaftW < 0 ? -shaftW * harvestEfficiency : shaftW / deployEfficiency;
    mgukDcPeakW = Math.max(mgukDcPeakW, dcW);
    rearSlipPeak = Math.max(rearSlipPeak, ...v.wheels.slice(2).map(wheel => Math.abs(wheel.slipRatio)));
  }
  const recoveredJ = v.lapHarvestJ - startHarvestJ;
  const storeDeltaJ = v.ersEnergyJ - startJ;
  if (profile === trial && brake > 0) {
    assert(mgukDcPeakW <= maxDcW + 1e-5, `Harvest ${mgukDcPeakW} W exceeds ${maxDcW} W`);
    close(storeDeltaJ, recoveredJ, 1e-5);
  }
  return { firstGear, icePeakW, endSpeedMps: Math.hypot(v.velocity.x, v.velocity.z), rearSlipPeak, mgukDcPeakW, recoveredJ, storeDeltaJ };
}

const rollOn = { speed: 28, gear: 2, soc: 0.55, seconds: 1, throttle: 0.9, steer: 0.06 };
const rollBase = run(base, rollOn);
const rollTrial = run(trial, rollOn);
assert(rollTrial.rearSlipPeak < rollBase.rearSlipPeak);
assert(rollTrial.endSpeedMps < rollBase.endSpeedMps);
const highGear = { ...rollOn, speed: 53, gear: 4 };
assert(run(trial, highGear).endSpeedMps < run(base, highGear).endSpeedMps);

const brakeG2 = { speed: 28, gear: 2, brake: 0.3 };
const brakeBaseRoom = run(base, brakeG2);
const brakeBaseFull = run(base, { ...brakeG2, soc: 1 });
const brakeTrialRoom = run(trial, brakeG2);
const brakeTrialFull = run(trial, { ...brakeG2, soc: 1 });
const brakeTrialNearFull = run(trial, { ...brakeG2, soc: 0.98 });
const brakeTrialNearLapCap = run(trial, { ...brakeG2, lapFill: 0.99 });
const baselineGapMps = Math.abs(brakeBaseFull.endSpeedMps - brakeBaseRoom.endSpeedMps);
const trialGapMps = Math.abs(brakeTrialFull.endSpeedMps - brakeTrialRoom.endSpeedMps);
assert(trialGapMps < baselineGapMps * 0.4);
assert(brakeTrialRoom.recoveredJ > 0);
for (const row of [brakeTrialNearFull, brakeTrialNearLapCap]) {
  assert(row.recoveredJ > 0 && row.mgukDcPeakW < brakeTrialRoom.mgukDcPeakW * 0.6);
}
assert.equal(brakeTrialFull.recoveredJ, 0);
assert.equal(run(trial, { ...brakeG2, lapFill: 1 }).recoveredJ, 0);
assert.equal(run(trial, { speed: 2.5, brake: 0.12, seconds: 0.25 }).recoveredJ, 0);

const hardStop = { speed: 25, brake: 0.8 };
const hardBase = run(base, hardStop);
const hardTrial = run(trial, hardStop);
close(hardTrial.rearSlipPeak, hardBase.rearSlipPeak, 0.005);
close(hardTrial.endSpeedMps, hardBase.endSpeedMps, 0.005);
const wideSweep = [40, 55, 65, 75, 85].flatMap(speed => [0.38, 0.8, 1]
  .map(brake => run(trial, { speed, brake, seconds: 0.4 })));

const icePeakW = Math.max(...[50,60,70,80].map((speed,i) =>
  run(trial,{speed,gear:i+5,seconds:3,throttle:1,soc:0.85}).icePeakW));
assert(icePeakW > 419000, "ICE output at full throttle: " + icePeakW);
console.log(JSON.stringify({
  lowGearRollOn: { base: rollBase, trial: rollTrial },
  highGear: { base: run(base,highGear), trial: run(trial,highGear) },
  icePeakW,
  brakePedalConsistency: { baselineGapMps, trialGapMps, trialWithHeadroom: brakeTrialRoom,
    trialWithFullStore: brakeTrialFull, trialNearFullStore: brakeTrialNearFull, trialNearLapCap: brakeTrialNearLapCap },
  hardStop: { base: hardBase, trial: hardTrial },
  harvestSweep: { cases: wideSweep.length, peakDcW: Math.max(...wideSweep.map(row => row.mgukDcPeakW)), maxDcW },
}, null, 2));
