import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const dir = resolve(process.argv[2]);
const wire = createRequire(import.meta.url)(resolve(dir, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(resolve(dir, "web"));
const trackId = "sepang_practice", layout = layouts[trackId];
const sessionType = process.argv.includes("--qualifying") ? "qualifying" : "practice";
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, mode: "drill", sessionType, segment: sessionType === "practice" ? "FP1" : "Q1", durationMinutes: 4, trackId,
  race: { ...defaults.race, opponents: 24, laps: 50, damage: "off" },
} };
let t = 1_800_000_000_000;
const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const url = new URL("/api/race-session", origin.replace("http:", "ws:"));
url.search = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
  v: wire.PROTOCOL_VERSION, pv: "2" });
const runner = new wire.WebSocket(url, { origin });
runner.on("error", () => {});
let room;
runner.on("message", (data, binary) => {
  if (binary) return;
  const packet = JSON.parse(data);
  if (packet.t === "drill") room = packet.room;
});
async function until(test, label) {
  for (let i = 0; i < 150; i++) {
    const value = test();
    if (value) return value;
    await delay(8);
  }
  throw Error(`Timed out: ${label} (${JSON.stringify({ socket: runner.readyState,
    streamed: room?.drivers.map(d => d.timedPit?.state ?? null),
    authority: relay.inspect()?.drivers.map(d => [d.timedPit?.state ?? null, Boolean(d.returnedToPit), d.trackS]),
  })})`);
}
function command(action, flags = {}) {
  const live = relay.inspect();
  return relay.command({ action, liveRevision: live.revision, raceId: live.raceId, ...flags }, "QA");
}
const racer = layout.samples.find(row => row.s >= 1400);
function samples(kind) {
  return Array.from({ length: 24 }, (_, i) => {
    const box = layout.serviceBoxes[(i + (kind === "wrong" ? 1 : 0)) % 24];
    return { grid: i + 1, s: kind === "road" ? racer.s : 100 + box.m,
      pos: kind === "road" ? racer.p : [box.x, box.y, box.z], speed: kind === "road" ? 110 : 0,
      forward: [box.sin, box.cos], retired: false, hazard: false };
  });
}
async function frame(kind, step = 300) {
  t += step;
  runner.pong();
  runner.send(JSON.stringify({ t: "drill-frame", id: relay.inspect().raceId, cars: samples(kind) }));
  await delay(28);
}
try {
  await until(() => room?.mode === "drill", "native runner socket");
  runner.send(JSON.stringify({ t: "drill-ready", count: 24 }));
  await until(() => relay.inspect().drivers.every(d => d.ready), "24 ready seats");
  command("live-start");
  const start = relay.inspect();
  t = start.startsAt + 1000;
  await frame("road");
  command("live-flag", { flag: "red" });
  await until(() => room?.drivers.every((d, i) => d.timedPit?.state === "returning" && d.timedPit.box === i + 1), "red returns to assigned boxes");
  const before = relay.inspect().remainingMs;
  for (let i = 0; i < 6; i++) await frame("wrong");
  assert(relay.inspect().drivers.every(d => d.timedPit.state !== "parked"));
  for (let i = 0; i < 6; i++) await frame("correct");
  await until(() => room.drivers.every(d => d.timedPit.state === "parked" && !d.returnedToPit), "red temporary parking confirmed without completing the session");
  assert.equal(relay.inspect().remainingMs, before);
  command("live-flag", { flag: "green" });
  await until(() => room?.flag === "green" && room.drivers.every(d => !d.timedPit), "green releases the bay hold");
  await frame("road");
  command("live-finish");
  await until(() => room?.phase === "finished" && room.drivers.every(d => d.timedPit.state !== "parked"), "archiving still lets cars return");
  const result = structuredClone(relay.inspect().results);
  for (let i = 0; i < 6; i++) await frame("correct");
  await until(() => room.drivers.every(d => d.timedPit.state === "parked" && d.returnedToPit), "post-classification green telemetry verifies permanent parking");
  assert.deepEqual(relay.inspect().results, result);
  assert(result.final && result.rows.length === 24);
  console.log(JSON.stringify({ ok: true, sessionType, participants: 24, redHold: true, wrongBoxRejected: true, timerFrozen: true,
    greenRelease: true, postClassificationReturn: true, classificationUnchanged: true }));
} finally {
  runner.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
}
