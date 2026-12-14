import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

const release = path.resolve(process.argv[2]);
const backend = process.argv[4] ?? fileURLToPath(new URL("./racewall", import.meta.url));
const serverFile = file => import(pathToFileURL(path.resolve(backend, file)));
const [{ defaults }, { createRaceRelay }, { loadSafetyLayouts }, { watchCode }] = await Promise.all([
  serverFile("control.mjs"), serverFile("multiplayer.mjs"), serverFile("race-safety.mjs"), serverFile("broadcast-feed.mjs"),
]);
const wire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.resolve(release, "web"));
const report = [];
const nonce = bytes => randomBytes(bytes).toString("base64url");
async function spin(cb, name) {
  const until = Date.now() + 3500;
  while (Date.now() < until) {
    if (cb()) return;
    await pause(15);
  }
  throw new Error("Timed out: " + name);
}

for (const [trackId, layout] of Object.entries(layouts)) {
  const event = { active: true, revision: 1, code: nonce(12), preset: { ...defaults, trackId, mode: "drill",
    sessionType: "race", race: { ...defaults.race, opponents: 2, pitStops: 0, laps: 8, aiStart: "direct" } } };
  let t = 1_800_000_000_000;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const connect = (endpoint, query) => new wire.WebSocket(origin.replace("http:", "ws:") + endpoint + "?" + new URLSearchParams(query), { origin });
  const runner = connect("/api/race-session", { event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: "2" });
  const viewer = connect("/api/race-broadcast", { code: watchCode(event), compact: "1" });
  let room, runnerPacket, watchPacket, pong, nativeFrame = 0;
  const decode = createTimingDecoder();
  for (const ws of [runner, viewer]) ws.on("error", () => {});
  runner.on("message", (body, binary) => {
    if (binary) return;
    const packet = JSON.parse(body);
    if (packet.t === "drill") room = packet.room;
    if (packet.t === "drill-pong") pong = packet.at;
    if (packet.t === "drill-timing") runnerPacket = packet;
  });
  viewer.on("message", (body, binary) => {
    if (!binary) watchPacket = decode(JSON.parse(body)) ?? watchPacket;
  });
  const getPit = (packet, id = "ai_1") => (packet?.rows ?? packet?.drivers)?.find(row => row.id === id)?.pitTiming;
  const box = layout.serviceBoxes[0];
  const drive = (m, speed = 58) => {
    const part = layout.lane.find(s => m <= s.at + s.length);
    const f = (m - part.at) / part.length;
    const dist = layout.entryS + m;
    return { dist, s: dist % layout.length, pos: [part.a + f * part.dx, part.y + f * part.dy, part.b + f * part.dz],
      forward: [part.dx / part.length, part.dz / part.length], speed };
  };
  const car2 = { id: "ai_2", grid: 2, dist: 0, s: 0, speed: 0, pos: layout.samples[0].p, pitWork: false };
  async function frame(car, delta = 180, fresh = true) {
    t += delta;
    if (fresh) nativeFrame++;
    runner.pong(); viewer.pong();
    runner.send(JSON.stringify({ t: "drill-frame", id: room.raceId, nativeFrame,
      cars: [{ id: "ai_1", grid: 1, pitWork: false, cmp: "soft", ...car }, car2] }));
    const at = t;
    runner.send(JSON.stringify({ t: "drill-ping", at }));
    await spin(() => pong === at, "frame acknowledgment");
  }
  async function pathTo(from, to) {
    for (let m = from; m < to; m += 2.4) await frame(drive(m));
    await frame(drive(to));
  }
  async function bayTransition(intoBay) {
    const driveBox = drive(box.m, 20), bay = [box.x, box.y, box.z];
    for (let i = 1; i <= 6; i++) {
      const f = intoBay ? i / 6 : 1 - i / 6;
      await frame({ ...driveBox, pos: driveBox.pos.map((x, j) => x + (bay[j] - x) * f) });
    }
  }
  try {
    await spin(() => room?.mode === "drill" && watchPacket?.phase === "lobby", "runner and compact viewer");
    runner.send(JSON.stringify({ t: "drill-ready", count: 2 }));
    await spin(() => relay.inspect()?.drivers.every(driver => driver.ready), "ready field");
    relay.command({ action: "live-start", raceId: null, liveRevision: relay.inspect().revision }, "QA");
    await spin(() => room?.raceId, "started race");
    t = relay.inspect().startsAt + 80_000;
    // Spawning at an assigned box cannot invent a pit entry or work time.
    await frame({ ...drive(box.m, 0), pos: [box.x, box.y, box.z], pitWork: true });
    await spin(() => runnerPacket?.serverTime === t && watchPacket?.serverTime === t, "bootstrap timing clocks");
    assert(!getPit(runnerPacket) && !getPit(watchPacket));

    for (const offset of [-3, -2, -1, -.2]) await frame(drive(layout.start + offset, 16));
    await spin(() => runnerPacket?.serverTime === t && watchPacket?.serverTime === t, "telemetry just short of actual entry line");
    assert(!getPit(watchPacket) && !getPit(runnerPacket), "coarse snapping near the entry cannot start timing early");
    const lastBeforeEntry = t;
    await frame(drive(layout.start + .2, 16));
    await spin(() => getPit(watchPacket)?.startedAt != null && getPit(runnerPacket)?.startedAt != null, "exactly observed entry line");
    assert(getPit(watchPacket).startedAt > lastBeforeEntry && getPit(watchPacket).startedAt < t);
    await pathTo(layout.start + 2, box.m);
    // Work reported while moving through the lane is never credited.
    await frame({ ...drive(box.m, 20), pitWork: true });
    await spin(() => getPit(watchPacket)?.laneMs > 0 && getPit(runnerPacket)?.laneMs > 0, "measured pit entry on both feeds");
    assert.equal(getPit(watchPacket).serviceMs, null);
    const entered = getPit(watchPacket).startedAt;
    assert.equal(getPit(runnerPacket).startedAt, entered);
    await bayTransition(true);
    for (let i = 0; i < 10; i++) await frame({ ...drive(box.m, 0), pos: [box.x, box.y, box.z], pitWork: true }, 200);
    await spin(() => getPit(watchPacket)?.serviceMs === 1800 && getPit(runnerPacket)?.serviceMs === 1800, "measured stationary work");
    assert.equal(getPit(watchPacket).servicing, true);
    await bayTransition(false);
    await pathTo(box.m + 2, layout.end - 3);
    for (const offset of [-2, -1, -.2]) await frame(drive(layout.end + offset, 16));
    await spin(() => runnerPacket?.serverTime === t && watchPacket?.serverTime === t, "telemetry just short of actual exit line");
    assert.equal(getPit(watchPacket).finishedAt, null, "driving near the exit does not finish before actual crossing");
    const lastBeforeExit = t;
    await frame(drive(layout.end + .2, 16));
    await spin(() => getPit(watchPacket)?.finishedAt != null && getPit(runnerPacket)?.finishedAt != null, "measured exit line on both feeds");
    const completed = getPit(watchPacket);
    assert(completed.finishedAt > lastBeforeExit && completed.finishedAt < t);
    assert.deepEqual(getPit(runnerPacket), completed);
    assert.equal(completed.serviceMs, 1800);
    assert.equal(completed.laneMs, completed.finishedAt - entered);
    assert(completed.laneMs > completed.serviceMs && !completed.servicing);
    await frame(drive(layout.end + 2), 8150);
    await spin(() => !getPit(watchPacket) && !getPit(runnerPacket), "completed card expires in both streams");

    await pathTo(layout.start - 3, layout.end + 2);
    await spin(() => getPit(watchPacket)?.finishedAt != null && getPit(runnerPacket)?.finishedAt != null, "drive-through elapsed time");
    assert.equal(getPit(watchPacket).serviceMs, null, "a no-service visit never reports fake 0 work");
    await pathTo(layout.start - 3, layout.start + 8);
    await spin(() => getPit(watchPacket)?.finishedAt === null && getPit(runnerPacket)?.finishedAt === null, "fresh pit lane timer");
    for (let i = 0; i < 8; i++) await frame(drive(layout.start + 8, 0), 200, false);
    await spin(() => !getPit(watchPacket) && !getPit(runnerPacket), "a backgrounded AI never accrues time from repeated poses");
    await frame(drive(layout.start + 10));
    await spin(() => runnerPacket?.serverTime === t, "fresh frame after a long gap");
    assert(!getPit(watchPacket) && !getPit(runnerPacket), "no continuation after a missing section");
    report.push({ trackId, matched: true, laneMs: completed.laneMs, serviceMs: completed.serviceMs, preciseGateTimes: true,
      noServiceShowsNull: true, noSpawnVisit: true, expiresOnBothFeeds: true, duplicatedNativeFrameRejected: true });
  } finally {
    viewer.terminate();
    runner.terminate();
    relay.close();
    await new Promise(done => server.close(done));
  }
}
const result = { ok: true, report };
if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
