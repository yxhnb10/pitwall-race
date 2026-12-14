import { wearGripMultiplier } from "@/lib/sim/ac-tyre";
import { LC26_TYRES } from "@/lib/sim/lc26-data";
import type { TyresCompoundData } from "@/lib/sim/f12026-car/F12026CarConfig";
import type { CarSimProfile } from "@/lib/sim/f12026-car/F12026CarSim";

const SLICKS = ["soft", "medium", "hard"] as const;
type Slick = typeof SLICKS[number];

// Candidate sensitivities about LC26's medium. Its warm peak, tyre pressure setup,
// geometry and base friction are carried through unchanged on each compound.
const TUNING = {
  soft: { coldLoss: 0.90, treadCapacity: 0.94, lockAbrasion: 1.20 },
  medium: { coldLoss: 1, treadCapacity: 1, lockAbrasion: 1 },
  hard: { coldLoss: 1.15, treadCapacity: 1.06, lockAbrasion: 0.80 },
} satisfies Record<Slick, { coldLoss: number; treadCapacity: number; lockAbrasion: number }>;

const WARM_ANCHOR_C = 80; // LC26's existing 80 °C curve anchor and default preheat.
const WEAR_STOPS = [0, 0.10, 0.25, 0.45, 0.50, 0.65, 0.80, 0.90, 1] as const;
// Stock generic in VehiclePhysics.updateThermal, per slip joule and per N·m rolled.
const STOCK_SLIP_WEAR_PER_J = 1.4e-8;
const STOCK_ROLL_WEAR_PER_N_M = 2.5e-10;

function coldGripCurve(data: TyresCompoundData["thermalData"]["thermalPerformanceCurve"], lossScale: number) {
  const warm = data.find(([temp]) => temp === WARM_ANCHOR_C);
  if (!warm || lossScale === 1) return data;
  const line = warm[1];
  return data.map(([temp, grip]): [number, number] =>
    [temp, temp < WARM_ANCHOR_C ? line - (line - grip) * lossScale : grip]);
}

/** An optional dry-tyre model for the LC26 benchmark. Native tyre force and heat
 * calculations consume the profile; baseline and wet compounds keep their data.
 */
export function withTyreFidelity(profile: CarSimProfile): CarSimProfile {
  const { config } = profile;
  const tyreCompounds = { ...config.tyreCompounds };
  const referenceMu = profile.speedProfile?.muLat ?? profile.padLateralMu;
  for (const slot of SLICKS) {
    const compoundKey = config.compoundSlots[slot];
    const current = tyreCompounds[compoundKey];
    if (!current) throw new Error(`Missing LC26 ${slot} tyre compound`);
    const tuning = TUNING[slot];
    const thermal = current.thermalData;
    const loadRefN = current.modelData.Fz0;
    // LC26 already assigns a fractional loss per joule to each rubber. Convert
    // that to the rigid-body tyre's native load-weighted sliding distance using
    // work ≈ μ_ref · normal load · slide distance. This is an estimated bridge
    // between the two engine models. The x-axis is tread slip, not car mileage.
    const loadedSlideWear = LC26_TYRES[slot].front.wearPerJ * referenceMu;
    const wearOutKm = 1 / (1000 * loadedSlideWear * loadRefN);
    // Native local abrasion starts from the compound's wear delta. Normalize
    // that delta at a reference full lock (slide speed ≈ road speed, post-peak
    // grip) before applying the compound ordering, to keep the long-stint wear
    // re-scaling from multiplying lock-up damage a second time.
    const lockedMu = referenceMu * current.modelData.falloff_level;
    const stockLockWear = STOCK_SLIP_WEAR_PER_J * lockedMu + STOCK_ROLL_WEAR_PER_N_M;
    tyreCompounds[compoundKey] = {
      ...current,
      wear: {
        loadScaled: true,
        loadRefN,
        curve: WEAR_STOPS.map((fraction): [number, number] => [
          fraction * wearOutKm,
          100 * wearGripMultiplier(fraction),
        ]),
      },
      flatSpotSoftness: (current.flatSpotSoftness ?? 1) * tuning.lockAbrasion * stockLockWear / loadedSlideWear,
      thermalData: {
        ...thermal,
        thermalPerformanceCurve: coldGripCurve(thermal.thermalPerformanceCurve, tuning.coldLoss),
        // Vary the heat capacity of the rubber taking most of the sliding heat.
        // Sidewall, gas, rim and cooling paths retain the fitted LC26 values.
        surfaceHeatCapacity: thermal.surfaceHeatCapacity * tuning.treadCapacity,
        subsurfaceHeatCapacity: (thermal.subsurfaceHeatCapacity ?? 0.62 * thermal.coreHeatCapacity) * tuning.treadCapacity,
        // Clean up under contact slip, so a cold grained tyre does not clear on a coast.
        ...(thermal.tread ? { tread: { ...thermal.tread, wearOffWithSlip: true } } : {}),
      },
    };
  }
  return { ...profile, config: { ...config, tyreCompounds } };
}
