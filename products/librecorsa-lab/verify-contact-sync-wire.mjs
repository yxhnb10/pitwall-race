import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RaceContactInbox } from "./racewall/contact-inbox.ts";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { inPit, loadSafetyLayouts } from "./racewall/race-safety.mjs";

const positional = process.argv.slice(2).filter(arg => arg !== "--baseline");
const baseline = process.argv.includes("--baseline");
if (!positional[0]) throw Error("Usage: node verify-contact-sync-wire.mjs <race release> [result.json] [--baseline]");
const release = path.resolve(positional[0]);
const report = path.resolve(positional[1] ?? path.join(release, baseline ? "contact-sync-baseline.json" : "contact-sync-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "rwanda_official_short";
const track = layouts[trackId];
const event = { code: randomBytes(12).toString("base64url"), revision: 1, active: true,
  preset: { ...defaults, name: "PITWALL physical contact regression", trackId } };

let clock = 1_860_000_000_000, realFrom = null, marker = 0;
const now = () => clock + (realFrom === null ? 0 : Date.now() - realFrom);
const jumpClock = to => { clock = to; realFrom = null; };
const resumeClock = () => { clock = now(); realFrom = Date.now(); };
const relay = createRaceRelay(wire, { event: () => event, now, layouts });
const http = createServer();
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${http.address().port}`;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});

const clients = [];
const PROFILE = Object.freeze({
  alpha: { uplink: [24, 37, 28, 46, 25], downlink: [22, 32, 25, 31, 28] },
  bravo: { uplink: [89, 65, 100, 68, 84], downlink: [72, 88, 61, 96, 80] },
});
const wrap = (s, length) => ((s % length) + length) % length;

function road(s, offset = 0, speedKmh = 0, acrossKmh = 0) {
  const trackS = wrap(s, track.length), samples = track.samples;
  let lo = 0, hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].s < trackS) lo = mid + 1;
    else hi = mid;
  }
  const next = samples[lo].s < trackS ? 0 : lo;
  const b = samples[next], a = samples[(next - 1 + samples.length) % samples.length];
  const f = wrap(trackS - a.s, track.length) / wrap(b.s - a.s, track.length);
  const dx = b.p[0] - a.p[0], dz = b.p[2] - a.p[2], norm = Math.hypot(dx, dz);
  assert(norm > 0, "authored road has a nonzero segment");
  const vx = dx / norm, vz = dz / norm;
  const yaw = Math.atan2(vx, vz);
  const pos = [a.p[0] + dx * f + offset * vz, a.p[1] + (b.p[1] - a.p[1]) * f + .5, a.p[2] + dz * f - offset * vx];
  const linVel = [(vx * speedKmh + vz * acrossKmh) / 3.6, 0, (vz * speedKmh - vx * acrossKmh) / 3.6];
  return { trackS, pos, quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel, speedKmh };
}
function grid(driver) {
  const slot = track.grid[driver];
  const yaw = slot.yawRad;
  return { trackS: slot.s, pos: [slot.x, slot.y, slot.z],
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], speedKmh: 0, linVel: [0, 0, 0] };
}
function pit(distance, offset) {
  const segment = track.lane.find(x => x.at + x.length >= distance);
  const f = (distance - segment.at) / segment.length;
  const vx = segment.dx / segment.length, vz = segment.dz / segment.length;
  const yaw = Math.atan2(vx, vz);
  const pos = [segment.a + segment.dx * f + vz * offset, segment.y + segment.dy * f + .5,
    segment.b + segment.dz * f - vx * offset];
  const trackS = track.length - 50;
  assert(inPit(track, pos, trackS) != null, "fixture is inside the protected pit lane");
  return { trackS, pos, quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel: [vx * 12, 0, vz * 12], speedKmh: 43.2 };
}

async function until(fn, label, limitMs = 4500) {
  const deadline = performance.now() + limitMs;
  while (performance.now() < deadline) {
    const value = fn();
    if (value) return value;
    await delay(8);
  }
  throw Error("Timed out: " + label);
}

function joinSocket(id, token, profile, pv = "4") {
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: event.code, peer: id, token, v: String(wire.PROTOCOL_VERSION), pv });
  const ws = new wire.WebSocket(url, { origin });
  const messages = [], frames = [], errors = [], pending = new Set();
  const memory = new wire.StateInfoMemory();
  const inbox = new RaceContactInbox(), acceptedContacts = [];
  const counters = { uplink: 0, downlink: 0 };
  const tail = { uplink: 0, downlink: 0 };
  const delays = { uplink: [], downlink: [] };
  let jitter = false;
  function deliver(dir, fn) {
    if (!jitter) { fn(); return; }
    const t = performance.now(), series = profile[dir];
    const target = Math.max(t + series[counters[dir]++ % series.length], tail[dir] + 1);
    tail[dir] = target;
    const timer = setTimeout(() => {
      pending.delete(timer);
      delays[dir].push(Math.round(performance.now() - t));
      fn();
    }, target - t);
    pending.add(timer);
  }
  ws.on("message", (data, binary) => deliver("downlink", () => {
    if (binary) {
      const result = wire.decodeState(data, memory);
      if (result.ok) {
        frames.push(result.packet);
        if (result.info) memory.set(result.packet.peerId, result.info);
      }
    } else {
      const value = JSON.parse(data.toString("utf8"));
      if (value.t === "pitwall-contact") {
        const room = messages.findLast(entry => entry.value.room?.self === id)?.value.room;
        if (room?.raceId && inbox.receive(value, room.raceId, id, now())) {
          acceptedContacts.push(...inbox.take(room.raceId, now(), true));
          assert.equal(inbox.receive(value, room.raceId, id, now()), false, "same event cannot enter the drive inbox twice");
        }
      }
      messages.push({ value, at: performance.now(), serverAtReceipt: now() });
    }
  }));
  ws.on("error", error => errors.push(error.message));
  const send = data => deliver("uplink", () => {
    if (ws.readyState === ws.OPEN) ws.send(data);
  });
  const client = { id, token, profile, ws, messages, frames, delays, errors, acceptedContacts,
    jitter: () => { jitter = true; },
    cancel: () => { for (const timer of pending) clearTimeout(timer); pending.clear(); },
    ctl: ctl => send(JSON.stringify({ from: id, ctl })),
    // Like the game, capture on the synchronized host clock BEFORE the upload
    // delay. Test cases can withhold a sample without changing its timestamp.
    packet(raceId, marker, dist, pose, capturedAt) {
      const packet = { peerId: id, name: id, driverCode: id === "peer_contact_a" ? "ALP" : "BRA",
        teamColorHex: "#cfff24", vehicle: "lc26", trackId, timestampMs: capturedAt, seq: marker,
        angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .4, brake: 0,
        ...pose, race: { id: raceId, dist, fin: null, best: null } };
      send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    },
  };
  clients.push(client);
  return client;
}
async function join(id, profile, token = randomBytes(18).toString("hex")) {
  const client = joinSocket(id, token, profile);
  await until(() => client.messages.some(({ value }) => value.t === "welcome"), "welcome " + id);
  client.ctl({ type: "hello", name: id.endsWith("_a") ? "Alpha" : "Bravo", code: id.endsWith("_a") ? "ALP" : "BRA",
    color: "#cfff24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION, vehicle: "lc26" });
  await until(() => client.messages.some(({ value }) => value.room?.self === id), "recognized " + id);
  return client;
}
function command(action, extra = {}) {
  const state = relay.inspect();
  return relay.command({ action, raceId: state.raceId, liveRevision: state.revision, ...extra }, "Contact QA");
}
async function barrier(...withClients) {
  const t0 = ++marker;
  for (const p of withClients) p.ctl({ type: "ping", t0 });
  await until(() => withClients.every(p => p.messages.some(({ value }) => value.ctl?.type === "pong" && value.ctl.t0 === t0)), "server processed packets");
}
function frames(raceId, rows) {
  const sequence = ++marker, capturedAt = now();
  for (const [client, dist, pose, lag = 0] of rows) client.packet(raceId, sequence, dist, pose, capturedAt - lag);
  return sequence;
}
async function primeRace(a, b) {
  for (const p of [a, b]) p.ctl({ type: "ready", ready: true });
  await until(() => relay.inspect().drivers.filter(d => d.ready).length === 2, "both cars ready");
  command("live-start");
  const start = relay.inspect();
  const id = start.raceId;
  jumpClock(start.warmup.releaseAt);
  const gridRows = [a, b].map((client, i) => [client, track.grid[i].s - track.length, grid(i)]);
  frames(id, gridRows);
  await barrier(a, b);
  // Drive the same authored path the normal race uses, under a fake warmup
  // clock. Fault injection is enabled only after the shared lights go out.
  for (let traveled = 40; traveled < track.length - 7; traveled += 40) {
    jumpClock(now() + 1450);
    frames(id, [a, b].map((client, i) => [client, traveled, road(track.grid[i].s + traveled, 0, 100)]));
    await barrier(a, b);
  }
  jumpClock(now() + 1450);
  frames(id, gridRows);
  await barrier(a, b);
  assert(relay.inspect().warmup.canStart, "both cars performed a valid warmup and parked");
  command("live-warmup-lights");
  const lightsOut = relay.inspect().warmup.lightsOutHostMs;
  for (let at = now() + 1000; at < lightsOut; at += 1000) {
    jumpClock(at);
    frames(id, gridRows);
    await barrier(a, b);
  }
  jumpClock(lightsOut);
  await until(() => relay.inspect().phase === "racing", "official race lights out");
  for (const p of [a, b]) p.jitter();
  jumpClock(lightsOut);
  resumeClock();
  return id;
}

function contactPackets(client) {
  return client.messages.filter(({ value }) => value.t === "pitwall-contact");
}
const contacts = client => contactPackets(client).filter(({ value }) => value.closingMs > 0);
async function drive(raceId, a, b, shape, totalMs, dropped = () => false) {
  const beganAt = performance.now();
  let last;
  for (let ms = 0; ms <= totalMs; ms += 50) {
    const wait = beganAt + ms - performance.now();
    // If the runner itself hiccups, avoid flushing multiple identical
    // millisecond captures in the same tick.
    await delay(Math.max(4, wait));
    const elapsed = (performance.now() - beganAt) / 1000;
    const rows = shape(elapsed);
    last = frames(raceId, rows.flatMap(([dist, pose, lag], i) => dropped(ms, i) ? [] : [[i ? b : a, dist, pose, lag]]));
  }
  return last;
}
function alignedSide(base, scoreDist = base) {
  return t => {
    const s = base + 32 * t, gap = Math.max(.5, 3.7 - 2.7 * t), active = gap > .5;
    return [[scoreDist + 32 * t, road(s, gap, 115.2, active ? -9.72 : 0)],
      [scoreDist + 32 * t, road(s, -gap, 115.2, active ? 9.72 : 0)]];
  };
}
function assertShared(a, b, startA, startB, raceId, kind, base) {
  const aa = contacts(a).slice(startA), bb = contacts(b).slice(startB);
  if (aa.length !== 1 || bb.length !== 1) {
    const recent = p => p.frames.slice(-30).map(({ seq, timestampMs, trackS, pos, linVel }) =>
      [seq, timestampMs, trackS, pos.map(x => +x.toFixed(2)), linVel.map(x => +x.toFixed(2))]);
    console.error(JSON.stringify({ kind, observed: [aa.length, bb.length], receivedPoseA: recent(a), receivedPoseB: recent(b),
      uplinkA: a.delays.uplink.slice(-30), uplinkB: b.delays.uplink.slice(-30) }));
  }
  assert.equal(aa.length, 1, "Alpha receives exactly one " + kind + " event");
  assert.equal(bb.length, 1, "Bravo receives exactly one " + kind + " event");
  const x = aa[0].value, y = bb[0].value;
  assert(x.id, "server-assigned contact id");
  assert.equal(x.id, y.id);
  assert.equal(x.at, y.at);
  assert.equal(x.raceId, raceId);
  assert.equal(y.raceId, raceId);
  assert.equal(x.peerId, b.id);
  assert.equal(y.peerId, a.id);
  assert.deepEqual(a.acceptedContacts.filter(hit => hit.id === x.id), [x], "Alpha's drive inbox accepts the single correction");
  assert.deepEqual(b.acceptedContacts.filter(hit => hit.id === y.id), [y], "Bravo's drive inbox accepts the single correction");
  assert(x.closingMs > .2 && Math.abs(x.closingMs - y.closingMs) < 1e-4, "shared closure speed");
  const separation = Math.hypot(x.dvx, x.dvz);
  assert(separation > 0 && Math.hypot(y.dvx, y.dvz) > 0, "both cars receive nonzero response");
  assert(x.dvx * y.dvx + x.dvz * y.dvz < 0, "the two impulses oppose each other");
  assert(Math.hypot(x.nx + y.nx, x.nz + y.nz) < 1e-4, "opposite contact normals");
  assert(Math.hypot(x.dx, x.dz) > 0 && Math.hypot(x.dx, x.dz) <= .12001);
  assert(Math.hypot(x.dx + y.dx, x.dz + y.dz) < 1e-4, "separation vectors stay symmetric");
  const { linVel: [vx, , vz] } = road(base, 0, 3.6);
  const forwardComponent = x.dvx * vx + x.dvz * vz;
  if (kind === "rear-end") assert(forwardComponent < -separation * .8, "behind car gets a backward response");
  else assert(Math.abs(forwardComponent) < separation * .35, "side contact pushes laterally");
  return { id: x.id, at: x.at, alpha: a.id, bravo: b.id, closingMs: x.closingMs,
    a: [x.dvx, x.dvz], b: [y.dvx, y.dvz], receiptSkewMs: Math.round(Math.abs(aa[0].at - bb[0].at)),
    eventAgeMs: [aa[0].serverAtReceipt - x.at, bb[0].serverAtReceipt - y.at] };
}

const result = { environment: "One machine, two native WebSocket clients, real loopback relay, seeded one-way app-layer jitter",
  track: trackId, configuredMs: PROFILE, cases: {} };
try {
  for (const pv of ["2", "3"]) {
    const old = joinSocket("peer_cached_" + pv, randomBytes(18).toString("hex"), PROFILE.alpha, pv);
    await until(() => old.messages.some(x => x.value.t === "pitwall-error" && x.value.reason === "refresh"), "clear refresh error for pv" + pv);
    await until(() => old.ws.readyState === old.ws.CLOSED, "cached socket closed");
  }
  assert.equal(relay.inspect().drivers.length, 0, "a cached protocol never creates a seat");
  result.cases.cachedHumanGetsRefresh = true;
  if (baseline) {
    await writeFile(report, JSON.stringify(result, null, 2) + "\n");
  } else {
  const a = await join("peer_contact_a", PROFILE.alpha);
  const b = await join("peer_contact_b", PROFILE.bravo);
  const id = await primeRace(a, b);
  const launch = relay.inspect().startsAt;
  const mode = p => p.messages.findLast(({ value }) => value.room?.self === p.id)?.value.room.contactMode;
  assert.equal(mode(a), "server-v1");
  assert.equal(mode(b), "server-v1");
  assert.equal(contacts(a).length, 0, "parked grid photographs and sparse warmup samples do not synthesize an impact");

  // Preserve distinct delays in both directions and occasionally skip a
  // generated vehicle sample before transport (e.g. a browser misses a frame).
  // The WebSocket itself still delivers every message it actually sends.
  const sideEnd = await drive(id, a, b, alignedSide(55), 1450, (ms, n) => n === 1 && [200, 450, 750].includes(ms));
  await barrier(a, b);
  await until(() => a.frames.some(p => p.seq === sideEnd && p.peerId === b.id) &&
    b.frames.some(p => p.seq === sideEnd && p.peerId === a.id), "both final side-rub pose frames forwarded");
  await validateContactCases(id, a, b, result);
  result.cases.noLaunchImmunityMs = result.cases.sideRub.at - launch;
  assert(result.cases.noLaunchImmunityMs >= 0 && result.cases.noLaunchImmunityMs < 3000);

  const stats = list => ({ min: Math.min(...list), max: Math.max(...list), count: list.length });
  result.observedMs = Object.fromEntries(clients.map((p, i) => [p.id + (i > 1 ? "_rejoin" : ""),
    Object.fromEntries(Object.entries(p.delays).map(([direction, values]) => [direction, stats(values)]))]));
  result.scope = "Server event recipients, ordering, impulses, and contact inbox de-duplication. Does not verify vehicle physics response, physical controllers, or real internet paths.";
  assert(clients.every(p => p.errors.length === 0), "no WebSocket errors");
  await writeFile(report, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
  }
} finally {
  for (const p of clients) { p.cancel(); p.ws.terminate(); }
  relay.close();
  await new Promise(resolve => http.close(resolve));
}

async function validateContactCases(id, a, b, result) {
  result.cases.sideRub = assertShared(a, b, 0, 0, id, "side-rub", 55);
  await drive(id, a, b, t => [[105 + 27 * t, road(105 + 27 * t, 0, 97.2)],
    [125 + 27 * t, road(125 + 27 * t, 0, 97.2)]], 400);
  await barrier(a, b);
  const beforeRearA = contacts(a).length, beforeRearB = contacts(b).length;
  await drive(id, a, b, t => [[125 + 32 * t, road(125 + 32 * t, 0, 115.2)],
    [141 + 23 * t, road(141 + 23 * t, 0, 82.8)]], 1400);
  await barrier(a, b);
  result.cases.rearEnd = assertShared(a, b, beforeRearA, beforeRearB, id, "rear-end", 125);
  assert.notEqual(result.cases.rearEnd.id, result.cases.sideRub.id, "fresh separation rearms a new episode");

  const proveQuiet = (reason, expected = 2) => {
    assert.equal(contacts(a).length, expected, "Alpha has no extra event for " + reason);
    assert.equal(contacts(b).length, expected, "Bravo has no extra event for " + reason);
    result.cases[reason] = true;
  };
  // Let contact histories go stale, then feed exclusively old captures from
  // B. Its packets are new to the relay but too old for collision projection.
  await delay(1000);
  const beforeStalePackets = [a, b].map(p => contactPackets(p).length);
  const staleEnd = await drive(id, a, b, t => {
    const [one, two] = alignedSide(190)(t);
    return [one, [...two, 806]];
  }, 1450);
  await barrier(a, b);
  await until(() => a.frames.some(p => p.seq === staleEnd && p.peerId === b.id), "stale contact input still arrived as vehicle telemetry");
  proveQuiet("staleIgnored");
  assert.deepEqual([a, b].map(p => contactPackets(p).length), beforeStalePackets,
    "stale input creates neither impact nor positional push");

  await delay(1000);
  const beforeJumpPackets = [a, b].map(p => contactPackets(p).length);
  await drive(id, a, b, t => {
    const s = 210 + 22 * t;
    return [[s, road(s, -.45, 79.2)], [s, road(s, t < .38 ? 10 : .45, 79.2, -4)]];
  }, 850);
  await barrier(a, b);
  assert.deepEqual([a, b].map(p => contactPackets(p).length), beforeJumpPackets,
    "teleporting into a body cannot synthesize an impulse or positional correction");
  proveQuiet("teleportIgnored");

  await delay(1000);
  const pitEnd = await drive(id, a, b, t => {
    const pos = track.start + 30 + 12 * t, gap = Math.max(.65, 3.35 - 3 * t);
    const one = pit(pos, gap), two = pit(pos, -gap);
    // Set closing speed explicitly, using each yaw. Poses actually overlap.
    for (const [sample, side] of [[one, -1], [two, 1]]) {
      const [, sin, , cos] = sample.quat, yaw = 2 * Math.atan2(sin, cos);
      sample.linVel[0] += side * 3 * Math.cos(yaw); sample.linVel[2] -= side * 3 * Math.sin(yaw);
    }
    return [[240 + 12 * t, one], [240 + 12 * t, two]];
  }, 1450);
  await barrier(a, b);
  await until(() => a.frames.some(p => p.seq === pitEnd && p.peerId === b.id), "pit contact input still arrived as vehicle telemetry");
  result.cases.pitContact = assertShared(a, b, 2, 2, id, "side-rub", track.length - 50);
  const gentle = contactPackets(a).filter(({ value }) => value.closingMs === 0);
  assert(gentle.some(({ value }) => Math.hypot(value.dx, value.dz) > .09 && Math.hypot(value.dx, value.dz) <= .12001));
  assert(gentle.every(({ value }) => value.dvx === 0 && value.dvz === 0 && value.dyaw === 0));
  result.cases.positionOnlySeparation = true;

  await delay(1000);
  const fastEnd = await drive(id, a, b, t => [[270 + 42 * t, road(270 + 42 * t, 0, 151.2)],
    [290 + 23 * t, road(290 + 23 * t, 0, 82.8)]], 1100);
  await barrier(a, b);
  await until(() => a.frames.some(p => p.seq === fastEnd && p.peerId === b.id), "high closing speed input still arrived as vehicle telemetry");
  result.cases.highEnergyContact = assertShared(a, b, 3, 3, id, "rear-end", 270);
  assert(result.cases.highEnergyContact.closingMs > 11);

  await delay(1000);
  await drive(id, a, b, t => {
    const s = 325 + 32 * t, off = Math.max(.5, 3.7 - 2.7 * t), across = off > .5 ? 9.72 : 0;
    return [[s, { ...road(s, 15 + off, 115.2, -across), hz: true }],
      [s, { ...road(s, 15 - off, 115.2, across), hz: true }]];
  }, 1450);
  await barrier(a, b);
  result.cases.offRoadContact = assertShared(a, b, 4, 4, id, "side-rub", 325);

  b.ws.close(1000);
  await until(() => relay.inspect().drivers.find(d => d.id === b.id)?.connected === false, "Bravo disconnected");
  const next = await join(b.id, PROFILE.bravo, b.token);
  next.jitter();
  await barrier(a, next);
  assert.equal(contacts(a).length, 5);
  assert.equal(contacts(next).length, 0, "rejoin does not replay an old impact");
  await delay(500);
  await drive(id, a, next, alignedSide(340), 1450);
  await barrier(a, next);
  result.cases.afterReconnect = assertShared(a, next, 5, 0, id, "side-rub", 340);
  assert.notEqual(result.cases.afterReconnect.id, result.cases.rearEnd.id);
  assert.notEqual(result.cases.afterReconnect.id, result.cases.sideRub.id);
  result.retainedProtection = "Stale telemetry still forwards positions without affecting collisions";
}
