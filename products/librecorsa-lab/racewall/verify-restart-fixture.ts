import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { F12026CarSim } from "@/lib/sim/f12026-car/F12026CarSim";
import { createLc26Sim, LC26_SIM_PROFILE } from "@/lib/sim/f12026-car/Lc26Sim";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { parseRaceSetup, startAiRace } from "@/lib/sim/race-setup";
import { LapClock, MultiplayerRace } from "@/lib/sim/race-session";
import { loadGlbGeometry } from "@lc26-ab/glb";
import { fidelityProfile, type Fidelity } from "../physics-ab/fidelity/profile";
import { formationReady, loadSafetyLayouts, restartRows, safetySample, zoneRows } from "./race-safety.mjs";
import { restartLampCount, type RestartMethod, type RestartStage } from "./room-protocol";
import { trackColliders } from "@/lib/sim/track-colliders";
import { createGroundHit } from "@/lib/sim/f12026-car/TrackColliderQuery";
import type { Mesh } from "three";
import { AiPitRun } from "@/lib/sim/pit/ai-pit";
import { observePitService, pitServiceMs } from "./mandatory-pit.mjs";
import { inServiceBox } from "./steward-penalties.mjs";
import { safetyCarContactPose } from "./safety-car.mjs";
import { createSafetyCarGrounding } from "./safety-car-ground";
import { Vector3 } from "three";

export function verifySafetyCarGround(web: string, meshes: Record<string,string>) {
  const buf = readFileSync(path.join(web, "cars/amg-gt3-evo/model/amg-gt3-evo.glb"));
  const data = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString());
  const { wheelCentres, tyreRadius } = data.nodes.find(n => n.name === "CAR").extras;
  const wheels = ["LF", "RF", "LR", "RR"].map(corner => {
    const [x, y, z] = wheelCentres["WHEEL_" + corner];
    return { x, y, z, radius: tyreRadius[corner] };
  });
  const seating = createSafetyCarGrounding(), hit = createGroundHit();
  const originalFlatError = Math.max(...wheels.map(w => Math.abs(w.y - w.radius)));
  assert(originalFlatError < .002, "the raw asset is already authored wheel-on-ground");

  const heading = new Vector3(), tyreBottom = new Vector3();
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([id, layout]) => {
    const { ground } = trackColliders(loadGlbGeometry(meshes[id]));
    assert(ground, "GLB collider must be loaded");
    const probe = (x, z, y) => ground.queryBase!(x, z, y + 2, hit) ? hit.height : null;
    return { id, routes: ["track", "enter", "exit"].map(route => {
      const length = route === "track" ? layout.length : layout.merge;
      let total = 0, full = 0, deepestOld = Infinity, smallestNew = Infinity, highestNew = -Infinity;
      let maxPitch = 0, maxRoll = 0, maxShift = 0, maxYStep = 0, prevShift = NaN, reportedGap;
      let actualSmallest = Infinity, actualHighest = -Infinity;
      for (let m = .7; m < length; m += route === "track" ? 2 : 1) {
        const p = safetyCarContactPose({ layout, sc: { route, roadM: m, pitM: m, speed: 22, updatedAt: 1000 } });
        assert(p);
        total++;
        const sine = Math.sin(p.yaw), cosine = Math.cos(p.yaw);
        for (const w of wheels) {
          const hit = probe(p.x + cosine * w.x + sine * w.z, p.z - sine * w.x + cosine * w.z, p.y);
          if (hit != null) deepestOld = Math.min(deepestOld, p.y + .025 + w.y - w.radius - hit);
        }
        const seat = seating.seat(ground, p.x, p.y, p.z, p.yaw, wheels);
        const proof = seating.proof();
        assert(Number.isFinite(seat.y));
        heading.set(0, 0, 1).applyQuaternion(seat.rotation);
        assert(Math.abs(heading.x * cosine - heading.z * sine) < 1e-8, "pitch and roll preserve the authoritative heading");
        const shift = seat.y - p.y;
        if (Number.isFinite(prevShift)) maxYStep = Math.max(maxYStep, Math.abs(shift - prevShift));
        prevShift = shift;
        if (proof.groundedWheels === 4) full++;
        for (const [i, gap] of proof.wheelClearancesM.entries()) if (gap != null) {
          smallestNew = Math.min(smallestNew, gap);
          if (gap > highestNew) { highestNew = gap; reportedGap = m; }
          const w = wheels[i];
          tyreBottom.set(w.x, w.y - w.radius, w.z).applyQuaternion(seat.rotation);
          const pavement = probe(p.x + tyreBottom.x, p.z + tyreBottom.z, seat.y);
          if (pavement != null) {
            const actual = seat.y + tyreBottom.y - pavement;
            actualSmallest = Math.min(actualSmallest, actual);
            actualHighest = Math.max(actualHighest, actual);
          }
        }
        maxPitch = Math.max(maxPitch, Math.abs(proof.pitchRad));
        maxRoll = Math.max(maxRoll, Math.abs(proof.rollRad));
        maxShift = Math.max(maxShift, Math.abs(shift));
      }
      const report = { route, total, full, deepestOld, smallestNew, highestNew, reportedGap, maxPitch, maxRoll, maxShift, maxYStep,
        actualSmallest, actualHighest };
      console.log(JSON.stringify({ id, ...report }));
      assert(full / total > .98);
      assert(smallestNew >= 0 && highestNew <= .085, `${id} ${route} wheel clearance exceeds 8.5 cm`);
      assert(actualSmallest >= 0 && actualHighest <= .085, `${id} ${route} rotated tyre contact outside the supported clearance`);
      return report;
    }),
    };
  });
  const plain = seating.seat(null, 0, 10, 0, .2, wheels);
  assert.equal(plain.y, 10.025);
  assert.equal(seating.proof().groundedWheels, 0);
  const wrongDeck = { query: (_x, _z, _y, hit) => { hit.height = 5; hit.ny = 1; return true; } };
  assert.equal(seating.seat(wrongDeck, 0, 10, 0, 0, wheels).y, 10.025, "never jump to another road deck");
  return { ok: true, originalWheelsOnGroundM: originalFlatError, layouts };
}

