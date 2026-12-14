import assert from "node:assert/strict";
import { MAX_RACE_DRIVERS, fastPaceRoom, raceRoomInstruction, redTelemetry, restartLampCount, roomState,
  timedClockLabel, timedRemainingMs, timedTitle } from "./racewall/room-protocol.ts";
import { drill } from "./racewall/drill-bridge.ts";

const self = "driver-a";
const grid = { s: 5290, x: 10, z: 22, yawRad: 1.2, progress: 5340 };
const room = {
  raceId: "race-a", self, flag: "green", phase: "grid", redAt: null, resumeAt: null, pausedMs: 0,
  startsAt: null, yellowKmh: 100, drivers: [{ id: self }], log: [], restart: null, restartEpoch: 0, zones: [],
};
const before = { releaseAt: 2000, lightsStartHostMs: null, lightsOutHostMs: null,
  canStart: false, drivers: [{ id: self, order: 1, progress: 0, gridTarget: grid, gridReady: false }] };
function instruction(value, time, connected = true) {
  assert.equal(roomState(value), value, "valid state was dropped");
  return raceRoomInstruction(value, room.raceId, time, connected);
}

const held = instruction({ ...room, warmup: { ...before, stage: "hold" } }, 1040);
assert.equal(held.hold, true);
assert.equal(held.neutral, true);
assert.equal(held.warmupCountdownS, 1);
assert.equal(held.launchAt, null);
const lap = { ...room, warmup: { ...before, stage: "lap" } };
assert.equal(instruction(lap, 2400).hold, false);
assert.equal(instruction(lap, 2400).gridTarget, null, "do not present the slot as a stop when beginning the lap");
assert.equal(instruction(lap, 2400, false).hold, true, "a disconnected driver stays held");
const aligned = { ...lap, warmup: { ...lap.warmup, drivers: [{ ...lap.warmup.drivers[0], progress: 5340, gridReady: true }] } };
assert.equal(instruction(aligned, 2420).gridTarget, grid);
assert.equal(instruction(aligned, 2420).gridReady, true);
const lamps = { ...aligned, warmup: { ...aligned.warmup, stage: "lights", lightsStartHostMs: 3000, lightsOutHostMs: 8500 } };
assert.equal(instruction(lamps, 4999).warmupLights, 1);
assert.equal(instruction(lamps, 8050).warmupLights, 5);
assert.equal(instruction(lamps, 8550).hold, true, "retain authority through lights-out until official green arrives");
assert.equal(roomState({ ...lamps, warmup: { ...lamps.warmup, lightsOutHostMs: 100 } }), null);
const launch = instruction({ ...room, phase: "racing", startsAt: 8500, warmup: null }, 8550);
assert.equal(launch.launchAt, 8500);
assert.equal(launch.neutral, false);
assert.equal(launch.hold, false);

const stop = { id: self, order: 1, target: 60, parked: true, pit: null, formed: true, progress: null,
  paceKmh: null, gridTarget: grid, gridReady: true };
const restart = { method: "standing", stage: "formation", formationAt: 26_100, drivers: [stop], pitKmh: 80,
  canRelease: false, canGreen: true, armed: false };
const forming = { ...room, phase: "racing", flag: "formation", redAt: 25_000, startsAt: 8500, restart };
const same = instruction(forming, 27_000);
assert.equal(same.gridTarget, grid);
assert.equal(same.hold, false);
assert.equal(same.clock, 25_000);
assert.equal(same.neutral, true);
const standing = { ...forming, restart: { ...restart, stage: "lights", armed: true, lightsStartHostMs: 30_000, lightsOutHostMs: 35_500 } };
assert.equal(instruction(standing, 31_000).hold, true);
assert.equal(instruction(standing, 35_700).hold, true);
const countedDrivers = [{ id: "other", countedLaps: 6, countedDistM: 34_000 },
  { id: self, countedLaps: 2, countedDistM: 10_675 }];
const countedHold = instruction({ ...standing, drivers: countedDrivers }, 35_700);
assert.equal(countedHold.countedLaps, 2, "held restart still exposes the viewer's own credited laps");
assert.equal(countedHold.countedDistM, 10_675);
const countedResume = instruction({ ...forming, flag: "green", restart: null, redAt: null, restartEpoch: 1,
  pausedMs: 10_500, drivers: countedDrivers }, 35_700);
assert.equal(countedResume.countedLaps, 2);
assert.equal(countedResume.countedDistM, 10_675);
assert.equal(countedResume.neutral, false);
assert.equal(instruction(forming, 27_000).countedLaps, undefined, "old room snapshots keep working");
assert.equal(instruction({ ...forming, restart: { ...restart, method: "rolling" } }, 29_000).gridTarget, null);
assert.equal(roomState({ ...standing, restart: { ...standing.restart, method: "rolling" } }), null);
assert.deepEqual([3000, 3999, 4000, 5000, 7999, 8000, 8500].map(t => restartLampCount(3000, 8500, t)), [0, 0, 1, 2, 4, 5, 0]);
assert.equal(same.paceMs, undefined, "formation with no explicit parking cap has no fixed speed limit");
assert.equal(instruction({ ...forming, restart: { ...restart, drivers: [{ ...stop, paceKmh: 35 }] } }, 27_000).paceMs,
  35 / 3.6, "a specific final-grid approach limit remains separate from formation Delta");
