import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { watchCode } from "./racewall/broadcast-feed.mjs";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { freshMs, loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "red-service-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "rwanda_official_short", track = layouts[trackId], L = track.length;
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, mode: "multiplayer", name: "Red service status proof", trackId,
  race: { ...defaults.race, laps: 4 },
} };
let clock = 1_862_000_000_000, serial = 0;
const relay = createRaceRelay(wire, { event: () => event, now: () => clock, layouts });
const http = createServer();
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const all = [];
const proof = { ok: false };
async function until(fn, label) {
  for (let i = 0; i < 240; i++) {
    const v = fn();
    if (v) return v;
    await delay(5);
  }
  throw Error("Timed out: " + label);
}
function dial(route) {
  const ws = new wire.WebSocket(origin.replace("http:", "ws:") + route, { origin });
  all.push(ws);
  const incoming = [];
  ws.on("error", () => {});
  ws.on("message", (data, binary) => { if (!binary) incoming.push(JSON.parse(data)); });
  return { ws, incoming, send: value => ws.send(JSON.stringify(value)) };
}
async function join(id, key = randomBytes(18).toString("hex")) {
  const params = new URLSearchParams({ event: event.code, peer: id, token: key, v: wire.PROTOCOL_VERSION, pv: managedContactVersion });
  const d = dial("/api/race-session?" + params);
  d.id = id; d.key = key;
  d.ctl = (ctl, from = d.id) => d.send({ from, ctl });
  await until(() => d.incoming.some(p => p.t === "welcome"), "welcome " + id);
  d.ctl({ type: "hello", name: id, code: id.endsWith("a") ? "RED" : "PIT", color: "#ff5533", vehicle: "lc26",
    proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => d.incoming.some(p => p.t === "pitwall" && p.room.self === id), "identity " + id);
  return d;
}
const state = () => relay.inspect();
function command(action, extra = {}) {
  const now = state();
  relay.command({ action, raceId: now.raceId, liveRevision: now.revision, ...extra }, "Wire steward");
}
const own = d => state().restart?.drivers.find(row => row.id === d.id);
const service = d => own(d)?.service;
const wrap = s => (s % L + L) % L;
const road = (s, speedKmh = 108) => {
  s = wrap(s);
  return { trackS: s, pos: track.samples[Math.floor(s / 5)].p, speedKmh };
};
function grid(index) {
  const p = track.grid[index];
  return { trackS: p.s, pos: [p.x, p.y, p.z], speedKmh: 0, quat: [0, Math.sin(p.yawRad / 2), 0, Math.cos(p.yawRad / 2)] };
}
function pit(index, speedKmh = 0, offset = 0) {
  const m = track.end - 12 - index * 8 + offset;
  const row = track.lane.find(x => x.at + x.length >= m), f = (m - row.at) / row.length;
  return { trackS: track.exitS, pos: [row.a + row.dx * f, row.y + row.dy * f, row.b + row.dz * f], speedKmh };
}
async function pong(seats) {
  const at = ++serial;
  for (const d of seats) d.ctl({ type: "ping", t0: at });
  await until(() => seats.every(d => d.incoming.some(p => p.ctl?.type === "pong" && p.ctl.t0 === at)), "relay received control frame");
}
async function frame(seats, ms = 200) {
  clock += ms;
  const raceId = state().raceId, seq = serial + 1;
  for (const [d, pose] of seats) {
    d.ws.pong();
    const packet = { peerId: d.id, name: d.id, driverCode: "RED", teamColorHex: "#ff5533", trackId, vehicle: "lc26",
      timestampMs: clock, seq, quat: [0, 0, 0, 1], linVel: [0, 0, 0], angVel: [0, 0, 0], steerAngle: 0,
      wheelRPMs: [0, 0, 0, 0], throttle: .2, brake: 0, race: { id: raceId, dist: pose.dist ?? 0, fin: null, best: null }, ...pose };
    d.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  }
  await pong(seats.map(([d]) => d));
}
async function status(d, change = {}, from) {
  clock += 90;
  d.ctl({ type: "red-service", raceId: state().raceId, redAt: state().restart?.serviceAt ?? clock,
    state: "active", compound: "hard", repair: false, ...change }, from);
  await pong([d]);
}

try {
  const a = await join("peer_red_service_a");
  let b = await join("peer_red_service_b");
  for (const d of [a, b]) d.ctl({ type: "ready", ready: true });
  await until(() => state().drivers.every(d => d.ready), "two seats ready");
  command("live-start");
  const parkedGrid = [[a, grid(0)], [b, grid(1)]];
  await frame(parkedGrid, state().warmup.releaseAt - clock);
  for (let traveled = 38; traveled < L - 5; traveled += 38)
    await frame([a, b].map((d, i) => [d, road(track.grid[i].s + traveled)]), 1300);
  await frame(parkedGrid, 1300);
  assert(state().warmup.canStart);
  command("live-warmup-lights");
  const out = state().warmup.lightsOutHostMs;
  while (clock + 1000 < out) await frame(parkedGrid, 1000);
  await frame(parkedGrid, out - clock);
  await status(a);
  assert(!state().restart);
  command("live-flag", { flag: "red" });
  const start = state().restart.serviceAt;
  assert.equal(start, state().redAt);
  const watcher = dial("/api/race-broadcast?code=" + watchCode(event));
  await until(() => watcher.incoming.some(f => f.type === "timing"), "spectator receives timing");
  await status(b);
  assert(!service(b), "reporting a service away from an authoritative parked target is ignored");
  await frame([[a, pit(0)], [b, pit(1)]]);
  assert(own(a).parked && own(b).parked);
  await status(a, {}, b.id);
  await status(a, { raceId: "wrong-race" });
  await status(a, { redAt: start - 1 });
  await status(a, { compound: "invented" });
  await status(a, { driver: b.id });
  await status(a, { state: "done" });
  assert(!service(a) && !service(b), "scopes, compound and lifecycle are validated");
  await status(a);
  assert.deepEqual(service(a), { state: "active", compound: "hard", repair: false });
  await status(a, { state: "done", compound: "medium" });
  assert.equal(service(a).state, "active");
  await status(a, { state: "done" });
  assert.deepEqual(service(a), { state: "done", compound: "hard", repair: false });
  await status(b, { compound: null, repair: true });
  assert.deepEqual(service(b), { state: "active", compound: null, repair: true });
  assert(a.incoming.filter(p => p.t === "pitwall").every(p => !JSON.stringify(p.room).includes('"service":')));
  assert(watcher.incoming.every(p => !JSON.stringify(p).includes('"service":')));
  await frame([[a, pit(0)], [b, pit(1, 7, 9)]]);
  assert.equal(service(b).state, "cancelled", "accepted movement out of its parked target cancels");
  await status(b, { state: "done", compound: null, repair: true });
  assert.equal(service(b).state, "cancelled");
  await frame([[a, pit(0)], [b, pit(1)]]);
  await status(b, { compound: null, repair: true });
  await status(b, { state: "cancelled", compound: null, repair: true });
  assert.equal(service(b).state, "cancelled", "client can report a cancellation without completing service");
  await status(b, { compound: null, repair: true });
  assert.equal(service(b).state, "active");
  const key = b.key;
  b.ws.terminate();
  await until(() => state().drivers.find(d => d.id === b.id).connected === false, "offline seat visible");
  assert.equal(service(b).state, "active", "the freshness window lets the operator see last reported state");
  clock += freshMs + 2;
  assert.equal(service(b).state, "cancelled", "stale disconnected telemetry no longer counts as active");
  await delay(520);
  b = await join(b.id, key);
  await frame([[a, pit(0)], [b, pit(1)]]);
  assert.equal(service(b).state, "cancelled", "reconnection does not revive an expired service");
  await status(b, { compound: null, repair: true });
  assert.equal(service(b).state, "active");
  assert.equal(state().restart.canRelease, true, "an active report cannot block or start steward release");
  command("live-restart", { restartMethod: "rolling" });
  assert.equal(state().restart.stage, "countdown");
  assert.equal(service(a).state, "done");
  assert.equal(service(b).state, "cancelled");
  for (let i = 0; i < 10; i++) await frame([[a, pit(0)], [b, pit(1)]], 1010);
  await until(() => state().flag === "formation", "countdown proceeds while reports are visible");
  command("live-flag", { flag: "red" });
  const next = state().restart.serviceAt;
  assert(next > start);
  assert.equal(state().redAt, start, "re-flag does not change the paused clock origin");
  assert(!service(a) && !service(b));
  await frame([[a, pit(0)], [b, pit(1)]]);
  await status(a, { redAt: start });
  assert(!service(a), "previous service episode cannot be replayed after re-flag");
  await status(a);
  assert.equal(service(a).state, "active");
  Object.assign(proof, { ok: true, seats: 2, parkedAuthoritative: true, forgedSeatRejected: true,
    malformedAndUnboundReportsRejected: true, matchingLifecycle: true, movingAndExplicitCancellation: true,
    freshnessMs: freshMs, staleOfflineAndReconnect: true, serviceNotOnDriverOrViewerFeed: true,
    releaseOperatedBySteward: true, countdownKeepsDoneAndCancelled: true, newReturnStamp: next,
    oldReturnStamp: start, frozenClockOriginPreserved: true });
} finally {
  for (const ws of all) ws.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
  await writeFile(report, JSON.stringify(proof, null, 2) + "\n");
}
console.log(JSON.stringify(proof));
