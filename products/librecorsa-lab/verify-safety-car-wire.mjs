import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { broadcastApi, watchCode } from "./racewall/broadcast-feed.mjs";
import { trackMiniLayout } from "./racewall/live-timing.mjs";
import { releaseArchiveSha256 } from "./racewall/release-archive.mjs";

const release = path.resolve(process.argv[2]);
const reportFile = path.resolve(process.argv[3] ?? path.join(release, "safety-car-wire-result.json"));
const tapeFile = process.argv[4] ? path.resolve(process.argv[4]) : null;
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "spa_francorchamps_practice", track = layouts[trackId], L = track.length;
const panelCount = track.marshalStations.length;
const greenPanels = frame => (frame?.panelSignals ?? []).filter(panel => panel.flag === "green").length;
const eventCount = 4;
const id = i => `ai_${i + 1}`;
const indexes = Array.from({ length: eventCount }, (_, i) => i);
const freshEvent = laps => ({ code: randomBytes(12).toString("base64url"), revision: 1, active: true,
  preset: { ...defaults, mode: "drill", name: "安全车端到端验证", trackId,
    race: { ...defaults.race, laps, opponents: eventCount } } });
let clock = 1_800_000_000_000, event = freshEvent(8), runner, subscriber, closedCheck, saved;
let distances = [], telemetry = [], frames = [];
const allSockets = new Set();
const proof = { ok: false, drivers: eventCount, cases: {} };
const tape = { schemaVersion: 1, source: "actual loopback spectator WebSocket", labels: [], frames: [] };
function captureMarshal(label, frame) {
  if (!tapeFile) return;
  const { type, trackId, phase, flag, serverTime, panelSignals, allGreenUntil, safetyCar } = frame;
  assert.equal(type, "timing");
  assert.equal(trackId, "spa_francorchamps_practice");
  tape.labels.push(label);
  tape.frames.push({ type, trackId, phase, flag, serverTime, panelSignals, allGreenUntil,
    safetyCar: safetyCar ? { phase: safetyCar.phase, route: safetyCar.route } : null });
}
const relay = createRaceRelay(wire, { event: () => event, now: () => clock, layouts, vscRandom: () => .5,
  persist: next => { saved = structuredClone(next); } });
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const state = () => relay.inspect();
const sc = () => state()?.safetyCar;
const wrap = s => ((s % L) + L) % L;
const signedStep = (s, before) => wrap(s - before + L / 2) - L / 2;
const until = async (fn, label) => {
  for (let i = 0; i < 140; i++) { const v = fn(); if (v) return v; await delay(10); }
  throw Error(`Timed out: ${label}`);
};
function connect(pathname, params, records) {
  const url = new URL(pathname, origin.replace(/^http:/, "ws:"));
  url.search = new URLSearchParams(params);
  const ws = new wire.WebSocket(url, { origin });
  allSockets.add(ws);
  ws.on("error", () => {});
  ws.on("message", (bytes, binary) => { if (!binary) records.push(JSON.parse(bytes.toString())); });
  return ws;
}
function command(action, extra = {}) {
  const live = state();
  return relay.command({ action, liveRevision: live.revision, raceId: live.raceId, ...extra }, "SC fixture steward");
}
const control = mode => command("live-safety-car", { mode });
const scEpoch = () => state().safetyCarEpoch ?? sc()?.epoch;
const onCircuit = m => {
  const s = wrap(m), points = track.samples;
  const j = points.findIndex(p => p.s > s);
  const b = points[j === -1 ? 0 : j], a = points[j === -1 ? points.length - 1 : (j + points.length - 1) % points.length];
  const length = wrap(b.s - a.s), f = length > 0 ? wrap(s - a.s) / length : 0;
  const pos = a.p.map((v, k) => v + (b.p[k] - v) * f);
  return { s, pos, forward: [b.p[0] - a.p[0], b.p[2] - a.p[2]] };
};
const raw = value => runner.send(JSON.stringify(value));
async function start(laps, initialLeader = 0) {
  subscriber?.terminate(); runner?.terminate();
  clock += 3000;
  event = freshEvent(laps);
  distances = indexes.map(i => initialLeader - 14 * i);
  telemetry = []; frames = [];
  runner = connect("/api/race-session", { event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: "2" }, telemetry);
  await until(() => telemetry.find(v => v.t === "drill"), "runner gets initial snapshot");
  assert.throws(() => control("deploy"), { status: 409 }, "SC is gated until the race starts");
  subscriber = connect(broadcastApi, { code: watchCode(event) }, frames);
  await until(() => frames.some(v => v.type === "timing"), "public timing attached");
  raw({ t: "drill-ready", count: eventCount });
  await until(() => state().drivers.every(d => d.ready), "full deterministic field assembled");
  command("live-start");
  clock = state().startsAt + 400;
  await power(distances);
  assert.equal(state().phase, "racing");
}
async function power(next = distances, { step = 450, speed = 100, patch = {} } = {}) {
  clock += step;
  // The race clock here deliberately runs far faster than wall time. Preserve
  // normal ping/pong liveness while the actual timers receive synthetic packets.
  if (subscriber?.readyState === 1) subscriber.pong();
  if (runner?.readyState === 1) runner.pong();
  const rows = next.map((distance, i) => ({ grid: i + 1, dist: distance, ...onCircuit(distance),
    speed, retired: false, ...patch[i] }));
  const raceId = state().raceId;
  raw({ t: "drill-frame", id: raceId, cars: rows });
  await until(() => state().drivers.every((d, i) => Math.abs(d.trackS - rows[i].s) < .15 && d.speed !== null), "latest positions accepted");
  // Allow arrival and timer-driven broadcast even when a test deliberately holds a pose.
  await delay(12);
  distances = next;
}
function unwrapNear(s, before) { return before + signedStep(s, wrap(before)); }
function leadToMerge(current) {
  const exitLeadIn = unwrapNear(track.exitS - 235, distances[0]);
  const beforeMerge = wrap(track.exitS - current.pose.s);
  const toward = beforeMerge < 65 ? exitLeadIn + 105 : exitLeadIn;
  const leader = Math.min(toward, distances[0] + 12);
  return indexes.map(i => leader - 14 * i);
}
async function collect(laps, initialLeader = track.exitS - 235, followGap = 14) {
  await start(laps, initialLeader);
  const startElapsed = state().elapsedMs;
  control("deploy");
  assert.equal(state().flag, "sc");
  assert.equal(sc()?.lights, "amber");
  assert.equal(sc()?.canCallIn, false);
  assert.throws(() => control("deploy"), { status: 409 });
  assert.throws(() => control("in-this-lap"), { status: 409 });
  assert.throws(() => command("live-flag", { flag: "vsc" }), { status: 409 });
  const started = sc().pose;
  const seen = new Set();
  for (let i = 0; i < 850; i++) {
    const before = sc();
    assert(before, "SC guide remains active during deployment and pickup");
    seen.add(before.phase);
    if (before.phase === "queued" && before.queued === eventCount || before.phase === "finish" && i > 9) {
      const phases = [...new Set([...seen, ...frames.map(f => f.safetyCar?.phase).filter(Boolean)])];
      assert(phases.includes("collecting") || before.phase === "finish", "deployment progressed to collection");
      assert(Math.hypot(before.pose.x - started.x, before.pose.z - started.z) > 2, "SC position advanced from its authored start");
      assert(state().elapsedMs > startElapsed, "scoring clock continues under safety car");
      assert.equal(before.leader, id(0));
      return { at: before, phases };
    }
    const nose = before.pose?.s ?? track.exitS;
    const next = before.phase === "deployed" ? leadToMerge(before) : indexes.map(i => {
      const toward = unwrapNear(nose - followGap * (i + 1), distances[i]);
      return distances[i] + Math.max(-12, Math.min(22, toward - distances[i]));
    });
    await power(next);
  }
  throw Error(`Pack never collected during deterministic clock: ${JSON.stringify(sc())}`);
}