export function verifyAiRequiredStops(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([id, layout]) => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    const field = new AiOpponentField(track, own, aiDriversFor(2), undefined, { spectate: true, learning: false, seed: 20261202 });
    field.pitwallManaged = true;
    const inner = field as any;
    const start = (laps: number, pitStops: number) => {
      field.pitwallPitStopRequirement = pitStops;
      startAiRace(field, parseRaceSetup({ laps, pitStops, grid: "front", damage: "off" }), null, true, true);
      field.pitwallLabel();
      assert.equal(field.pitStopsRequired, pitStops);
      return inner.cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
    };
    const everyEarlyLap = start(4, 3);
    assert(everyEarlyLap.every(c => c.pitWant && c.pitLaps.join() === "2,3"));
    const [a, b] = start(2, 1);
    assert(a.pitWant && b.pitWant && !a.pitLaps.length && !b.pitLaps.length, "first-lap stops are armed in a two-lap race");
    a.rng = () => 0;
    inner.phase = "racing";
    inner.raceTimeS = 85;
    a.sim.teleportToDistance(lane.entryTrackS(35) + 2, 30, 0);
    b.sim.teleportToDistance(layout.length * .5, 30, 0);
    assert(inner.turnIntoPits(a), `${id}: the planned stop starts on the native pit path`);
    const serviceRun = a.pitRun;
    const evidence = {};
    let now = 85_000, credits = 0;
    while (a.pitRun && now < 190_000) {
      for (let i = 0; i < 12 && a.pitRun; i++) {
        inner.raceTimeS += 1 / 120;
        inner.stepPit(a, 1 / 120);
      }
      now += 100;
      const { pos, speed, s } = field.pitwallSample().cars.find(c => c.grid === 1)!;
      credits += Number(observePitService(layout, 0, evidence, { t: now, pos, speed, s }, true));
    }
    assert.equal(a.pitRun, null, `${id}: the native pit path releases the car`);
    assert.equal(a.pitStops, 1);
    assert.equal(credits, 1, `${id}: the native service sample is recognized by the authoritative server observer`);
    assert(serviceRun.serviceTotalS >= pitServiceMs / 1000 + .2 - 1e-8);

    // A car skipping its stop gets its time penalty from the relay exactly once.
    const advance = (s: number, t: number) => {
      b.sim.teleportToDistance(s, 30, 0);
      inner.raceTimeS = t;
      inner.trackDistance(b);
    };
    for (const [s, t] of [[5, 1], [.3 * layout.length, 35], [.68 * layout.length, 65], [layout.length - 9, 94], [5, 95],
      [.3 * layout.length, 130], [.68 * layout.length, 160], [layout.length - 9, 189], [5, 190]]) advance(s, t);
    assert(b.finishTimeS !== null);
    assert.equal(field.pitwallSample().cars.find(c => c.grid === 2)?.basePenalty, 0);
    field.pitwallSetDriverSkills([80, 100]);
    const skillAtStart = () => start(3, 0).map(car => ({ id: car.id, skill: car.ai.aiSkill,
      startReaction: car.launchReactS, pace: car.basePace }));
    const assigned = skillAtStart();
    assert.deepEqual(assigned.map(car => car.skill), [80, 100]);
    assert.notEqual(assigned[0].pace, assigned[1].pace, "the native planners consume the assigned strength");
    assert.deepEqual(skillAtStart(), assigned, "native grid IDs and strengths survive another start on the same configured field");
    assert.deepEqual(field.pitwallSample().cars.map(car => [car.grid, car.aiSkill]), [[1, 80], [2, 100]]);
    return { id, plannedFirstLap: true, serviceS: serviceRun.serviceTotalS, recognized: credits, noNativeMissedStopTime: true,
      nativeStrengths: assigned.map(car => car.skill), nativePaces: assigned.map(car => car.pace) };
  });
  return { ok: true, layouts };
}

export function verifyPitPaint(web: string, meshes: Record<string,string>) {
  return Object.keys(loadSafetyLayouts(web)).map(id => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web,"tracks",id,"track_data.json"),"utf8")));
    const track = getTrackData(), mesh = loadGlbGeometry(meshes[id]);
    const { ground, walls } = trackColliders(mesh);
    assert(ground && walls);
    const hit = createGroundHit(), layout = track.pitLane;
    assert(layout);
    // Both circuits ship their native gate models in the GLB.
    mesh.updateMatrixWorld(true);
    const coverage = ["ENTRY","EXIT"].map((name,i) => {
      const gate = mesh.getObjectByName(id === "sepang_practice" && i === 1 ? "Sepang_ExitGraphite" : "PITWALL_PIT_"+name+"_SIGN");
      const line = layout.pointAt(i === 0 ? layout.limitStartM : layout.limitEndM);
      assert(gate, id+" "+name+" sign missing");
      // The exit signal and cantilever share a mesh. Test the actual signal at the line.
      const positions = (gate as Mesh).geometry.getAttribute("position");
      let gap = Infinity;
      for (let k = 0; k < positions.count; k++) {
        const v = new Vector3().fromBufferAttribute(positions, k).applyMatrix4(gate.matrixWorld);
        if (v.y-line.y > 1 && v.y-line.y < 4)
          gap = Math.min(gap, Math.abs((v.x-line.x)*line.tx + (v.z-line.z)*line.tz));
      }
      const samples = [-2,-1,0,1,2].map(d => {
        const x = line.x + d*line.tz, z = line.z - d*line.tx;
        return ground.query(x,z,line.y+.6,hit) && Math.abs(hit.height-line.y)<.25 && ["pitlane","road"].includes(hit.surface);
      });
      assert(gap <= 2 && samples.every(Boolean), id+" "+name+" speed gate alignment");
      return {name,gap,samples};
    });
    for (const slot of track.spawnGrid.slice(20)) {
      const [x,y,z] = slot.position;
      assert(ground.query(x,z,y+.5,hit) && Math.abs(hit.height-y)<.25 && ["road","kerb"].includes(hit.surface),
        `${id}: grid box ${slot.slot} must be on native road collider, ${hit.surface}`);
    }
    assert.equal(layout.boxes.length, id === "sepang_practice" ? 33 : 20, `${id}: unique bay for every grid seat`);
    for (let i = 1; i < layout.boxes.length; i++) {
      assert(layout.boxes[i].laneM - layout.boxes[i - 1].laneM > 7,
        `${id}: bays ${i} and ${i + 1} overlap or share a location`);
    }
    const wallBuffer = new Int32Array(5);
    const addedBays = layout.boxes.map(box => {
      const p = layout.pointAt(box.laneM), tx = Math.sin(box.yawRad), tz = Math.cos(box.yawRad);
      assert(tx * p.tx + tz * p.tz > .99, `${id}: bay ${box.index + 1} faces against the pit lane`);
      const gateClearance = Math.min(box.laneM-layout.limitStartM, layout.limitEndM-box.laneM);
      assert(gateClearance > 25,
        `${id}: bay ${box.index + 1} is too close to a pit gate`);
      const samples = [0, .25, .5, .75].map(f => [p.x + f * (box.x - p.x), p.z + f * (box.z - p.z), p.y + f * (box.y - p.y)]);
      for (const along of [-3, 0, 3]) for (const across of [-1.05, 0, 1.05]) {
        samples.push([box.x + tx * along + tz * across, box.z + tz * along - tx * across, box.y]);
      }
      let deckHeight = NaN, maxHeightError = 0;
      for (const [x, z, y] of samples) {
        const spot = layout.locate(x, z, 1);
        assert(spot?.inLimitZone, `${id}: bay ${box.index + 1} approach or footprint leaves the pit lane`);
        const grounded = ground.query(x, z, y + 1, hit);
        maxHeightError = Math.max(maxHeightError, Math.abs(hit.height - y));
        if (x === box.x && z === box.z) deckHeight = hit.height;
        assert(grounded && Math.abs(hit.height - y) < .5 &&
          (["road", "pitlane"].includes(hit.surface) ||
            (id === "spa_francorchamps_practice" && hit.surface === "runoff" && hit.source === "Track_Surface_Runoff" && Math.abs(hit.height-y)<.1))
          && hit.source !== "PitLaneGapBridge",
          `${id}: bay ${box.index + 1} lacks paved native ground at ${x.toFixed(2)},${z.toFixed(2)} (${grounded}, ${hit.height.toFixed(2)} vs ${y.toFixed(2)}, ${hit.surface}, ${hit.source})`);
        assert.equal(walls.near(x, z, .2, wallBuffer), 0, `${id}: bay ${box.index + 1} approach or footprint meets a wall`);
      }
      assert(Math.abs(deckHeight - box.y) < .08, `${id}: bay ${box.index + 1} center is not seated on the mesh`);
      return { bay: box.index + 1, laneM: box.laneM, offsetM: box.offsetM, samples: samples.length, deckHeight, maxHeightError };
    });
    return { id, nativeGateVerified: true, coverage, slots:track.spawnGrid.length, bays:layout.boxes.length, addedBays };
  });
}

// LC26's model and physics use local +Z as the nose. Project it into the road plane.
function heading({ x, y, z, w }: F12026CarSim["worldQuaternion"]) {
  const fx = 2 * (x * z + w * y), fz = 1 - 2 * (x * x + y * y);
  const n = Math.hypot(fx, fz);
  return { x: fx / n, z: fz / n };
}

