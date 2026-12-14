import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { createLc26Sim, LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import { parseRaceSetup, startAiRace } from "@/lib/sim/race-setup";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { loadGlbGeometry } from "@lc26-ab/glb";
import { fidelityProfile, type Fidelity } from "../physics-ab/fidelity/profile";
import { loadSafetyLayouts } from "./race-safety.mjs";

export function verifyAiRedService(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([trackId, layout]) => {
    setActiveTrack(trackId, JSON.parse(readFileSync(path.join(web, "tracks", trackId, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    assert(lane);
    const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    const field = new AiOpponentField(track, own, aiDriversFor(2), undefined, { spectate: true, learning: false, seed: 20261206 });
    const internal = field as any;
    field.pitwallManaged = true;
    field.pitwallPitStopRequirement = 1;
    startAiRace(field, parseRaceSetup({ laps: 4, pitStops: 1, grid: "front", damage: "reduced" }), null, true, true);
    field.pitwallLabel();
    internal.phase = "racing";
    const [car, other] = internal.cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
    const sample = () => field.pitwallSample().cars.find(c => c.grid === 1)!;
    const dto = (c: any, slot: number) => ({ id: "ai_" + (slot + 1), grid: slot + 1,
      name: c.label, order: slot + 1, target: layout.end - 12 - 8 * slot, parked: true, penaltyS: 0 });
    const rows = [dto(car, 0), dto(other, 1)];
    for (const [slot, c] of [car, other].entries()) {
      const m = rows[slot].target, pt = lane.pointAt(m);
      c.sim.driveInPitLane(pt.x, pt.z, Math.atan2(pt.tx, pt.tz), 0, m, 0);
    }
    car.sim.tireCompound = "soft";
    car.rng = () => 0; // Factory tyre service at the clean-stop duration.
    const hit = car.damage.registerImpact({ localX: 0, localZ: 2.1, speedMs: 16, source: "car" });
    assert(hit && !hit.terminal && !car.damage.pristine);
    car.damage.punctured[0] = true;
    car.sim.setDamageEffects(car.damage.effects());
    const damage = car.damage.overall;
    const report = { driver: "ai_1", redAt: 10000, compound: "hard", repair: true, job: "valid-native-order" };
    const signal = { hold: false, red: true, neutral: true, epoch: 0, vsc: null, untilGoMs: 0, hostMs: 12_000,
      drivers: rows, restartLights: 0, redServiceRaceId: "native-red-car-check",
      restart: { stage: "return", method: null, serviceAt: 10_000, drivers: rows },
    };
    function step(seconds: number, orders: unknown[] = [], frame = signal) {
      field.pitwallSync({ ...frame, redServiceJobs: orders } as any);
      for (let i = 0; i < Math.round(seconds * 120); i++) field.update(1 / 120);
    }
    step(0.25, [{ ...report, redAt: 9999 }]);
    assert.equal(sample().redJob, undefined, "another red epoch cannot start service");
    assert.equal(sample().cmp, "soft");
    const repairSeconds = sample().redRepairS!;
    assert(repairSeconds > 2.2);
    step(0.25, [report]);
    assert.deepEqual(sample().redJob, [report.job, "active"]);
    assert.equal(sample().cmp, "soft");
    assert.equal(car.damage.overall, damage, "repairs apply only when service finishes");
    const unparked = rows.map((row, i) => i ? row : { ...row, parked: false });
    step(0.25, [report], { ...signal, restart: { ...signal.restart, drivers: unparked } });
    assert.deepEqual(sample().redJob, [report.job, "cancelled"]);
    assert.equal(car.damage.overall, damage);
    const resumed = { ...report, job: "replacement-ordered-after-cancel" };
    step(repairSeconds - 0.25, [resumed]);
    assert.deepEqual(sample().redJob, [resumed.job, "active"]);
    assert.equal(sample().cmp, "soft");
    step(0.5, [resumed]);
    assert.deepEqual(sample().redJob, [resumed.job, "done"]);
    assert.equal(car.sim.tireCompound, "hard");
    assert.equal(sample().cmp, "hard");
    assert.equal(sample().redRepairS, 0);
    assert(car.damage.pristine && !car.damage.punctured.some(Boolean));
    assert.equal(car.pitStops, 0);
    assert.equal(other.pitStops, 0);
    assert.equal(sample().speed, 0);
    step(0.25, [], { ...signal, restart: { ...signal.restart, stage: "countdown" } });
    assert.equal(sample().redJob, undefined);
    assert.equal(car.sim.tireCompound, "hard");
    return { trackId, repairSeconds, damageBefore: damage, damageAfter: car.damage.overall, fittedCompound: sample().cmp,
      pinnedPitQueue: true, cancelledWhenNotParked: true, mandatoryStopCredit: car.pitStops };
  });
  return { ok: true, scope: "Native AI simulation at 120 Hz, original LC26 tyre and damage model, deterministic pit queue positions", layouts };
}
