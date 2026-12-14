import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { watchCode } from "./broadcast-feed.mjs";
import { createBroadcastRelay } from "./broadcast-relay.mjs";
import { defaults } from "./control.mjs";
import { createRaceRelay } from "./multiplayer.mjs";
import { loadSafetyLayouts } from "./race-safety.mjs";
import { createTimingDecoder } from "./ui/live-timing.mjs";

if (!process.argv[2]) throw Error("Usage: node racewall/verify-broadcast-relay.mjs <release>");
const release = resolve(process.argv[2]);
const wire = createRequire(import.meta.url)(resolve(release, "race-runtime.cjs"));
const authorityOrigin = "https://authority.test", browserOrigin = "https://spectate.test";
const trackId = "rwanda_official_short";
const layouts = loadSafetyLayouts(resolve(release, "web"));
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, trackId, mode: "drill", name: "Fanout regression", race: { ...defaults.race, opponents: 24 },
} };
const viewerPath = "/api/race-broadcast?code=" + watchCode(event);
let offset = 0, upstreamViewerCount = 0;
const clock = () => Date.now() + offset;
const native = createRaceRelay(wire, { event: () => event, layouts, now: clock });
const nodeServer = createServer();
const upstreamSockets = new Set();
nodeServer.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, authorityOrigin);
  if (url.pathname === "/api/race-broadcast" && url.searchParams.get("code") === watchCode(event)) {
    upstreamViewerCount++;
    upstreamSockets.add(socket);
    socket.once("close", () => upstreamSockets.delete(socket));
  }
  if (!native.upgrade(req, socket, head, url, authorityOrigin)) socket.destroy();
});
async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}
const direct = await listen(nodeServer);
const relay = createBroadcastRelay({ wire, createTimingDecoder, upstream: direct, upstreamOrigin: authorityOrigin,
  publicOrigin: browserOrigin, maxViewers: 4, idleMs: 120, heartbeatMs: 300 });
const downstream = await listen(relay.server);
const clients = [];
function connect(path, { endpoint = downstream, origin = browserOrigin, host = new URL(origin).host } = {}) {
  const ws = new wire.WebSocket(endpoint.replace("http:", "ws:") + path, { origin, headers: { Host: host } });
  clients.push(ws);
  const packets = [], frames = [], poses = [], failures = [], decode = createTimingDecoder();
  const memory = new wire.StateInfoMemory();
  let httpCode;
  ws.on("message", (bytes, binary) => {
    if (!binary) {
      const packet = JSON.parse(bytes.toString()), frame = decode(packet);
      packets.push(packet);
      if (frame) frames.push(frame);
      else if (packet.type === "timing" || packet.type === "timing-delta") failures.push(packet);
      return;
    }
    const parsed = [];
    for (let offset = 0; offset + 2 <= bytes.length;) {
      const size = bytes.readUInt16LE(offset); offset += 2;
      const decoded = wire.decodeState(bytes.subarray(offset, offset + size), memory); offset += size;
      if (!decoded.ok) failures.push(decoded);
      else {
        if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
        parsed.push(decoded);
      }
    }
    poses.push(parsed);
  });
  ws.on("unexpected-response", (_req, res) => { httpCode = res.statusCode; res.resume(); ws.terminate(); });
  ws.on("error", () => {});
  return { ws, packets, frames, poses, failures, status: () => httpCode, close: new Promise(resolve => ws.once("close", resolve)) };
}
async function until(test, label, ms = 2600) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = test();
    if (result) return result;
    await delay(10);
  }
  throw Error(`Timed out: ${label}`);
}
const getHealth = async () => (await fetch(downstream + "/healthz")).json();