function verifyInitialWarmupClock() {
  const race = new MultiplayerRace({ id: "qa", startType: "standing", lightsStartHostMs: 10_000, holdMs: 500,
    grid: ["p1"], laps: 4, collisions: "off" } as ConstructorParameters<typeof MultiplayerRace>[0], 1_000,
    "p1", { name: "Driver", code: "DRV", color: "#fff" }, []);
  race.lapClock.reset(994);
  assert.equal(race.frame(0).phase, "countdown");
  for (const s of [998, 2, 345, 710, 993]) race.pitwallWarmupPosition(s);
  assert.equal(race.lapClock.distM, -6);
  assert.equal(race.lapClock.lapsDone, 0);
  assert.equal(race.lapClock.completedLaps.length, 0);
  race.pitwallSetLaunchClock(60_000, 993);
  race.pitwallSetLaunchClock(59_000, 993); // repeated room notifications preserve official time origin.
  assert.deepEqual(race.frame(60_000), { phase: "racing", lightsOn: 0, countdownS: 0, raceTimeS: 0 });
  assert.equal(race.frame(61_000).raceTimeS, 1);
  race.lapClock.update(3, 1, 4);
  assert.equal(race.lapClock.lapsDone, 0);
  for (const [s, t] of [[310, 9], [700, 16], [992, 23], [15, 24]]) race.lapClock.update(s, t, 4);
  assert.equal(race.lapClock.lapsDone, 1);
  assert.equal(race.lapClock.completedLaps[0].valid, true);
  return { warmupUnscored: true, firstOfficialLapValid: true, startsOnAuthoritativeClock: true };
}

export function verifyRedLapClock() {
  function previouslyTimed() {
    const clock = new LapClock(1_000);
    clock.reset(994);
    for (const [s, time] of [[4, 1], [306, 7], [655, 15], [986, 25], [5, 30]]) clock.update(s, time, 5);
    assert.equal(clock.lapsDone, 1);
    assert.equal(clock.bestLapMs, 30_000);
    assert.equal(clock.lastLapMs, 30_000);
    return clock;
  }
  const rolling = previouslyTimed();
  rolling.pitwallRedProgress(995, 75, 1, 1_995);
  rolling.pitwallRedProgress(5, 75, 1, 1_995);
  assert.equal(rolling.lapsDone, 1, "a local position wrap alone grants no red-flag lap");
  rolling.pitwallRedProgress(5, 75, 2, 2_005);
  assert.equal(rolling.lapsDone, 2, "a verified return to the pits counts");
  assert.equal(rolling.distM, 2_005);
  rolling.pitwallRedProgress(700, 75, 2, 2_005);
  rolling.pitwallRedProgress(994, 75, 2, 2_994);
  assert.equal(rolling.lapsDone, 2, "re-anchoring and forming near the line grant no lap");
  rolling.pitwallRedProgress(5, 75, 3, 3_005);
  assert.equal(rolling.lapsDone, 3, "a verified restart formation crossing counts");
  assert.equal(rolling.finishTimeS, null);
  assert.equal(rolling.lastCrossingLapMs, null);
  assert.equal(rolling.lastLapMs, 30_000);
  assert.equal(rolling.bestLapMs, 30_000);
  assert.equal((rolling as any).completedLaps.length, 1);
  rolling.pitwallRedResume(9, 1, 3, 3_005);
  rolling.update(9, 75.1, 5);
  assert.equal(rolling.distM, 3_009);
  assert.equal(rolling.lapsDone, 3);
  rolling.pitwallRedResume(11, 1, 3, 2_994);
  assert.equal(rolling.distM, 3_009, "only one rebase is accepted per restart");
  for (const [s, time] of [[350, 80], [700, 90], [993, 100], [4, 106]]) rolling.update(s, time, 5);
  assert.equal(rolling.lapsDone, 4);
  assert.equal(rolling.lastLapMs, 31_000, "first fully green lap remains timed after rolling release on the line");

  const standing = previouslyTimed();
  standing.pitwallRedProgress(994, 75, 3, 2_994);
  standing.pitwallRedResume(994, 1, 3, 2_994);
  standing.update(3, 76, 5);
  assert.equal(standing.lapsDone, 3, "the post-grid line does not count the same lap twice");
  for (const [s, time] of [[310, 83], [635, 95], [980, 108], [7, 112]]) standing.update(s, time, 5);
  assert.equal(standing.lapsDone, 4);
  assert.equal(standing.lastLapMs, 36_000, "the first fully green standing-restart lap gets its real time");

  const interrupted = previouslyTimed();
  interrupted.pitwallRedProgress(610, 75, 3, 3_610);
  interrupted.pitwallRedProgress(612, 75, 3, 4_900);
  assert.equal(interrupted.distM, 3_610, "malformed distance cannot create a fake lap");
  interrupted.pitwallRedResume(610, 1, 3, 3_610);
  for (const [s, time] of [[870, 85], [996, 94], [6, 100]]) interrupted.update(s, time, 5);
  assert.equal(interrupted.lapsDone, 4);
  assert.equal(interrupted.lastLapMs, 30_000, "the red-interrupted partial lap cannot replace the last real time");
  assert.equal(interrupted.lastCrossingLapMs, null);
  assert.equal((interrupted as any).completedLaps.length, 1);
  interrupted.pitwallRedProgress(5, 100, 5, 5_005);
  assert.equal(interrupted.lapsDone, 5);
  assert.equal(interrupted.finishTimeS, null, "the relay rules on race completion under a red flag");
  return { ok: true, relayAuthorityOnly: true, redReturnCounts: true, restartFormationCounts: true, noFreeLap: true,
    keepTimedHistory: true, preserveFirstFullyGreenLap: true, interruptedLapNotTimed: true, noClientChequered: true };
}

