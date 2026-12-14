import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { watchCode } from "./racewall/broadcast-feed.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { projectSafetyCarPose, safetyCarPoseHorizonMs } from "./racewall/safety-car-pose.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "contact-phases-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "rwanda_official_short", track = layouts[trackId], L = track.length;
let clock = 1_860_200_000_000, serial = 0, event;
const relay = createRaceRelay(wire, { layouts, event: () => event, now: () => clock });
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const clients = [], results = { ok: false, phases: {} };
const state = () => relay.inspect();
const command = (action, extra = {}) => {
  const current = state();
  relay.command({ action, liveRevision: current.revision, raceId: current.raceId, ...extra }, "Wire verification");
};
const wrap = s => (s % L + L) % L;
const road = (station, offset = 0, speed = 32, across = 0) => {
  const s = wrap(station), i = Math.floor(s / 5), a = track.samples[i], b = track.samples[(i + 1) % track.samples.length];
  const dx = b.p[0] - a.p[0], dz = b.p[2] - a.p[2], length = Math.hypot(dx, dz);
  const f = (s - a.s) / wrap(b.s - a.s), ux = dx / length, uz = dz / length, yaw = Math.atan2(ux, uz);
  return { trackS: s, pos: [a.p[0] + dx * f + uz * offset, a.p[1] + (b.p[1] - a.p[1]) * f + .4, a.p[2] + dz * f - ux * offset],
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel: [ux * speed + uz * across, 0, uz * speed - ux * across],
    speedKmh: speed * 3.6 };
};
function grid(i) {
  const p = track.grid[i];
  return { trackS: p.s, pos: [p.x, p.y, p.z], speedKmh: 0,
    quat: [0, Math.sin(p.yawRad / 2), 0, Math.cos(p.yawRad / 2)], linVel: [0, 0, 0] };
}
function parking(i) {
  const m = track.end - 12 - i * 8, q = track.lane.find(x => x.at + x.length >= m), f = (m - q.at) / q.length;
  return { ...road(track.exitS, 0, 0), pos: [q.a + q.dx * f, q.y + q.dy * f, q.b + q.dz * f] };
}
async function until(fn, label) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return;
    await delay(5);
  }
  throw Error("Timed out: " + label);
}
async function join(id) {
  const p = new URLSearchParams({ event: event.code, peer: id, token: randomBytes(18).toString("hex"), v: wire.PROTOCOL_VERSION, pv: "4" });
  const ws = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-session?" + p, { origin });
  const inbound = [];
  const client = { id, ws, inbound, send: ctl => ws.send(JSON.stringify({ from: id, ctl })) };
  clients.push(client);
  ws.on("error", () => {});
  ws.on("message", (data, binary) => { if (!binary) inbound.push(JSON.parse(data)); });
  await until(() => inbound.some(m => m.t === "welcome"), "pv4 welcome");
  client.send({ type: "hello", code: id.endsWith("a") ? "AAA" : "BBB", name: id, color: "#ffee00", vehicle: "lc26",
    proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => inbound.some(m => m.t === "pitwall" && m.room.self === id), "identified seat");
  return client;
}
async function stage(sessionType = "race") {
  event = { active: true, code: randomBytes(12).toString("base64url"), revision: 1,
    preset: { ...defaults, mode: "multiplayer", name: "Phase contact wire", trackId, sessionType,
      ...(sessionType !== "race" && { segment: sessionType === "practice" ? "FP1" : "Q1", durationMinutes: 5 }),
      race: { ...defaults.race, laps: 4 } } };
  state();
  const seats = [await join("peer_bracket_a"), await join("peer_bracket_b")];
  for (const d of seats) d.send({ type: "ready", ready: true });
  await until(() => state().drivers.every(d => d.ready), "both seats ready");
  command("live-start");
  return seats;
}
async function poses(seats, worlds, dt = 72, barrier = true, capturedAt) {
  clock += dt;
  const seq = ++serial;
  for (const [i, d] of seats.entries()) {
    d.ws.pong();
    const p = { peerId: d.id, name: d.id, driverCode: "QA", teamColorHex: "#ffee00", vehicle: "lc26", trackId,
      timestampMs: capturedAt ?? clock, seq, angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .25, brake: 0,
      race: { id: state().raceId, dist: worlds[i].trackS, fin: null, best: null }, ...worlds[i] };
    d.ws.send(wire.encodeState(p, wire.stateInfoJson(p)));
    if (barrier) d.send({ type: "ping", t0: seq });
  }
  if (barrier) await until(() => seats.every(d => d.inbound.some(m => m.ctl?.type === "pong" && m.ctl?.t0 === seq)), "poses consumed");
  else await delay(9);
}
const contacts = d => d.inbound.filter(m => m.t === "pitwall-contact");
async function squeeze(seats, base, tag, canTouch) {
  const before = seats.map(d => contacts(d).length), phases = [];
  for (let i = 0; i < 20; i++) {
    const t = i * .072, gap = Math.max(.55, 3.4 - 3.0 * t);
    await poses(seats, [road(base + 24 * t, gap, 24, -3), road(base + 24 * t, -gap, 24, 3)], i === 0 ? 590 : 72);
    const r = state();
    phases.push(r.restart?.stage ?? r.warmup?.stage ?? r.flag);
  }
  const seen = seats.map((d, i) => contacts(d).slice(before[i]));
  const impact = seen.map(rows => rows.find(m => m.closingMs > 0));
  if (canTouch) assert(impact[0] && impact[1] && impact[0].id === impact[1].id, tag + " must send matching physical contact");
  else assert(seen.every(rows => rows.length === 0), tag + " must keep the frozen cars still");
  results.phases[tag] = { contact: !!impact[0], sharedId: impact[0]?.id ?? null, phases: [...new Set(phases)] };
}
async function proveScSource(race) {
  const [a, b] = race, seen = [];
  const spectator = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-broadcast?code=" + watchCode(event), { origin });
  clients.push({ ws: spectator });
  spectator.on("error", () => {});
  spectator.on("message", (data, isBinary) => { if (!isBinary) seen.push(JSON.parse(data)); });
  command("live-safety-car", { mode: "deploy" });
  const raceId = state().raceId;
  const hits = () => contacts(a).filter(x => x.peerId === "safety-car");
  const sources = () => a.inbound.filter(x => x.t === "pitwall-sc-pose" && x.raceId === raceId && !!x.pose);
  let acceptedOlderStamp = false;
  async function chase(accept, previousStamp = null) {
    clock += 510;
    for (let i = 0; i < 19; i++) {
      clock += 69;
      await until(() => sources().some(x => x.at === clock), "driver-only safety-car source at the relay clock");
      const frames = sources(), selected = frames.at(-1), { pose } = selected;
      assert.equal(pose.at, selected.at);
      assert(selected.epoch >= 1 && Number.isFinite(pose.yawRate) && Number.isFinite(pose.verticalMs));
      if (i % 2 === 0) {
        const earlier = frames.at(-2);
        const freshPrior = earlier?.epoch === selected.epoch && selected.at - earlier.at <= 80;
        const at = accept ? (freshPrior ? earlier.at : selected.at) : previousStamp ?? selected.at - 1;
        if (accept && at < selected.at) acceptedOlderStamp = true;
        a.send({ type: "sc-pose-ack", raceId, at });
      }
      const gap = 10 - i * .59, velocity = pose.speed / 3.6 + .59 / .069;
      const fwd = [Math.sin(pose.yaw), Math.cos(pose.yaw)];
      const scRoad = { trackS: wrap(pose.s - gap), pos: [pose.x - gap * fwd[0], pose.y + .25, pose.z - gap * fwd[1]],
        speedKmh: velocity * 3.6, quat: [0, Math.sin(pose.yaw / 2), 0, Math.cos(pose.yaw / 2)],
        linVel: [velocity * fwd[0], pose.verticalMs ?? 0, velocity * fwd[1]] };
      await poses(race, [scRoad, road(1000, 0, 0)], 0, false);
    }
  }
  await chase(false);
  assert.equal(hits().length, 0, "invented stamp cannot create a collision with an unacknowledged car");
  await chase(true);
  const impacts = hits().filter(x => x.closingMs > 0);
  assert(acceptedOlderStamp && impacts.length >= 1, "actual vehicle contact uses a recently ACKed source from the ring");
  assert(impacts.every(x => x.raceId === raceId && x.id.includes(":sc:") && Math.hypot(x.dx, x.dz) <= .12 + 1e-6));
  assert.equal(contacts(b).filter(x => x.peerId === "safety-car").length, 0);
  const old = sources().at(-1).at, beforeStale = hits().length;
  await chase(false, old);
  assert.equal(hits().length, beforeStale, "expired ACKs cannot create delayed impulses");
  // Clocked two-way transit: source delivery is 65–90 ms, the driver
  // throttles accepted sources at 105 ms, and ACK/capture arrive 76–84 ms
  // later over the same ordered transport. No pretend instant ACKs here.
  const uplink = [76, 83, 78, 84, 77], downlink = [65, 83, 72, 90, 78];
  const delayedStart = clock + 510;
  const ages = [];
  let agreed = null, lastAccept = -Infinity, launchCapture = null;
  const delayedBefore = hits().length;
  clock = delayedStart;
  for (let i = 0; i < 35; i++) {
    clock += 60;
    await until(() => sources().some(x => x.at === clock), "source available on the real relay under emulated delay");
    const capturedAt = clock - uplink[i % uplink.length];
    const delivered = sources().filter((src, j) => src.at >= delayedStart && src.at + downlink[j % downlink.length] <= capturedAt);
    const best = delivered.at(-1);
    if (best && (!agreed || (best.at > agreed.at && capturedAt - lastAccept >= 105))) {
      agreed = best; lastAccept = capturedAt;
      a.send({ type: "sc-pose-ack", raceId, at: best.at });
    }
    if (!agreed) continue;
    launchCapture ??= capturedAt;
    const age = capturedAt - agreed.pose.at;
    ages.push(age);
    const sc = projectSafetyCarPose(agreed.pose, Math.min(capturedAt, agreed.pose.at + safetyCarPoseHorizonMs));
    const gap = 11 - (capturedAt - launchCapture) * .007;
    const vmax = sc.speed / 3.6 + 7;
    const world = { trackS: wrap(agreed.pose.s - gap), pos: [sc.x - gap * sc.fwdX, sc.y + .25, sc.z - gap * sc.fwdZ],
      speedKmh: vmax * 3.6, quat: [0, Math.sin(sc.yaw / 2), 0, Math.cos(sc.yaw / 2)], linVel: [vmax * sc.fwdX, 0, vmax * sc.fwdZ] };
    await poses(race, [world, road(1000, 0, 0)], 0, false, capturedAt);
  }
  const covered = threshold => Math.round(100 * ages.filter(age => age <= threshold).length / ages.length);
  assert(ages.length >= 25 && Math.max(...ages) >= 151);
  assert(covered(220) >= 90);
  const delayedImpacts = hits().slice(delayedBefore).filter(x => x.closingMs > 0);
  if (safetyCarPoseHorizonMs >= 220) assert(delayedImpacts.length >= 1, "physical player hits the same acknowledged visible SC under normal delay");
  assert(seen.some(x => x.type === "timing" && x.safetyCar?.pose));
  assert(seen.every(x => x.t !== "pitwall-sc-pose"), "spectators retain their existing broadcast, not driver fast poses");
  results.safetyCar = { inventedStampRejected: true, olderRingStampAccepted: true, staleReplayIgnored: true,
    driverOnlyFeed: true, impactMs: +impacts[0].closingMs.toFixed(3), impulse: [impacts[0].dvx, impacts[0].dvz],
    delayed: { oneWayMs: [65, 90], candidateHorizonMs: safetyCarPoseHorizonMs, samples: ages.length, sourceAgeMs: [Math.min(...ages), Math.max(...ages)],
      coverage150Pct: covered(150), coverage220Pct: covered(220), actualCoveragePct: covered(safetyCarPoseHorizonMs),
      observedImpacts: delayedImpacts.length } };
}

try {
  const warm = await stage();
  await squeeze(warm, 150, "warmup-held-grid", false);
  assert.equal(state().warmup.stage, "hold");
  clock = state().warmup.releaseAt;
  await poses(warm, warm.map((_, i) => grid(i)));
  assert.equal(state().warmup.stage, "lap");
  await squeeze(warm, 215, "warmup-driving", true);
  const closeStart = warm.map(d => contacts(d).length);
  for (let i = 0; i < 27; i++) {
    const t = i * .072, gap = 1.1 - .13 * t;
    await poses(warm, [road(270 + 18 * t, gap, 18, -.13), road(270 + 18 * t, -gap, 18, .13)], i === 0 ? 590 : 72);
  }
  const slow = warm.map((d, i) => contacts(d).slice(closeStart[i]));
  assert(slow[0].length > 0 && slow[1].length > 0 && slow[0][0].id === slow[1][0].id);
  assert(slow.flat().every(x => x.closingMs === 0 && x.dvx === 0 && x.dvz === 0));
  results.phases["slow-contact-initially-2.2m-apart"] = { positionOnly: true, sharedId: slow[0][0].id };

  const race = await stage();
  const gridRows = race.map((_, i) => grid(i));
  clock = state().warmup.releaseAt;
  await poses(race, gridRows);
  for (let meters = 40; meters < L - 7; meters += 40)
    await poses(race, race.map((_, i) => road(track.grid[i].s + meters)), 1450);
  await poses(race, gridRows, 1450);
  assert(state().warmup.canStart);
  command("live-warmup-lights");
  assert.equal(state().warmup.stage, "lights");
  assert(race.every(d => d.inbound.some(m => m.room?.warmup?.stage === "hold" && m.room.contactDriving === false)));
  const out = state().warmup.lightsOutHostMs;
  while (clock + 1000 < out) await poses(race, gridRows, 1000);
  await poses(race, gridRows, out - clock);
  assert.equal(state().flag, "green");
  assert.equal(state().phase, "racing");
  command("live-flag", { flag: "vsc" });
  await squeeze(race, 625, "virtual-safety-car", true);
  command("live-flag", { flag: "green" });
  clock += (wire.VSC_ENDING_MAX_S + 1) * 1000;
  await until(() => state().flag === "green", "normal VSC finish before SC integration");
  await proveScSource(race);
  command("live-flag", { flag: "red" });
  clock += 75;
  await until(() => race[0].inbound.some(m => m.t === "pitwall-sc-pose" && m.at === clock && m.pose === null),
    "red abort clears the fast safety-car source");
  results.safetyCar.redClearsSource = true;
  await squeeze(race, 340, "red-return", true);
  const pit = race.map((_, i) => parking(i));
  await poses(race, pit, 600);
  assert(state().restart.canRelease);
  command("live-restart", { restartMethod: "rolling" });
  assert.equal(state().restart.stage, "countdown");
  await until(() => race.every(d => d.inbound.some(m => m.room?.restart?.stage === "countdown" && m.room.contactDriving === true)),
    "red release countdown leaves physical race cars live");
  for (let i = 0; i < 10; i++) await poses(race, pit, 1010);
  await until(() => state().flag === "formation", "rolling formation released");
  await squeeze(race, 435, "rolling-restart-formation", true);

  for (const name of ["practice", "qualifying"]) {
    const timed = await stage(name);
    assert.equal(state().phase, "grid");
    await squeeze(timed, 235, name + "-staging", false);
    clock = state().startsAt + 72;
    await squeeze(timed, 255, name + "-driving", true);
    command("live-flag", { flag: "red" });
    await squeeze(timed, 340, name + "-red-return", true);
    command("live-finish");
    await squeeze(timed, 450, name + "-finished-return", true);
  }
  results.ok = true;
} finally {
  for (const d of clients) d.ws.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(report, JSON.stringify(results, null, 2) + "\n");
}
console.log(JSON.stringify(results));