try {
  for (const [path, from, status] of [
    ["/api/race-session?code=" + watchCode(event), browserOrigin, 404],
    [viewerPath + "&code=" + watchCode(event), browserOrigin, 404],
    [viewerPath + "&compact=0", browserOrigin, 404],
    [viewerPath, "https://other.test", 403],
    ["/api/race-broadcast?code=" + event.code, browserOrigin, 404],
  ]) {
    const refused = connect(path, { origin: from, host: "spectate.test" });
    await refused.close;
    assert.equal(refused.status(), status);
    assert.equal(refused.packets.length, 0);
  }
  assert.equal(upstreamViewerCount, 0);

  const regular = connect(viewerPath + "&compact=1"), timing = connect(viewerPath + "&timing=1");
  await until(() => regular.frames.length && timing.frames.length, "initial fanout snapshots");
  assert.equal(upstreamViewerCount, 1, "concurrent same-invite viewers share one authorized upstream");
  assert.equal(regular.packets[0].type, "timing");
  assert(!Object.hasOwn(timing.packets[0], "timingSeq"));
  assert.equal((await getHealth()).viewers, 2);

  const writer = connect(viewerPath);
  await until(() => writer.frames.length, "read-only viewer");
  writer.ws.send(JSON.stringify({ action: "live-flag", flag: "red" }));
  assert.equal(await writer.close, 1008);
  assert.equal(native.inspect().flag, "green");

  const params = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: "2" });
  const runner = connect("/api/race-session?" + params, { endpoint: direct, origin: authorityOrigin });
  await until(() => runner.packets.some(p => p.t === "drill" && p.room.broadcastActive), "AI runner sees native full spectator");
  runner.ws.send(JSON.stringify({ t: "drill-ready", count: 24 }));
  await until(() => native.inspect().drivers.every(d => d.ready), "24 grid seats ready");
  const previous = native.inspect();
  native.command({ action: "live-start", liveRevision: previous.revision, raceId: previous.raceId }, "QA");
  const start = native.inspect();
  offset = start.startsAt - Date.now() + 1700;
  const fleet = Array.from({ length: 24 }, (_, index) => ({ index, ...layouts[trackId].samples.find(row => row.s >= 450 + 3 * index) }));
  const tick = (seq, speedKmh) => {
    const now = clock();
    const cars = fleet.map(({ index, s, p }) => ({ grid: index + 1, dist: 200 + index * 8 + seq * 7,
      speed: speedKmh + index, pos: p, s, hazard: false, forward: true,
      retired: false, time: null, laps: null, best: null, basePenalty: 0, limited: false, vscCapMs: null }));
    runner.ws.send(JSON.stringify({ t: "drill-frame", id: start.raceId, cars }));
    for (const { index, s, p } of fleet) {
      const packet = { peerId: "ai_" + (index + 1), driverCode: "AI", teamColorHex: "#ffffff", vehicle: "lc26", trackId,
        timestampMs: now, seq, pos: p, speedKmh: speedKmh + index, trackS: s, quat: [0, 0, 0, 1], linVel: [0, 0, 43],
        angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0,
        race: { id: start.raceId, dist: 200 + index * 8 + seq * 7, fin: null, best: null } };
      runner.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    }
    return now;
  };
  tick(1, 146);
  await until(() => regular.poses.some(x => x.length === 24 && x.every(p => p.info)), "native initial full pose metadata");
  tick(2, 162);
  const lastNative = await until(() => regular.poses.find(x => x.length === 24 && x.some(p => !p.info) &&
    x.find(p => p.packet.peerId === "ai_1")?.packet.speedKmh === 162), "native metadata-elided batch");
  await until(() => regular.packets.some(p => p.type === "timing-delta") && regular.frames.at(-1)?.drivers?.[0]?.speed > 146,
    "compact timing delta applied");
  const late = connect(viewerPath + "&compact=1"), legacy = connect(viewerPath);
  await until(() => late.frames.length && late.poses.length && legacy.frames.length && legacy.poses.length, "late full bootstraps");
  assert.equal(upstreamViewerCount, 1);
  assert.equal(late.packets[0].type, "timing");
  assert(Number.isSafeInteger(late.packets[0].timingSeq));
  assert.equal(late.frames[0].raceId, start.raceId);
  assert.equal(legacy.packets[0].timingSeq, undefined);
  assert.equal(late.poses[0].length, 24);
  const positions = frames => frames.map(({ packet: { peerId, pos, timestampMs, speedKmh } }) => ({ peerId, pos, timestampMs, speedKmh }));
  assert.deepEqual(positions(late.poses[0]), positions(lastNative), "late-join positions, velocities and timestamps match native frame");
  assert(late.poses[0].every(p => p.info), "late-join batch carries all native metadata");
  assert.deepEqual(late.poses[0].map(p => p.packet), lastNative.map(p => p.packet), "codec preserves the native poses and identities");
  const fullRelay = connect(viewerPath + "&compact=1");
  await fullRelay.close;
  assert.equal(fullRelay.status(), 429, "viewer limit is enforced before acceptance");
  assert.equal(upstreamViewerCount, 1);
  tick(3, 172);
  await until(() => late.packets.some(p => p.type === "timing-delta") && late.poses.length > 1, "late compact delta and pose after bootstrap");
  assert.equal(timing.poses.length, 0);
  assert(legacy.packets.every(p => p.type === "timing" && p.timingSeq === undefined));
  for (const peer of [regular, timing, late, legacy]) assert.deepEqual(peer.failures, []);

  const current = native.inspect();
  native.command({ action: "live-safety-car", mode: "deploy", liveRevision: current.revision, raceId: current.raceId }, "QA");
  const beforeScDrop = await until(() => regular.frames.at(-1)?.safetyCar?.pose?.speed > 1 && regular.frames.at(-1)?.safetyCar?.pose,
    "active SC before transport interruption");
  for (const socket of upstreamSockets) socket.destroy();
  for (const peer of [regular, timing, late, legacy]) assert.equal(await peer.close, 1012, "network interruption asks native client to reconnect");
  await delay(750);
  const authoritySc = native.inspect().safetyCar.pose;
  assert(authoritySc.at > beforeScDrop.at, "authority keeps advancing the SC without a viewer connection");
  const recovered = connect(viewerPath + "&compact=1"), recoveredTiming = connect(viewerPath + "&timing=1&compact=1");
  await until(() => recovered.frames.length && recoveredTiming.frames.length, "fresh authoritative snapshots after reconnect");
  assert.equal(upstreamViewerCount, 2, "reconnecting both consumers brings up one new authority socket");
  assert.equal(recovered.frames[0].raceId, start.raceId);
  assert(recovered.frames[0].serverTime >= regular.frames.at(-1).serverTime);
  const newSc = recovered.frames[0].safetyCar.pose;
  assert(newSc.at >= authoritySc.at && newSc.at > beforeScDrop.at, "new subscriber gets a current SC pose on its first full frame");
  assert.equal(recovered.frames[0].flag, "sc");
  assert.equal(recoveredTiming.frames[0].flag, "sc");
  assert(Math.hypot(newSc.x - authoritySc.x, newSc.z - authoritySc.z) < 1.0, "recovered pose agrees with the latest authority sample");
  tick(4, 180);
  await until(() => recovered.packets.some(p => p.type === "timing-delta") && recovered.poses.length, "both feeds resumed after reconnect");
  await until(() => recovered.frames.at(-1)?.safetyCar?.pose?.at > newSc.at, "active SC deltas resumed from authoritative clock");
  let lastScAt = -Infinity;
  for (const frame of recovered.frames) {
    const at = frame.safetyCar?.pose?.at;
    assert(at >= lastScAt, "SC pose never rewinds after reconnect");
    lastScAt = at;
  }
  assert.deepEqual(recovered.failures, []);

  event.active = false;
  native.forceClose();
  for (const peer of [recovered, recoveredTiming]) {
    assert.equal(await peer.close, 4009);
    assert(peer.packets.some(p => p.type === "closed" && p.reason === "force-close"));
  }
  assert.deepEqual(await getHealth(), { ok: true, channels: 0, viewers: 0, pending: 0 });

  event.active = true;
  event.revision++;
  event.code = randomBytes(12).toString("base64url");
  const next = connect("/api/race-broadcast?code=" + watchCode(event));
  await until(() => next.frames.length, "new invitation");
  next.ws.close();
  assert.equal(await next.close, 1005);
  await until(() => upstreamSockets.size === 0, "idle channel releases its authority socket");
  assert.deepEqual(await getHealth(), { ok: true, channels: 0, viewers: 0, pending: 0 });
  console.log(JSON.stringify({ ok: true, localActualAuthority: true, unauthorizedUpgradeRejected: true, readOnly: true,
    sharedUpstream: true, forceClosed: true, capacityBound: true, idleCleanup: true,
    compactDeltaAfterReconnect: true, activeSafetyCarAfterReconnect: true, timingOnly: true, nativePoseBootstrapCars: 24 }));
} finally {
  for (const ws of clients) ws.terminate();
  native.close();
  await relay.close();
  await new Promise(resolve => nodeServer.close(resolve));
}