export function verifyOfficialAiContact(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.keys(loadSafetyLayouts(web)).map(id => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    const phases = ["green", "stopped-race-car", "vsc", "red-return", "rolling-formation", "standing-formation",
      "held-lights", "service-pit", "red-pit-queue", "safety-car"] as const;
    const results = phases.map(phase => {
      const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
      const field = new AiOpponentField(track, own, aiDriversFor(2), undefined, { spectate: true, learning: false, seed: 20261202 });
      field.pitwallManaged = true;
      startAiRace(field, parseRaceSetup({ laps: 8, grid: "front", damage: "off" }), null, true, true);
      field.pitwallLabel();
      const inner = field as any;
      inner.phase = "racing";
      inner.raceTimeS = 40;
      const [rear, lead] = inner.cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
      // Controlled contact initial conditions. All subsequent motion, steering,
      // physics and obstacle handling are the production engine and AI hooks.
      rear.sim.teleportToDistance(142, 20, 0);
      lead.sim.teleportToDistance(146, phase === "stopped-race-car" ? 0 : 4, 0);
      const red = phase === "red-return" || phase === "red-pit-queue";
      const neutral = red || phase.endsWith("formation") || phase === "held-lights";
      const restart = neutral ? { method: phase === "rolling-formation" ? "rolling" : "standing",
        stage: red ? "return" : phase === "held-lights" ? "lights" : "formation", drivers: [] as Array<{ id: string; target: number }> } : null;
      const signal = { hold: phase === "held-lights", red, neutral, epoch: 0, untilGoMs: 0,
        hostMs: 32_000, restartLights: 3, zones: [], restart,
        drivers: [rear, lead].map((c, i) => ({ id: "ai_" + (i + 1), grid: c.gridSlot + 1, penaltyS: 0, dq: false, retired: false })),
        safetyCar: null as any, vsc: phase === "vsc" ? { phase: "deployed", startedAt: 31_000 } : null };
      if (phase === "service-pit") {
        const entry = lane.pointAt(lane.leaveM + 20), m = lane.limitStartM + 95, obstacleM = m + 8.5;
        const p = lane.pointAt(obstacleM);
        const run = new AiPitRun(lane, null, { x: entry.x, z: entry.z, speedMs: 14 }, { compound: "soft", repairS: 0 }, () => .5);
        run.phase = "out"; run.laneM = m; run.speedMs = 14;
        const start = run.poseAt(m);
        rear.sim.driveInPitLane(start.x, start.z, start.yawRad, run.speedMs, m, start.offsetM);
        lead.sim.driveInPitLane(p.x, p.z, Math.atan2(p.tx, p.tz), 0, obstacleM, 0);
        rear.pitRun = run;
        inner.stepPit(rear, .4);
        const stoppedM = run.laneM;
        assert(stoppedM > m && stoppedM < m + 5.6, `${id} seized steering route must stop at the occupied fast lane`);
        assert(run.speedMs < 14, `${id} occupied route slows its path driver`);
        assert(obstacleM - stoppedM > 4, `${id} draft route overlaps another stationary car`);
        lead.sim.teleportToDistance(600, 25, 0);
        inner.stepPit(rear, .4);
        assert(run.laneM - stoppedM > .3, `${id} AI must resume once the fast lane is clear`);
        return { phase, sweptRouteStopsAtBody: true, resumesAfterClear: true, clearanceAlongLaneM: obstacleM - stoppedM };
      }
      if (phase === "red-pit-queue") {
        const m = lane.limitStartM + 95, obstacleM = m + 8.5;
        const place = (car, along, speed) => {
          const p = lane.pointAt(along);
          car.sim.driveInPitLane(p.x, p.z, Math.atan2(p.tx, p.tz), speed, along, 0);
          inner.pitwallPitM.set(car.id, { m: along, speed });
        };
        place(rear, m, 14);
        place(lead, obstacleM, 0);
        restart!.drivers.push({ id: "ai_1", target: m + 80 }, { id: "ai_2", target: obstacleM });
        field.pitwallSync(signal as any);
        const beforeMs = field.pitwallSample().elapsed, parked = lead.sim.worldPosition.toArray();
        field.update(.4);
        const stopped = inner.pitwallPitM.get(rear.id);
        assert(stopped.m > m && obstacleM - stopped.m > 4);
        assert(stopped.speed < 14);
        assert.deepEqual(lead.sim.worldPosition.toArray(), parked, `${id} stationary red queue is not artificially displaced`);
        assert.equal(field.pitwallSample().elapsed, beforeMs);
        return { phase, sweptRouteStopsAtBody: true, stationaryQueuePreserved: true, clearanceAlongLaneM: obstacleM - stopped.m };
      }
      if (phase === "safety-car") {
        const p = lead.sim.worldPosition, dir = heading(lead.sim.worldQuaternion);
        lead.removed = true;
        const pose = { x: p.x, y: p.y, z: p.z, yaw: Math.atan2(dir.x, dir.z), s: lead.sim.sMeters, speed: 14.4, at: signal.hostMs };
        signal.safetyCar = { phase: "collecting", pose, lights: "amber", queued: 0, total: 2 };
        field.pitwallSync(signal as any);
        const scBefore = { ...inner.pitwallScContactBody }, vBefore = rear.sim.vxMs;
        inner.pitwallResolveScContact();
        assert(inner.pitwallScContactHits > 0 && rear.sim.vxMs < vBefore, `${id} approaching AI did not hit the deployed AMG`);
        assert.deepEqual(inner.pitwallScContactBody, scBefore, `${id} the circuit AMG remains on its server-owned trajectory`);
        field.pitwallSync({ ...signal, hostMs: signal.hostMs + 900 } as any);
        assert.equal(inner.pitwallScContactBody, null, `${id} stale safety-car stream cannot create a false collision`);
        return { phase, nativeImpulse: true, authoritativeAmgUnchanged: true, staleStreamExcluded: true };
      }
      field.pitwallSync(signal as any);
      const before = rear.sim.worldPosition.toArray(), raceTime = field.pitwallSample().elapsed;
      const speedBefore = rear.sim.vxMs;
      field.update(1 / 60);
      if (phase === "held-lights") {
        assert.deepEqual(rear.sim.worldPosition.toArray(), before);
        assert.equal(rear.stats.contacts, 0);
        assert.equal(field.pitwallSample().elapsed, raceTime);
        return { phase, stagingPosePreserved: true, noSyntheticImpact: true };
      }
      assert(rear.stats.contacts > 0 && lead.stats.contacts > 0 && rear.sim.vxMs < speedBefore,
        `${id} ${phase} must produce a native impulse on physical overlap`);
      if (neutral) assert.equal(field.pitwallSample().elapsed, raceTime, `${id} contact cannot advance red race time`);
      return { phase, nativeImpulse: true, neutralClockPreserved: neutral || undefined };
    });
    return { id, results };
  });
  return { ok: true, ground: mesh ? "native GLB colliders" : "track-data ground", layouts };
}

