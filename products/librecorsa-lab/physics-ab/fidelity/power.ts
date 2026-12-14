import type { CarSimProfile } from "@/lib/sim/f12026-car/F12026CarSim";

type Points = ReadonlyArray<readonly [number, number]>;
const cap = (x: number, max: number) => Math.min(max, Math.max(0, x));
const fade = (x: number) => {
  const t = cap(x, 1);
  return t * t * (3 - 2 * t);
};

function interpolate(points: Points | undefined, gear: number): number {
  const values = points && [...points].sort(([a], [b]) => a - b);
  if (!values?.length) return 1;
  if (gear <= values[0][0]) return values[0][1];
  for (let i = 1; i < values.length; i++) {
    const [b, yb] = values[i];
    if (gear <= b) {
      const [a, ya] = values[i - 1];
      return ya + (yb - ya) * (gear - a) / (b - a);
    }
  }
  return values.at(-1)![1];
}

// FIA 2027 C5.2.3–4,7–11. 420 kW is PITWALL's target at 48% peak efficiency.
// The absolute cap applies at the DC bus. Keep shaft losses in the vehicle equations.
export const LC26_PU = {
  iceKw: 420, normalW: 300_000, overtakeW: 350_000, harvestW: 375_000, storeJ: 4_500_000,
} as const;

function engineMap(stock: Points): Points {
  // Retain turbo spool, the low-RPM curve and high-RPM falloff. Insert the fuel-flow knee.
  const knee = 10500;
  const gain = LC26_PU.iceKw / interpolate(stock, knee);
  return [...new Set([...stock.map(([rpm]) => rpm), knee])].sort((a,b) => a-b).map(rpm => {
    const flowMJh = Math.min(3150, 0.284 * rpm + 168);
    return [rpm, Math.min(LC26_PU.iceKw * (flowMJh / 3150), gain * interpolate(stock, rpm))] as const;
  });
}

// Local PLP calibration, pending published DOC-111 tables. Keep the specialist rev1 circuit map.
// Fade continuously from 310 to 345 km/h (OT 337.5 to 355). No hard step at the knee.
export function lc26LimitW(speed: number, ot: boolean, restricted: boolean, rev1: boolean, legacyW: number) {
  const ceiling = ot ? LC26_PU.overtakeW : LC26_PU.normalW;
  const envelope = rev1 ? legacyW : ceiling * (1 - fade(ot ? (speed - 337.5) / 17.5 : (speed - 310) / 35));
  return Math.min(ceiling, envelope, restricted ? 250_000 : Infinity);
}

export function withPowerFidelity(profile: CarSimProfile): CarSimProfile {
  const cfg: CarSimProfile["config"] & { pitwallPowerFidelity?: true } = profile.config;
  if (profile.id !== "lc26" || cfg.ers.regulations !== "f1-2026" || cfg.pitwallPowerFidelity) return profile;
  // The original profile is shared by the stock comparison and other sessions.
  // Carry through the input profile's ICE map in the remaining gears.
  const stock = cfg.engine.torqueByGear;
  const lowGearScale = [1, 0.86, 0.91, 0.97] as const;
  const torqueByGear: Points = [...new Set([0, 1, 2, 3, 4, cfg.gearbox.ratios.length, ...(stock?.map(([gear]) => gear) ?? [])])]
    .sort((a, b) => a - b).map(gear => [gear, interpolate(stock, gear) * (lowGearScale[gear] ?? 1)]);
  const maxHarvestW = LC26_PU.harvestW / cfg.ers.harvestEfficiency;
  const knee = maxHarvestW * 30 / (500 * Math.PI);
  const coastLut: [number,number][] = [[0,500], [knee,500]];
  for (let rpm = Math.ceil(knee / 250) * 250; rpm <= 16000; rpm += 250)
    coastLut.push([rpm, maxHarvestW * 30 / (Math.PI * rpm)]);
  const config: typeof cfg = {
    ...cfg, engine: { ...cfg.engine, torqueByGear, powerCurve: engineMap(cfg.engine.powerCurve) },
    ers: { ...cfg.ers, coastLut, maxHarvestW, ERS_MAX_CHARGE: LC26_PU.storeJ,
      ERS_MAX_DEPLOY: LC26_PU.overtakeW * cfg.ers.deployEfficiency },
    pitwallPowerFidelity: true,
  };
  return { ...profile, config };
}

