import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const [archive, output, modules, ...flags] = process.argv.slice(2);
assert(archive && output, "pass the release directory, output JSON and optional backend path");
const release = resolve(archive), backend = resolve(modules ?? join(dirname(fileURLToPath(import.meta.url)), "racewall"));
const expectLegacy = flags.includes("--baseline");
const from = name => import(pathToFileURL(join(backend, name)));
const [{ defaults }, { createRaceRelay }, { loadSafetyLayouts }, { judgeWhiteLine }, { managedContactVersion }] = await Promise.all([
  from("control.mjs"), from("multiplayer.mjs"), from("race-safety.mjs"), from("white-line-judge.mjs"), from("contact-sync.mjs"),
]);
const wire = createRequire(import.meta.url)(join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(join(release, "web")), layout = layouts.rwanda_official_short;
const tyres = wire.raceTyreSpec("lc26", "soft");
assert(layout?.whiteLines && tyres);

const wrap = s => ((s % layout.length) + layout.length) % layout.length;
function centre(distance) {
  const s = wrap(distance), points = layout.samples;
  const index = points.findIndex(p => p.s > s), i = index < 0 ? points.length : index;
  const a = points[i - 1], b = points[i] ?? { ...points[0], s: layout.length };
  const f = (s - a.s) / (b.s - a.s);
  return a.p.map((n, j) => n + (b.p[j] - n) * f);
}
function pose(dist, lateral = 0, biasDegrees = 0, speed = 64) {
  const base = centre(dist), a = centre(dist - 1), b = centre(dist + 1);
  const tangent = Math.atan2(b[0] - a[0], b[2] - a[2]), yaw = tangent + biasDegrees * Math.PI / 180;
  const mps = speed / 3.6;
  return { s: wrap(dist), dist, speed,
    pos: [base[0] + lateral * Math.cos(tangent), base[1] + tyres.cgHeight, base[2] - lateral * Math.sin(tangent)],
    forward: [Math.sin(yaw), Math.cos(yaw)], quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
    velocity: [mps * Math.sin(tangent), 0, mps * Math.cos(tangent)], cmp: "soft", hazard: false, removed: false };
}
const judgement = p => judgeWhiteLine(layout, { ...p, trackS: p.s }, tyres);
const measured = rows => rows.map((p, i) => {
  if (!i) return p;
  const prev = rows[i - 1], [x, z] = p.forward, [px, pz] = prev.forward;
  return { ...p, velocity: p.pos.map((v, j) => (v - prev.pos[j]) * 10), yawRate: 10 * Math.atan2(x * pz - z * px, x * px + z * pz) };
});
const start = 1018;
const spin = measured([pose(start - 3.3, 1), pose(start - 1.65, 1), pose(start, 1),
  ...Array.from({ length: 9 }, (_, i) => pose(start + 1.65 * (i + 1), 2 + 1.22 * i, -24 - 16 * i))]);
const firstOutside = spin.findIndex(p => judgement(p)?.outside === true);
assert(firstOutside >= 6 && spin.slice(0, firstOutside).every(p => judgement(p)?.outside === false),
  "verified spin begins on the surveyed track with multiple corroborating poses before the four wheels exit");
const plain = measured([...Array.from({ length: 5 }, (_, i) => pose(1050 + i * 1.55)),
  ...Array.from({ length: 10 }, (_, i) => pose(1057.75 + i * 1.55, 1.25 * (i + 1), 39))]);
assert.equal(judgement(plain[0])?.outside, false);
assert.deepEqual(judgement(plain.at(-1)), { outside: true, wheelsOutside: 4 });

async function until(test, what) {
  const end = performance.now() + 7000;
  do { const value = test(); if (value) return value; await pause(8); } while (performance.now() < end);
  throw Error(`Timed out waiting for ${what}`);
}

async function scenario(mode, sessionType = "race") {
  const solo = mode === "managed-solo";
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId: layout.id, mode: solo ? "solo" : "multiplayer", managedSolo: solo, sessionType,
    ...(sessionType !== "race" && { segment: sessionType === "practice" ? "FP1" : "Q1", durationMinutes: 12 }),
    race: { ...defaults.race, opponents: 2, pitStops: 0, laps: 8, aiStart: "direct" },
  } };
  let t = Date.now(), n = 0;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`, peers = [];
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  function join(id, name) {
    const url = new URL("/api/race-session", origin.replace("http:", "ws:"));
    url.search = new URLSearchParams({ event: event.code, peer: id, token: randomBytes(18).toString("hex"),
      v: wire.PROTOCOL_VERSION, pv: solo ? "2" : managedContactVersion });
    const ws = new wire.WebSocket(url, { origin }), memory = new wire.StateInfoMemory();
    const peer = { id, name, ws, seq: 0, room: null, welcome: false, pong: null,
      send(ctl) { ws.send(JSON.stringify({ from: id, ctl })); } };
    peers.push(peer);
    ws.on("error", () => {});
    ws.on("message", (body, binary) => {
      if (binary) {
        const row = wire.decodeState(body, memory);
        if (row.ok) {
          if (row.info) memory.set(row.packet.peerId, row.info);
          peer.seq = row.packet.seq;
        }
        return;
      }
      const message = JSON.parse(body);
      if (message.t === "drill" || message.t === "pitwall") peer.room = message.room;
      if (message.t === "drill-pong") peer.pong = message.at;
      if (message.t === "welcome") peer.welcome = true;
    });
    return peer;
  }
  const command = action => {
    const { raceId, revision } = relay.inspect();
    relay.command({ action, raceId, liveRevision: revision }, "QA");
  };
  const a = solo ? join("peer_ai_runner", "Pilot") : join("peer_spinAlpha", "Alpha");
  const b = solo ? null : join("peer_spinBravo", "Bravo");
  const ownId = solo ? "ai_1" : a.id;
  const own = () => a.room?.drivers.find(d => d.id === ownId);
  const actual = () => relay.inspect().drivers.find(d => d.id === ownId);
  const bRoad = pose(70, 0, 0, 64);
  const transmit = (peer, p) => {
    const packet = { peerId: peer.id, name: peer.name, driverCode: peer.name.slice(0, 3), teamColorHex: "#CFFF24",
      vehicle: "lc26", trackId: layout.id, timestampMs: t, seq: n, pos: p.pos, quat: p.quat,
      linVel: p.velocity, angVel: [0, p.yawRate ?? 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0,
      trackS: p.s, speedKmh: p.speed, race: { id: relay.inspect().raceId, dist: p.dist, fin: null, best: null, cmp: p.cmp } };
    peer.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  };
  async function send(p, ms = 100, other = bRoad) {
    t += ms;
    n++;
    if (solo) {
      a.ws.send(JSON.stringify({ t: "drill-frame", id: a.room.raceId, nativeFrame: n,
        cars: [p, pose(680), pose(525)].map((c, i) => ({ ...c, grid: i + 1, id: `ai_${i + 1}` })) }));
      a.ws.send(JSON.stringify({ t: "drill-ping", at: t }));
      await until(() => a.pong === t, "managed frame accepted");
    } else {
      transmit(a, p); transmit(b, other);
      await until(() => a.seq === n && b.seq === n, "driver frames received and forwarded");
    }
  }
  try {
    if (solo) {
      await until(() => a.room?.pilotId === ownId, "managed driver seat");
      a.ws.send(JSON.stringify({ t: "drill-ready", count: 3 }));
      await until(() => relay.inspect().drivers.every(d => d.ready), "ready field");
      command("live-start");
      await until(() => a.room?.raceId, "assigned race");
      t = relay.inspect().startsAt + 2600;
    } else {
      for (const peer of peers) {
        await until(() => peer.welcome, "driver welcome");
        peer.send({ type: "hello", name: peer.name, code: peer.name.slice(0, 3), color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
        await until(() => relay.inspect().drivers.some(d => d.id === peer.id && d.connected), "identified driver");
        peer.send({ type: "ready", ready: true });
      }
      await until(() => relay.inspect().drivers.length === 2 && relay.inspect().drivers.every(d => d.ready), "ready field");
      command("live-start");
      await until(() => own() && a.room.raceId, "assigned race");
      const ga = layout.grid[0], gb = layout.grid[1];
      const stationary = ({ x, y, z, s, yawRad }) => ({ ...pose(s, 0, 0, 0), pos: [x, y, z], dist: s - layout.length,
        quat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)] });
      await send(stationary(ga), relay.inspect().warmup.releaseAt - t, stationary(gb));
      for (let s = 38; s < layout.length - 22; s += 38)
        await send({ ...pose(ga.s + s), dist: s }, 1400, { ...pose(gb.s + s), dist: s });
      await send(stationary(ga), 1400, stationary(gb));
      await until(() => relay.inspect().warmup.canStart, "warmup completed");
      command("live-warmup-lights");
      while (relay.inspect().phase !== "racing") await send({ ...stationary(ga), dist: 0 }, 1000, { ...stationary(gb), dist: 0 });
      for (let s = 30; s < 1000; s += 30) await send(pose(s, 0, 0, 130), 500);
    }
    for (const p of spin) await send(p);
    if (sessionType !== "race") {
      await until(() => own()?.trackLimits?.notice?.kind === "lap-deleted", "timed spin deletion notice");
      assert.equal(actual().trackLimits.strikes, 0);
      return { mode, sessionType, spinStillDeletesLap: true };
    }
    const spinCount = expectLegacy ? 1 : 0;
    assert.equal(actual().trackLimits.strikes, spinCount, `${mode}: spin must only count in the released pre-fix baseline`);
    assert.equal(actual().penaltyS, 0);
    if (!expectLegacy) assert.equal(own()?.trackLimits?.notice, undefined);
    // Sustained surveyed re-entry rearms the ordinary strike, even following a spin-exempt departure.
    for (const p of plain) await send(p);
    if (!expectLegacy) for (let tick = 0; tick < 20; tick++) await send(plain.at(-1), 300);
    const final = await until(() => own()?.trackLimits?.notice?.kind === "strike" && own()?.trackLimits?.strikes === spinCount + 1 && own(),
      "ordinary exit after spin is still counted and reaches driver's HUD");
    assert.equal(actual().penaltyS, 0);
    return { mode, sessionType, spinStrikes: spinCount, plainStrikes: final.trackLimits.strikes - spinCount,
      firstOutsidePose: firstOutside, beforeOutsideWheelCounts: spin.slice(0, firstOutside).map(p => judgement(p).wheelsOutside),
      finalNotice: final.trackLimits.notice.kind };
  } finally {
    for (const peer of peers) peer.ws.terminate();
    relay.close(); server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

const cases = [];
for (const [mode, session] of [["managed-solo", "race"], ["multiplayer", "race"], ["managed-solo", "practice"], ["managed-solo", "qualifying"]])
  cases.push(await scenario(mode, session));
const result = { ok: true, baseline: expectLegacy, transport: "loopback managed JSON and official binary telemetry", cases };
await writeFile(resolve(output), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