export function verifyWarmupAero(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.keys(loadSafetyLayouts(web)).map(id => {
    const raw = JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8"));
    setActiveTrack(id, raw);
    const sim = createLc26Sim(getTrackData(), mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    if (mesh) assert(sim.onTrackColliders, `${id}: missing native colliders`);
    sim.setOvertakingRules("straight-mode-2026");
    sim.teleportToDistance(90, 70, 0);
    const physics = sim.vehicle;
    const state = () => ({ pos: sim.worldPosition.toArray(), q: sim.worldQuaternion.toArray(),
      fuelKg: sim.telemetry.fuelKg, temps: physics.wheels.map(w => [w.coreTempC, w.surfaceTempC, w.brakeDisc.surfaceTempC]) });
    const requireClosed = () => {
      assert.equal(sim.activeAeroMode, "Z_MODE");
      assert.equal(sim.telemetry.activeAeroMode, "Z_MODE");
      assert.equal(physics.drsOpen, false);
      assert.equal(physics.drsBlend, 0);
      assert.equal(physics.telemetry.drsQueued, false);
    };

    sim.step(.02, { throttle: 0, toggleXMode: true });
    assert(physics.telemetry.drsQueued, `${id}: reference driver can queue before applying throttle`);
    const beforeLock = state();
    sim.pitwallSetAeroLocked(true);
    requireClosed();
    assert.deepEqual(state(), beforeLock);
    for (let i = 0; i < 15; i++) {
      sim.activeAeroMode = "X_MODE";
      sim.step(.02, { throttle: 1, toggleXMode: true });
      requireClosed();
      assert.equal(physics.telemetry.drsAvailable, false);
      assert.equal(sim.telemetry.f12026?.drsAvailable, false);
    }

    sim.pitwallSetAeroLocked(false);
    sim.step(.02, { throttle: 1 });
    requireClosed();
    assert(physics.telemetry.drsAvailable, `${id}: availability restores when warmup ends`);
    sim.step(.02, { throttle: 1, toggleXMode: true });
    assert(physics.drsOpen && physics.drsBlend > 0, `${id}: fresh driver input opens the flaps again`);
    const beforeHeldLock = state();
    sim.pitwallSetAeroLocked(true);
    requireClosed();
    assert.deepEqual(state(), beforeHeldLock);
    return { id, clearedPendingRequest: true, rejectedWarmupInputs: true, keptPhysicalState: true,
      heldOpenFlapsClosedWithoutStep: true, restoresOnNewInputAfterLaunch: true };
  });
  return { ok: true, physics: variant, ground: mesh ? "native GLB colliders" : "track-data ground", layouts };
}

function restartRoster(count: number) {
  const roster = aiDriversFor(count);
  const colors = ["#48c7af", "#ed74a4", "#81a6ed", "#dfb651", "#ad8ce8", "#c6ccdc", "#70c780"];
  for (let i = roster.length; i < count; i++) roster.push({ code: "D" + (i + 1), teamColorHex: colors[(i - 11) % colors.length],
    pace: .937 - .001 * (i - 11) + .0015 * (i % 3), aggression: (i % 5 - 2) * .14, consistencyBias: (i % 7 - 3) * .012 });
  return roster;
}

function verifyLayout(web: string, id: string, layout: ReturnType<typeof loadSafetyLayouts>[string], variant: Fidelity,
  mesh: Parameters<typeof createLc26Sim>[1], method: RestartMethod, retryGrid: boolean, count: number) {
  if (retryGrid) {
    const ids = layout.grid.map((_, i) => "ai_" + (i + 1));
    const slot = layout.grid.at(-1)!, wrong = layout.grid.at(-2)!;
    const sample = { t: 100_000, s: slot.s, pos: [slot.x, slot.y, slot.z], pit: null, speed: 0,
      forward: [Math.sin(slot.yawRad), Math.cos(slot.yawRad)] };
    const room = { drill: true, length: layout.length, layout,
      restart: { method: "standing", stage: "formation", order: ids } };
    const read = (motion: object) => restartRows(room, ids.map((driver, i) => i < ids.length - 1 ? { id: driver } : {
      id: driver, motion, formation: { out: true, m: slot.progress + layout.length - 60 },
    }), sample.t).at(-1)!;
    assert.equal(read(sample).gridTarget?.progress, slot.progress + layout.length);
    assert.equal(read(sample).gridReady, true, `${id}: next-lap slot accepted despite a 60 m gap in cumulative telemetry`);
    for (const invalid of [{ t: sample.t - 2000 }, { speed: .101 }, { forward: null },
      { forward: sample.forward.map(x => -x) }, { s: wrong.s, pos: [wrong.x, wrong.y, wrong.z] }]) {
      assert.equal(read({ ...sample, ...invalid }).gridReady, false, `${id}: readiness rejected for ${JSON.stringify(invalid)}`);
    }
  }
  const raw = JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8"));
  setActiveTrack(id, raw);
  const track = getTrackData(), lane = track.pitLane!;
  const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
  if (mesh) assert(own.onTrackColliders, `${id}: failed to attach the production GLB colliders`);
  const field = new AiOpponentField(track, own, restartRoster(count), undefined, { spectate: true, learning: false, seed: 20261202 });
  field.pitwallManaged = true;
  if (count === 24) field.pitwallSetDriverSkills([83,90,100,90,82,92,100,86,95,97,98,97,94,88,83,89,92,84,82,84,90,97,99,85]);
  startAiRace(field, { ...parseRaceSetup({ laps: 4, grid: "front", damage: "off" }), opponents: count }, null, true, true);
  field.pitwallLabel();
  const cars = (field as any).cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
  assert.equal(cars.length, count);
  const drivers = cars.map((_, i) => ({ id: "ai_" + (i + 1), grid: i + 1, ready: true, dq: false, retired: false, penaltyS: 0, speed: 0 }));
  const room = { outAt: 0, drill: true, length: layout.length, layout, flag: "red", restart: { stage: "return" as RestartStage,
    method, order: [] as string[], line: null, lightsStartHostMs: null as number | null, lightsOutHostMs: null as number | null }, zones: new Map() };
  const restart = () => ({ ...room.restart, drivers: restartRows(room, drivers, t), canRelease: false, canGreen: false, armed: false, pitKmh: layout.pitKmh });
  const dt = .04;
  let t = 100_000, epoch = 0;
  const pose = (sim: F12026CarSim) => ({
    laneM: sim.telemetry.pitLane?.laneM ?? null,
    x: sim.worldPosition.x, z: sim.worldPosition.z,
    speed: Math.hypot(sim.worldVelocity.x, sim.worldVelocity.z),
  });
  const orientation = { entry: 0, lane: 0, queue: 0, exit: 0, merges: 0, minMovingAlignment: 1, minQueueAlignment: 1 };
  let maxFormationStepM = 0, maxFormationKmh = 0, maxPitKmh = 0;
  let missedGridOffer = false, firstGridPass = false;
  const checkOrientation = (sim: F12026CarSim, prev: ReturnType<typeof pose>) => {
    const now = pose(sim);
    const nose = heading(sim.worldQuaternion);
    const state = `${id} ${room.restart.stage} ${now.laneM ?? 'merge'}`;
    if (now.laneM !== null) {
      maxPitKmh = Math.max(maxPitKmh, Math.abs(sim.vxMs) * 3.6);
      const route = lane.pointAt(now.laneM);
      const aligned = nose.x * route.tx + nose.z * route.tz;
      assert(aligned > .95, `${state} nose/tangent dot ${aligned}`);
      if (sim.vxMs < 0.1 && prev.laneM !== null) {
        orientation.queue++;
        orientation.minQueueAlignment = Math.min(orientation.minQueueAlignment, aligned);
      }
      if (prev.laneM === null || now.laneM <= prev.laneM) return;
      const dx = now.x - prev.x, dz = now.z - prev.z;
      const d = Math.hypot(dx, dz);
      if (d < .05) return;
      const direction = (nose.x * dx + nose.z * dz) / d;
      assert(direction > .9, `${state} nose/movement dot ${direction}`);
      orientation.minMovingAlignment = Math.min(orientation.minMovingAlignment, direction);
      orientation[now.laneM < lane.limitStartM ? "entry" : now.laneM > lane.limitEndM ? "exit" : "lane"]++;
    } else if (prev.laneM !== null && room.restart.stage === "formation") {
      const route = lane.pointAt(lane.rejoinM + 2);
      assert(nose.x * route.tx + nose.z * route.tz > .95, `${state} nose after returning to physics`);
      const velocity = sim.vehicle.velocity;
      assert(velocity.x * route.tx + velocity.z * route.tz > 0, `${state} velocity after returning to physics`);
      orientation.merges++;
    }
  };
  const tick = () => {
    const previous = cars.map(c => pose(c.sim));
    const instruction = restart();
    const leader = instruction.drivers[0];
    if (retryGrid && room.restart.stage === "formation" && leader.formed && leader.progress != null && leader.gridTarget) {
      const relative = ((cars[0].sim.sMeters - layout.grid[0].s + layout.length * 1.5) % layout.length) - layout.length / 2;
      if (missedGridOffer && relative > 12 && relative < 100) firstGridPass = true;
      if (!firstGridPass && (missedGridOffer || relative >= -100 && relative <= 0 && leader.progress >= layout.length / 2)) {
        // Simulate loss of the first grid offer while the real AI follows the track.
        missedGridOffer = true;
        leader.gridTarget = null;
      }
    }
    field.pitwallSync({ hold: false, red: room.flag === "red", neutral: room.flag !== "green", epoch,
      vsc: null, untilGoMs: 0, hostMs: t,
      restartLights: restartLampCount(room.restart.lightsStartHostMs, room.restart.lightsOutHostMs, t),
      drivers, restart: instruction as any, zones: [] });
    field.update(dt);
    if (room.flag !== "green") {
      for (const [i, c] of cars.entries()) {
        checkOrientation(c.sim, previous[i]);
        if (room.restart.stage === "formation") {
          const stride = Math.hypot(c.sim.worldPosition.x - previous[i].x, c.sim.worldPosition.z - previous[i].z);
          maxFormationStepM = Math.max(maxFormationStepM, stride);
          if (c.sim.telemetry.pitLane == null) maxFormationKmh = Math.max(maxFormationKmh, Math.abs(c.sim.vxMs) * 3.6);
          const nextSpeed = Math.hypot(c.sim.worldVelocity.x, c.sim.worldVelocity.z);
          assert(stride <= .45 + dt * Math.max(previous[i].speed, nextSpeed),
            `${id}: discontinuous formation movement ${stride} at s=${c.sim.sMeters} (${previous[i].speed} → ${nextSpeed} m/s)`);
        }
      }
    }
    t += dt * 1000;
    {
      for (const sample of field.pitwallSample().cars) safetySample(room, drivers[sample.grid - 1], {
        pos: sample.pos, trackS: sample.s, speedKmh: sample.speed, hz: sample.hazard, forward: sample.forward,
      }, t);
    }
  };
  tick();
  // Begin this deterministic scenario on the approach to pit entry, while the game is under a red flag.
  for (const [i, c] of cars.entries()) {
    c.sim.teleportToDistance(lane.entryTrackS(58 + 22 * i), 14, 0);
    // A previously scored lap and part of another. These scores remain frozen for the whole suspension.
    c.clock.lapsDone = 1;
    c.clock.distM = layout.length + 1200 - i * 25;
  }
  (field as any).raceTimeS = 151;
  const start = field.pitwallSample(), frozen = start.elapsed;
  const deadline = () => restart().drivers.every(d => d.parked);
  while (!deadline() && t < (count > 2 ? 240_000 : 180_000)) tick();
  assert(deadline(), JSON.stringify({ message: "AI did not queue in the physical lane", rows: restart().drivers, cars: field.pitwallSample().cars }));
  // Red holds at the parking slots until Race Control chooses to release.
  for (let i = 0; i < 25; i++) tick();
  assert(deadline() && cars.every(c => Math.abs(c.sim.vxMs) < .1));
  assert.deepEqual(room.restart.order, drivers.map(d=>d.id));
  assert.equal(field.pitwallSample().elapsed, frozen, "Return and queue do not run the race clock");
  assert.deepEqual(zoneRows(room, t), [], "Queued cars do not trigger automatic sectors");
  const pitArrivalS = (t - 100_000) / 1000;
  room.flag = "formation";
  room.restart.stage = "formation";
  const releaseAt = t;
  const restartLineM = room.length - layout.exitS;
  let armed = false;
  while (t - releaseAt < (retryGrid ? 520_000 : 300_000)) {
    tick();
    const states = restart().drivers;
    if (method === "standing" ? states.every(row => row.gridReady) && cars.every(c => Math.abs(c.sim.vxMs) < .005)
      : formationReady(room, states)) armed = true;
    const head = states.find(d => d.order === 1);
    if (armed && (method === "standing" || (head && head.progress >= restartLineM))) {
      if (method === "rolling") assert(formationReady(room, states), id+" "+JSON.stringify(states));
      break;
    }
  }
  const res = restart().drivers;
  assert(armed && (method === "standing" ? res.every(row => row.gridReady) : res.find(d => d.order === 1)?.progress >= restartLineM),
    JSON.stringify({ message: "AI did not complete formation at the restart target", method, states: res, field: field.pitwallSample() }));
  if (retryGrid) {
    assert(missedGridOffer && firstGridPass, `${id}: first standing slot offer deliberately missed`);
    assert.equal(res[0].gridTarget?.progress, layout.grid[0].progress + layout.length, `${id}: original physical slot reacquired next lap`);
  }
  for (const key of ["entry", "lane", "queue", "exit"] as const) assert(orientation[key] > 0, `${id}: untested pit phase ${key}`);
  assert.equal(orientation.merges, cars.length, `${id} pit handoffs`);
  assert.equal(field.pitwallSample().elapsed, frozen);
  assert(maxFormationKmh > 105, `${id}: formation failed to exceed the old fixed 100 km/h pace`);
  assert(maxPitKmh <= lane.limitKmh + .05 && lane.limitKmh === 80, `${id}: pit lane exceeded 80 km/h`);
  const formationS = (t - releaseAt) / 1000;
  let grid: { maxSlotErrorM: number; lights: number[]; holdS: number; firstLineNoFreeLap: boolean } | null = null;
  if (method === "standing") {
    const gridPoses = cars.map(c => pose(c.sim));
    const maxSlotErrorM = Math.max(...cars.map((c, i) => {
      const slot = res.find(r => r.id === drivers[i].id)?.gridTarget;
      assert(slot, `${id}: missing grid target`);
      const forward = heading(c.sim.worldQuaternion);
      assert(forward.x * Math.sin(slot.yawRad) + forward.z * Math.cos(slot.yawRad) > .99);
      return Math.hypot(slot.x - gridPoses[i].x, slot.z - gridPoses[i].z);
    }));
    assert(maxSlotErrorM < .25, `${id}: wrong stationary grid position ${maxSlotErrorM}`);
    room.restart.stage = "lights";
    const startHold = t;
    room.restart.lightsStartHostMs = t + 4_500;
    room.restart.lightsOutHostMs = t + 10_000;
    const spotLamps = new Set<number>();
    // Even with a delayed server green, the local light deadline does not release the brakes.
    while (t < room.restart.lightsOutHostMs + 300) {
      tick();
      spotLamps.add(field.pitwallSample().lights);
      for (const [i, c] of cars.entries()) {
        const now = pose(c.sim);
        assert(Math.hypot(now.x - gridPoses[i].x, now.z - gridPoses[i].z) < .01 && Math.abs(c.sim.vxMs) < .005);
        assert.equal(c.clock.lapsDone, 1);
        assert.equal(c.distM, start.cars[i].dist);
      }
      assert.equal(field.pitwallSample().elapsed, frozen);
    }
    assert.deepEqual([...spotLamps], [0, 1, 2, 3, 4, 5]);
    grid = { maxSlotErrorM, lights: [...spotLamps], holdS: (t - startHold) / 1_000, firstLineNoFreeLap: false };
  }
  room.flag = "green"; epoch++;
  for (let i = 0; i < Math.ceil(5.3 / dt); i++) tick();
  assert(field.pitwallSample().elapsed > frozen + 2);
  if (grid) {
    assert(cars.every(c => c.sim.sMeters > 1 && c.sim.sMeters < 150 && c.clock.lapsDone === 1 && c.sim.vxMs > 5),
      JSON.stringify({ message: "Stationary restart failed to cross the line with no free lap", cars: field.pitwallSample().cars }));
    grid.firstLineNoFreeLap = true;
    assert.equal(field.pitwallSample().lights, 0);
  }
  // The actual guarded recovery routine must leave a stranded official car where it fell.
  let returns = 0;
  const lost = { vehicle: { stateIsSane: () => false }, track, s: 50, pitwallNoRecovery: true,
    teleportToDistance: () => { returns++; } };
  const recover = (F12026CarSim.prototype as any).recoverIfLost;
  assert.equal(recover.call(lost), true);
  assert.equal(returns, 0);
  lost.pitwallNoRecovery = false;
  recover.call(lost);
  assert.equal(returns, 1);
  // Drive the real AI consumer with a room's official lap and distance, while
  // its physical car is held in the restart sequence. The relay validates
  // that count separately; here we prove the native driver doesn't recount it.
  const elapsedBeforeCredit = field.pitwallSample().elapsed;
  const creditCar = cars[0], measuredLast = creditCar.clock.lastLapMs, measuredBest = creditCar.clock.bestLapMs;
  const beforeCredit = creditCar.clock.lapsDone, officialLaps = beforeCredit + 1;
  const officialDist = officialLaps * layout.length + creditCar.sim.sMeters;
  field.pitwallSync({ hold: true, red: true, neutral: true, epoch, vsc: null, untilGoMs: 0, hostMs: t,
    restartLights: 1, safetyCar: null, zones: [], restart: restart(),
    drivers: drivers.map((d, i) => i === 0 ? { ...d, countedLaps: officialLaps, countedDistM: officialDist } : d) });
  assert.equal(field.pitwallSample().elapsed, elapsedBeforeCredit);
  assert.equal(creditCar.clock.lapsDone, officialLaps);
  assert.equal(creditCar.distM, officialDist);
  assert.equal(creditCar.clock.lastLapMs, measuredLast);
  assert.equal(creditCar.clock.bestLapMs, measuredBest);
  assert.equal(creditCar.finishTimeS, null);
  const gaps = res.slice(1).map((row, i) => res[i].progress - row.progress);
  return { id, aiCars: cars.length, pitArrivalS, formationS, onTrackAfterGreen: true, noAutoReturnInRace: true, orientation, grid,
    ...(method === "rolling" && { spanAtReleaseM: res[0].progress - res.at(-1)!.progress,
      smallestGapAtReleaseM: Math.min(...gaps), largestGapAtReleaseM: Math.max(...gaps) }),
    maxFormationStepM, maxFormationKmh, maxPitKmh,
    nativeRedLapAuthority: true, ...(retryGrid && { missedGridOffer, firstGridPass, resumedOnSecondLap: true }) };
}

export function verify(web: string, variant: Fidelity, meshPath?: string, method: RestartMethod = "rolling", retryGrid = false, count = 2) {
  assert(!retryGrid || method === "standing");
  const layouts = loadSafetyLayouts(web);
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  return { ok: true, method, physics: variant, ground: mesh ? "native GLB colliders" : "track-data ground",
    initialWarmupClock: verifyInitialWarmupClock(), redLapClock: verifyRedLapClock(),
    layouts: Object.entries(layouts).map(([id, layout]) => verifyLayout(web, id, layout, variant, mesh, method, retryGrid, count)) };
}

export function verifyStandingFullGrid(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([id, layout]) => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8")));
    const track = getTrackData(), own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    if (mesh) assert(own.onTrackColliders, `${id}: native colliders missing`);
    const roster = restartRoster(24);
    const field = new AiOpponentField(track, own, roster, undefined, { spectate: true, learning: false, seed: 20261202 });
    field.pitwallManaged = true;
    startAiRace(field, { ...parseRaceSetup({ laps: 15, grid: "front", damage: "off" }), opponents: 24 }, null, true, true);
    field.pitwallLabel();
    const cars = (field as any).cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
    assert.equal(cars.length, 24);
    const drivers = cars.map((_, i) => ({ id: "ai_" + (i + 1), grid: i + 1, ready: true, dq: false, retired: false, penaltyS: 0, speed: 0,
      formation: { out: true, m: layout.grid[i].progress - 38 + (i === 23 ? layout.length - 60 : 0) } }));
    const room = { outAt: 0, drill: true, length: layout.length, layout, flag: "formation",
      restart: { stage: "formation", method: "standing", order: drivers.map(d => d.id), lightsStartHostMs: null, lightsOutHostMs: null }, zones: new Map() };
    let t = 100_000, maxStep = 0;
    for (const [i, c] of cars.entries()) c.sim.teleportToDistance(layout.grid[i].s - 38, 7, (i % 2 ? -1 : 1) * 1.7);
    const sample = () => {
      for (const row of field.pitwallSample().cars) safetySample(room, drivers[row.grid - 1], {
        pos: row.pos, trackS: row.s, speedKmh: row.speed, hz: row.hazard, forward: row.forward,
      }, t);
    };
    sample();
    let rows = restartRows(room, drivers, t);
    const tick = (neutral = true) => {
      const positions = cars.map(c => [c.sim.worldPosition.x, c.sim.worldPosition.z]);
      field.pitwallSync({ hold: false, red: false, neutral, epoch: neutral ? 0 : 1, vsc: null, untilGoMs: 0, hostMs: t,
        restartLights: neutral ? 4 : 0, drivers,
        restart: neutral ? { ...room.restart, drivers: rows, canRelease: false, canGreen: false, armed: false, pitKmh: 80 } as any : null, zones: [] });
      field.update(.025);
      if (neutral) maxStep = Math.max(maxStep, ...cars.map((c, i) => Math.hypot(c.sim.worldPosition.x - positions[i][0], c.sim.worldPosition.z - positions[i][1])));
      t += 25;
      sample();
      rows = restartRows(room, drivers, t);
    };
    while (!rows.every(d => d.gridReady) && t < 150_000) tick();
    assert(rows.every(d => d.gridReady), `${id}: cars missing slots ${rows.filter(d => !d.gridReady).map(d => d.id).join(", ")}`);
    assert.equal(rows.at(-1)?.gridTarget?.progress, layout.grid[23].progress + layout.length);
    const maximumSpeed = () => Math.max(...field.pitwallSample().cars.map(row => row.speed));
    const speedAtEarliestReadyKmh = maximumSpeed();
    assert(speedAtEarliestReadyKmh <= .1, `${id}: lights became eligible while a car was still moving`);
    while (maximumSpeed() >= .03 && t < 150_000) tick();
    assert(maximumSpeed() < .03, `${id}: all cars reached a real stop before testing the lights`);
    room.restart.stage = "lights";
    for (let i = 0; i < 80; i++) tick();
    assert(rows.every(d => d.gridReady) && field.pitwallSample().cars.every(row => row.speed < .03));
    assert(maxStep < .5, `${id}: unexpected grid approach jump ${maxStep} m`);
    const grid = field.pitwallSample().cars, frozen = field.pitwallSample().elapsed;
    room.flag = "green";
    for (let i = 0; i < 400; i++) tick(false);
    const running = field.pitwallSample();
    assert(running.elapsed > frozen + 8 && running.lights === 0);
    const resumed = running.cars.filter((row, i) => row.speed > 5 && Math.hypot(row.pos[0] - grid[i].pos[0], row.pos[2] - grid[i].pos[2]) > 4);
    assert.equal(resumed.length, 24, `${id}: not all AI cars resumed after the authorized release`);
    return { id, gridReady: grid.length, lateSlot: 24, stationaryDuringLights: true, resumed: resumed.length, maxStepM: maxStep, speedAtEarliestReadyKmh };
  });
  return { ok: true, standingFullGrid: true, physics: variant, ground: mesh ? "native GLB colliders" : "track-data ground", layouts };
}

