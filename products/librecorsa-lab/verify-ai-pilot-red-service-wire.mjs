import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = resolve(process.argv[2]);
const wire = createRequire(import.meta.url)(resolve(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(resolve(release, "web"));
const trackId = "sepang_practice", layout = layouts[trackId];
async function until(check, description) {
  for (let i = 0; i < 200; i++) {
    const result = check();
    if (result) return result;
    await wait(10);
  }
  throw Error(description);
}

for (const pilot of [true, false]) {
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId, mode: pilot ? "solo" : "drill", ...(pilot && { managedSolo: true }),
    race: { ...defaults.race, opponents: pilot ? 2 : 3, laps: 5, pitStops: 1, aiStart: "direct" },
  } };
  let t = Date.now(), room, pong, ping = 0;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const url = origin.replace("http", "ws") + "/api/race-session?" + new URLSearchParams({
    event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"), v: wire.PROTOCOL_VERSION, pv: "2",
  });
  const runner = new wire.WebSocket(url, { origin });
  runner.on("message", (data, binary) => {
    if (binary) return;
    const packet = JSON.parse(data);
    if (packet.t === "drill") room = packet.room;
    if (packet.t === "drill-pong") pong = packet.at;
  });
  const send = data => runner.send(JSON.stringify(data));
  const sync = async () => {
    send({ t: "drill-ping", at: ++ping });
    await until(() => pong === ping, "runner input accepted");
  };
  const live = () => relay.inspect();
  const command = (action, fields) => relay.command({ action, raceId: live().raceId, liveRevision: live().revision, ...fields }, "QA");
  const row = () => live().restart.drivers.find(d => d.id === "ai_1");
  try {
    await until(() => room, "runner connected");
    send({ t: "drill-ready", count: 3 });
    await until(() => live().drivers.every(d => d.ready), "runner ready");
    command("live-start");
    t = live().startsAt + 5_000;
    command("live-flag", { flag: "red" });
    const red = live().restart;
    const report = (state, patch = {}) => send({ t: "drill-red-service", raceId: live().raceId,
      redAt: red.serviceAt, compound: "hard", repair: false, state, ...patch });
    report("active");
    await sync();
    assert.equal(row().service, undefined, "unparked reports have no effect");
    const parking = red.drivers.map((driver, i) => {
      const target = layout.end - 12 - 8 * i;
      const lane = layout.lane.find(p => p.at <= target && p.at + p.length >= target);
      const f = (target - lane.at) / lane.length;
      return { id: driver.id, grid: live().drivers.find(d => d.id === driver.id).grid, s: layout.exitS,
        dist: 0, speed: 0, pos: [lane.a + f * lane.dx, 0.3, lane.b + f * lane.dz],
        cmp: "soft", hazard: false, forward: [lane.dx / lane.length, lane.dz / lane.length] };
    });
    t += 250;
    send({ t: "drill-frame", id: live().raceId, cars: parking, nativeFrame: 1 });
    await sync();
    assert(row().parked, "pilot slot confirmed by relay geometry");
    report("active", { redAt: red.serviceAt - 1 });
    report("active", { driver: "ai_2" });
    report("done");
    await sync();
    assert.equal(row().service, undefined, "stale scope, other seats and unknown jobs are rejected");
    report("active");
    await sync();
    if (!pilot) {
      assert.equal(row().service, undefined, "all-AI runner cannot use the pilot's service path");
      continue;
    }
    assert.deepEqual(row().service, { state: "active", compound: "hard", repair: false });
    report("done", { compound: "wet" });
    await sync();
    assert.equal(row().service.state, "active");
    report("done");
    await sync();
    assert.deepEqual(row().service, { state: "done", compound: "hard", repair: false });
  } finally {
    runner.terminate();
    relay.close();
    await new Promise(done => server.close(done));
  }
}
console.log("Managed pilot red service: surveyed slot, matching episode, locked seat, active and done; all-AI reports rejected.");
