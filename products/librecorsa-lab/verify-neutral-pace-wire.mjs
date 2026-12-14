import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { releaseArchiveSha256 } from "./racewall/release-archive.mjs";
import { ai60ElapsedS, ai60PaceMs, getAi60Reference, loadSafetyLayouts, managedNeutralPaceMs,
  neutralPaceRules, safetySample, vscSample, redPaceSample } from "./racewall/race-safety.mjs";

if (!process.argv[2]) throw Error("Usage: node verify-neutral-pace-wire.mjs <race release> [report.json]");
const release = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3] ?? path.join(release, "neutral-pace-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "sepang_practice", track = layouts[trackId], L = track.length;
const reference = getAi60Reference(track, "lc26");
let clock = 1_860_000_000_000, marker = 0, failures = 0, failNext = false, archive;
const event = sessionType => ({
  active: true, revision: 1, code: randomBytes(12).toString("base64url"),
  preset: { ...defaults, name: "neutral pace wire test", trackId, sessionType,
    ...(sessionType === "practice" && { segment: "FP1", durationMinutes: 3 }) },
});
let active = event("race");
const relay = createRaceRelay(wire, { layouts, event: () => active, now: () => clock, vscRandom: () => .5, persist(value) {
  if (failNext && value.log.at(-1)?.actor === "自动裁判") {
    failNext = false; failures++; throw Error("simulated durable storage interruption");
  }
  archive = structuredClone(value);
} });
const http = createServer();
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, sock, header) => {
  if (!relay.upgrade(req, sock, header, new URL(req.url, origin), origin)) sock.destroy();
});
const clients = [];
const wrap = x => ((x % L) + L) % L;
function road(raw, speedKmh, offset = 0) {
  const s = wrap(raw), samples = track.samples;
  let low = 0, high = samples.length - 1;
  while (low < high) {
    const m = (low + high) >>> 1;
    if (samples[m].s < s) low = m + 1;
    else high = m;
  }
  const i = samples[low].s < s ? 0 : low;
  const a = samples[(i + samples.length - 1) % samples.length], b = samples[i];
  const f = wrap(s - a.s) / wrap(b.s - a.s), yaw = Math.atan2(b.p[0] - a.p[0], b.p[2] - a.p[2]);
  const pos = a.p.map((v, j) => v + (b.p[j] - v) * f);
  pos[0] += Math.cos(yaw) * offset; pos[2] -= Math.sin(yaw) * offset;
  return { trackS: s, pos, quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], speedKmh,
    linVel: [Math.sin(yaw) * speedKmh / 3.6, 0, Math.cos(yaw) * speedKmh / 3.6] };
}
function pit(p = track.start + 60) {
  const row = track.lane.find(x => x.at + x.length >= p), f = (p - row.at) / row.length;
  return { ...road(L - 80, 64), pos: [row.a + row.dx * f, row.y + row.dy * f, row.b + row.dz * f] };
}
async function until(fn, label, max = 3800) {
  const end = performance.now() + max;
  for (; performance.now() < end; await delay(7)) {
    const v = fn();
    if (v) return v;
  }
  throw Error("Timed out: " + label);
}
async function measurePaceCadence(getPackets, label) {
  const started = performance.now(), before = getPackets().length;
  await delay(1000);
  const packets = getPackets().length - before, hz = packets * 1000 / (performance.now() - started);
  assert(hz >= 18 && hz <= 29, `${label} compact Delta cadence: ${hz.toFixed(1)} Hz`);
  return { driverHz: +hz.toFixed(2), packets };
}
async function join(id, key = randomBytes(18).toString("hex")) {
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: active.code, peer: id, token: key, v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const ws = new wire.WebSocket(url, { origin }), trailing = [], rooms = [];
  clients.push(ws);
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    if (binary) return;
    const v = JSON.parse(data.toString());
    if (v.t === "pitwall") rooms.push(v.room);
    trailing.push(v);
    if (trailing.length > 240) trailing.shift();
  });
  const ctl = ctl => ws.send(JSON.stringify({ from: id, ctl }));
  await until(() => trailing.some(p => p.t === "welcome"), "welcome " + id);
  ctl({ type: "hello", name: id.endsWith("a") ? "Fast driver" : "Compliant driver", code: id.endsWith("a") ? "FST" : "CPL",
    color: "#cfff24", vehicle: "lc26", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => rooms.at(-1)?.self === id, "authenticated driver seat");
  return { id, key, ctl, ws, trailing, rooms };
}
const cmd = (action, args = {}) => {
  const current = relay.inspect();
  return relay.command({ action, liveRevision: current.revision, raceId: current.raceId, ...args }, "Wire steward");
};
const driver = client => relay.inspect().drivers.find(d => d.id === client.id);
async function frame(raceId, rows, dtMs = 200) {
  clock += dtMs;
  const seq = ++marker;
  for (const [peer, distance, pose] of rows) {
    peer.ws.pong();
    const p = { peerId: peer.id, name: "Fixture", driverCode: "FIX", teamColorHex: "#cfff24", vehicle: "lc26", trackId,
      timestampMs: clock, seq, angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .5, brake: 0,
      race: { id: raceId, dist: distance, fin: null, best: null }, ...pose };
    peer.ws.send(wire.encodeState(p, wire.stateInfoJson(p)));
    peer.ctl({ type: "ping", t0: seq });
  }
  await until(() => rows.every(([p]) => p.trailing.some(x => x.ctl?.type === "pong" && x.ctl.t0 === seq)), "processed all dated frames");
}
async function start(a, b, warm = true) {
  for (const p of [a, b]) p.ctl({ type: "ready", ready: true });
  await until(() => relay.inspect().drivers.every(d => d.ready), "all ready");
  cmd("live-start");
  const first = relay.inspect(), id = first.raceId;
  if (!warm) { clock = first.startsAt + 4400; return id; }
  const place = [a, b].map((p, i) => {
    const slot = track.grid[i];
    return [p, slot.s - L, { ...road(slot.s, 0), pos: [slot.x, slot.y, slot.z],
      quat: [0, Math.sin(slot.yawRad / 2), 0, Math.cos(slot.yawRad / 2)] }];
  });
  await frame(id, place, first.warmup.releaseAt - clock);
  for (let travel = 40; travel < L - 8; travel += 40) {
    await frame(id, [a, b].map((p, i) => [p, travel, road(track.grid[i].s + travel, 108)]), 1300);
  }
  await frame(id, place, 1300);
  assert(relay.inspect().warmup.canStart);
  cmd("live-warmup-lights");
  const out = relay.inspect().warmup.lightsOutHostMs;
  while (clock + 1000 < out) await frame(id, place, 1000);
  await frame(id, place, out - clock);
  await until(() => relay.inspect().phase === "racing", "official lights out");
  return id;
}
function compareLayout(layout) {
  const rows = layout.samples.filter(s => Number.isFinite(s.v));
  const profile = (calc) => {
    const speeds = rows.map(s => 3.6 * calc(s.v));
    const timeS = layout.length / rows.length * speeds.reduce((total, kmh) => total + 3.6 / kmh, 0);
    return { approxLapS: +timeS.toFixed(1), minKmh: +Math.min(...speeds).toFixed(1), maxKmh: +Math.max(...speeds).toFixed(1) };
  };
  const native = getAi60Reference(layout, "lc26");
  const actual = native ? { nativeLapS: native.lapS, minKmh: Math.min(...native.kmh), maxKmh: Math.max(...native.kmh) } : null;
  return { native, red: { old: profile(kmh => .68 * wire.vscReferenceSpeedMs(kmh)),
    current: actual ?? profile(kmh => managedNeutralPaceMs(kmh, "red")) },
  vsc: { old: profile(wire.vscReferenceSpeedMs), current: actual ?? profile(kmh => managedNeutralPaceMs(kmh)) } };
}

