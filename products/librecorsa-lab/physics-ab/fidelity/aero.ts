import type { AeroRideHeightMap, WingData } from "@/lib/sim/f12026-car/F12026CarConfig";
import type { CarSimProfile } from "@/lib/sim/f12026-car/F12026CarSim";
import { LC26_WINGS } from "@/lib/sim/lc26-data";
import { Lut } from "@/lib/sim/lut";

const RAD_TO_DEG = 180 / Math.PI;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const unit = (x: number) => clamp(x, 0, 1);
const floorStrips = LC26_WINGS.filter((wing) => wing.name.startsWith("FLOOR_"));
const dataWing = (name: string) => LC26_WINGS.find((wing) => wing.name === name)!;

// The stock LC26 path has two 2 MN/m, 20 kNs/m contacts in VehiclePhysics. The native
// four-corner path assigns a quarter of the configuration to each corner.
const STOCK_PAIR_RATE_N_PER_M = 2 * 2_000_000;
const STOCK_PAIR_DAMPING_NS_PER_M = 2 * 20_000;
// Bench assumptions: 25% of initial stiffness stiffens, doubling per 10 mm of penetration.
// Wear scale and margin are test parameters, not measured LC26 values.
const PLANK_PROGRESSIVE_SHARE = 0.25;
const PLANK_GROWTH_PER_M = Math.log(2) / 0.01;
const BENCH_WEAR_MARGIN_MM = 1;
const BENCH_WEAR_MM_PER_MJ = 0.25;
// Approximate flow adjustment with a first-order lag from convective travel at 180 km/h.
const FLOW_REFERENCE_M_PER_S = 50;

type ForceAreas = { front: number; rear: number; drag: number; dragMoment: number };
type FloorSample = { x: number; frontWeight: number; liftWeight: number; dragWeight: number };

const zeroAreas = (): ForceAreas => ({ front: 0, rear: 0, drag: 0, dragMoment: 0 });
const uniform = (value: number) => [[0, value]] as const;