async function fastApproach() {
  // The v3 browser run had a 191 km/h leader cross in front of a late-release SC.
  // Recreate that initial speed with real path samples and braking bounded at 7 m/s².
  await start(8, L + track.exitS - 975);
  control("deploy");
  let speed = 191, firstTrackGap = null, brakeTarget = null, maximum = 191;
  for (let i = 0; i < 365; i++) {
    const current = sc();
    assert(current);
    const toMerge = wrap(track.exitS - wrap(distances[0]));
    const advice = current.drivers.find(d => d.id === id(0))?.targetKmh ?? 191;
    if ((toMerge < 400 || current.phase !== "deployed") && advice < 191) brakeTarget = Math.min(brakeTarget ?? Infinity, advice);
    if (current.phase !== "deployed" && firstTrackGap === null) {
      firstTrackGap = wrap(current.pose.s - wrap(distances[0]));
      assert(firstTrackGap < L / 2, "at high speed the SC picks up P1 from ahead during the first merge");
    }
    if (current.canCallIn && current.queued === eventCount) {
      assert(brakeTarget != null && brakeTarget < 140, "authoritative approach guidance actively slows the high-speed P1");
      return { approachSpeedKmh: maximum, firstTrackGapM: Math.round(firstTrackGap), minimumApproachTargetKmh: brakeTarget,
        collected: current.queued };
    }
    const seconds = .36;
    if (toMerge < 400 || current.phase !== "deployed") {
      const delta = Math.max(-7 * 3.6 * seconds, Math.min(2.6 * 3.6 * seconds, advice - speed));
      speed += delta;
    }
    maximum = Math.max(maximum, speed);
    const lead = distances[0] + speed * seconds / 3.6;
    await power(indexes.map(i => lead - 14 * i), { step: seconds * 1000, speed });
  }
  throw Error(`High-speed first merge did not collect: ${JSON.stringify(sc())}`);
}