// Locate a point exactly an elapsed reference interval ahead. A chassis speed
// matching the position chord makes enforcement exercise real movement evidence.
function advanceReference(profile, from, seconds, multiplier) {
  const refTarget = ai60ElapsedS(profile, from) + seconds * multiplier;
  let lo = from, hi = from + seconds * 110;
  for (let i = 0; i < 30; i++) {
    const at = (lo + hi) / 2;
    if (ai60ElapsedS(profile, at) < refTarget) lo = at; else hi = at;
  }
  return { s: lo, distance: lo - from, kmh: (lo - from) / seconds * 3.6 };
}

const proof = { ok: false, rules: neutralPaceRules,
  paceProfiles: Object.fromEntries(Object.entries(layouts).map(([id, layout]) => {
    const { native, ...profiles } = compareLayout(layout);
    return [id, { source: native ? "native-trace" : "geometry-fallback", ...profiles }];
  })) };
try {
  const requireNative = process.argv.includes("--require-native");
  const variants = ["lc26", "lc25", "amg-gt3", "bmw-m4-gt3"];
  proof.nativeVariants = Object.fromEntries(Object.entries(layouts).map(([id, layout]) => [id,
    Object.fromEntries(variants.map(vehicle => {
      const profile = getAi60Reference(layout, vehicle);
      if (requireNative) assert(profile, `expected native AI60 trace for ${id}/${vehicle}`);
      if (!profile) return [vehicle, null];
      assert(Math.abs(ai60ElapsedS(profile, layout.length) - profile.lapS) < .00001);
      const periods = Array.from({ length: profile.samples }, (_, i) =>
        ai60PaceMs(profile, i * layout.length / profile.samples) * 3.6);
      assert(periods.every((kmh, i) => Math.abs(kmh - profile.kmh[i]) < .00001));
      return [vehicle, { lapS: profile.lapS, minKmh: Math.min(...profile.kmh), maxKmh: Math.max(...profile.kmh) }];
    }))]));
  if (reference) {
    assert.equal(getAi60Reference({ ...track, geometrySha256: "0".repeat(64) }, "lc26"), null);
    assert.equal(getAi60Reference({ ...track, length: L + .25 }, "lc26"), null);
    assert.equal(getAi60Reference(track, "unrecognized-car"), null);
    assert(Math.abs(ai60PaceMs(reference, 0) - ai60PaceMs(reference, L)) < .00001);
    assert(Math.abs(ai60ElapsedS(reference, 2 * L) - 2 * reference.lapS) < .00001);
    const neutralModes = {};
    for (const mode of ["red", "vsc"]) {
      const room = { layout: track, vehicle: "lc26", flag: mode, redAt: 0, restart: null,
        vsc: mode === "vsc" ? { phase: "deployed", startedAt: 0 } : null, zones: new Map(), outAt: 0, length: L };
      const referenceDriver = {};
      let position = L - 90;
      let run;
      for (let i = 0; i < 35; i++) {
        const next = i === 0 ? { s: position, kmh: ai60PaceMs(reference, position) * 3.6 } : advanceReference(reference, position, .2, 1);
        position = next.s;
        safetySample(room, referenceDriver, road(position, next.kmh), i * 200);
        run = mode === "vsc" ? vscSample(room, referenceDriver, wire) : redPaceSample(room, referenceDriver, wire);
      }
      assert(position > L, "reference follower actually crossed the timing line");
      assert(Math.abs(run.deltaS - wire.VSC_INITIAL_DELTA_S) < .025);
      assert(Math.abs(run.targetKmh - ai60PaceMs(reference, position) * 3.6) < .001);
      assert.equal(run.paceVerdict, undefined);
      neutralModes[mode] = { deltaS: +run.deltaS.toFixed(6), targetKmh: +run.targetKmh.toFixed(3) };
    }
    proof.ai60 = { lapS: reference.lapS, nativeTrace: true, geometryMismatchFallback: true, wrongVariantFallback: true,
      crossLine: neutralModes };
  }
  // Direct guard evidence: repair/pauses and malformed position gaps cannot
  // take a series of small fast windows over the required continuous dwell.
  const smallRoom = { length: L, layout: track, vsc: { startedAt: 0 }, flag: "vsc", zones: new Map(), outAt: 0 };
  const guard = {};
  const probe = (s, t, pose = road(s, 324)) => {
    safetySample(smallRoom, guard, pose, t);
    return vscSample(smallRoom, guard, wire);
  };
  let s = 710, t = 0, run = probe(s, t);
  for (; t < 4000;) { s += 18; t += 200; run = probe(s, t); }
  assert.equal(run.paceVerdict, undefined);
  assert.equal(run.fastS, 0, "the driver gets an initial reaction window");
  for (; t < 5400;) { s += 18; t += 200; run = probe(s, t); }
  assert(run.fastS > 0 && run.fastS < 2 && run.paceVerdict === undefined);
  s += 72; t += 800; run = probe(s, t);
  assert.equal(run.fastS, 0, "long gap clears the current continuous speeding evidence");
  s += 18; t += 200; probe(s, t);
  s += 18; t += 200; assert.equal(probe(s, t, road(s, 324, 34)).fastS, 0, "off-road points reset the dwell");
  t += 200; assert.equal(probe(s, t, pit()).fastS, 0, "pit samples stop delta evidence");
  t += 200; s += 150; probe(s, t);
  t += 200; s += 90; assert.equal(probe(s, t).fastS, 0, "coordinate teleport does not accumulate");
  for (let i = 0; i < 6; i++) {
    t += 200; s += 18;
    assert.equal(probe(s, t, { ...road(s, 324), hz: true }).fastS, 0, "hazard samples cannot punish");
  }
  proof.guard = { noAtGrace: true, noAtGap: true, noOffRoad: true, noPit: true, noTeleport: true, noHazard: true };

  const [a, b] = [await join("peer_pace_drivera"), await join("peer_pace_driverb")];
  const id = await start(a, b);
  await frame(id, [[a, -100, road(L - 240, 324)], [b, -110, road(L - 280, 90)]], 600);
  cmd("live-flag", { flag: "vsc" });
  const vscStart = clock;
  let aPos = L - 240, bPos = L - 280, distA = -100, distB = -110;
  const vscTravel = async () => {
    const fast = reference ? advanceReference(reference, aPos, .2, 1.6) : { s: aPos + 18, distance: 18, kmh: 324 };
    const safe = reference ? advanceReference(reference, bPos, .2, .75) : { s: bPos + 5, distance: 5, kmh: 90 };
    aPos = fast.s; bPos = safe.s; distA += fast.distance; distB += safe.distance;
    await frame(id, [[a, distA, road(aPos, fast.kmh)], [b, distB, road(bPos, safe.kmh)]]);
  };
  for (let i = 0; i < 20; i++) await vscTravel();
  assert.equal(driver(a).penaltyS, 0, "VSC deployment grace");
  failNext = true;
  for (let i = 0; i < 50 && failures === 0; i++) await vscTravel();
  assert.equal(failures, 1, "the automatic verdict reached the same durable ledger");
  assert.equal(driver(a).penaltyS, 0);
  assert(!relay.inspect().log.some(p => p.actor === "自动裁判"));
  await vscTravel();
  assert.equal(driver(a).penaltyS, 5, "a pending VSC verdict retries and commits after persistence recovers");
  assert(driver(a).vscDeltaS < -.7);
  const appliedVscAt = clock;
  const sanitizer = relay.inspect().log.find(p => p.kind === "plus5" && p.driver === a.id && p.actor === "自动裁判");
  assert.match(sanitizer.reason, /虚拟安全车/);
  for (let i = 0; i < 12; i++) await vscTravel();
  assert.equal(driver(a).penaltyS, 5, "one automatic sanction per VSC");
  assert.equal(driver(b).penaltyS, 0, "the other driver did not speed");
  assert.equal(archive.log.filter(x => x.actor === "自动裁判").length, 1);
  const vscSeen = a.trailing.filter(p => p.t === "pitwall-pace").length;
  await until(() => a.trailing.filter(p => p.t === "pitwall-pace").length >= vscSeen + 3,
    "driver summary has a recurring compact VSC Delta stream", 650);
  const paceA = a.trailing.findLast(p => p.t === "pitwall-pace"), paceB = b.trailing.findLast(p => p.t === "pitwall-pace");
  assert.equal(paceA.flag, "vsc");
  assert.equal(paceA.raceId, id);
  assert.equal(paceA.startedAt, vscStart);
  assert.equal(paceA.deltaS, driver(a).vscDeltaS);
  assert.equal(paceB.deltaS, driver(b).vscDeltaS);
  assert.notEqual(paceA.deltaS, paceB.deltaS, "only the respective seat's signed Delta is sent");
  const vscRate = await measurePaceCadence(() => a.trailing.filter(p => p.t === "pitwall-pace" &&
    p.flag === "vsc" && p.raceId === id && p.startedAt === vscStart), "human VSC");
  proof.vsc = { penaltyS: driver(a).penaltyS, otherPenaltyS: driver(b).penaltyS,
    appliedMs: appliedVscAt - vscStart, rollbackRetried: true, once: true,
    driverDeltaPacketBytes: Buffer.byteLength(JSON.stringify(paceA)), rates: vscRate };

  cmd("live-flag", { flag: "red" });
  const redStart = clock, frozen = relay.inspect().elapsedMs;
  const redTravel = async (goOn = true) => {
    const fast = goOn
      ? reference ? advanceReference(reference, aPos, .2, 1.6) : { s: aPos + 15, kmh: 270 }
      : { s: aPos, kmh: 0 };
    aPos = fast.s;
    await frame(id, [[a, distA, road(aPos, fast.kmh)], [b, distB, pit()]]);
  };
  for (let i = 0; i < 60 && driver(a).penaltyS < 10; i++) await redTravel();
  assert.equal(driver(a).penaltyS, 10, "the later red-flag return has its own single +5s verdict");
  assert.equal(driver(b).penaltyS, 0, "a driver in pit lane is excluded from the on-track Delta verdict");
  assert.equal(relay.inspect().elapsedMs, frozen, "the red race clock stays frozen while physical samples accrue");
  const appliedRedAt = clock;
  for (let i = 0; i < 12; i++) await redTravel();
  const two = relay.inspect().log.filter(p => p.kind === "plus5" && p.driver === a.id && p.actor === "自动裁判");
  assert.equal(two.length, 2);
  assert.match(two[1].reason, /红旗/);
  const expectedRed = driver(a).redDeltaS;
  await until(() => a.trailing.findLast(p => p.t === "pitwall-pace")?.deltaS === expectedRed &&
    b.trailing.findLast(p => p.t === "pitwall-pace")?.pit === true, "latest red Delta reaches both seats", 600);
  const redDelta = a.trailing.findLast(p => p.t === "pitwall-pace"), pitDelta = b.trailing.findLast(p => p.t === "pitwall-pace");
  assert.equal(redDelta.flag, "red");
  assert.equal(redDelta.startedAt, redStart);
  assert.equal(redDelta.deltaS, driver(a).redDeltaS);
  assert.equal(pitDelta.pit, true);
  assert.equal(pitDelta.deltaS, null);
  const redRate = await measurePaceCadence(() => a.trailing.filter(p => p.t === "pitwall-pace" &&
    p.flag === "red" && p.raceId === id && p.startedAt === redStart), "human red return");
  cmd("live-finish");
  assert.equal(archive.results.classificationBasis.kind, "no-result",
    "red too early to count back doesn't invent a classified race");
  assert.deepEqual(archive.results.rows, []);
  assert.equal(archive.penalties.filter(p => p.driver === a.id).reduce((sum, p) => sum + p.seconds, 0), 10,
    "steward decisions remain archived even when the race produces no result");
  proof.red = { combinedPenaltyS: two.length * 5, otherPenaltyS: driver(b).penaltyS,
    appliedMs: appliedRedAt - redStart, frozenClock: true, durableClassification: archive.results.classificationBasis.kind,
    driverDeltaPacketBytes: Buffer.byteLength(JSON.stringify(redDelta)), rates: redRate };

  // The same pace samples remain informational in practice/qualifying.
  active = event("practice");
  assert.equal(relay.inspect().phase, "lobby");
  const [t1, t2] = [await join("peer_pace_timed_a"), await join("peer_pace_timed_b")];
  const timedId = await start(t1, t2, false);
  const red = { ...smallRoom, timed: true, flag: "red", redAt: 0, restart: null };
  const timedProbe = {};
  for (let i = 0; i <= 60; i++) {
    safetySample(red, timedProbe, road(L - 220 + i * 15, 270), i * 200);
    redPaceSample(red, timedProbe, wire);
  }
  assert(timedProbe.redPaceRun.deltaS < -.7);
  assert.equal(timedProbe.redPaceRun.paceVerdict, undefined);
  await frame(timedId, [[t1, 0, road(L - 100, 270)], [t2, 0, pit()]]);
  cmd("live-flag", { flag: "red" });
  let timedPos = L - 100;
  for (let i = 0; i < 55; i++) {
    const fast = reference ? advanceReference(reference, timedPos, .2, 1.6) : { s: timedPos + 15, kmh: 270 };
    timedPos = fast.s;
    await frame(timedId, [[t1, 0, road(timedPos, fast.kmh)], [t2, 0, pit()]]);
  }
  assert(driver(t1).redDeltaS < -.7);
  assert.equal(driver(t1).penaltyS, 0);
  proof.timedExemption = { deltaS: driver(t1).redDeltaS, penaltyS: 0 };

  // Drive the actual red queue and release control in a new race. Formation
  // sends the compact private pace packet while the classification clock stays
  // stopped. The second driver remains in the authored 80 km/h pit lane.
  active = event("race");
  assert.equal(relay.inspect().phase, "lobby");
  const [f1, f2] = [await join("peer_formation_pacea"), await join("peer_formation_paceb")];
  const formationId = await start(f1, f2);
  cmd("live-flag", { flag: "red" });
  const formationFrozen = relay.inspect().elapsedMs;
  const queuedInPit = [f1, f2].map((peer, index) => [peer, -100 - index * 10,
    { ...pit(track.end - 12 - index * 8), speedKmh: 0, linVel: [0, 0, 0] }]);
  await frame(formationId, queuedInPit);
  await until(() => relay.inspect().restart?.canRelease, "parked human restart queue");
  cmd("live-restart", { restartMethod: "rolling" });
  const authorizedRelease = relay.inspect().resumeAt;
  assert(Number.isFinite(authorizedRelease));
  assert.equal(relay.inspect().restart.pitKmh, 80);
  for (let i = 0; i <= 10; i++) await frame(formationId, queuedInPit, 1000);
  await until(() => relay.inspect().flag === "formation", "steward released rolling formation");
  await frame(formationId, [[f1, -100, pit(track.end + 6)], queuedInPit[1]]);
  const freshFormation = peer => peer.trailing.filter(packet => packet.t === "pitwall-pace" && packet.flag === "formation" && packet.raceId === formationId);
  let sFormation = track.exitS + 380;
  await frame(formationId, [[f1, -100, road(sFormation, 154)], queuedInPit[1]], 450);
  const first = await until(() => freshFormation(f1).findLast(packet => packet.at === clock && Number.isFinite(packet.deltaS) &&
    packet.targetKmh > 100 && !packet.pit), "first numeric on-track human formation Delta");
  assert(first.startedAt >= authorizedRelease, "the restart uses a new pace epoch, not the red-return clock");
  const collected = [first];
  for (let i = 0; i < 12; i++) {
    sFormation += 154 / 3.6 * .12;
    await frame(formationId, [[f1, -100, road(sFormation, 154)], queuedInPit[1]], 120);
    collected.push(await until(() => freshFormation(f1).findLast(packet => packet.at === clock), "fresh numeric human formation Delta"));
  }
  const varyingDelta = new Set(collected.map(packet => packet.deltaS));
  const varyingTargets = new Set(collected.map(packet => packet.targetKmh));
  assert(collected.every(packet => Number.isFinite(packet.deltaS) && packet.targetKmh > 100 && packet.pit === false &&
    packet.startedAt === first.startedAt));
  assert(varyingDelta.size >= 3 && varyingTargets.size >= 2, "formation uses an evolving reference and signed Delta instead of a fixed 100 target");
  const parkedPace = await until(() => freshFormation(f2).findLast(packet => packet.at === clock && packet.pit), "pit driver gets their own formation state");
  assert.equal(parkedPace.deltaS, null);
  assert.equal(relay.inspect().restart.pitKmh, 80);
  const lastFormation = collected.at(-1);
  assert.equal(driver(f1).redDeltaS, lastFormation.deltaS);
  assert.equal(driver(f1).redTargetKmh, lastFormation.targetKmh);
  const formationRate = await measurePaceCadence(() => freshFormation(f1), "human formation");
  assert.equal(relay.inspect().elapsedMs, formationFrozen, "the formation clock remains frozen while the Delta evolves");
  proof.formation = { privateLiveDelta: true, rates: formationRate, frozenRaceClock: true,
    deltaSamples: [...varyingDelta], targetKmh: [...varyingTargets], pitLimitKmh: 80, pitDelta: parkedPace.deltaS, separateSeats: true };
  proof.ok = true;
} finally {
  for (const ws of clients) ws.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
  proof.archiveSha256 = releaseArchiveSha256(release);
await writeFile(output, JSON.stringify(proof, null, 2) + "\n");
}
console.log(JSON.stringify(proof));