const red = { ...forming, flag: "red", restart: { ...restart, stage: "return" } };
assert.equal(instruction(red, 27_000).paceMs, undefined, "red does not cap on-track speed");
assert.deepEqual(redTelemetry(red, { redDeltaS: -1.2, redTargetKmh: 87 }), { pit: false, deltaS: -1.2, speedKmh: 87 });
assert.deepEqual(redTelemetry(red, { redPit: true }), { pit: true, deltaS: null, speedKmh: null });
assert.equal(redTelemetry({ ...red, restart: { ...restart, stage: "countdown" } }), null);
const fastRoom = { ...red, serverTime: 26_100, drivers: [{ id: self, connected: true }, { id: "other", connected: true }] };
const fastFrame = { raceId: fastRoom.raceId, flag: "red", startedAt: fastRoom.redAt, at: 26_200, deltaS: -1.3, targetKmh: 140, pit: false };
const paceUpdate = fastPaceRoom(fastRoom, fastFrame, 26_250, 26_170);
assert.equal(paceUpdate?.room.drivers[0].redDeltaS, -1.3);
assert.equal(paceUpdate?.room.drivers[0].redTargetKmh, 140);
assert.equal(paceUpdate?.room.drivers[1], fastRoom.drivers[1]);
assert.equal(paceUpdate?.room.restart, fastRoom.restart);
assert.equal(fastPaceRoom(fastRoom, fastFrame, 26_250, 26_220), null, "out-of-order fast packet must not roll back Delta");
assert.equal(fastPaceRoom(fastRoom, { ...fastFrame, startedAt: 25_001 }, 26_250, -Infinity), null);
assert.equal(fastPaceRoom(fastRoom, fastFrame, 27_100, -Infinity), null, "excessively old data does not replace the safety status");
assert.equal(fastPaceRoom({ ...fastRoom, flag: "green" }, fastFrame, 26_250, -Infinity), null);
assert.equal(fastPaceRoom(fastRoom, { ...fastFrame, deltaS: null, targetKmh: null, pit: true }, 26_250, -Infinity)?.room.drivers[0].redPit, true);

const drivingFormation = { ...forming, serverTime: 26_200, drivers: fastRoom.drivers };
const formationFrame = { ...fastFrame, flag: "formation", startedAt: restart.formationAt, at: 26_330, deltaS: -.42, targetKmh: 244 };
const formationUpdate = fastPaceRoom(drivingFormation, formationFrame, 26_350, -Infinity);
assert.equal(formationUpdate?.room.drivers[1], drivingFormation.drivers[1]);
assert.deepEqual(redTelemetry(formationUpdate?.room, formationUpdate?.room.drivers[0]), { pit: false, deltaS: -.42, speedKmh: 244 });
assert.equal(instruction(formationUpdate.room, 26_350).formation, true);
assert.equal(instruction(formationUpdate.room, 26_350).paceMs, undefined, "reference speed is not a throttle cap");
assert.equal(formationUpdate.room.restart.pitKmh, 80);
assert.equal(fastPaceRoom(drivingFormation, formationFrame, 26_350, formationFrame.at), null, "duplicate packet cannot move the HUD clock back");
assert.equal(fastPaceRoom(drivingFormation, { ...formationFrame, startedAt: 25_000 }, 26_350, -Infinity), null);
assert.equal(fastPaceRoom(drivingFormation, formationFrame, 26_990, -Infinity), null, "formation drops stale compact data");
assert.equal(fastPaceRoom(drivingFormation, fastFrame, 26_350, -Infinity), null, "old red return cannot overwrite the new formation status");
assert.equal(fastPaceRoom(standing, formationFrame, 26_350, -Infinity), null, "formation Delta does not apply once lights hold the grid");
assert.equal(redTelemetry(standing, { redDeltaS: 1, redTargetKmh: 244 }), null);

const scSelf = { id: self, state: "catch-up", cleared: false, targetKmh: 128, deltaS: .52 };
const scFollowing = { id: "other", state: "follow", deltaS: null };
const safetyCar = { phase: "collecting", pose: null, lights: "amber", queued: 1, total: 2, self: scSelf,
  drivers: [scSelf, scFollowing] };