export function verifyTimedAiDocking(web: string, variant: Fidelity, meshPath?: string, count = 2, natural = false, onlyLayout?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null;
  const available = Object.entries(loadSafetyLayouts(web)).filter(([id]) => !onlyLayout || id === onlyLayout);
  assert(available.length, "requested timed pit layout missing");
  const layouts = available.map(([id, layout]) => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    if (mesh) assert(own.onTrackColliders);
    const roster = aiDriversFor(count);
    for (let i = roster.length; i < count; i++) roster.push({ code: `D${i + 1}`, teamColorHex: "#4dd2db", pace: .92, aggression: 0, consistencyBias: 0 });
    const field = new AiOpponentField(track, own, roster, undefined, { spectate: true, learning: false, seed: 914 });
    field.pitwallManaged = true;
    if (natural) field.pitwallSetDriverSkills([83,90,100,90,82,92,100,86,95,97,98,97,94,88,83,89,92,84,82,84,90,97,99,85].slice(0, count));
    startAiRace(field, parseRaceSetup({ laps: 50, damage: "off" }), null, true, true);
    const cars = (field as any).cars.slice().sort((a, b) => a.gridSlot - b.gridSlot);
    assert.equal(cars.length, count);
    const [parked, ...followers] = cars, approaching = natural ? cars : followers;
    const [first] = lane.boxes;
    const dock = (car: any, world: { x: number; z: number; yawRad: number; laneM: number; offsetM: number }, speed: number) =>
      car.sim.driveInPitLane(world.x, world.z, world.yawRad, speed, world.laneM, world.offsetM);
    const entryM = first.laneM - 15, entry = lane.pointAt(entryM);
    if (!natural) {
      parked.pitRun = new AiPitRun(lane, first, { x: entry.x, z: entry.z, speedMs: 0 },
        { compound: "soft", repairS: 0 }, () => .5);
      parked.pitRun.timedParking = true;
      parked.pitRun.laneM = first.laneM;
      parked.pitRun.phase = "service";
      dock(parked, parked.pitRun.poseAt(first.laneM), 0);
      for (const [i, car] of approaching.entries()) {
        const along = entryM - 7.4 * i, point = lane.pointAt(along);
        dock(car, { ...point, yawRad: Math.atan2(point.tx, point.tz), laneM: along, offsetM: 0 }, 5);
      }
    }
    let hostMs = 100_000, maxStepM = 0, maxRegulatedKmh = 0, minSeparationM = Infinity;
    let maxEntryStepM = 0, minPittedPair: number[] = [];
    const tick = (hold: boolean) => {
      const prior = approaching.map(car => car.sim.worldPosition.clone());
      const wereIn = approaching.map(car => Boolean(car.pitRun));
      field.pitwallSync({ hostMs, red: hold, neutral: hold, timed: true, hold: false, epoch: 0, vsc: null, untilGoMs: 0,
        restartLights: 0, restart: null, zones: [], drivers: cars.map((_, i) => ({
          id: `ai_${i + 1}`, grid: i + 1, name: `AI ${i + 1}`, ready: true, dq: false, retired: false, penaltyS: 0,
          speed: 0, timedPit: hold ? { box: i + 1, state: cars[i].pitRun?.phase === "service" ? "parked" : cars[i].pitRun ? "in-pit" : "returning" } : null,
        })) });
      field.update(.02);
      hostMs += 20;
      if (hold) {
        for (const [i, car] of approaching.entries()) {
          const d = prior[i].distanceTo(car.sim.worldPosition);
          maxStepM = Math.max(maxStepM, d);
          if (car.pitRun && !wereIn[i]) maxEntryStepM = Math.max(maxEntryStepM, d);
        }
        const pitted = cars.filter(c => c.pitRun);
        for (const [i, a] of pitted.entries()) for (let j = i + 1; j < pitted.length; j++) {
          const b = pitted[j], distance = a.sim.worldPosition.distanceTo(b.sim.worldPosition);
          if (distance < minSeparationM) { minSeparationM = distance; minPittedPair = [a.gridSlot + 1, b.gridSlot + 1]; }
        }
      }
      for (const car of cars) if (car.pitRun?.laneM >= lane.limitStartM && car.pitRun.laneM <= lane.limitEndM - 5)
        maxRegulatedKmh = Math.max(maxRegulatedKmh, Math.abs(car.sim.vxMs) * 3.6);
    };
    if (natural) {
      const approachS = lane.entryTrackS(35) - 630;
      while (hostMs < 290_000 && !cars.some(c => c.sim.sMeters >= approachS && c.sim.sMeters < approachS + 100 && c.sim.vxMs > 30 / 3.6)) tick(false);
      assert(hostMs < 290_000, `${id}: native field did not reach red-flag approach`);
      maxRegulatedKmh = 0;
    }
    const redAt = hostMs, redDeadline = hostMs + (natural ? 230_000 : 100_000);
    while (hostMs < redDeadline && approaching.some(c => c.pitRun?.phase !== "service")) tick(true);
    const returnSeconds = (hostMs - redAt) / 1000;
    assert(approaching.every(c => c.pitRun?.phase === "service"), `${id}: parking blocked ${JSON.stringify(approaching.filter(c => c.pitRun?.phase !== "service").map(c => ({ grid: c.gridSlot + 1, lane: c.pitRun?.laneM, box: c.pitRun?.box?.laneM, pose: c.sim.worldPosition, speed: c.sim.vxMs, from: c.pitRun?.startLaneM, offset: c.pitRun?.startOffsetM })))}`);
    assert(maxStepM < (natural ? 3 : .7), `${id}: local lane route snapped by ${maxStepM} m`);
    assert(maxEntryStepM < 1.5, `${id}: road to pit step jumped ${maxEntryStepM} m`);
    assert(minSeparationM > 1.9, `${id}: AI pit cars share the same pose, ${JSON.stringify({ minSeparationM, minPittedPair })}`);
    const settled = field.pitwallSample().cars;
    for (let i = 0; i < 50; i++) tick(true);
    assert(field.pitwallSample().cars.every((car, i) => car.speed === 0 && car.pos.every((axis, j) => axis === settled[i].pos[j])));
    for (const car of settled) {
      const box = layout.serviceBoxes[car.grid - 1];
      assert(inServiceBox(box, car.pos), `${id}: grid ${car.grid}, position ${JSON.stringify(car.pos)}, box ${JSON.stringify(box)}`);
    }
    const exitDeadline = hostMs + 95_000;
    while (hostMs < exitDeadline && cars.some(c => c.pitRun)) tick(false);
    assert(cars.every(c => !c.pitRun), `${id}: all adjacent bay paths must clear on green`);
    assert(maxRegulatedKmh <= lane.limitKmh);
    return { id, naturalEntry: natural, occupiedPrecedingBay: !natural, parked: count, resumed: count, returnSeconds,
      maxApproachStepM: maxStepM, maxEntryStepM, minSeparationM, maxRegulatedKmh };
  });
  return { ok: true, timedAiDocking: true, ground: mesh ? "native GLB colliders" : "track-data ground", layouts };
}

