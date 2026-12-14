import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { aiDeltaPaceMs, raceHooks } from "./racewall/port-hooks.mjs";
import { pilotFlagHooks } from "./racewall/pilot-flag-port.mjs";

const upstream = new URL("../../.sites-runtime/librecorsa-study-20261127/port/", import.meta.url);
const { build, transform } = createRequire(new URL("package.json", upstream))("esbuild");
const [{ text: bridge }] = (await build({
  entryPoints: [fileURLToPath(new URL("./racewall/drill-bridge.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "node", write: false,
})).outputFiles;
const { drill } = await import("data:text/javascript;base64," + Buffer.from(bridge).toString("base64"));
const clock = host => { drill.offset = host - performance.now(); };
const first = { id: "ai_1", grid: 1, blueFlag: { role: "lapped", peer: "ai_2", gapS: 0.8, lappedCarNumber: "101" } };
const second = { id: "ai_2", grid: 2, blueFlag: { role: "lapping", peer: "ai_1", gapS: 0.8, lappedCarNumber: "101" } };
const room = {
  raceId: "test", phase: "racing", flag: "green", startsAt: 100, serverTime: 1000, redAt: null,
  drivers: [first, second], zones: [
    { id: 26, flag: "yellow", startS: 4760, endS: 4920, until: 2100 },
    { id: 27, flag: "double", startS: 4920, endS: 5000, until: 1500 },
  ],
};

drill.connected = true;
drill.room = room;
clock(1020);
assert.equal(drill.signal().blueLapperFor("ai_1"), "ai_2", "a lapped AI accepts its authoritative, current lapper");
assert.equal(drill.signal().blueLapperFor("ai_2"), null, "the lapping AI does not yield to the car it is about to pass");
assert.equal(drill.signal().yellowAt(4680, 5000), 1, "approaching a single yellow obeys the same range as the driver view");
assert.equal(drill.signal().yellowAt(4850, 5000), 1, "an occupied single-yellow sector outranks the next sector preview");
assert.equal(drill.signal().yellowAt(4940, 5000), 2, "the actual double-yellow sector governs the lift");
assert.equal(drill.signal().yellowAt(5, 5000), 0, "the green sector after the line allows racing again");

clock(1600);
assert.equal(drill.signal().yellowAt(4940, 5000), 0, "expired double yellow does not hold the AI");
assert.equal(drill.signal().blueLapperFor("ai_1"), "ai_2");
clock(2300);
assert.equal(drill.signal().blueLapperFor("ai_1"), null, "late/stale runner snapshots do not activate blue yield");
clock(1020);
for (const flag of ["red", "sc", "vsc", "formation"]) {
  drill.room = { ...room, flag };
  assert.equal(drill.signal().blueLapperFor("ai_1"), null, `${flag} takes priority over blue`);
}
drill.room = { ...room, drivers: [first, { ...second, retired: true }] };
assert.equal(drill.signal().blueLapperFor("ai_1"), null);
drill.room = room;
drill.connected = false;
assert.equal(drill.signal().blueLapperFor("ai_1"), null);

drill.connected = true;
const caps = [64, 110, 196].map(kmh => aiDeltaPaceMs(kmh / 3.6, .35) * 3.6);
assert.deepEqual(caps.map(Math.round), [64, 110, 196], "formation follows the circuit reference, including above the removed 100 km/h cap");
assert(aiDeltaPaceMs(50, -1) < 50 && aiDeltaPaceMs(50, 2) > 50, "AI corrects toward a positive Delta");
const row = { id: "ai_1", deltaS: -.13, targetKmh: 196, pit: false };
const packet = { t: "pitwall-pace-grid", raceId: "test", flag: "red", startedAt: 1015, at: 1040, rows: [row] };
drill.room = { ...room, flag: "red", redAt: 1015, serverTime: 1020, restart: { stage: "return" } };
clock(1040);
assert(drill.readPace(packet, 1040));
assert.equal(drill.signal().paceFor("ai_1").targetKmh, 196);
assert(!drill.readPace(packet, 1040), "a repeated frame cannot replace readings");
assert(!drill.readPace({ ...packet, at: 1080, rows: [row, row] }, 1080), "duplicate cars invalidate the whole frame");
assert(!drill.readPace({ ...packet, at: 1080, rows: [{ ...row, id: "ai_9" }] }, 1080), "only the active roster is allowed");
assert(!drill.readPace({ ...packet, at: 1080, rows: [{ ...row, deltaS: Infinity }] }, 1080));
assert.equal(drill.paceFor("ai_1", 1650), null, "stale values expire");
drill.room = { ...drill.room, flag: "formation", serverTime: 2000, restart: { stage: "formation", formationAt: 1990 } };
assert(!drill.readPace({ ...packet, flag: "formation", at: 2040 }, 2040), "the red return's epoch cannot influence restart pace");
const formation = { ...packet, flag: "formation", startedAt: 1990, at: 2040 };
assert(drill.readPace(formation, 2040));
assert.equal(drill.paceFor("ai_1", 2040).targetKmh, 196);
assert(drill.readPace({ ...formation, at: 2080, rows: [{ ...row, pit: true, deltaS: null, targetKmh: null }] }, 2080));
assert.equal(drill.paceFor("ai_1", 2080).pit, true, "lane driving suspends the on-track Delta");
drill.room = { ...drill.room, restart: { ...drill.room.restart, stage: "lights" } };
assert.equal(drill.paceFor("ai_1", 2080), null, "standing restart lamps suppress formation Delta");
drill.room = { ...drill.room, flag: "vsc", vsc: { startedAt: 2100 }, serverTime: 2100 };
assert(drill.readPace({ ...packet, flag: "vsc", startedAt: 2100, at: 2140 }, 2140));
assert.equal(drill.paceFor("ai_1", 2140).deltaS, -.13);
drill.room = { ...drill.room, flag: "sc", safetyCar: {}, safetyCarEpoch: 2, serverTime: 2300 };
assert(drill.readPace({ ...packet, flag: "sc", startedAt: 2, at: 2340 }, 2340));
assert.equal(drill.paceFor("ai_1", 2340).deltaS, -.13);
drill.room = { ...drill.room, raceId: "next" };
assert.equal(drill.paceFor("ai_1", 2340), null, "no cross-session readings");

drill.clearMarshal();
drill.room = { ...room, managedSolo: true, pilotId: "ai_1", trackId: "rwanda_official" };
const updatePilotZones = (host, zones, flagsArray, elapsed = host) => {
  clock(elapsed);
  drill.readMarshal({ raceId: room.raceId, trackId: "rwanda_official", serverTime: host,
    zones, panelSignals: flagsArray }, elapsed);
};
updatePilotZones(1050, room.zones, [{ station: 26, flag: "yellow" }, { station: 27, flag: "double" }]);
assert.equal(drill.pilotYellowAt(4680, 5000)?.flag, "yellow", "native badge warns approaching a single-yellow sector");
assert.equal(drill.pilotYellowAt(4940, 5000)?.flag, "double", "native badge distinguishes double yellow in the incident sector");
assert.equal(drill.pilotYellowAt(500, 5000), null, "native badge does not paint unrelated sectors yellow");
clock(1600);
assert.equal(drill.pilotYellowAt(4940, 5000), null, "unrenewed local flags time out in the native badge");
const sustained = { ...room.zones[1], until: 3350 };
updatePilotZones(1610, [sustained], [{ station: 27, flag: "double" }]);
assert.equal(drill.pilotYellowAt(4940, 5000)?.flag, "double", "a compact heartbeat renews a long-running incident");
updatePilotZones(1100, [], [], 1630);
assert.equal(drill.pilotYellowAt(4940, 5000)?.flag, "double", "an out-of-order clear cannot cancel a current yellow");
drill.room = { ...drill.room, flag: "sc" };
assert.equal(drill.pilotYellowAt(4940, 5000), null, "safety car has precedence in the native badge");
drill.room = { ...drill.room, flag: "green" };
updatePilotZones(1700, [], []);
assert.equal(drill.pilotYellowAt(4940, 5000), null, "an accepted clear removes the yellow native badge promptly");

const once = (code, before, after) => {
  const position = code.indexOf(before);
  assert(position >= 0 && position === code.lastIndexOf(before), "AI hook patch location changed: " + before.slice(0, 90));
  return code.slice(0, position) + after + code.slice(position + before.length);
};
const source = readFileSync(new URL("src/lib/sim/ai-opponents.ts", upstream), "utf8").replace(/\r\n/g, "\n");
const patched = raceHooks(once).ai(source);
assert.match(patched, /this\.pitwallSignal\?\.yellowAt\?\.\(s, this\.track\.totalLengthM\)/);
assert.match(patched, /if \(!pilot && !yellow && !marshalLapper && !coolingDown/);
assert.match(patched, /const isLapper = this\.pitwallManaged \? marshalLapper === this\.pitwallDriverId\(other\) : other\.distM > car\.distM \+ 0\.5 \* L/);
assert.match(patched, /pitwallAiDeltaPace\(reference, pace\?\.deltaS\)/);
assert.match(patched, /Math\.min\(lane\.limitKmh \/ 3\.6, queue, Math\.sqrt\(2 \* 3\.0 \* toStop\)\)/);
assert.doesNotMatch(patched, /status\?\.paceKmh \?\? 100/);
await transform(patched, { loader: "ts" });
const nativeHud = readFileSync(new URL("src/components/F1TelemetryHud.tsx", upstream), "utf8").replace(/\r\n/g, "\n");
const pilotHud = pilotFlagHooks(once).telemetry(raceHooks(once).telemetryHud(nativeHud));
assert.match(pilotHud, /drill\.pilotYellowAt\(sessionTelemetry\.trackDistanceM, track\.totalLengthM\)/);
assert.match(pilotHud, /localYellow\.flag === "double" \? "双黄旗" : "单黄旗"/);
await transform(pilotHud, { loader: "tsx" });
console.log("AI local yellow and blue pairing, red/formation/VSC/SC Delta epochs, pit cap, expiry, and compiled pinned hooks passed.");
