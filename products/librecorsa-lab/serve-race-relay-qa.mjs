import assert from "node:assert/strict";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isIPv4 } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { watchCode } from "./racewall/broadcast-feed.mjs";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

// Bind privately and proxy only /api/race-broadcast to this fixture. The
// private runner can never be reached via the collector's watch proxy.
const { values: arg } = parseArgs({ options: {
  release: { type: "string" }, port: { type: "string", default: "0" },
  "listen-host": { type: "string", default: "127.0.0.1" }, peer: { type: "string", multiple: true, default: [] },
  origin: { type: "string", multiple: true, default: [] },
  "safety-car": { type: "boolean" },
  "watch-code-file": { type: "string" }, "lifetime-seconds": { type: "string", default: "900" },
} });
assert(arg.release && arg["watch-code-file"], "Use --release <directory> --watch-code-file <new private file>");
const port = Number(arg.port), lifetime = Number(arg["lifetime-seconds"]);
const listenHost = arg["listen-host"];
assert(Number.isInteger(port) && port >= 0 && port <= 65535);
assert(Number.isInteger(lifetime) && lifetime >= 60 && lifetime <= 1800);
assert(isIPv4(listenHost) && /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(listenHost), "QA fixture must bind a private address");
assert(listenHost.startsWith("127.") || arg.peer.length > 0, "Use --peer <collector private or public IP> when binding outside loopback");
const permittedPeers = new Set([listenHost, ...arg.peer]);
assert([...permittedPeers].every(isIPv4));
const release = path.resolve(arg.release);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "rwanda_official_short", track = layouts[trackId];
assert(track?.samples?.length > 100, "Rwanda track safety layout is required");
const trackSamples = Array.from({ length: 24 }, (_, i) => {
  // Give a deployed SC a credible pit-exit merge window. The fastest seat in
  // the synthetic field stays about 240 m before the merge, clear of the lane.
  const distance = arg["safety-car"] ? (track.exitS - 240 - (23 - i) * 4 + track.length) % track.length : 450 + 3 * i;
  return track.samples.find(p => p.s >= distance) ?? track.samples.at(-1);
});
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, trackId, mode: "drill", name: "Relay QA — isolated 24-seat fixture",
  race: { ...defaults.race, opponents: 24 },
} };
await writeFile(arg["watch-code-file"], watchCode(event) + "\n", { flag: "wx", mode: 0o600 });

const permittedOrigins = new Set(arg.origin.map(value => {
  const url = new URL(value);
  assert.equal(url.origin, value, "--origin must be an exact HTTP(S) origin");
  assert(["http:", "https:"].includes(url.protocol));
  return value;
}));
const outageSecret = process.env.PITWALL_RELAY_QA_OUTAGE_TOKEN;
const audience = new Set();
let outageUntil = 0;
const authorizedOutage = value => {
  if (!outageSecret || !value) return false;
  const left = Buffer.from(value), right = Buffer.from("Bearer " + outageSecret);
  return left.length === right.length && timingSafeEqual(left, right);
};
const server = createServer((req, res) => {
  if (!permittedPeers.has(req.socket.remoteAddress) || req.method !== "POST" || req.url !== "/__qa/interrupt" ||
      !authorizedOutage(req.headers.authorization)) {
    return res.writeHead(404).end();
  }
  outageUntil = Date.now() + 2200;
  for (const socket of audience) socket.destroy();
  res.writeHead(204).end();
});
server.listen(port, listenHost);
await once(server, "listening");
const origin = `http://${listenHost}:${server.address().port}`;
permittedOrigins.add(origin);
let clockShift = 0;
const now = () => Date.now() + clockShift;
const relay = createRaceRelay(wire, { event: () => event, layouts, now });
const spectators = "/api/race-broadcast";
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, origin);
  const publicOrigin = req.headers.origin;
  if (!permittedPeers.has(socket.remoteAddress) || !permittedOrigins.has(publicOrigin) ||
      (url.pathname !== spectators && (publicOrigin !== origin || socket.remoteAddress !== listenHost))) {
    return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }
  if (url.pathname === spectators) {
    if (Date.now() < outageUntil) return socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    audience.add(socket);
    socket.once("close", () => audience.delete(socket));
  }
  if (!relay.upgrade(req, socket, head, url, publicOrigin)) socket.destroy();
});

const params = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
  v: String(wire.PROTOCOL_VERSION), pv: "2" });
const runner = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-session?" + params, { origin });
const timers = [];
function teardown() {
  for (const timer of timers) clearInterval(timer);
  runner.terminate();
  relay.close();
  server.close();
}
function fail(message) { console.error(message); process.exitCode = 1; teardown(); }
runner.on("error", () => fail("QA AI runner connection failed"));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, teardown);
await once(runner, "open");
runner.send(JSON.stringify({ t: "drill-ready", count: 24 }));
for (let i = 0; i < 80 && !relay.inspect().drivers.every(d => d.ready); i++) await delay(25);
const previous = relay.inspect();
assert.equal(previous.drivers.length, 24);
assert(previous.drivers.every(d => d.ready));
relay.command({ action: "live-start", liveRevision: previous.revision, raceId: previous.raceId }, "Transport fixture");
const start = relay.inspect();
clockShift = start.startsAt - Date.now() + 1500;
const base = trackSamples.map(({ p, s }, index) => ({ p, s, index, id: `ai_${index + 1}` }));
let timingSeq = 0, poseSeq = 0;
timers.push(setInterval(() => {
  const tick = ++timingSeq;
  const cars = base.map(({ index, p, s }) => ({ grid: index + 1, dist: 200 + index * 8 + tick,
    speed: 110 + tick % 42 + index, pos: p, s, hazard: false, forward: true, retired: false,
    time: null, laps: null, best: null, basePenalty: 0, limited: false, vscCapMs: null }));
  runner.send(JSON.stringify({ t: "drill-frame", id: start.raceId, cars }));
}, 100));
timers.push(setInterval(() => {
  const seq = ++poseSeq, timestampMs = now();
  for (const { id, index, p, s } of base) {
    const packet = { peerId: id, driverCode: "AI", teamColorHex: "#ffffff", vehicle: "lc26", trackId,
      timestampMs, seq, pos: p, speedKmh: 148 + index + seq % 29, trackS: s,
      quat: [0, 0, 0, 1], linVel: [0, 0, 43], angVel: [0, 0, 0], steerAngle: 0,
      wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0,
      race: { id: start.raceId, dist: 200 + index * 8 + seq, fin: null, best: null } };
    runner.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  }
}, 60));
if (arg["safety-car"]) {
  timers.push(setTimeout(() => {
    const state = relay.inspect();
    relay.command({ action: "live-safety-car", mode: "deploy", liveRevision: state.revision, raceId: state.raceId }, "Transport fixture");
  }, 700));
}
timers.push(setTimeout(teardown, lifetime * 1000));
console.log(JSON.stringify({ fixtureOrigin: origin, seats: base.length, lifetimeSeconds: lifetime, outageEnabled: !!outageSecret,
  safetyCarEnabled: !!arg["safety-car"] }));