/** Smooth the team's deploy request inside the existing FIA speed and power-reduction controller. */
export function lc26DeployStrategy(mode: string, race: boolean, soc: number, value: number, threshold: number,
  speedKmh: number, brakeAheadM: number, wetness: number, lowGrip: boolean) {
  const managed = mode === "RAC" || mode === "BAL" || mode === "LIC";
  const gripLoss = Math.max(lowGrip ? 0.65 : 0, cap(wetness, 1));
  // On a wet exit wheel torque is most valuable only once the car is hooked up.
  const gripShare = 1 - gripLoss * (0.19 + 0.29 * (1 - fade((speedKmh - 95) / 125)));
  if (mode === "CHR") return { normalShare: 0, gripShare, reserveJ: 0 };
  if (!managed) return { normalShare: 1, gripShare, reserveJ: 0 };

  // Race and Balanced reserve part of the 4.5 MJ working window for later exits and deliberate Boost.
  // Flying laps spend more freely. This reserve is a tune, independent of the FIA's recharge allowance.
  const reserveJ = (mode === "BAL" ? 680_000 : mode === "LIC" ? 840_000 : 440_000) * (race ? 1 : 0.36);
  const fast = fade((speedKmh - 195) / 85);
  const effort = Math.max(threshold, (race ? 0.30 : 0.21) + 0.16 * fast);
  const worth = Number.isFinite(value) ? fade((value / effort - 0.57) / 0.9) : 1;
  // Time to brake, not a fixed speed, distinguishes a long straight from a fast short link.
  const seconds = brakeAheadM / Math.max(15, speedKmh / 3.6);
  const horizon = Number.isFinite(seconds) ? 1 - fast * (1 - fade((seconds - 0.45) / 1.85)) : 1;
  const chargeHeadroom = fade((soc - reserveJ / LC26_PU.storeJ) / 0.24);
  return { normalShare: worth * horizon * chargeHeadroom, gripShare, reserveJ };
}

/** Shaft-side recovery limit for the step. Store state and lap allowance are on the DC side. */
export function harvestFidelityCeilingW(
  maxShaftW: number, storeJ: number, capacityJ: number, lapRoomJ: number, speedKmh: number, efficiency: number, dt: number,
): number {
  const roomJ = Math.max(0, Math.min(capacityJ - storeJ, lapRoomJ));
  // Calibratable only: taper the final 4% of the usable store window at either ceiling, and during the final crawl.
  return Math.min(
    maxShaftW * fade(roomJ / (0.04 * capacityJ)) * fade((speedKmh - 5) / 25),
    roomJ / (efficiency * dt),
  );
}

/** Rear pads cover the balance after driveline retardation, within the pedal-derived hydraulic pressure budget. */
export function rearHydraulicFidelityNm(demand: number, driveline: number, nominalMasterTorque: number, padMu: number, pedal: number): number {
  // Treat master torque as a pressure-equivalent request. The pressure multiplier is C11.6(b), not a pad map.
  const missing = Math.max(0, demand - driveline);
  const pressureLimit = 1.2 * nominalMasterTorque * padMu;
  const passive = cap(missing * padMu, pressureLimit);
  const targeted = cap(missing, pressureLimit);
  // Match the native heavy-pedal calibration. At light/medium pedal, hydraulic headroom can cover lost regen.
  return passive + (targeted - passive) * (1 - fade((pedal - 0.45) / 0.25));
}