try {
  proof.cases.highSpeedPickup = await fastApproach();
  const normal = await collect(8);
  assert.equal(normal.at.queued, eventCount);
  assert.equal(normal.at.total, eventCount);
  assert(normal.at.drivers.every(d => d.state === "follow" && d.cleared !== true && Number.isFinite(d.gapM)), "all cars get measured follow gaps");
  assert.equal(normal.at.canWaveBy, false, "a same-lap field has no wave-by candidates");
  await until(() => frames.find(f => f.flag === "sc" && f.safetyCar?.queued === eventCount), "read-only timing sees SC collection");
  const badFrames = [];
  closedCheck = connect(broadcastApi, { code: watchCode(event) }, badFrames);
  await until(() => badFrames.length, "unprivileged spectator attached");
  const rejected = new Promise(resolve => closedCheck.once("close", resolve));
  closedCheck.send(JSON.stringify({ action: "live-safety-car", mode: "in-this-lap" }));
  assert.equal(await rejected, 1008, "public viewer cannot issue SC control commands");
  proof.cases.queueGate = { phases: normal.phases, queued: normal.at.queued, rejectsEarlyCall: true, rejectsVsc: true };

  // One bad P1 reading used to turn the whole 4-car prefix into zero instantly.
  await power(distances, { patch: { 0: { pos: onCircuit(distances[0]).pos.map((p, i) => p + (i === 1 ? 25 : 0)) } } });
  assert.equal(sc()?.queuedFresh, eventCount - 2, "fresh links among the followers survive the missing head pose");
  assert.equal(sc()?.queued, eventCount, "a single bad P1 pose preserves recent count without calling it fresh");
  // Let the front of the convoy detach for longer than the two-and-a-half-second grace.
  // The tail maintains its measured gaps. A complete SC-to-tail path no longer exists.
  for (let i = 0; i < 9; i++) {
    const leader = unwrapNear(sc().pose.s - 54, distances[0]);
    await power(indexes.map(index => leader - 14 * index));
  }
  assert.equal(sc()?.phase, "collecting", "a detached P1 breaks full assembly after the telemetry grace");
  assert.equal(sc()?.queuedFresh, eventCount - 1);
  assert.equal(sc()?.queued, eventCount - 1, "the three intact follower links do not vanish when the head detaches");
  assert.equal(sc()?.drivers.find(row => row.id === id(0))?.state, "catch-up");
  assert(sc()?.drivers.filter(row => row.id !== id(0)).every(row => row.state === "follow"));
  const scEpochNow = scEpoch(), scRace = state().raceId;
  const detached = sc().drivers.find(row => row.id === id(0));
  assert(Number.isFinite(detached.deltaS), "an on-track unqueued leader gets a numeric catch-up Delta");
  const compactSc = () => telemetry.filter(p => p.t === "pitwall-pace-grid" && p.flag === "sc" &&
    p.raceId === scRace && p.startedAt === scEpochNow && p.at === clock);
  const publicSc = () => frames.filter(f => f.type === "timing" && f.flag === "sc" && f.serverTime === clock);
  const begin = performance.now(), compactBefore = compactSc().length, timingBefore = publicSc().length;
  await delay(1000);
  const elapsed = performance.now() - begin;
  const gridSc = compactSc().slice(compactBefore), timingSc = publicSc().slice(timingBefore);
  const ratesHz = { runner: +(gridSc.length * 1000 / elapsed).toFixed(2), watch: +(timingSc.length * 1000 / elapsed).toFixed(2) };
  assert(Object.values(ratesHz).every(hz => hz >= 18 && hz <= 29), `SC catch-up socket rates: ${JSON.stringify(ratesHz)}`);
  for (const rows of [gridSc.at(-1).rows, timingSc.at(-1).safetyCar.drivers]) {
    assert.equal(rows.length, eventCount);
    assert.equal(rows.find(row => row.id === id(0)).deltaS, detached.deltaS);
    assert(rows.filter(row => row.id !== id(0)).every(row => row.deltaS === null), "SC Delta applies only while catching the queue");
  }
  proof.cases.catchUpDelta = { ratesHz, signedDeltaS: detached.deltaS, catchUpOnly: true, matchingEpoch: true };
  // A follower with an invalid direct predecessor may only survive as last-known telemetry briefly.
  for (let i = 0; i < 8; i++) {
    const leader = unwrapNear(sc().pose.s - 54, distances[0]);
    const field = indexes.map(index => leader - 14 * index);
    await power(field, { patch: { 1: { pos: onCircuit(field[1]).pos.map((p, j) => p + (j === 1 ? 25 : 0)) } } });
  }
  assert.equal(sc()?.queuedFresh, eventCount - 3);
  assert.equal(sc()?.queued, eventCount - 3, "broken predecessor links do not stay confirmed indefinitely");
  proof.cases.independentQueueLinks = { headDetachedKeptFollowers: eventCount - 1, dropsInvalidPredecessor: true };
  for (let i = 0; i < 5 && sc()?.queued !== eventCount; i++) {
    const leader = unwrapNear(sc().pose.s - 9, distances[0]);
    await power(indexes.map(index => leader - 14 * index));
  }
  assert.equal(sc()?.queued, eventCount, "realignment restores the full queue");
  const tail = distances.at(-1);
  for (let i = 0; i < 22 && sc()?.queued === eventCount; i++) {
    const leader = unwrapNear(sc().pose.s - 9, distances[0]);
    await power(indexes.map(index => index === eventCount - 1 ? tail : leader - 14 * index));
  }
  assert.equal(sc().queued, eventCount - 1, "a real growing gap expires only the absent member");
  assert(sc()?.canCallIn && sc().route === "track", "the steward can recall a safely merged SC with the tail still out");
  const chase = sc().drivers.find(d => d.id === id(eventCount - 1));
  assert.equal(chase?.state, "catch-up");
  assert(chase.gapM > 38 && chase.targetKmh > 70);
  proof.cases.queueGrace = { oneBadLeaderPoseKept: eventCount, afterTailDropped: sc().queued, chaseGapM: chase.gapM, chaseTargetKmh: chase.targetKmh };

  const epoch = scEpoch(), queuedRevision = state().revision, staleRevision = queuedRevision - 1;
  assert(epoch != null, "the authorized safety-car lifecycle has its own epoch");
  const wrongEpoch = typeof epoch === "number" ? epoch + 1 : `${epoch}-other`;
  const recall = { mode: "in-this-lap", liveRevision: staleRevision };
  assert.throws(() => command("live-safety-car", recall), { status: 409 }, "an old client without scope retains exact revision checking");
  assert.throws(() => command("live-safety-car", { ...recall, safetyCarEpoch: wrongEpoch }), { status: 409 }, "a stale revision cannot cross SC epochs");
  assert.throws(() => command("live-safety-car", { ...recall, liveRevision: queuedRevision, safetyCarEpoch: wrongEpoch }),
    { status: 409 }, "an explicit wrong epoch is rejected even on a fresh revision");
  assert.throws(() => command("live-safety-car", { ...recall, safetyCarEpoch: epoch, raceId: "different-race" }),
    { status: 409 }, "SC epoch never authorizes the wrong race");
  command("live-safety-car", { ...recall, safetyCarEpoch: epoch });
  assert.equal(sc()?.phase, "in-this-lap");
  assert.equal(sc()?.lights, "off");
  assert.equal(state().flag, "sc");
  assert.throws(() => command("live-safety-car", { ...recall, safetyCarEpoch: epoch }), { status: 409 },
    "matching epoch still revalidates transitions against the current phase");
  proof.cases.scopedCommands = { legacyStaleRefused: true, sameEpochStaleRecallAccepted: true, wrongEpochRefused: true,
    wrongRaceRefused: true, currentPhaseRevalidated: true };
  proof.cases.manualRecallBeforeFullQueue = { queued: eventCount - 1, total: eventCount, acceptedWithTailOut: true };
  assert.equal(sc()?.route, "track");
  const guard = sc().drivers.find(d => d.id === normal.at.leader);
  assert(guard && Number.isFinite(guard.targetKmh) && guard.targetKmh < 180,
    "with lights off P1 may create a gap, and still has a closing cap until the SC peels into pit lane");
  assert(sc().canCancelIn, "an early call-in can still be cancelled before entering the pit lane");
  control("cancel-in");
  assert.equal(sc()?.lights, "amber");
  assert.equal(state().flag, "sc");
  assert(sc().canCallIn, "cancellation restores call-in once the same queue is in place");
  control("in-this-lap");
  proof.cases.cancelIn = true;
  if (tapeFile) captureMarshal("sc-before-physical-entry", await until(() => frames.findLast(f => f.flag === "sc" &&
    f.safetyCar?.phase === "in-this-lap" && f.safetyCar.route === "track" &&
    f.panelSignals?.length === panelCount && f.panelSignals.every(p => p.flag === "sc")), "pre-entry SC panels"));

  // Roll until the SC commit point, naturally remaining behind it. The crew
  // continues past pit entry at race speed, so its own timing line is separate.
  const lapBase = Math.floor(Math.max(0, distances[0]) / L) * L;
  let leaderAt = distances[0], separated = false, entryGreenAt = null;
  for (let i = 0; i < 1250 && !separated; i++) {
    const current = sc();
    assert(current, "SC restriction persists while any uncleared car is on circuit");
    if (current.phase === "in-this-lap" && current.route === "track") {
      assert(signedStep(wrap(distances[0]), current.pose.s) <= 5, "P1 stays behind the on-track SC while lamps are off");
    }
    const target = unwrapNear(current.pose?.s ?? track.exitS, leaderAt + 14) - 14;
    const wrapNear = current.phase === "restart" ? 16 : signedStep(wrap(target), wrap(leaderAt));
    // Reserve enough on-track distance for the complete optical hold at 20 km/h.
    // The separate local slow-car warning can intentionally override a green lamp.
    const leadAnchor = lapBase + L - (tapeFile ? 190 : 17);
    leaderAt = Math.min(leadAnchor, Math.max(leaderAt, leaderAt + Math.min(16, Math.max(0, wrapNear))));
    await power(indexes.map(i => leaderAt - 16 * i));
    if (current.phase === "in-this-lap" && current.route === "track") {
      if (sc()?.route === "track") {
        assert(!frames.some(frame => frame.safetyCar?.phase === "in-this-lap" && frame.safetyCar?.route === "track" &&
          greenPanels(frame) === panelCount), "a call-in command alone never starts the green display");
      } else if (entryGreenAt == null) {
        assert.equal(sc()?.route, "enter", "actual SC pit entry is the first transition after track mode");
        entryGreenAt = clock;
        const frame = await until(() => frames.find(f => f.serverTime === entryGreenAt && f.safetyCar?.route === "enter" &&
          greenPanels(f) === panelCount), "green panels at actual SC pit entry");
        assert.equal(frame.flag, "sc", "entry lights never lift the individual no-passing rules before a racing crossing");
        captureMarshal("sc-physical-entry-all-green", frame);
      }
    }
    separated = leaderAt >= leadAnchor - .2 && sc()?.phase === "restart";
    if (leaderAt >= leadAnchor - .2 && !separated && i % 14 === 0) {
      // Keep fresh, real near-line poses during the safety car's pit transfer.
      await power(distances);
    }
  }
  assert(separated, "safety car actually leaves the track before the racing restart");
  assert(Number.isFinite(entryGreenAt), "observed actual pit entry starts the 30-second lights, before the leader line");
  const beforeExit = entryGreenAt + 29_999;
  if (tapeFile) {
    // Keep the field moving at the warning threshold and short of S0. This
    // isolates the independent timer without creating a slow-car yellow zone.
    assert(clock <= beforeExit, "movement to the hold point fits inside the marshal timer");
    while (clock < beforeExit) {
      const step = Math.min(900, beforeExit - clock);
      await power(distances.map(distance => distance + step * 20 / 3600), { step, speed: 20 });
    }
    assert(distances[0] < lapBase + L, "the rolling field remains upstream of S0");
    captureMarshal("sc-one-ms-before-green-expires", await until(() => frames.find(f => f.serverTime === beforeExit &&
      f.flag === "sc" && greenPanels(f) === panelCount), "last millisecond of green while raw SC"));
    await power(distances.map(distance => distance + 20 / 3600), { step: 1, speed: 20 });
    captureMarshal("sc-green-expired-without-leader-crossing", await until(() => frames.find(f => f.serverTime === beforeExit + 1 &&
      f.flag === "sc" && f.allGreenUntil === null && f.panelSignals?.length === 0), "greens expire while the race remains under SC"));
  }
  const sEnd = lapBase + L;
  const beforeLine = indexes.map(i => sEnd - 10 - 14 * i);
  await power(beforeLine.map((d, i) => i === 0 ? sEnd - 155 : d));
  await power(beforeLine.map((d, i) => i === 0 ? sEnd + 7 : d));
  assert.equal(state().flag, "sc", "a 160 m packet jump across timing cannot trigger green");
  await power(beforeLine, { patch: { 0: { pos: onCircuit(sEnd - 10).pos.map((p, i) => p + (i === 1 ? 25 : 0)) } } });
  await power(beforeLine.map((d, i) => i === 0 ? sEnd + 7 : d));
  assert.equal(state().flag, "sc", "an off-road sample cannot authorize a crossing");
  await power(beforeLine);
  assert.equal(state().flag, "sc", "the field remains under SC before its valid crossing");
  await power(beforeLine.map((v, i) => i === 0 ? sEnd + 7 : v));
  await until(() => state().flag === "green", "leader actually crosses and publishes green");
  assert(sc()?.drivers.find(d => d.id === id(0))?.cleared, "leader is individually released");
  assert(sc()?.drivers.slice(1).every(d => !d.cleared), "three followers stay under no-pass until their own crossing");
  const crossingOrder = [id(0)];
  for (let i = 1; i < eventCount; i++) {
    const next = distances.slice(); next[i] = sEnd - 9;
    await power(next);
    assert(sc()?.drivers.find(d => d.id === id(i))?.cleared !== true);
    next[i] = sEnd + 7;
    await power(next);
    if (i < eventCount - 1) assert(sc()?.drivers.find(d => d.id === id(i))?.cleared);
    crossingOrder.push(id(i));
  }
  await until(() => sc() === null, "final car clears and consumes the SC procedure");
  if (!tapeFile) {
    assert(clock <= beforeExit, "fixture finishes all physical crossings before the initial lighting timer expires");
    while (clock < beforeExit) await power(distances, { step: Math.min(8_000, beforeExit - clock) });
    await until(() => frames.some(f => f.serverTime === beforeExit && greenPanels(f) === panelCount), "SC entry lights still green before 30 seconds");
    await power(distances, { step: 1 });
    await until(() => frames.some(f => f.serverTime === beforeExit + 1 && greenPanels(f) === 0), "SC greens expire from entry, without restarting at the leader line");
  } else {
    captureMarshal("sc-cleared-after-later-leader-crossing", await until(() => frames.findLast(f => f.serverTime === clock &&
      f.flag === "green" && f.allGreenUntil === null && greenPanels(f) === 0), "a later leader crossing never re-arms expired panels"));
  }
  proof.cases.release = { crossingOrder, leaderGreenBeforeFollowers: true, rejectsPositionJump: true, rejectsOffRoad: true,
    greenPanelWindow: { entryGreenAt, panelCount, holdMs: beforeExit + 1 - entryGreenAt, independentlyTimed: true } };
  proof.cases.recallGuard = { leader: normal.at.leader, closingTargetKmh: guard.targetKmh, aheadUntilPeel: true };

  control("deploy");
  assert.equal(state().flag, "sc");
  const redEpoch = scEpoch(), redRevision = state().revision - 1;
  assert(redEpoch != null && redEpoch !== epoch, "a new deployment gets a fresh epoch");
  assert.throws(() => command("live-flag", { flag: "red", liveRevision: redRevision, safetyCarEpoch: epoch }), { status: 409 });
  assert.throws(() => command("live-flag", { flag: "red", liveRevision: redRevision }), { status: 409 });
  command("live-flag", { flag: "red", liveRevision: redRevision, safetyCarEpoch: redEpoch });
  assert.equal(state().flag, "red");
  assert.equal(sc(), null, "red interrupts and clears the SC entity and per-driver restrictions immediately");
  await until(() => frames.some(f => f.flag === "red" && f.safetyCar === null), "public red suppresses SC");
  assert.throws(() => control("in-this-lap"), { status: 409 });
  proof.cases.redInterrupts = true;
  proof.cases.scopedRed = { staleMatchingEpochAccepted: true, wrongEpochRefused: true };

  // P1 is a lap ahead in classification yet is physically 65 m behind the SC.
  // Only AI 02 sits between them, making it eligible for a deliberately scoped wave-by.
  await start(8, L + track.exitS - 235);
  control("deploy");
  for (let i = 0; i < 200 && !sc()?.canWaveBy; i++) {
    if (sc()?.phase === "deployed") { await power(leadToMerge(sc())); continue; }
    const nose = sc().pose.s;
    await power([unwrapNear(nose - 65, distances[0]), wrap(nose - 8), unwrapNear(nose - 79, distances[2]), unwrapNear(nose - 93, distances[3])]);
  }
  assert(sc()?.canWaveBy);
  assert.equal(sc()?.leader, id(0));
  const waveRankBefore = indexes.slice().sort((a, b) => distances[b] - distances[a]).map(id);
  await until(() => frames.some(x => x.flag === "sc" && x.drivers.map(d => d.id).join() === waveRankBefore.join()),
    "public timing reflects existing race order before wave-by");
  control("wave-by");
  assert.deepEqual(sc()?.waveBy, [id(1)]);
  assert.equal(sc()?.drivers.find(d => d.id === id(1))?.state, "wave-by");
  assert(sc()?.drivers.filter(d => d.id !== id(1)).every(d => d.state !== "wave-by"));
  assert.throws(() => control("wave-by"), { status: 409 }, "a wave-by already in progress cannot be duplicated");
  const publicWave = await until(() => frames.find(x => x.safetyCar?.waveBy.includes(id(1))), "public wave-by attached to specific driver");
  assert.deepEqual(publicWave.drivers.map(d => d.id), waveRankBefore, "a wave-by permit alone does not rewrite classification");
  for (let i = 0; i < 25 && sc()?.waveBy.length; i++) {
    const nose = sc().pose.s;
    await power([unwrapNear(nose - 65, distances[0]), distances[1] + 22, unwrapNear(nose - 79, distances[2]),
      unwrapNear(nose - 93, distances[3])], { speed: 145 });
  }
  assert.deepEqual(sc()?.waveBy, [], "explicit permission is consumed after physical SC clearance");
  proof.cases.waveBy = { allowed: id(1), excludesLeader: true, consumedOnPass: true, classificationUnchanged: true };

  const last = await collect(2, L + track.exitS - 235);
  assert(last.at.phase === "finish" || last.at.canCallIn);
  if (last.at.phase !== "finish") control("in-this-lap");
  assert.equal(sc()?.phase, "finish", "last lap has the separate safety-car finish procedure");
  assert.notEqual(state().flag, "green");
  assert(sc()?.drivers.every(d => !d.cleared), "last-lap safety-car finish does not lift the no-passing restriction");
  const finishAt = 2 * L;
  for (let i = 0; i < Math.ceil(L / 12.5) + 20 && distances.at(-1) < finishAt; i++) {
    const next = distances.map(d => d + 12.5);
    const patch = Object.fromEntries(next.flatMap((d, index) => d >= finishAt ? [[index, { time: (state().elapsedMs + 450) / 1000,
      laps: 2, best: 85000, basePenalty: 0 }]] : []));
    await power(next, { patch });
    if (state().phase !== "finished") assert.notEqual(state().flag, "green", "no restart green before the checkered flag");
  }
  await until(() => state().phase === "finished", "all cars finish under the final lap SC procedure");
  assert(!sc()?.pose, "no frozen SC graphic after all verified cars are classified");
  assert.deepEqual(state().results.rows.map(r => r.peer), indexes.map(id), "checkered flag preserves SC queue and scores no SC vehicle");
  assert.deepEqual(saved.results.rows.map(r => r.peer), indexes.map(id), "durable results contain racing drivers only");
  assert(!frames.some(frame => greenPanels(frame) === panelCount), "finishing behind the SC never activates a resume display");
  proof.cases.lastLap = { phase: "finish", noGreen: true, noOvertaking: true, archived: eventCount };
  // Capture a VSC deployment directly from the same native authority trace for the short layout.
  await start(8);
  command("live-flag", { flag: "vsc" });
  const vscPanels = await until(() => frames.findLast(f => f.flag === "vsc" && f.panelSignals?.length === panelCount &&
    f.panelSignals.every(p => p.flag === "vsc")), "all short-layout panels show the authoritative VSC deployment");
  captureMarshal("vsc-deployed", vscPanels);
  proof.cases.vscPanelDeployment = { count: panelCount, source: "actual loopback spectator WebSocket" };
  proof.ok = true;
  if (tapeFile) await writeFile(tapeFile, JSON.stringify(tape, null, 2) + "\n");
} catch (error) {
  proof.error = String(error.stack || error.message);
  proof.last = { clock, distances, flag: state()?.flag, sc: sc(), snapshots: frames.slice(-5).map(x => ({ flag: x.flag, sc: x.safetyCar?.phase })) };
  process.exitCode = 1;
} finally {
  for (const ws of allSockets) ws.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
  proof.archiveSha256 = releaseArchiveSha256(release);
await writeFile(reportFile, JSON.stringify(proof, null, 2));
}
console.log(JSON.stringify(proof));
