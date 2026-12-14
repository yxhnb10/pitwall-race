import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { AiPitRun } from "@/lib/sim/pit/ai-pit";
import { createLc26Sim, LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import { parseRaceSetup, startAiRace } from "@/lib/sim/race-setup";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { loadGlbGeometry } from "@lc26-ab/glb";
import { fidelityProfile, type Fidelity } from "../physics-ab/fidelity/profile";
import { inPit, loadSafetyLayouts, onContactSurface } from "./race-safety.mjs";
import { createStewardPenalties, inServiceBox } from "./steward-penalties.mjs";

export function verifyAiPitPenalties(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([trackId, layout]) => {
    setActiveTrack(trackId, JSON.parse(readFileSync(path.join(web, "tracks", trackId, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    assert(lane);
    const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    if (mesh) assert(own.onTrackColliders);
    const field = new AiOpponentField(track, own, aiDriversFor(2), undefined, { spectate: true, learning: false, seed: 9176 });
    const internal = field as any;
    field.pitwallManaged = true;
    field.pitwallPitStopRequirement = 1;
    startAiRace(field, parseRaceSetup({ laps: 8, pitStops: 1, grid: "front", damage: "off" }), null, true, true);
    const cars = internal.cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
    assert.equal(cars.length, 2);
    const identities = ["ai_9", "ai_3"];
    const kinds = ["drive-through", "stop-go"] as const;
    const left = 0, right = 1;
    for (const [i, car] of cars.entries()) {
      car.pitwallSeat = identities[i];
      car.sim.tireCompound = "soft";
    }
    field.pitwallLabel();
    const ledger = createStewardPenalties();
    let t = 100_000, legibleFrames = 0, stopSince: number | null = null, stopEnded: number | null = null;
    let maxLaneKmh = 0, minimumSeparationM = Infinity, maxEntryStepM = 0;
    for (const [i, driver] of identities.entries()) ledger.issue({ id: `order-${i}`, driver,
      kind: kinds[i], at: t, reason: "official native confirmation" }, { remainingLaps: 8 });
    const done = () => ledger.rows().every(row => row.status === "served");
    const fresh = () => identities.flatMap(driver => {
      const command = ledger.command(driver);
      return command ? [{ driver, ...command }] : [];
    });
    const signal = { hold: false, red: false, neutral: false, vsc: null, safetyCar: null, epoch: 0, untilGoMs: 0,
      restartLights: 0, restart: null, pitPenaltyGreen: true,
      drivers: identities.map((id, i) => ({ id, grid: i + 1, ready: true, dq: false, retired: false, penaltyS: 0, speed: 0, name: id })) };
    const covered = new Set<string>();
    const trace: unknown[] = [];
    for (let n = 0; n < 17_500 && (!done() || cars.some(car => car.pitRun?.pitwallPitPenalty)); n++) {
      const prior = cars.map(car => ({ pose: car.sim.worldPosition.clone(), inLane: Boolean(car.pitRun) }));
      field.pitwallSync({ ...signal, hostMs: t, pitPenalties: fresh() } as any);
      field.update(.02);
      t += 20;
      const frame = field.pitwallSample();
      for (const [i, car] of cars.entries()) {
        const item = frame.cars.find(row => row.grid === i + 1)!;
        const run = car.pitRun, stage = run?.pitwallPitPenalty ? run.phase : null;
        if (stage) {
          covered.add(`${identities[i]}:${stage}`);
          assert.equal(item.pitWork, false, "penalty lane visit never signals tyre or repair work");
          assert.equal(car.pitStops, 0);
          assert.equal(item.cmp, "soft");
          if (run.laneM >= lane.limitStartM && run.laneM < lane.limitEndM - 5) maxLaneKmh = Math.max(maxLaneKmh, item.speed);
          if (!prior[i].inLane) maxEntryStepM = Math.max(maxEntryStepM, prior[i].pose.distanceTo(car.sim.worldPosition));
          if (i === left) assert.notEqual(stage, "service", "through-lane driver cannot stop in a bay");
        }
        if (i === right && stage === "service") {
          stopSince ??= t;
          assert(item.speed <= .01 && inServiceBox(layout.serviceBoxes[i], item.pos), "stop-go uses its assigned physical box");
        }
        if (i === right && stage === "out" && stopSince !== null) stopEnded ??= t;
        if (n % 5 === 0) {
          legibleFrames++;
          const { s, pos, speed, pitWork } = item;
          const motion = { t, s: ((s % layout.length) + layout.length) % layout.length, pos, speed, pit: inPit(layout, pos, s) };
          const changes = ledger.observe(identities[i], { layout, index: i, motion, flag: "green", onRoad: onContactSurface(layout, motion), workActive: pitWork });
          if (process.env.PITWALL_PENALTY_TRACE === "1" && run && (run.laneM < 42 || run.laneM > lane.limitEndM - 12 || changes.length))
            trace.push({ id: identities[i], m: +run.laneM.toFixed(2), phase: run.phase, motion, changes });
        }
      }
      if (cars.every(c => c.pitRun)) minimumSeparationM = Math.min(minimumSeparationM, cars[0].sim.worldPosition.distanceTo(cars[1].sim.worldPosition));
    }
    if (!done() && trace.length) console.log(JSON.stringify({ trackId, trace }));
    assert(done(), `${trackId} did not prove both original visits: ${JSON.stringify({ covered: [...covered], rows: ledger.rows(), frame: field.pitwallSample() })}`);
    assert(covered.has("ai_9:in") && covered.has("ai_9:out") && covered.has("ai_3:service"));
    assert(cars.every(c => !c.pitRun && c.pitStops === 0 && c.sim.tireCompound === "soft"));
    assert(stopSince !== null && stopEnded !== null && stopEnded - stopSince >= 10_000);
    assert(maxLaneKmh <= lane.limitKmh && maxEntryStepM <= 1.6);
    assert(minimumSeparationM >= 2);
    // Anchor a fresh stop-go vehicle in its assigned box and interrupt a stationary hold with a red flag.
    const redTest = cars[right], box = lane.boxes[right], at = lane.pointAt(box.laneM - 12);
    const interrupted = new AiPitRun(lane, box, { x: at.x, z: at.z, speedMs: 0, laneM: box.laneM - 12 },
      { compound: "soft", repairS: 0 }, () => .5);
    interrupted.pitwallPitPenalty = { id: "red-hold", kind: "stop-go" };
    interrupted.pitwallPenaltyHold = true;
    interrupted.timedDocking = true;
    interrupted.phase = "service";
    interrupted.laneM = box.laneM;
    const parked = interrupted.poseAt(box.laneM);
    redTest.pitRun = interrupted;
    redTest.sim.driveInPitLane(parked.x, parked.z, parked.yawRad, 0, parked.laneM, parked.offsetM);
    const route = { ...signal, red: true, neutral: true, pitPenaltyGreen: false, pitPenalties: [{ driver: identities[right],
      id: "red-hold", kind: "stop-go", holdMs: 10_000, serving: false, crewBlocked: true }],
      restart: { stage: "return", method: null, drivers: [{ id: identities[right], order: 1, target: layout.end - 12 }] } };
    let maxRedExitStepM = 0;
    for (let n = 0; n < 250 && redTest.pitRun; n++) {
      const previous = redTest.sim.worldPosition.clone();
      field.pitwallSync({ ...route, hostMs: t } as any);
      field.update(.02);
      t += 20;
      maxRedExitStepM = Math.max(maxRedExitStepM, previous.distanceTo(redTest.sim.worldPosition));
    }
    assert(!redTest.pitRun, "the canceled hold must yield to the normal red pit return");
    assert(maxRedExitStepM < .75, `canceled stop-go must return without snapping sideways (${maxRedExitStepM} m)`);
    assert.equal(redTest.pitStops, 0);
    return { trackId, stableParticipantIds: identities, kinds, legibleFrames, maxLaneKmh, maxEntryStepM,
      minimumSeparationM: Number.isFinite(minimumSeparationM) ? minimumSeparationM : null,
      stopHoldSeconds: (stopEnded - stopSince) / 1000, nativeMandatoryStops: 0, physicalEntryExitVerified: true,
      redCanceledAtAssignedBay: true, maxRedExitStepM };
  });
  return { ok: true, layouts, ground: mesh ? "native GLB" : "track data" };
}
