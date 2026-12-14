import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { broadcastApi, watchCode } from "./racewall/broadcast-feed.mjs";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { createPreview } from "./preview.mjs";

const release = path.resolve(process.argv[2]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
let clock = 1_800_000_000_000;
let event = { code: randomBytes(12).toString("base64url"), revision: 1, active: true, preset: { ...defaults, name: "隔离计时通道" } };
const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => clock });
const http = createServer();
const sockets = [];
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const eventually = async (fn, label) => {
  for (let i = 0; i < 100; i++) {
    const result = fn();
    if (result) return result;
    await delay(20);
  }
  throw Error("Timed out: " + label);
};
function socket(route, from = origin, endpoint = origin) {
  const ws = new wire.WebSocket(endpoint.replace("http:", "ws:") + route, { origin: from });
  const messages = [], frames = [];
  ws.on("message", (data, binary) => binary ? frames.push(data) : messages.push(JSON.parse(data)));
  ws.on("error", () => {});
  const close = new Promise(resolve => ws.once("close", (code, reason) => resolve([code, reason.toString()])));
  sockets.push(ws);
  return { ws, messages, frames, close };
}
function viewer(query, from) {
  return socket(broadcastApi + "?" + new URLSearchParams(query), from);
}
async function driver(suffix) {
  const id = "peer_timing" + suffix;
  const query = new URLSearchParams({ event: event.code, peer: id, token: randomBytes(18).toString("hex"), v: wire.PROTOCOL_VERSION, pv: managedContactVersion });
  const p = socket("/api/race-session?" + query);
  await eventually(() => p.messages.some(m => m.t === "welcome"), "driver welcome");
  const send = ctl => p.ws.send(JSON.stringify({ from: id, ctl }));
  send({ type: "hello", name: "Driver" + suffix, code: "DR" + suffix, color: "#cfff24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  const snapshot = await eventually(() => p.messages.find(m => m.t === "pitwall")?.room, "identified driver snapshot");
  send({ type: "ready", ready: true });
  return { ...p, id, snapshot };
}
try {
  const a = await driver("A"), b = await driver("B");
  const code = watchCode(event);
  assert.equal(a.snapshot.timingCode, code);
  assert.equal(b.snapshot.timingCode, code);
  assert(!Object.hasOwn(relay.inspect(), "timingCode"), "timing credential stays on private driver snapshots");

  for (const [query, from] of [[{ code: event.code, timing: "1" }], [{ code, timing: "0" }], [{ code, timing: "1" }, "http://example.invalid"]]) {
    const refused = viewer(query, from);
    await refused.close;
    assert.deepEqual(refused.messages, []);
  }
  const timer = viewer({ code, timing: "1" });
  const writable = viewer({ code, timing: "1" });
  await eventually(() => timer.messages.some(m => m.type === "timing") && writable.ws.readyState === 1, "timing-only peers");
  assert.equal(relay.inspect().broadcastActive, false, "timing-only visits leave binary pose emission disabled");
  writable.ws.send(JSON.stringify({ action: "live-flag", flag: "red" }));
  assert.equal((await writable.close)[0], 1008);
  assert.equal(relay.inspect().flag, "green");
  const watch = viewer({ code });
  await eventually(() => watch.messages.some(m => m.type === "timing"), "spectator");
  assert.equal(relay.inspect().broadcastActive, true);

  await eventually(() => relay.inspect().drivers.every(d => d.ready), "two ready drivers");
  relay.command({ action: "live-start", raceId: null, liveRevision: relay.inspect().revision }, "Test Steward");
  const started = relay.inspect();
  clock = started.warmup.releaseAt + 1;
  const layout = layouts[event.preset.trackId], slot = layout.grid[0], yaw = slot.yawRad;
  const state = { peerId: a.id, name: "DriverA", driverCode: "DRA", teamColorHex: "#cfff24", trackId: event.preset.trackId,
    vehicle: "lc26", seq: 1, timestampMs: 1000, pos: [slot.x, slot.y, slot.z], quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
    linVel: [0, 0, 0], angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0,
    trackS: slot.s, speedKmh: 0, race: { id: started.raceId, dist: 0, fin: null, best: null } };
  a.ws.send(wire.encodeState(state, wire.stateInfoJson(state)));
  await eventually(() => watch.frames.length && timer.messages.some(m => m.raceId === started.raceId && m.drivers.some(d => d.hasPose)), "shared race status and ordinary binary pose");
  assert.equal(timer.frames.length, 0);
  const publicTiming = timer.messages.find(m => m.type === "timing");
  assert(!Object.hasOwn(publicTiming, "timingCode"));
  assert.equal(publicTiming.miniLayout.length, 3);

  const localControl = createPreview(path.join(release, "web"), {
    controlOnly: true, registry: { attachRelay(...args) { assert.deepEqual(args, []); return relay; } },
  });
  await new Promise(resolve => localControl.listen(0, "127.0.0.1", resolve));
  const controlOrigin = "http://127.0.0.1:" + localControl.address().port;
  try {
    const controlRoute = broadcastApi + "?" + new URLSearchParams({ code, timing: "1" });
    const localTimer = socket(controlRoute, controlOrigin, controlOrigin);
    const ordinaryWatchOnControlPort = socket(broadcastApi + "?code=" + code, controlOrigin, controlOrigin);
    const wrongControlOrigin = socket(controlRoute, origin, controlOrigin);
    await Promise.all([ordinaryWatchOnControlPort.close, wrongControlOrigin.close]);
    await eventually(() => localTimer.messages.some(m => m.raceId === started.raceId), "shared timing on the local control port");
    assert.equal(localTimer.frames.length, 0);
    assert.deepEqual(ordinaryWatchOnControlPort.messages, []);
    assert.deepEqual(wrongControlOrigin.messages, []);
    localTimer.ws.close();
    await localTimer.close;
  } finally { await new Promise(resolve => localControl.close(resolve)); }
  assert.equal(a.ws.readyState, 1, "closing local control leaves the shared relay running");

  event = { ...event, active: false, revision: 2 };
  relay.forceClose();
  for (const p of [timer, watch]) {
    assert.equal((await p.close)[0], 4009);
    assert(p.messages.some(m => m.type === "closed" && m.reason === "force-close"));
  }
  console.log(JSON.stringify({ ok: true, readOnly: true, signedDriverCode: true, wrongCodesRejected: true, sharedRaceId: true,
    poseFrames: watch.frames.length, timingOnlyFrames: timer.frames.length, localControlSharedRelay: true, forceClose: true }));
} finally {
  for (const ws of sockets) ws.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
}