const duringSc = { ...drivingFormation, flag: "sc", restart: null, redAt: null, safetyCarEpoch: 7, safetyCar };
const scFrame = { ...formationFrame, flag: "sc", startedAt: 7, targetKmh: null, deltaS: -.37 };
const catching = fastPaceRoom(duringSc, scFrame, 26_350, -Infinity);
assert.equal(catching?.room.safetyCar.self.deltaS, -.37);
assert.equal(catching.room.safetyCar.self.targetKmh, 128, "compact SC Delta cannot overwrite official following target");
assert.equal(catching.room.safetyCar.drivers[1], scFollowing);
assert.equal(fastPaceRoom(duringSc, { ...scFrame, startedAt: 6 }, 26_350, -Infinity), null);
for (const state of ["follow", "pit", "stale", "hold", "clear"]) {
  const queued = { ...duringSc, safetyCar: { ...safetyCar, self: { ...scSelf, state } } };
  assert.equal(fastPaceRoom(queued, scFrame, 26_350, -Infinity), null, "fast SC Delta is catch-up only");
}
assert.equal(fastPaceRoom({ ...duringSc, safetyCar: { ...safetyCar, drivers: undefined } }, scFrame, 26_350, -Infinity)
  ?.room.safetyCar.self.deltaS, -.37, "a private catch-up snapshot need not expose the field");

drill.connected = true;
drill.room = { ...drivingFormation, mode: "drill", drivers: drivingFormation.drivers.map((d, i) => ({ ...d, grid: i + 1 })) };
const { deltaS, targetKmh, pit, ...scope } = formationFrame;
const formationGrid = { t: "pitwall-pace-grid", ...scope, rows: [{ id: self, deltaS, targetKmh, pit },
  { id: "other", deltaS: null, targetKmh: null, pit: true }] };
assert.equal(drill.readPace(formationGrid, 26_350), true);
assert.deepEqual(drill.paceFor(self, 26_350), { deltaS: -.42, targetKmh: 244, pit: false });
assert.deepEqual(drill.paceFor("other", 26_350), { deltaS: null, targetKmh: null, pit: true });
assert.equal(drill.readPace(formationGrid, 26_350), false);
assert.equal(drill.readPace({ ...formationGrid, at: 26_331, startedAt: 25_000 }, 26_350), false);
assert.equal(drill.readPace({ ...formationGrid, at: 26_331, rows: [formationGrid.rows[0], { ...formationGrid.rows[1], id: "foreign" }] }, 26_350), false);
assert.equal(drill.paceFor(self, 26_990), null);
drill.room = { ...drill.room, flag: "green" };
assert.equal(drill.paceFor(self, 26_350), null, "formation values cannot linger after green");
drill.clearMarshal();
drill.connected = false;
drill.room = null;

const roster = Array.from({ length: MAX_RACE_DRIVERS }, (_, i) => ({ id: i ? "seat-" + i : self }));
assert.equal(roster.length, 24);
const warmupFull = { ...room, drivers: roster,
  warmup: { ...before, stage: "hold", drivers: roster.map((d, i) => ({ ...before.drivers[0], id: d.id, order: i + 1 })) } };
assert.equal(instruction(warmupFull, 1040).hold, true);
assert.equal(roomState({ ...warmupFull, drivers: [...roster, { id: "overflow" }] }), null);

const timed = { ...room, sessionType: "qualifying", segment: "Q2", durationMinutes: 18, timedPhase: "waiting",
  remainingMs: 1_080_000, elapsedMs: 0, phase: "grid", startsAt: 5000, timedStaging: "grid", drivers: roster };
assert.equal(timedTitle(timed), "排位赛 · Q2");
assert.equal(roomState({ ...timed, segment: "FP1" }), null);
assert.equal(instruction(timed, 4900).launchAt, null);
assert.equal(instruction(timed, 4900).hold, true);
assert.equal(timedClockLabel(timedRemainingMs(timed, 4900, true)), "18:00");
const timedOpen = { ...timed, phase: "racing", timedPhase: "open", remainingMs: 1_072_000, elapsedMs: 8000 };
assert.equal(instruction(timedOpen, 15_001).launchAt, 5000);
assert.equal(instruction(timedOpen, 15_001).hold, false);
assert.equal(instruction(timedOpen, 15_001, false).hold, true);
assert.equal(timedRemainingMs(timedOpen, 15_001, true), 1_069_999);
const timedRed = { ...timedOpen, flag: "red", redAt: 13_000 };
assert.equal(timedRemainingMs(timedRed, 25_000, true), 1_072_000);
assert.equal(instruction(timedRed, 25_000).clock, 13_000);
assert.equal(instruction(timedRed, 25_000).neutral, true);
assert.equal(instruction(timedRed, 25_000).paceMs, undefined);
const timedFinish = { ...timedOpen, phase: "finished", timedPhase: "finished", remainingMs: 0, elapsedMs: 1_080_000 };
assert.equal(instruction(timedFinish, 1_088_000).hold, false, "timed finish leaves the car drivable to return to pits");
assert.equal(instruction({ ...timedFinish, dq: true }, 1_088_000).hold, true);
assert.equal(timedClockLabel(timedRemainingMs(timedFinish, 1_088_000, true)), "00:00");
console.log("Race start, 24-seat validation, red/formation Delta, SC catch-up, AI compact pace and timed-session driver instruction checks passed");
