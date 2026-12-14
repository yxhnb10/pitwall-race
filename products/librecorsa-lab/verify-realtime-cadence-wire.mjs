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
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { releaseArchiveSha256 } from "./racewall/release-archive.mjs";

if (!process.argv[2]) throw Error("Usage: node verify-realtime-cadence-wire.mjs <release> [report.json]");
const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "realtime-cadence-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "sepang_practice", track = layouts[trackId];
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, trackId, mode: "drill", name: "24-car live cadence", race: { ...defaults.race, opponents: 24 },
} };
const ids = Array.from({ length: 24 }, (_, i) => "ai_" + (i + 1));
let offset = 0;
const now = () => Date.now() + offset;
const relay = createRaceRelay(wire, { event: () => event, layouts, now });
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
server.on("upgrade", (request, stream, head) => {
  if (!relay.upgrade(request, stream, head, new URL(request.url, origin), origin)) stream.destroy();
});

const sockets = [];
const timers = [];
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], p50: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.floor(sorted.length * .95)], max: sorted.at(-1) };
};
const gaps = rows => stats(rows.slice(1).map((row, i) => Math.round(row.at - rows[i].at)));
const rates = (rows, begin, end) => +(rows.length / ((end - begin) / 1000)).toFixed(2);
async function until(test, label, limit = 2200) {
  const begin = performance.now();
  for (; performance.now() - begin < limit; await delay(7)) if (test()) return;
  throw Error("Timed out: " + label);
}
function connect(route) {
  const ws = new wire.WebSocket(origin.replace("http:", "ws:") + route, { origin });
  sockets.push(ws);
  ws.on("error", () => {});
  const json = [], poses = [], memory = new wire.StateInfoMemory();
  ws.on("message", (body, binary) => {
    const at = performance.now(), bytes = body.length;
    if (!binary) { json.push({ at, bytes, body: JSON.parse(body) }); return; }
    const field = new Map();
    for (let i = 0; i < bytes;) {
      const count = body.readUInt16LE(i);
      const decoded = wire.decodeState(body.subarray(i + 2, i + 2 + count), memory);
      assert(decoded.ok);
      if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
      field.set(decoded.packet.peerId, decoded.packet);
      i += count + 2;
    }
    poses.push({ at, bytes, field });
  });
  return { ws, json, poses, send: body => ws.send(JSON.stringify(body)) };
}