/** Experimental aero and bottom contact, applied only to the supplied LC26 comparison profile. */
export function withAeroFidelity(profile: CarSimProfile): CarSimProfile {
  const { aero, chassis } = profile.config;
  if (profile.id !== "lc26") throw new Error("Aero fidelity expects the LC26 profile");
  if (aero.rhMap) throw new Error("Aero fidelity expects the original LC26 wing configuration");

  const fRef = aero.front_target_height;
  const rRef = aero.rear_target_height;
  const meanRef = (fRef + rRef) / 2;
  const length = chassis.wheelbase;
  const cgToRear = length * chassis.frontWeightFraction;
  const frontWeight = (z: number) => (z + cgToRear) / length;
  const staticRake = Math.asin((rRef - fRef) / length) * RAD_TO_DEG;
  const pitchDelta = (f: number, r: number) => Math.atan2(r - f, length) * RAD_TO_DEG - staticRake;
  const bodyDragY = aero.dragCentreY ?? 0;
  const splitFloor = floorStrips.flatMap((strip) =>
    [-0.25, 0.25].map((station): FloorSample => {
      const halfArea = strip.chord * strip.span / 2;
      return {
        x: strip.position[0],
        frontWeight: unit(frontWeight(strip.position[2] + station * strip.chord)),
        liftWeight: halfArea * strip.clGain,
        dragWeight: halfArea * strip.cdGain,
      };
    }),
  );
  const totalFloorLiftWeight = splitFloor.reduce((sum, s) => sum + s.liftWeight, 0);
  const totalFloorDragWeight = splitFloor.reduce((sum, s) => sum + s.dragWeight, 0);

  const elements = aero.wings.map((spec) => {
    const aoaCl = new Lut(spec.lutAOA_CL), aoaCd = new Lut(spec.lutAOA_CD);
    const ghCl = new Lut(spec.lutGH_CL_mult), ghCd = new Lut(spec.lutGH_CD_mult);
    const refAngle = spec.name === "VENTURI_FLOOR" ? staticRake + pitchDelta(fRef, rRef) : spec.angleDeg + pitchDelta(fRef, rRef);
    const refCl = aoaCl.evaluate(refAngle), refCd = aoaCd.evaluate(refAngle);
    // Map aero reads wing angle LUTs as additive offsets. Center them on the stock
    // angle so trim/package controls still work and nominal aero is counted only once.
    const offsets: WingData = {
      ...spec,
      lutAOA_CL: spec.lutAOA_CL.map(([x, y]) => [x, y - refCl]),
      lutAOA_CD: spec.lutAOA_CD.map(([x, y]) => [x, y - refCd]),
    };
    return {
      spec, offsets, aoaCl, aoaCd, ghCl, ghCd, refCl, refCd,
      yawCl: new Lut(spec.lutYaw_CL_mult ?? uniform(1)),
      yawCd: new Lut(spec.lutYaw_CD_mult ?? uniform(1)),
    };
  });

  // Evaluate the original element surfaces at the new pickup geometry. At the standard
  // ride heights and zero roll, all virtual floor locations agree with the original mean.
  // The engine still applies the stock resultant floor center of pressure at reference.
  const sample = (f: number, r: number, rollDeg = 0, yawDeg = 0) => {
    const out: ForceAreas = {
      front: aero.front_lift, rear: aero.rear_lift, drag: aero.drag, dragMoment: aero.drag * bodyDragY,
    };
    const rollSlope = Math.sin(rollDeg / RAD_TO_DEG);
    for (const { spec, aoaCl, aoaCd, ghCl, ghCd, yawCl, yawCd } of elements) {
      const isFloor = spec.name === "VENTURI_FLOOR";
      const angle = pitchDelta(f, r) + (isFloor ? staticRake : spec.angleDeg);
      const effectiveCL = spec.area * aoaCl.evaluate(angle) * yawCl.evaluate(Math.abs(yawDeg));
      const effectiveCD = spec.area * aoaCd.evaluate(angle) * yawCd.evaluate(Math.abs(yawDeg));
      let lift = 0, drag = 0;
      let floorPitchShift = 0;
      const share = frontWeight(spec.positionZ);
      if (isFloor && spec.heightRef === "mean") {
        for (const strip of splitFloor) {
          const height = meanRef + (f - fRef) * strip.frontWeight + (r - rRef) * (1 - strip.frontWeight) + strip.x * rollSlope;
          const load = effectiveCL * ghCl.evaluate(height) * strip.liftWeight / totalFloorLiftWeight;
          lift += load;
          drag += effectiveCD * ghCd.evaluate(height) * strip.dragWeight / totalFloorDragWeight;
          floorPitchShift += load * (strip.frontWeight - unit(share));
        }
      } else {
        const height = spec.heightRef === "front" ? f : spec.heightRef === "rear" ? r : (f + r) / 2;
        lift = effectiveCL * ghCl.evaluate(height);
        drag = effectiveCD * ghCd.evaluate(height);
      }
      out.front += lift * share + floorPitchShift;
      out.rear += lift * (1 - share) - floorPitchShift;
      out.drag += drag;
      out.dragMoment += drag * (spec.dragY ?? bodyDragY);
    }
    return out;
  };
  const reference = sample(fRef, rRef);
  const referenceClA = reference.front + reference.rear;
  const referenceBalance = reference.front / referenceClA;
  const dragCentreY = reference.dragMoment / reference.drag;
  // Set-point/trim offsets are evaluated again by VehiclePhysics. Subtract the untrimmed
  // pitch part at each grid node, using the engine's clamped axle split for these offsets.
  const angleOffset = (f: number, r: number) => {
    const pitch = pitchDelta(f, r);
    const out = zeroAreas();
    for (const { spec, aoaCl, aoaCd, refCl, refCd } of elements) {
      const angle = spec.angleDeg + pitch;
      const lift = spec.area * (aoaCl.evaluate(angle) - refCl);
      const share = unit(frontWeight(spec.positionZ));
      out.front += lift * share;
      out.rear += lift * (1 - share);
      out.drag += spec.area * (aoaCd.evaluate(angle) - refCd);
    }
    return out;
  };

  // Axes in metres. Include the exact LC26 reference and several knots through the
  // floor and diffuser's existing low-clearance stall ranges. Runtime interpolation
  // is bilinear and clamps to the outer grid, as the native map path does.
  const axis = (referenceHeight: number) =>
    [...new Set([0, .01, .016, .02, .026, .033, .04, .05, .06, .07, .08, .10, .13, .18, .24, referenceHeight])].sort((a, b) => a - b);
  const frontRh = axis(fRef);
  const rearRh = axis(rRef);
  const cl: number[][] = [], cd: number[][] = [], balance: number[][] = [];
  for (const r of rearRh) {
    const clRow: number[] = [], cdRow: number[] = [], balanceRow: number[] = [];
    for (const f of frontRh) {
      const a = sample(f, r), offset = angleOffset(f, r);
      // Keep the reference drag line fixed for native map-force application. Account
      // for the height-varying drag pitch moment at straight, zero-roll grid conditions.
      const remainingDragMoment = a.dragMoment - a.drag * dragCentreY;
      const front = a.front - offset.front - remainingDragMoment / length;
      const rear = a.rear - offset.rear + remainingDragMoment / length;
      const lift = front + rear;
      clRow.push(lift / referenceClA);
      cdRow.push((a.drag - offset.drag) / reference.drag);
      balanceRow.push(unit(front / lift));
    }
    cl.push(clRow);
    cd.push(cdRow);
    balance.push(balanceRow);
  }

  const scaled = (a: ForceAreas) => {
    const lift = a.front + a.rear;
    return [lift / referenceClA, a.drag / reference.drag, a.front / lift - referenceBalance];
  };
  const roll = [-5, -4, -3, -2, -1, -0.5, 0, 0.5, 1, 2, 3, 4, 5]
    .map((deg) => ({ deg, mult: scaled(sample(fRef, rRef, deg)) }));
  const yaw = [-30, -20, -10, -5, -2, 0, 2, 5, 10, 20, 30]
    .map((deg) => ({ deg, mult: scaled(sample(fRef, rRef, 0, deg)) }));
  const dimension = (rows: typeof roll, index: number) =>
    rows.map(({ deg, mult }) => [deg, mult[index]] as const);

  // The map's active-aero API uses an axle allocation rather than per-element lever
  // arms. Calibrate each flap's total lift and full-open combined drag at reference.
  const activeAero = { dClAFront: 0, dClARear: 0, dCdA: 0 };
  for (const { spec, refCl, refCd, ghCl, ghCd } of elements) {
    if (!spec.drs) continue;
    const refHeight = spec.heightRef === "front" ? fRef : spec.heightRef === "rear" ? rRef : meanRef;
    const dLift = refCl * spec.area * ghCl.evaluate(refHeight) * (spec.drs.clMult - 1);
    if (spec.name === "FRONT_WING") activeAero.dClAFront += dLift;
    else activeAero.dClARear += dLift;
    activeAero.dCdA += refCd * spec.area * ghCd.evaluate(refHeight) * (spec.drs.cdMult - 1);
  }

  const rhMap: AeroRideHeightMap = {
    clA: referenceClA, cdA: reference.drag,
    frontPickupY: aero.floorOffsetY, rearPickupY: aero.floorOffsetY, frontRh, rearRh, cl, cd, balance,
    rollCl: dimension(roll, 0), rollCd: dimension(roll, 1), rollBalance: dimension(roll, 2),
    yawCl: dimension(yaw, 0), yawCd: dimension(yaw, 1), yawBalance: dimension(yaw, 2),
    frontDelayS: dataWing("FRONT_L").chord / FLOW_REFERENCE_M_PER_S,
    rearDelayS: (dataWing("FLOOR_FL").chord / 2 + dataWing("DIFFUSER_RL").chord) / FLOW_REFERENCE_M_PER_S,
    dragDelayS: (length / 2) / FLOW_REFERENCE_M_PER_S,
    activeAero,
  };
  return {
    ...profile,
    config: {
      ...profile.config,
      aero: {
        ...aero,
        dragCentreY,
        wings: elements.map(({ offsets }) => offsets),
        rhMap,
        plankPhysics: {
          kLinearNm: STOCK_PAIR_RATE_N_PER_M * (1 - PLANK_PROGRESSIVE_SHARE),
          kExpNm: STOCK_PAIR_RATE_N_PER_M * PLANK_PROGRESSIVE_SHARE,
          betaPerM: PLANK_GROWTH_PER_M,
          dampNsPerM: STOCK_PAIR_DAMPING_NS_PER_M,
          frictionMu: 0.35,
          initialWearMarginMm: BENCH_WEAR_MARGIN_MM,
          wearMmPerMJ: BENCH_WEAR_MM_PER_MJ,
        },
      },
    },
  };
}
