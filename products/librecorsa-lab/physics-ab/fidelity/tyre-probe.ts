import assert from "node:assert/strict";
import { wearGripMultiplier } from "@/lib/sim/ac-tyre";
import type { CarPhysicsConfig } from "@/lib/sim/f12026-car/F12026CarConfig";
import { LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import type { GroundQuery } from "@/lib/sim/f12026-car/TrackColliderQuery";
import { createTyreRuntime, VehiclePhysics } from "@/lib/sim/f12026-car/VehiclePhysics";
import { withTyreFidelity } from "./tyres";

const SLICKS = ["soft", "medium", "hard"] as const;
type Slick = typeof SLICKS[number];
const DT = 0.01;
const AMBIENT_C = 24;
const TRACK_C = 32;
const STINT_SECONDS = 720;
const REPORT_STEPS = new Set([30, 90, 180, 360, STINT_SECONDS].map(seconds => Math.round(seconds / DT)));
const GROUND: GroundQuery = {
  smooth: true,
  query(_x, _z, _probe, out) {
    Object.assign(out, { height: 0, nx: 0, ny: 1, nz: 0, surface: "road", grip: 1 });
    return true;
  },
};

function fixture(config: CarPhysicsConfig, slot: Slick, tyreStartC = AMBIENT_C) {
  const compound = config.compoundSlots[slot];
  const td = config.tyreCompounds[compound];
  assert(td);
  const car = new VehiclePhysics({ ground: GROUND, config, compound, ambientC: AMBIENT_C, trackTempC: TRACK_C });
  car.reset(0, 0, 0, 40);
  for (const w of car.wheels) {
    w.surfaceTempC = w.coreTempC = w.gasTempC = w.rimTempC = tyreStartC;
    for (const band of [w.bandTempsC, w.bandCarcassTempsC, w.bandCoreTempsC, w.circumferentialTempsC]) band.fill(tyreStartC);
    w.grounded = true;
    w.ground.grip = 1;
    w.bandLoadShares.fill(1 / 3);
  }
  car.refreshTyrePressures();
  // Exercise the existing slow native heat/wear step under prescribed wheel
  // loads, leaving the pinned game source and its private API untouched.
  const thermalStep = Reflect.get(car, "updateThermal");
  assert(typeof thermalStep === "function", "Native thermal step unavailable");
  return { car, td, rt: createTyreRuntime(td), step: () => Reflect.apply(thermalStep, car, [DT]) };
}

function runStint(config: CarPhysicsConfig, slot: Slick) {
  const { car, rt, step } = fixture(config, slot);
  const snapshot = (t: number) => {
    const w = car.wheels[0];
    // Same native bulk/surface mixture as brush-tyre force calculation; the
    // fixture feeds identical loads to the three tread bands.
    const bulkC = w.bandCarcassTempsC[0];
    const treadMixC = bulkC + 0.3 * (w.surfaceTempC - bulkC);
    const result = {
      t, surfaceC: w.surfaceTempC, bulkC, coreC: w.coreTempC, pressurePsi: w.pressurePsi,
      wear: w.wear, wearGripRelative: rt.wearCurve?.evaluate(w.wear * rt.wearOutKm) ?? wearGripMultiplier(w.wear),
      thermalGripRelative: rt.thermal.evaluate(treadMixC), graining: w.grainLevel, blistering: w.blisterLevel,
    };
    assert(Object.values(result).every(Number.isFinite));
    return result;
  };
  const samples = [snapshot(0)];
  for (let i = 1; i <= Math.round(STINT_SECONDS / DT); i++) {
    // Alternating lateral work and straight coasting. All profiles receive the
    // same synthetic inputs instead of a pace or slip feedback loop.
    const loaded = ((i - 1) % 1800) < 900;
    for (const w of car.wheels) {
      w.fz = loaded ? 3200 : 2000;
      w.vx = loaded ? 45 : 55;
      w.omega = w.vx / w.rollingRadius;
      w.slipVelX = loaded ? 0.65 : 0.08;
      w.vy = loaded ? 2.25 : 0.025;
      w.fx = loaded ? 800 : 100;
      w.fy = loaded ? 4200 : 50;
      w.combinedSlip = loaded ? 0.19 : 0.01;
    }
    step();
    if (REPORT_STEPS.has(i)) samples.push(snapshot(i * DT));
  }
  return {
    coldGripAt24: rt.thermal.evaluate(AMBIENT_C), warmGripAt100: rt.thermal.evaluate(100),
    hotGripAt160: rt.thermal.evaluate(160), wearOutKm: rt.wearCurve ? rt.wearOutKm : null, samples,
  };
}

function runFullLock(config: CarPhysicsConfig, slot: Slick) {
  const { car, td, step } = fixture(config, slot, 80);
  const mu = (LC26_SIM_PROFILE.speedProfile?.muLat ?? LC26_SIM_PROFILE.padLateralMu) * td.modelData.falloff_level;
  for (const w of car.wheels) {
    w.fz = 2900;
    w.vx = 43;
    w.vy = 0;
    w.omega = 0;
    w.slipVelX = -w.vx;
    w.fx = -mu * w.fz;
    w.fy = 0;
    w.combinedSlip = 1;
  }
  for (let i = 0; i < Math.round(0.6 / DT); i++) step();
  return car.wheels[0].flatSpotSeverity;
}

/** Dry tyre load-cycle and lock-up bench, independent of the RISE AI stint. */
export function probeTyres() {
  const stock = LC26_SIM_PROFILE.config;
  const snapshot = JSON.stringify(stock.tyreCompounds);
  const upgrade = withTyreFidelity(LC26_SIM_PROFILE).config;
  const probe = (config: CarPhysicsConfig) => ({
    soft: { ...runStint(config, "soft"), fullLockFlatSpot: runFullLock(config, "soft") },
    medium: { ...runStint(config, "medium"), fullLockFlatSpot: runFullLock(config, "medium") },
    hard: { ...runStint(config, "hard"), fullLockFlatSpot: runFullLock(config, "hard") },
  });
  const baseline = probe(stock);
  const candidate = probe(upgrade);
  assert.equal(JSON.stringify(stock.tyreCompounds), snapshot, "Baseline tyre data changed");
  for (const slot of ["intermediate", "wet"] as const) {
    const tyre = stock.compoundSlots[slot];
    assert.equal(upgrade.tyreCompounds[tyre], stock.tyreCompounds[tyre], "Wet tyres changed");
  }
  assert(candidate.soft.coldGripAt24 > candidate.medium.coldGripAt24 && candidate.medium.coldGripAt24 > candidate.hard.coldGripAt24);
  for (const slot of SLICKS) {
    assert.equal(candidate[slot].warmGripAt100, baseline[slot].warmGripAt100);
    assert.equal(candidate[slot].hotGripAt160, baseline[slot].hotGripAt160);
  }
  const [softEnd, medEnd, hardEnd] = SLICKS.map(slot => candidate[slot].samples.at(-1)!);
  assert(softEnd.wear > medEnd.wear && medEnd.wear > hardEnd.wear);
  assert(softEnd.wearGripRelative < medEnd.wearGripRelative && medEnd.wearGripRelative < hardEnd.wearGripRelative);
  assert(candidate.soft.samples[1].thermalGripRelative > candidate.medium.samples[1].thermalGripRelative
    && candidate.medium.samples[1].thermalGripRelative > candidate.hard.samples[1].thermalGripRelative);
  const lockUpRatios = SLICKS.map(slot => candidate[slot].fullLockFlatSpot / baseline[slot].fullLockFlatSpot);
  for (let i = 0; i < SLICKS.length; i++) {
    assert(Math.abs(lockUpRatios[i] - (1.2 - 0.2 * i)) < 1e-4, `Reference ${SLICKS[i]} lock-up abrasion: ${lockUpRatios[i]}`);
  }
  return {
    method: "Native thermal/wear step, fixed wheel load and slip cycle, no circuit pace model",
    ambientC: AMBIENT_C, trackC: TRACK_C, durationS: STINT_SECONDS, loadedCoastCycleS: [9, 9],
    fullLockInput: { durationS: 0.6, loadN: 2900, speedMps: 43 }, baseline, candidate,
  };
}
