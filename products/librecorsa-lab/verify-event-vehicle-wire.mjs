import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "event-vehicle-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const storage = await mkdtemp(path.join(tmpdir(), "lc-car-wire-"));
const file = path.join(storage, "official.json");
let clock = 1_861_480_800_000, seq = 0, invite = null;
const now = () => clock;
const legacy = { active: true, code: randomBytes(12).toString("base64url"), revision: 1, updatedAt: clock,
  preset: { ...defaults, name: "旧版赛事" } };
delete legacy.preset.vehicle;
const oldResult = { mode: "multiplayer", code: legacy.code, at: clock, raceId: "prior-race", log: [],
  results: { type: "result", id: "prior-race", final: true, rows: [] } };
await writeFile(file, JSON.stringify(legacy));
await writeFile(file + ".series.json", JSON.stringify(oldResult));
const control = createRaceControl({ file, now });
const relay = control.attachRelay(wire, layouts);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  if (!await control.manage(req, res, url) && !control.public(req, res, url)) res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const results = { vehicles: [] };
const until = async (check, label) => {
  for (let i = 0; i < 160; i++) {
    if (check()) return;
    await delay(10);
  }
  throw Error("Timed out: " + label);
};
async function state() {
  const response = await fetch(origin + "/api/racecontrol");
  assert.equal(response.status, 200);
  return response.json();
}
async function post(action, data = {}, status = 200) {
  const { event, live, csrf } = await state();
  const response = await fetch(origin + "/api/racecontrol", { method: "POST", headers: {
    "content-type": "application/json", "x-race-control-token": csrf, origin,
  }, body: JSON.stringify({ action, revision: event.revision, liveRevision: live?.revision, raceId: live?.raceId, ...data }) });
  const payload = await response.json();
  assert.equal(response.status, status, payload.error);
  return payload;
}
async function publish(vehicle) {
  const data = await post("publish", { preset: { ...defaults, vehicle, name: "GT leave test", sessionType: "practice",
    segment: "FP1", durationMinutes: 3 } });
  invite = data.event;
  return data;
}
async function dial(name, physics, expectAccepted = true) {
  const id = "peer_" + name;
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: invite.code, peer: id, token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion }).toString();
  const ws = new wire.WebSocket(url, { origin });
  const messages = [], seenPackets = [], memory = new wire.StateInfoMemory();
  sockets.push(ws);
  ws.on("error", () => {});
  ws.on("message", (raw, binary) => {
    if (!binary) return messages.push(JSON.parse(raw));
    const decoded = wire.decodeState(raw, memory);
    if (decoded.ok) {
      seenPackets.push(decoded.packet);
      if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
    }
  });
  const send = ctl => ws.send(JSON.stringify({ from: id, ctl }));
  const lobby = () => messages.findLast(m => m.ctl?.type === "lobby")?.ctl.lobby;
  const view = () => messages.findLast(m => m.t === "pitwall")?.room;
  await until(() => messages.some(m => m.t === "welcome"), "socket open " + name);
  send({ type: "hello", name, vehicle: physics, trackId: invite.preset.trackId, proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  if (!expectAccepted) {
    await until(() => ws.readyState === 3, "refuse wrong physics");
    assert.match(messages.find(m => m.t === "pitwall-error")?.text, /统一使用/);
  } else await until(() => view()?.self === id, "room identified " + name);
  return { id, ws, send, lobby, view, seenPackets, messages };
}
async function frame(sender, vehicle, raceId, speedKmh) {
  const s = 300 + seq * 4;
  const track = layouts[invite.preset.trackId];
  const sample = track.samples.find(x => x.s >= s);
  const packet = { peerId: sender.id, driverCode: "CAR", teamColorHex: "#ffffff", vehicle, trackId: invite.preset.trackId,
    timestampMs: ++seq * 100, seq, pos: sample.p, speedKmh, trackS: sample.s, quat: [0, 0, 0, 1], linVel: [0, 0, 20],
    angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0,
    race: { id: raceId, dist: 0, fin: null, best: null } };
  sender.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  sender.send({ type: "ping", t0: seq });
  await until(() => sender.messages.some(m => m.ctl?.type === "pong" && m.ctl.t0 === seq), "frame processed");
  return seq;
}

try {
  assert.equal((await state()).event.preset.vehicle, "lc26");
  assert.deepEqual(relay.inspect().results, oldResult.results, "legacy LC26 result file still loads");
  for (const vehicle of [null, "constructor", "../lc25", "amg_gt3", "f1-2007"]) {
    await post("publish", { preset: { ...defaults, name: "invalid test", vehicle } }, 400);
  }
  let previous = legacy.code, previousWatch = null;
  for (const [vehicle, physics, carClass] of [
    ["lc26", "lc26", "f1"], ["lc25", "lc25", "f1"], ["amg-gt3", "amg-gt3", "gt3"], ["bmw-m4-gt3", "amg-gt3", "gt3"],
  ]) {
    const { watchCode } = await publish(vehicle);
    if (vehicle !== "lc26") {
      assert.notEqual(invite.code, previous);
      assert.equal((await fetch(origin + "/api/race-event?code=" + previous)).status, 404);
      assert.equal((await fetch(origin + "/api/race-broadcast?code=" + previousWatch)).status, 404);
    }
    const driverEvent = await (await fetch(origin + "/api/race-event?code=" + invite.code)).json();
    const broadcastEvent = await (await fetch(origin + "/api/race-broadcast?code=" + watchCode)).json();
    assert.equal(driverEvent.vehicle, vehicle);
    assert.equal(broadcastEvent.vehicle, vehicle);
    assert.equal(relay.inspect().vehicle, vehicle);
    const wrong = physics === "lc26" ? "lc25" : "lc26";
    const prefix = vehicle.replaceAll("-", "_");
    await dial(prefix + "_wrong", wrong, false);
    const one = await dial(prefix + "_seat1", physics), two = await dial(prefix + "_seat2", physics);
    assert.equal(one.lobby().settings.vehicle, physics);
    assert.equal(one.lobby().settings.carClass, carClass);
    assert(one.lobby().players.every(p => p.vehicle === physics));
    assert.equal(one.view().vehicle, vehicle);
    one.send({ type: "ready", ready: true });
    two.send({ type: "ready", ready: true });
    await until(() => relay.inspect().drivers.length === 2 && relay.inspect().drivers.every(d => d.ready), "both vehicle-locked seats ready");
    const { live } = await post("live-start");
    clock = live.startsAt + 1_000;
    const bad = await frame(one, wrong, live.raceId, 123);
    assert.equal(relay.inspect().drivers.find(d => d.id === one.id).speed, null);
    assert(!two.seenPackets.some(pkt => pkt.seq === bad));
    clock += 1_000;
    const good = await frame(one, physics, live.raceId, 123);
    await until(() => two.seenPackets.some(p => p.seq === good && p.vehicle === physics), "correct-class telemetry relayed");
    assert.equal(relay.inspect().drivers.find(d => d.id === one.id).speed, 123);
    const { sessionArchives } = await post("live-finish");
    const key = vehicle === "lc26" ? "multiplayer-FP1" : "multiplayer-FP1-" + vehicle;
    assert.equal(sessionArchives[key].vehicle, vehicle);
    assert.equal(JSON.parse(await readFile(file + "." + key + ".json", "utf8")).vehicle, vehicle);
    assert.equal(Object.keys(sessionArchives).length, results.vehicles.length + 1);
    results.vehicles.push({ vehicle, physics, carClass, wrongPhysicsRejected: true, classPoseRelayed: true, archive: key });
    previous = invite.code;
    previousWatch = watchCode;
  }
  assert.deepEqual(JSON.parse(await readFile(file + ".series.json", "utf8")), oldResult);
  const restored = createRaceControl({ file, now }).attachRelay(wire, layouts);
  try {
    assert.equal(restored.inspect().vehicle, "bmw-m4-gt3");
    assert.equal(Object.keys(restored.inspectSessionArchives()).length, results.vehicles.length);
  } finally { restored.close(); }
  results.ok = true;
} finally {
  for (const ws of sockets) ws.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
  assert(path.basename(storage).startsWith("lc-car-wire-"));
  await rm(storage, { recursive: true, force: true });
  await writeFile(report, JSON.stringify(results, null, 2));
}
console.log(JSON.stringify(results));