export function verifyTimedPitQueueDrift(web: string, variant: Fidelity, meshPath?: string) {
  const mesh = meshPath ? loadGlbGeometry(meshPath) : null, order = [1, 4, 2, 5, 6, 3, 8, 7];
  const layouts = Object.entries(loadSafetyLayouts(web)).map(([id]) => {
    setActiveTrack(id, JSON.parse(readFileSync(path.join(web, "tracks", id, "track_data.json"), "utf8")));
    const track = getTrackData(), lane = track.pitLane!;
    const own = createLc26Sim(track, mesh, fidelityProfile(LC26_SIM_PROFILE, variant));
    const field = new AiOpponentField(track, own, aiDriversFor(order.length), undefined,
      { spectate: true, learning: false, seed: 20261202 });
    field.pitwallManaged = true;
    startAiRace(field, parseRaceSetup({ laps: 30, damage: "off" }), null, true, true);
    const cars = (field as any).cars, byGrid = new Map(cars.map(c => [c.gridSlot + 1, c]));
    const queue = order.map(grid => byGrid.get(grid)), lead = queue[0];
    const anterior = lane.boxes[0].laneM - 9.77;
    for (const [i, car] of queue.entries()) {
      const m = anterior - i * 7.7, pt = lane.pointAt(m), speedMs = i === 0 ? 0 : 14;
      car.pitRun = new AiPitRun(lane, lane.boxes[car.pitBox], { x: pt.x, z: pt.z, speedMs, laneM: m },
        { compound: "soft", repairS: 0 }, () => .5);
      car.pitRun.laneM = m;
      car.pitRun.timedParking = true;
      car.pitRun.timedDocking = true;
      const p = car.pitRun.poseAt(m);
      car.sim.driveInPitLane(p.x, p.z, p.yawRad, p.speedMs, p.laneM, p.offsetM);
    }
    lead.pitRun.phase = "service"; // deliberate obstruction in the real lane, holding the native body at station
    const steps = [.0166, .0334, .0199, .0666, .0932, .0111, .1666, .0214];
    let minSeparationM = Infinity, clock = 100_000, samples = 0;
    let maxLateDriftM = 0, lateM = 0;
    while (clock < 240_000) {
      const dt = steps[samples % steps.length];
      field.pitwallSync({ hostMs: clock, red: true, neutral: true, timed: true, hold: false, epoch: 0, vsc: null,
        untilGoMs: 0, restartLights: 0, restart: null, zones: [], drivers: cars.map(c => ({
          id: `ai_${c.gridSlot + 1}`, grid: c.gridSlot + 1, name: `AI ${c.gridSlot + 1}`, ready: true,
          dq: false, retired: false, penaltyS: 0, speed: 0, timedPit: { box: c.pitBox + 1, state: "in-pit" },
        })) });
      field.update(dt);
      for (const [i, a] of queue.entries()) for (const b of queue.slice(i + 1))
        minSeparationM = Math.min(minSeparationM, a.sim.worldPosition.distanceTo(b.sim.worldPosition));
      if (clock < 122_000) lateM = queue[1].pitRun.laneM;
      else maxLateDriftM = Math.max(maxLateDriftM, Math.abs(lateM - queue[1].pitRun.laneM));
      clock += dt * 1000;
      samples++;
    }
    assert(minSeparationM >= 4.98, `${id}: blocked lane compressed a body, min separation ${minSeparationM} m`);
    assert(maxLateDriftM < .015, `${id}: blocked follower crept ${maxLateDriftM} m into the stationary body`);
    return { id, samples, orders: order, holdSeconds: (clock - 100_000) / 1000, minSeparationM, maxLateDriftM };
  });
  return { ok: true, ground: mesh ? "native GLB colliders" : "track-data ground", layouts };
}