const proof = { ok: false, environment: "24 AI seats, actual localhost WebSockets, scheduled source fixture, not WAN or browser frame rate" };
try {
  const code = watchCode(event), route = "/api/race-broadcast?code=" + code;
  const timing = connect(route + "&timing=1"), watch = connect(route);
  await until(() => timing.json.length && watch.json.length, "immediate viewer bootstrap");
  await delay(1100);
  const idle = timing.json.filter(x => x.body.type === "timing" && x.body.phase === "lobby");
  assert(idle.length >= 2 && idle.length <= 4, "lobby receives periodic low-frequency snapshots");
  assert(gaps(idle.slice(1)).min >= 360, "idle updates stay off the active timer cadence");
  const params = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: "2" });
  const runner = connect("/api/race-session?" + params);
  await until(() => runner.json.some(p => p.body.t === "drill" && p.body.room.broadcastActive), "runner activated");
  runner.send({ t: "drill-ready", count: ids.length });
  await until(() => relay.inspect().drivers.every(d => d.ready), "24 grid seats ready");
  const previous = relay.inspect();
  relay.command({ action: "live-start", liveRevision: previous.revision, raceId: previous.raceId }, "Cadence verifier");
  const start = relay.inspect();
  offset = start.startsAt - Date.now() + 1500;
  const base = ids.map((id, index) => ({ id, index, ...track.samples.find(row => row.s >= 450 + 3 * index) }));

  function sendTiming(seq) {
    const cars = base.map(({ index, s, p }) => ({ grid: index + 1, dist: 200 + index * 8 + seq * 3.37,
      speed: 120 + seq * 1.7 + index * 1.23, pos: p, s, hazard: false, forward: true,
      retired: false, time: null, laps: null, best: null, basePenalty: 0, limited: false, vscCapMs: null }));
    const bytes = Buffer.from(JSON.stringify({ t: "drill-frame", id: start.raceId, cars }));
    runner.ws.send(bytes, { binary: false });
    return bytes.length;
  }
  function sendPoses(seq, timestampMs = now()) {
    let bytes = 0;
    for (const { id, index, s, p } of base) {
      const packet = { peerId: id, driverCode: "AI", teamColorHex: "#ffffff", vehicle: "lc26", trackId,
        timestampMs, seq, pos: p, speedKmh: 160 + index + seq / 5,
        trackS: s, quat: [0, 0, 0, 1], linVel: [0, 0, 43], angVel: [0, 0, 0], steerAngle: 0,
        wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0,
        race: { id: start.raceId, dist: 200 + index * 8 + seq * 2, fin: null, best: null } };
      const body = wire.encodeState(packet, wire.stateInfoJson(packet));
      bytes += body.byteLength;
      runner.ws.send(body);
    }
    return bytes;
  }
  let timingSeq = 0, poseSeq = 0;
  const outgoingTiming = [], outgoingPose = [];
  timers.push(setInterval(() => outgoingTiming.push({ at: performance.now(), bytes: sendTiming(++timingSeq) }), 100));
  timers.push(setInterval(() => outgoingPose.push({ at: performance.now(), bytes: sendPoses(++poseSeq) }), 60));
  await until(() => watch.poses.some(x => x.field.size === 24) && timing.json.some(x => x.body.drivers?.every(d => d.speed > 0)),
    "drill publishes complete live timing and poses");
  const begin = performance.now();
  const processStart = performance.eventLoopUtilization();
  await delay(3570);
  const end = performance.now();
  const busy = performance.eventLoopUtilization(processStart);
  timers.splice(0).forEach(clearInterval);
  const inside = rows => rows.filter(x => x.at >= begin && x.at <= end);
  const timingRows = inside(timing.json).filter(x => x.body.type === "timing");
  const poseRows = inside(watch.poses);
  const incomingTiming = inside(outgoingTiming), incomingPose = inside(outgoingPose);
  const timingHz = rates(timingRows, begin, end), poseHz = rates(poseRows, begin, end);
  const changed = new Set(timingRows.map(x => x.body.drivers.find(d => d.id === ids[0]).speed));
  const sourcePoseHz = rates(incomingPose, begin, end);
  const poseGapsMs = gaps(poseRows);
  const poseDeliveryFraction = poseRows.length / incomingPose.length;
  proof.observation = { timingHz, poseHz, sourcePoseHz, poseDeliveryFraction: +poseDeliveryFraction.toFixed(3),
    poseGapsMs, sourcePoseGapsMs: gaps(incomingPose), freshTimingSamples: changed.size,
    localEventLoopUtilization: +busy.utilization.toFixed(4) };
  assert(timingHz >= 10 && timingHz <= 14, `normal live timing cadence: ${timingHz}`);
  // The local runner and relay share a host with the browser QA. Require real
  // improvement and timely delivery of new poses, accounting for its observed
  // input timer rather than demanding output frames the source never sent.
  assert(sourcePoseHz >= 13 && poseHz >= 12 && poseHz <= 18 && poseDeliveryFraction >= .82 &&
    poseGapsMs.p50 <= 77 && poseGapsMs.p95 <= 175, `full field pose cadence: ${poseHz} from ${sourcePoseHz}`);
  assert(changed.size >= 30, `timing carries accepted newest source states: ${changed.size}`);
  assert(timingRows.every(x => x.body.drivers.length === 24));
  assert(poseRows.filter(x => x.field.size === 24).length >= poseRows.length * .9);
  assert.equal(timing.poses.length, 0, "timing subscribers never receive 3D motion packets");
  assert(runner.json.filter(x => x.at >= begin && x.body.t === "drill").length <= 1,
    "continuous green telemetry does not re-send full config/control");

  // Real relay anti-spam: an immediate second scoring frame is dropped; the
  // 24-car runner may burst at most 21 full visual batches in one second.
  await delay(110);
  sendTiming(70);
  sendTiming(71);
  runner.send({ t: "drill-ping", at: 9001 });
  await until(() => runner.json.some(p => p.body.t === "drill-pong" && p.body.at === 9001), "timing flood processed");
  assert.equal(relay.inspect().drivers.find(row => row.id === ids[0]).speed, 239);
  offset += 1250;
  const burstStart = now(), posesBeforeBurst = watch.poses.length;
  for (let i = 1; i <= 23; i++) sendPoses(110 + i, burstStart + i);
  runner.send({ t: "drill-ping", at: 9002 });
  await until(() => runner.json.some(p => p.body.t === "drill-pong" && p.body.at === 9002), "pose flood processed");
  await until(() => watch.poses.slice(posesBeforeBurst).some(p => p.field.size === 24), "latest permitted pose batch delivered");
  const burstFinal = watch.poses.slice(posesBeforeBurst).findLast(p => p.field.size === 24);
  assert(ids.every((id, i) => Math.abs(burstFinal.field.get(id).speedKmh - (186.2 + i)) < .11));

  // Run an authentic red queue and recovery. Compare each subscriber's stream
  // with the same accepted AI motion instead of replaying presentation fields.
  const command = (action, options = {}) => {
    const live = relay.inspect();
    return relay.command({ action, liveRevision: live.revision, raceId: live.raceId, ...options }, "Cadence verifier");
  };
  const pitQueue = ids.map((_, index) => {
    const m = track.end - 12 - 8 * index;
    const lane = track.lane.find(row => m >= row.at && m <= row.at + row.length);
    assert(lane && m >= track.start && m <= track.end, "every AI is parked inside the authored pit lane");
    const f = (m - lane.at) / lane.length;
    return { grid: index + 1, dist: 200 - index * 8, speed: 0,
      pos: [lane.a + lane.dx * f, lane.y + lane.dy * f, lane.b + lane.dz * f], s: track.exitS - 15,
      forward: [lane.dx / lane.length, lane.dz / lane.length], hazard: false,
      retired: false, time: null, laps: null, best: null, basePenalty: 0, limited: false, vscCapMs: null };
  });
  let marker = 10_000;
  async function sendPaceRows(cars) {
    const at = ++marker;
    runner.send({ t: "drill-frame", id: start.raceId, cars });
    runner.send({ t: "drill-ping", at });
    await until(() => runner.json.some(packet => packet.body.t === "drill-pong" && packet.body.at === at), "neutral pace frame passes through the runner socket");
  }
  command("live-flag", { flag: "red" });
  const frozen = relay.inspect().elapsedMs;
  await sendPaceRows(pitQueue);
  await until(() => relay.inspect().restart?.canRelease, "24 actual parked AI race positions");
  command("live-restart", { restartMethod: "rolling" });
  const authorizedRelease = relay.inspect().resumeAt;
  assert(Number.isFinite(authorizedRelease));
  assert.equal(relay.inspect().restart.pitKmh, 80);
  for (let i = 0; i <= 10; i++) {
    offset += 1000;
    await sendPaceRows(pitQueue);
  }
  await until(() => relay.inspect().flag === "formation", "the broadcast race actually progresses into rolling formation");
  const laneM = track.end + 6;
  const lane = track.lane.find(row => laneM >= row.at && laneM <= row.at + row.length);
  assert(lane);
  const laneF = (laneM - lane.at) / lane.length;
  offset += 200;
  await sendPaceRows([{ ...pitQueue[0], pos: [lane.a + laneF * lane.dx, lane.y + laneF * lane.dy, lane.b + laneF * lane.dz] }, ...pitQueue.slice(1)]);
  let leaderS = track.exitS + 380;
  function roadPose(s, speed) {
    const next = track.samples.findIndex(row => row.s >= s);
    assert(next > 0);
    const a = track.samples[next - 1], b = track.samples[next], f = (s - a.s) / (b.s - a.s);
    const dx = b.p[0] - a.p[0], dz = b.p[2] - a.p[2], norm = Math.hypot(dx, dz);
    return { ...pitQueue[0], s, speed, pos: a.p.map((n, i) => n + f * (b.p[i] - n)), forward: [dx / norm, dz / norm] };
  }
  const leader = ids[0], parked = ids[1];
  const activeGrid = row => row.body.t === "pitwall-pace-grid" && row.body.flag === "formation" && row.body.raceId === start.raceId;
  const activeView = row => row.body.type === "timing" && row.body.flag === "formation" && row.body.raceId === start.raceId;
  const latest = (channel, predicate, property, id) => channel.json.findLast(predicate)?.body[property].find(driver => driver.id === id);
  const confirmedLeader = row => Number.isFinite(row?.deltaS) && row.targetKmh > 100 && row.pit === false;
  offset += 450;
  await sendPaceRows([roadPose(leaderS, 154), ...pitQueue.slice(1)]);
  await until(() => confirmedLeader(latest(runner, activeGrid, "rows", leader)), "AI runner receives a numeric formation target above 100 km/h");
  const formationStart = performance.now();
  for (let i = 0; i < 12; i++) {
    await delay(110);
    leaderS += 154 / 3.6 * .11;
    await sendPaceRows([roadPose(leaderS, 154), ...pitQueue.slice(1)]);
  }
  await delay(80);
  const formationEnd = performance.now();
  const onFormation = (channel, predicate) => channel.json.filter(row => row.at >= formationStart && row.at <= formationEnd && predicate(row));
  const runnerGrid = onFormation(runner, activeGrid), watchFrames = onFormation(watch, activeView), timerFrames = onFormation(timing, activeView);
  const formationRates = Object.fromEntries(Object.entries({ runner: runnerGrid, watch: watchFrames, timing: timerFrames })
    .map(([key, values]) => [key, rates(values, formationStart, formationEnd)]));
  for (const [channel, hz] of Object.entries(formationRates)) assert(hz >= 18 && hz <= 29, `${channel} formation cadence: ${hz} Hz`);
  assert(runnerGrid.every(row => row.body.rows.length === 24));
  assert(runnerGrid.every(row => row.body.startedAt === runnerGrid[0].body.startedAt && row.body.startedAt >= authorizedRelease),
    "formation grid packets share the fresh release epoch");
  const numerical = runnerGrid.map(row => row.body.rows.find(driver => driver.id === leader));
  assert(numerical.every(confirmedLeader));
  const uniqueDelta = new Set(numerical.map(row => row.deltaS)), uniqueTargets = new Set(numerical.map(row => row.targetKmh));
  assert(uniqueDelta.size >= 3 && uniqueTargets.size >= 2, "updating AI motion produces varying Delta and reference speed");
  const expected = relay.inspect().drivers.find(driver => driver.id === leader);
  assert(Number.isFinite(expected?.redDeltaS) && expected.redTargetKmh > 100);
  const eqRunner = () => {
    const row = latest(runner, activeGrid, "rows", leader);
    return row?.deltaS === expected.redDeltaS && row.targetKmh === expected.redTargetKmh;
  };
  const eqView = channel => {
    const row = latest(channel, activeView, "drivers", leader);
    return row?.redDeltaS === expected.redDeltaS && row.redTargetKmh === expected.redTargetKmh;
  };
  await until(() => eqRunner() && eqView(watch) && eqView(timing), "identical authoritative formation Delta in all three views");
  assert.equal(latest(runner, activeGrid, "rows", parked).pit, true);
  assert.equal(latest(runner, activeGrid, "rows", parked).deltaS, null);
  assert.equal(latest(watch, activeView, "drivers", parked).redPit, true);
  assert.equal(latest(timing, activeView, "drivers", parked).redDeltaS, null);
  assert.equal(relay.inspect().elapsedMs, frozen, "the race clock stays stopped during formation");
  proof.formation = { sameAuthoritativeDelta: true, siblingPitDelta: null, pitLimitKmh: 80, frozenRaceClock: true,
    ratesHz: formationRates, uniqueDeltaSamples: uniqueDelta.size, targetsKmh: [...uniqueTargets],
    runnerFieldSize: runnerGrid[0].body.rows.length };

  const measure = rows => ({ count: rows.length, rateHz: rates(rows, begin, end), gapsMs: gaps(rows),
    payloadBytes: stats(rows.map(x => x.bytes)), bytesPerSecond: Math.round(rows.reduce((sum, x) => sum + x.bytes, 0) * 1000 / (end - begin)) });
  Object.assign(proof, { ok: true, participants: ids.length, intervalMs: Math.round(end - begin),
    idleTimingGapsMs: gaps(idle.slice(1)), uplinkTiming: measure(incomingTiming), uplinkPose: measure(incomingPose),
    viewerTiming: measure(timingRows), viewerPose: measure(poseRows), freshTimingSamples: changed.size,
    timingOnlyBinaryFrames: timing.poses.length, localEventLoopUtilization: +busy.utilization.toFixed(4),
    limits: { rapidSecondTimingFrameDropped: true, burstPoseBatchesAllowed: 21, burstPoseBatchesSubmitted: 23 } });
} finally {
  timers.splice(0).forEach(clearInterval);
  for (const ws of sockets) ws.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
  proof.archiveSha256 = releaseArchiveSha256(release);
await writeFile(report, JSON.stringify(proof, null, 2) + "\n");
}
console.log(JSON.stringify(proof));
