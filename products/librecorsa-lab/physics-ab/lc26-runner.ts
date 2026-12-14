import assert from "node:assert/strict";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { createLc26Sim, LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import { createGroundHit } from "@/lib/sim/f12026-car/TrackColliderQuery";
import { loadGlbGeometry } from "@lc26-ab/glb";
import { evaluateAeroWakeDeficit } from "@/lib/sim/aero-wake";
import { earnedAtDetection } from "@/lib/sim/overtaking-rules";
import { nativeHaloSample, unpackHalo } from "../racewall/broadcast-cockpit-feed";
import type { WeatherContactSample } from "@/lib/sim/weather";
import { fidelityProfile, type Fidelity } from "./fidelity/profile";
export { probeTyres } from "./fidelity/tyre-probe";

const G = 9.80665;
const FRAME_RATE = 50;
type Input = { t: number; steer: number; throttle: number; brake: number };
type EnergyFixture = {
  mode?: "RAC" | "BAL" | "LIC" | "CHR";
  boost?: boolean; overtake?: boolean; race?: "unearned" | "earned";
  detectionGapS?: number | null;
  timedNonRace?: boolean;
  brakeAheadM?: number; standingStart?: boolean;
  aidChanges?: Array<{ t: number; locked: boolean }>;
};
type Case = { id: string; startS: number; offsetM: number; speedMps: number; durationS: number; inputs: Input[];
  steeringMode?: "gamepad" | "matched-rack"; assistPreset?: "semi_pro" | "pro"; yawOffsetRad?: number;
  variant?: Fidelity; compound?: "soft" | "medium" | "hard" | "intermediate" | "wet"; charge?: number; tyreStartC?: number;
  autoGearbox?: boolean; initialGear?: number; straightAero?: boolean; detail?: boolean; aiPace?: number; sampleEvery?: number;
  wake?: { gapM: number; offsetM: number }; weather?: Array<WeatherContactSample & { t: number }>;
  energy?: EnergyFixture };
type RealCar = ReturnType<typeof createLc26Sim> & { pitwallNoRecovery: boolean; pitwallStranded: boolean };

const inputAt = (p: Input[], t: number, i: number): Input => {
  const a = p[i];
  const b = p[i + 1];
  if (!b || t <= a.t) return a;
  const f = Math.min(1, (t - a.t) / (b.t - a.t));
  return { t, steer: a.steer + (b.steer - a.steer) * f, throttle: a.throttle + (b.throttle - a.throttle) * f,
    brake: a.brake + (b.brake - a.brake) * f };
};

export function prepare(raw: Parameters<typeof setActiveTrack>[1], mesh: string, trackId: string) {
  assert(["rwanda_official_short", "rwanda_official", "sepang_practice"].includes(trackId), "LC26 benchmark expects a supported layout");
  setActiveTrack(trackId, raw);
  const track = getTrackData();
  const root = loadGlbGeometry(mesh);
  const newCar = (variant?: Fidelity): RealCar => {
    const car = createLc26Sim(track, root, fidelityProfile(LC26_SIM_PROFILE, variant)) as RealCar;
    car.pitwallNoRecovery = true;
    car.gamepadAssistEnabled = true;
    car.autoGearbox = true;
    return car;
  };
  const nominal = newCar();
  assert(nominal.onTrackColliders && nominal.groundQuery, "Native RISE collider failed to attach; cannot benchmark a kerb");
  const ground = nominal.groundQuery;
  const hit = createGroundHit();
  const terrain = { query: (x: number, yProbe: number, z: number) => ground.query(x, z, yProbe, hit)
    ? { y: hit.height, normal: [hit.nx, hit.ny, hit.nz], surface: hit.surface, grip: hit.grip }
    : null };
  const model = LC26_SIM_PROFILE.config;
  const c = model.chassis;
  const t = model.tyreCompounds.PhysicsTyreCompound_F1_Soft;
  const tireProperties = (geometry: typeof t.front, tire: typeof t.modelData, inertia: number) => ({
    radiusM: geometry.radius, widthM: geometry.width, rotationalInertiaKgM2: inertia,
    referenceLoadN: tire.Fz0, lateralGripAtReferenceLoad: tire.Dy0, longitudinalGripAtReferenceLoad: tire.Dx0,
    peakSlipAngleDeg: tire.friction_limit_angle ?? null, peakSlipRatio: tire.slip_ratio_limit,
    relaxationLengthM: { lateral: tire.relaxationLengthY, longitudinal: tire.relaxationLengthX },
    lateralGripCurve: tire.dyCurve, longitudinalGripCurve: tire.dxCurve,
  });
  const massKg = nominal.vehicle.totalMassKg;
  const vehicle = {
    id: "lc26", spec: "Production port rigid body LC26, balanced aero, default garage setup",
    massKg, massDryKg: c.totalMassKg, fuelKg: massKg - c.totalMassKg,
    wheelbaseM: c.wheelbase, cgHeightM: c.cgHeight, frontWeightFraction: c.frontWeightFraction,
    frontTrackM: c.trackWidthFront, rearTrackM: c.trackWidthRear, maxRoadWheelDeg: c.maxRoadWheelDeg,
    steeringRatio: LC26_SIM_PROFILE.steerRatio, frontMechanicalTrailM: c.ffbMechanicalTrailM,
    inertiaKgM2: Object.fromEntries(Object.entries(c.inertia).map(([axis, inertia]) => [axis, inertia * massKg / c.totalMassKg])),
    unsprungMassKg: { front: c.unsprungMassFront, rear: c.unsprungMassRear },
    wheelInertiaKgM2: { front: c.wheelInertiaFront, rear: c.wheelInertiaRear },
    tyreGeometry: { front: tireProperties(t.front, t.modelData, c.wheelInertiaFront),
      rear: tireProperties(t.rear, { ...t.modelData, ...t.rearOverride?.modelData }, c.wheelInertiaRear) },
    brakes: { pairTorqueNm: model.brakes.maxTorqueNm, frontBias: model.brakes.front_bias,
      fullPedalFrontWheelNm: model.brakes.maxTorqueNm * model.brakes.front_bias,
      fullPedalRearWheelNm: model.brakes.maxTorqueNm * (1 - model.brakes.front_bias) },
    aero: { model: model.aero.rhMap ? "ride-height map" : "wing and diffuser maps",
      frontRideHeightM: model.aero.front_target_height, rearRideHeightM: model.aero.rear_target_height,
      // These are single-point equivalents, not constants for the ride-height-dependent active aero model.
      equivalents: [30, 45, 60].map(speedMps => {
        const s = 700;
        nominal.teleportToDistance(s, speedMps, 0);
        const v = nominal.telemetry;
        const scale = 0.5 * v.airDensityKgM3 * speedMps * speedMps;
        return { s, speedMps, airDensityKgM3: v.airDensityKgM3,
          dragAreaM2: v.dragN / scale, downforceAreaM2: v.downforceN / scale,
          frontDownforceShare: v.frontDownforceN / v.downforceN };
      }) },
  };
  const locate = (s: number, offset: number) => {
    const sample = track.getSampleAtDistance(s);
    const b = sample.binormal;
    const length = Math.hypot(b.x, b.z) || 1;
    const p = sample.position;
    return { x: p.x + offset * b.x / length, y: p.y, z: p.z + offset * b.z / length,
      yawRad: Math.atan2(sample.tangent.x, sample.tangent.z), widthM: sample.width };
  };
  const run = (cases: Case[]) => ({
    engine: "LC26", vehicle,
    track: { id: trackId, lengthM: track.totalLengthM, ground: "native RISE GLB colliders",
      source: "same game track collision code, without render loop", altitudeM: raw?.metadata.baseAltitudeM ?? null },
    frameRateHz: FRAME_RATE,
    measurement: {
      axes: "lateral and yaw positive right; speed is horizontal ground speed; vertical velocity is world Y",
      assist: "The scripted normalized stick enters LC26 gameplay steering assist; its nominal rack angle is reported.",
      forceFeedback: "Rack signal is sim telemetry normalized/clipped to ±1; no force in physical units or hardware vibration measured.",
    },
    cases: cases.map(scenario => {
      const { durationS, speedMps, inputs, offsetM, startS, id } = scenario;
      const sampleEvery = scenario.sampleEvery ?? 1;
      assert(Number.isInteger(sampleEvery) && sampleEvery >= 1 && sampleEvery <= FRAME_RATE, id + " trace interval");
      assert(durationS > 0 && durationS <= (scenario.aiPace !== undefined ? 700 : 120) && speedMps >= 0 && Number.isFinite(startS) && Number.isFinite(offsetM), id);
      assert(inputs.length && inputs[0].t === 0 && inputs.every((v, i) =>
        [v.t, v.steer, v.throttle, v.brake].every(Number.isFinite) &&
        Math.abs(v.steer) <= 1 && v.brake >= 0 && v.brake <= 1 && v.throttle >= 0 && v.throttle <= 1 &&
        (!i || inputs[i - 1].t < v.t)), id + " input timeline");
      const car = newCar(scenario.variant);
      car.assistPreset = scenario.assistPreset ?? "semi_pro";
      car.aeroPreset = "balanced";
      car.tireCompound = scenario.compound ?? "soft";
      if (scenario.detail) car.setOvertakingRules("straight-mode-2026");
      car.autoGearbox = scenario.autoGearbox ?? true;
      const v = car.vehicle;
      if (scenario.aiPace !== undefined) {
        assert(scenario.aiPace >= 0.5 && scenario.aiPace <= 0.95, id + " AI test pace");
        car.aiAutopilot = true;
        car.aiSelfRecovery = false;
        car.aiPaceScale = scenario.aiPace;
      }
      if (scenario.yawOffsetRad) {
        const where = locate(startS, offsetM);
        car.restorePose({ x: where.x, z: where.z, s: startS, yawRad: where.yawRad - scenario.yawOffsetRad, speedMs: speedMps });
      } else car.teleportToDistance(startS, speedMps, offsetM);
      if (scenario.initialGear !== undefined) {
        // Fit the fixture's rolling state to the known gear before any step, without a gear-change transient.
        const gear = scenario.initialGear;
        const ratios = v.config.gearbox.ratios;
        assert(Number.isInteger(gear) && gear >= 1 && gear <= ratios.length && v.gear > 0, id + " initial gear");
        v.engineOmega *= ratios[gear - 1] / ratios[v.gear - 1];
        v.gear = gear;
      }
      if (scenario.charge !== undefined) {
        assert(scenario.charge >= 0 && scenario.charge <= 1, id + " initial state of charge");
        v.ersEnergyJ = v.telemetry.ERS_MAX_CHARGE * scenario.charge;
      }
      const energy = scenario.energy;
      let aidsLocked = false, aidIdx = 0;
      if (energy) {
        assert(scenario.detail, id + " energy fixture requires detailed telemetry");
        if (energy.mode) car.setLiveTuner({ ersMode: energy.mode });
        if (energy.standingStart) v.armStandingStart();
        if (energy.brakeAheadM !== undefined) {
          assert(Number.isFinite(energy.brakeAheadM) && energy.brakeAheadM >= 0, id + " brake distance fixture");
          v.ersBrakeAheadAt = () => energy.brakeAheadM!;
        }
        if (energy.race) {
          car.raceControl = {
            racing: true, get aidsLocked() { return aidsLocked; },
            earnedAtDetection: () => energy.detectionGapS === undefined ? energy.race === "earned" :
              earnedAtDetection({rules:"straight-mode-2026",gapAheadS:energy.detectionGapS,leaderLapsCompleted:2}),
            ...(energy.timedNonRace ? { pitwallTimedNonRace: true } : {}),
          };
          if (energy.race === "earned" && energy.detectionGapS === undefined) {
            // Exercise the upstream grant logic before the measured window. The
            // synthetic observation models a driver who already earned OT.
            const grant = (car as unknown as { overtake: {
              observeLines(prev: number, next: number, lines: { detection: number; activation: null },
                control: RealCar["raceControl"]): boolean;
            } }).overtake;
            assert(grant.observeLines(.80, .82, { detection: .81, activation: null }, car.raceControl),
              id + " seeded earned Overtake");
          }
        }
        assert(!energy.aidChanges || energy.race && energy.aidChanges.every(({ t, locked }, i, rows) =>
          Number.isFinite(t) && t >= 0 && typeof locked === "boolean" && (!i || rows[i - 1].t < t)),
        id + " race-aid lock timeline");
      }
      // A controlled initial thermal state for warm-up probes, not a forced hot tyre on track.
      if (scenario.tyreStartC !== undefined) {
        const start = scenario.tyreStartC;
        assert(Number.isFinite(start) && start >= 25 && start <= 155, id + " initial tyre temperature");
        for (const w of v.wheels) {
          w.surfaceTempC = w.coreTempC = w.gasTempC = w.rimTempC = start;
          w.bandTempsC.fill(start);
          w.bandCarcassTempsC.fill(start);
          w.bandCoreTempsC.fill(start);
          w.circumferentialTempsC.fill(start);
        }
      }
      const steeringMode = scenario.steeringMode ?? "gamepad";
      const right = car.worldPosition.clone().set(-1, 0, 0);
      const frames = [];
      const safety = { offTrackFrames: 0, wallContactFrames: 0, strandedFrames: 0 };
      let inputIdx = 0;
      let weatherIdx = 0;
      if (scenario.weather) {
        assert(scenario.weather[0]?.t === 0 && scenario.weather.every((sample, i, weather) =>
          [sample.t, sample.waterMm, sample.wetness, sample.ambientC, sample.rain].every(Number.isFinite) &&
          sample.waterMm >= 0 && sample.wetness >= 0 && sample.wetness <= 1 &&
          (!i || weather[i - 1].t < sample.t)), id + " weather timeline");
      }
      const last = Math.round(durationS * FRAME_RATE);
      for (let i = 0; i <= last; i++) {
        const time = i / FRAME_RATE;
        const weather = scenario.weather?.[weatherIdx];
        if (weather && weather.t <= time) { car.setWeatherSample(weather); weatherIdx++; }
        if (scenario.wake) {
          const leader = { sMeters: car.sMeters + scenario.wake.gapM,
            lateralOffsetM: car.lateralOffsetM + scenario.wake.offsetM, speedMs: car.vxMs };
          car.setAeroWakeState(evaluateAeroWakeDeficit(car.sMeters, car.lateralOffsetM, car.vxMs, [leader], track.totalLengthM));
        }
        if (i) {
          const midpoint = (i - 0.5) / FRAME_RATE;
          const aidChange = energy?.aidChanges?.[aidIdx];
          if (aidChange && aidChange.t <= midpoint) { aidsLocked = aidChange.locked; aidIdx++; }
          while (inputIdx + 1 < inputs.length && inputs[inputIdx + 1].t <= midpoint) inputIdx++;
          const input = inputAt(inputs, midpoint, inputIdx);
          car.step(1 / FRAME_RATE, { throttle: input.throttle, brake: input.brake, clutchBound: false,
            toggleXMode: scenario.straightAero === true && i === 10,
            ...(energy ? { manualOverride: energy.boost === true,
              overtake: energy.overtake === true && (i === 1 || (aidsLocked === false && aidChange?.locked === false && aidChange.t <= midpoint)) } : {}),
            ...(steeringMode === "gamepad" ? { padSteer: input.steer } : { analogSteer: input.steer, steerRim: true }) });
        }
        if (i && scenario.detail) {
          safety.offTrackFrames += Number(car.telemetry.offTrack);
          safety.wallContactFrames += Number(v.telemetry.wallContact);
          safety.strandedFrames += Number(car.pitwallStranded);
        }
        if (i % sampleEvery !== 0 && i !== last) continue;
        while (inputIdx + 1 < inputs.length && inputs[inputIdx + 1].t <= time) inputIdx++;
        const demand = inputAt(inputs, time, inputIdx);
        const data = car.telemetry;
        const vt = v.telemetry;
        right.set(-1, 0, 0).applyQuaternion(v.quaternion);
        const surface = v.wheels.map(w => w.grounded ? w.ground.surface : null);
        const frame = {
          t: time, steer: demand.steer, throttle: demand.throttle, brake: demand.brake,
          speedMps: Math.hypot(v.velocity.x, v.velocity.z), forwardMps: car.vxMs,
          accelLongMps2: data.longitudinalG * G, accelLatMps2: data.lateralG * G,
          yawRateRadS: car.yawRateRadS, steeringTorqueNm: null, simulatedRackSignalNorm: data.ffbTorqueNorm,
          steerAppliedNorm: car.steerAngleNorm, steerAngleRad: car.steerAngleNorm * c.maxRoadWheelDeg * Math.PI / 180,
          upMps: v.velocity.y, chassisVerticalG: data.chassisVerticalG ?? null,
          rollRad: Math.atan2(-right.y, Math.hypot(right.x, right.z)),
          s: car.sMeters, offsetM: car.lateralOffsetM, positionM: car.worldPosition.toArray(),
          headingErrorRad: data.headingErrorRad, wheelSurface: surface, onKerb: surface.some(x => x === "kerb" || x === "sausage"),
          offTrack: data.offTrack, stranded: car.pitwallStranded,
          gear: scenario.initialGear !== undefined ? v.gear : data.gear,
          downforceN: data.downforceN, dragN: data.dragN, tireLoadN: v.wheels.map(w => w.fz),
          tireTempsC: [...data.tireTempsC], wheelSlipAnglesDeg: [...data.wheelSlipAnglesDeg],
          wheelSlipRatios: [...data.wheelSlipRatios],
          ...(scenario.detail ? { detail: {
            rpm: v.rpm, pedalThrottle: vt.throttle, pedalBrake: vt.brake,
            batteryJ: v.ersEnergyJ, batteryMaxJ: vt.ERS_MAX_CHARGE, mguKPowerW: vt.MGUK_POWER,
            deployedJ: vt.lapDeployJ, harvestedJ: vt.lapHarvestJ,
            brakeBias: vt.brakeBias, wheelBrakeTorqueNm: v.wheels.map(w => w.brakeTorqueNm),
            wheelDriveTorqueNm: v.wheels.map(w => w.driveTorqueNm),
            aeroHeightM: [vt.aeroHeightFront, vt.aeroHeightRear], aeroFrontN: data.frontDownforceN,
            aeroFlapsOpen: vt.drsOpen, plankWearMm: [...v.plankWearMm],
            tyreWear: v.wheels.map(w => w.wear), tyreGripByTemp: v.wheels.map(w => w.thermalGrip),
            // Live wheel state also reflects a fixture's initial condition before the first telemetry publish.
            surfaceTempC: v.wheels.map(w => w.surfaceTempC), coreTempC: v.wheels.map(w => w.coreTempC),
            pressurePsi: v.wheels.map(w => w.pressurePsi),
            grain: v.wheels.map(w => w.grainLevel), blister: v.wheels.map(w => w.blisterLevel), flatSpot: v.wheels.map(w => w.flatSpotSeverity),
            lap: data.lapCount, wall: vt.wallContact,
            ...(energy ? { energy: {
              boostActive: data.ersBoostActive === true, boostAllowed: v.ersCanBoost,
              overtakeActive: v.ersOvertake, overtakeAvailable: data.overtakeAvailable === true,
              overtakeDetection: data.f12026?.overtakeDetection ?? null, straightModeZone: vt.drsZone,
              haloOvertake: unpackHalo(nativeHaloSample(data, track))?.overtake,
              lowGrip: data.lowGrip === true, aidsLocked, clipping: v.ersClipping,
              dcDeployW: Math.max(0, vt.MGUK_POWER) / v.config.ers.deployEfficiency,
              dcHarvestW: Math.max(0, -vt.MGUK_POWER) * v.config.ers.harvestEfficiency,
              rechargeLimitJ: v.lapRechargeLimitJ, gearClipFraction: v.getMgukGearClipFraction(),
            } } : {}),
          } } : {}),
        };
        assert(Object.values(frame).every(value => typeof value !== "number" || Number.isFinite(value)), id + " non-finite frame " + i);
        frames.push(frame);
      }
      return { id, steeringMode, assistPreset: car.assistPreset,
        ...(scenario.detail ? { variant: scenario.variant ?? "stock", compound: car.tireCompound, aiPace: scenario.aiPace ?? null, safety,
          assistDials: scenario.aiPace === undefined ? { tc: car.tcLevel, tc2: car.tc2Level, abs: car.absLevel } : null } : {}), frames };
    }),
  });
  return { vehicle, track: { id: trackId, lengthM: track.totalLengthM, locate }, terrain, run };
}
