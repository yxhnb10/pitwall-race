import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { trackMiniLayout } from "./racewall/live-timing.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "drill-field-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
let clock = 1_861_480_800_000;
const control = createRaceControl({ now: () => clock });
const relay = control.attachRelay(wire, layouts);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  if (!await control.manage(req, res, url) && !control.public(req, res, url)) res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const results = {};

const until = async (check, label) => {
  for (let i = 0; i < 200; i++) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  throw Error("Timed out: " + label);
};
async function get(route) {
  const response = await fetch(origin + route);
  assert.equal(response.status, 200);
  return response.json();
}
async function post(action, data = {}, status = 200) {
  const { event, live, csrf } = await get("/api/racecontrol");
  const response = await fetch(origin + "/api/racecontrol", { method: "POST", headers: {
    "content-type": "application/json", "x-race-control-token": csrf, origin,
  }, body: JSON.stringify({ action, revision: event?.revision ?? 0, liveRevision: live?.revision, raceId: live?.raceId, ...data }) });
  const payload = await response.json();
  assert.equal(response.status, status, payload.error);
  return payload;
}
function publish(mode, opponents, status = 200, session = {}) {
  const race = { ...defaults.race, opponents, ...session.race };
  return post("publish", { preset: { ...defaults, ...session, name: "满编演练回归", mode, race } }, status);
}
function socket(route) {
  const ws = new wire.WebSocket(origin.replace("http:", "ws:") + route, { origin });
  const messages = [], poses = new Map(), memory = new wire.StateInfoMemory();
  ws.on("error", () => {});
  ws.on("message", (raw, binary) => {
    if (!binary) return messages.push(JSON.parse(raw));
    for (let offset = 0; offset < raw.length;) {
      const length = raw.readUInt16LE(offset);
      const decoded = wire.decodeState(raw.subarray(offset + 2, offset + 2 + length), memory);
      assert(decoded.ok);
      if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
      poses.set(decoded.packet.peerId, decoded.packet);
      offset += 2 + length;
    }
  });
  sockets.push(ws);
  return { ws, messages, poses, send: msg => ws.send(JSON.stringify(msg)) };
}

try {
  const settings = (await get("/api/racecontrol")).defaults;
  assert.deepEqual([settings.drillOpponents, settings.maxDrillOpponents, settings.race.opponents], [24, 24, 5]);
  for (const value of [0, 1, 25, 3.5, null, "24"]) assert.match((await publish("drill", value, 400)).error, /2–24/);
  await publish("solo", 12, 400);
  for (const value of [1, 5, 11]) assert.equal((await publish("solo", value)).event.preset.race.opponents, value);
  const human = await publish("multiplayer", 24);
  assert.equal(human.event.preset.race.opponents, 0);
  assert.equal(human.live.maxDrivers, 24);
  assert.equal(human.live.drivers.length, 0);
  const small = await publish("drill", 2);
  assert.equal(small.live.drivers.length, 2);
  const qualifying = await publish("drill", undefined, 200, { sessionType: "qualifying", segment: "Q2", durationMinutes: 12 });
  assert.equal(qualifying.live.drivers.length, 24);
  assert.equal(qualifying.live.segment, "Q2");
  const timedRunner = socket("/api/race-session?" + new URLSearchParams({ event: qualifying.event.code, peer: "peer_ai_runner",
    token: randomBytes(18).toString("hex"), v: wire.PROTOCOL_VERSION, pv: "2" }));
  await until(() => timedRunner.messages.some(m => m.t === "drill"), "timed runner connected");
  timedRunner.send({ t: "drill-ready", count: 24 });
  await until(() => relay.inspect().drivers.every(d => d.ready), "timed field ready");
  const timingStart = (await post("live-start")).live;
  assert.deepEqual(timingStart.drivers.map(d => d.grid), Array.from({ length: 24 }, (_, i) => i + 1));
  clock = timingStart.startsAt + 180;
  await post("live-penalty", { driver: "ai_5", kind: "dq", reason: "验证排位赛执行取消资格" });
  await until(() => timedRunner.messages.some(m => m.t === "drill" && m.room.drivers.some(d => d.id === "ai_5" && d.grid === 5 && d.dq)),
    "timed drill DQ flag includes the native car's grid slot");
  await post("live-finish");
  const { event, watchCode, live: grid } = await publish("drill", undefined, 200,
    { race: { tyreRule: { mandatoryCompound: "medium" } } });
  assert.equal(event.preset.race.opponents, 24);
  assert.equal((await get("/api/race-event?code=" + event.code)).race.opponents, 24);
  const ids = Array.from({ length: 24 }, (_, index) => "ai_" + (index + 1));
  assert.deepEqual(grid.drivers.map(d => d.id), ids);
  assert.equal(new Set(grid.drivers.map(d => d.code)).size, ids.length);
  assert.deepEqual(grid.drivers.map(d => d.carNumber), ids.map((_, index) => String(101 + index)));
  assert.deepEqual(grid.drivers.map(d => d.aiSkill), event.preset.drillSkills);
  const spectator = socket("/api/race-broadcast?code=" + watchCode);
  const timing = socket("/api/race-broadcast?code=" + watchCode + "&timing=1");
  await until(() => spectator.messages.some(m => m.type === "timing") && timing.messages.some(m => m.type === "timing"), "watch and timing ready");
  const params = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: "2" });
  const runner = socket("/api/race-session?" + params);
  await until(() => runner.messages.some(m => m.t === "drill" && m.room.broadcastActive), "drill runner ready");
  runner.send({ t: "drill-ready", count: 23 });
  runner.send({ t: "drill-ping", at: 0 });
  await until(() => runner.messages.some(m => m.t === "drill-pong" && m.at === 0), "incomplete grid submission read");
  assert(relay.inspect().drivers.every(d => !d.ready));
  runner.send({ t: "drill-ready", count: 24 });
  await until(() => relay.inspect().drivers.every(d => d.ready), "all 24 cars ready");
  const { live } = await post("live-start");
  clock = live.startsAt + 1_000;
  const track = layouts[event.preset.trackId];
  const cars = ids.map((_, index) => {
    const { p, s } = track.samples.find(x => x.s >= 300 + index * 6);
    return { grid: index + 1, dist: 100 + index * 6.1, speed: 125 + index, pos: p, s, hazard: false, forward: true,
      time: null, laps: 0, best: null, basePenalty: 0, limited: false, vscCapMs: 0 };
  });
  const frame = JSON.stringify({ t: "drill-frame", id: live.raceId, cars });
  assert(Buffer.byteLength(frame) > 4096, "full scout frame crosses the former shared transport limit");
  runner.ws.send(frame);
  await until(() => relay.inspect().drivers.every(d => d.speed >= 125), "timing accepts the full drill frame");
  await until(() => timing.messages.some(m => m.raceId === live.raceId && m.drivers.length === 24 && m.drivers.every(d => d.speed >= 125)),
    "engineer and Race Control timing channel sees all 24 speeds");
  const towerRows = rows => rows.map(({ id, position, gap, lapDiff }) => ({ id, position, gap, lapDiff }));
  await until(() => {
    const tower = runner.messages.findLast(m => m.t === "drill-timing" && m.raceId === live.raceId);
    const watch = timing.messages.findLast(m => m.raceId === live.raceId);
    if (tower?.rows.length !== 24 || watch?.drivers.length !== 24) return false;
    return JSON.stringify(towerRows(tower.rows)) === JSON.stringify(towerRows(watch.drivers));
  }, "runner timing tower uses the authoritative ordering and gaps");
  results.runnerSharesAuthoritativeTiming = true;

  const rounds = 13;
  for (let round = 0; round < rounds; round++) {
    clock = live.startsAt + 1_000 + round * 75;
    for (const [index, car] of cars.entries()) {
      const packet = { peerId: ids[index], driverCode: "AI", teamColorHex: "#ffffff", vehicle: "lc26", trackId: event.preset.trackId,
        timestampMs: (round + 1) * 75, seq: round + 1, pos: car.pos, speedKmh: car.speed + round,
        trackS: car.s, quat: [0, 0, 0, 1], linVel: [0, 0, 35], angVel: [0, 0, 0], steerAngle: 0,
        wheelRPMs: [0, 0, 0, 0], throttle: 0.6, brake: 0,
        race: { id: live.raceId, dist: car.dist, fin: null, best: null } };
      runner.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    }
    runner.send({ t: "drill-ping", at: round + 1 });
    await until(() => runner.messages.some(m => m.t === "drill-pong" && m.at === round + 1), "connected after all broadcast packets of round " + (round + 1));
  }
  await until(() => cars.every((car, index) => spectator.poses.get(ids[index])?.speedKmh === car.speed + rounds - 1),
    "all 24 reach the last pose in a single flight, including tail cars");
  assert.equal(timing.poses.size, 0);
  assert.equal(relay.inspect().phase, "racing");

  for (const [cmp, first] of [["medium", 700], ["soft", 745]]) {
    for (let step = 0; step < 10; step++) {
      const { s, p, t } = track.samples.find(sample => sample.s >= first + step * 6);
      clock += 125;
      runner.send({ t: "drill-frame", id: live.raceId, cars: [{ ...cars[0], s, dist: s, pos: p,
        speed: 160, forward: [t[0], t[2]], cmp }, ...cars.slice(1)] });
      runner.send({ t: "drill-ping", at: clock });
      await until(() => runner.messages.some(m => m.t === "drill-pong" && m.at === clock), "each measured tyre frame was read");
    }
  }
  assert.deepEqual(relay.inspect().drivers[0].tyreUse, { dry: ["medium", "soft"], wet: [], mandatoryCompound: "medium", status: "compliant" });

  // Exercise the real blue-flag resolver in a test session, with the leader a
  // lap up and closing on AI 02. No flag is injected into the viewer packet.
  const simulatedPair = structuredClone(cars);
  for (const [index, s, speed, lap] of [[0, 1610, 218, 1], [1, 1640, 140, 0]]) {
    const point = track.samples.find(sample => sample.s >= s);
    const c = simulatedPair[index];
    Object.assign(c, { s: point.s, pos: point.p, forward: [point.t[0], point.t[2]],
      dist: lap * track.length + point.s, speed });
  }
  clock += 150;
  runner.send({ t: "drill-frame", id: live.raceId, cars: simulatedPair });
  const numbered = await until(() => spectator.messages.findLast(message => message.type === "timing" &&
    message.raceId === live.raceId && message.panelSignals?.some(panel => panel.flag === "blue" && panel.carNumber === "102")),
  "an actual AI lapping pair sets a numbered guardrail lamp");
  const lamp = numbered.panelSignals.find(panel => panel.flag === "blue" && panel.carNumber === "102");
  assert.equal(lamp.driver, "ai_2");
  assert.equal(numbered.drivers.find(row => row.id === "ai_1")?.blueFlag?.role, "lapping");
  assert.equal(numbered.drivers.find(row => row.id === "ai_2")?.blueFlag?.role, "lapped");
  const runnerBlue = await until(() => runner.messages.findLast(message => message.t === "pitwall-marshal" &&
    message.raceId === live.raceId && message.panelSignals?.some(panel => panel.carNumber === "102")), "AI runner has the same blue lamp");
  assert.deepEqual(runnerBlue.panelSignals, numbered.panelSignals);
  const aiBlue = { lapped: lamp.driver, carNumber: lamp.carNumber, station: lamp.station, sameNumberOnRunnerAndWatch: true };

  const red = (await post("live-flag", { flag: "red" })).live;
  assert.equal(red.restart.stage, "return");
  assert(red.panelSignals.length && red.panelSignals.every(panel => panel.flag === "red"));
  assert.equal(red.restart.canRelease, false);
  assert(red.restart.drivers.every(d => d.target === null));
  await post("live-restart", { restartMethod: "rolling" }, 409);
  const pitQueue = cars.map((car, index) => {
    const target = track.end - 12 - 8 * index;
    const lane = track.lane.find(p => p.at <= target && p.at + p.length >= target);
    assert(lane && target >= track.start && target <= track.end, "every queue marker lies within the authored pit lane");
    const f = (target - lane.at) / lane.length;
    return { ...car, speed: 0, pos: [lane.a + f * lane.dx, car.pos[1], lane.b + f * lane.dz], s: track.exitS };
  });
  clock += 250;
  runner.send({ t: "drill-frame", id: live.raceId, cars: pitQueue });
  const queued = await until(() => relay.inspect().restart?.canRelease && relay.inspect().restart, "all 24 cars accepted in the red queue");
  for (const [index, row] of queued.drivers.entries()) {
    assert.equal(row.id, ids[index]);
    assert.equal(row.order, index + 1);
    assert.equal(row.target, track.end - 12 - 8 * index);
    assert.equal(row.parked, true);
    assert(Math.abs(row.pit - row.target) < 0.001);
  }
  await until(() => runner.messages.some(m => m.t === "drill" && m.room.restart?.canRelease && m.room.restart.drivers.length === 24),
    "driver runtime receives all 24 queue slots");
  assert.deepEqual(queued.confirmedOrder, [], "the AI lines up in the physical queue without a separate reorder instruction");
  await post("live-restart-lineup", { order: ids.slice().reverse() }, 409);
  async function reportCars(rows, advance = 1400) {
    clock += advance;
    const at = clock;
    runner.send({ t: "drill-frame", id: live.raceId, cars: rows });
    runner.send({ t: "drill-ping", at });
    await until(() => runner.messages.some(m => m.t === "drill-pong" && m.at === at), "red restart position batch applied");
  }
  const workshop = pitQueue.map((car, i) => ({ ...car, cmp: "soft", redRepairS: i === 0 ? 2.7 : 0 }));
  const redAt = red.restart.serviceAt;
  const order = { driver: ids[0], compound: "hard", repair: true, redAt };
  const service = (id = ids[0]) => relay.inspect().restart?.drivers.find(row => row.id === id);
  await post("live-ai-red-service", order, 409); // Native condition sample still missing.
  await reportCars(workshop, 100);
  assert(service().serviceReady && service().repairAvailable);
  const unauthorized = await fetch(origin + "/api/racecontrol", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ action: "live-ai-red-service", raceId: live.raceId, ...order }) });
  assert.equal(unauthorized.status, 403);
  await post("live-ai-red-service", { ...order, redAt: redAt - 1 }, 409);
  await post("live-ai-red-service", { ...order, driver: "unknown-seat" }, 409);
  await post("live-ai-red-service", { ...order, compound: "supersoft" }, 400);
  await post("live-ai-red-service", { ...order, driver: ids[1] }, 409); // Pristine car has no repair job.
  await post("live-ai-red-service", order);
  assert.equal(service().service.state, "pending");
  const job = (await until(() => runner.messages.findLast(m => m.room?.redServiceJobs?.some(row => row.driver === ids[0])),
    "native runner receives only the ordered job")).room.redServiceJobs.find(row => row.driver === ids[0]).job;
  let [selected, ...others] = workshop;
  await reportCars([{ ...selected, redJob: ["old-job", "active"] }, ...others], 100);
  assert.equal(service().service.state, "pending");
  await reportCars([{ ...selected, redJob: [job, "active"] }, ...others], 100);
  assert.equal(service().service.state, "active");
  await reportCars([{ ...selected, cmp: "hard", redRepairS: 0, redJob: [job, "done"] }, ...others], 100);
  assert.equal(service().service.state, "active", "an immediate done claim cannot skip the native work interval");
  for (let i = 0; i < 3; i++) await reportCars([{ ...selected, redJob: [job, "active"] }, ...others], 900);
  await reportCars([{ ...selected, redRepairS: 0, redJob: [job, "done"] }, ...others], 100);
  assert.equal(service().service.state, "active", "wrong fitted compound is rejected");
  await reportCars([{ ...selected, cmp: "hard", redJob: [job, "done"] }, ...others], 100);
  assert.equal(service().service.state, "active", "unrepaired damage is rejected");
  await reportCars([{ ...selected, cmp: "hard", redRepairS: 0, redJob: [job, "done"] }, ...others], 100);
  assert.deepEqual(service().service, { state: "done", compound: "hard", repair: true });
  await post("live-ai-red-service", order, 409);
  await post("live-ai-red-service", { ...order, driver: ids[1], compound: "wet", repair: false });
  assert.equal(service(ids[1]).service.state, "pending");
  const pending = (await post("live-restart", { restartMethod: "rolling" })).live;
  assert.equal(pending.restart.stage, "countdown");
  assert.equal(pending.resumeAt - clock, 10_000);
  assert.equal(service().service.state, "done");
  assert.equal(service(ids[1]).service.state, "cancelled");
  await post("live-ai-red-service", { ...order, driver: ids[2], repair: false }, 409);
  assert([spectator, timing].every(view => view.messages.every(message => !message.redServiceJobs)));
  for (let i = 0; i < 10; i++) await reportCars(pitQueue, 1000);
  assert.equal(relay.inspect().restart.stage, "formation");
  assert.equal(service().service.state, "done", "completed work follows the same red episode into formation");
  const pitEnd = track.end + 8;
  const endPiece = track.lane.find(s => s.at <= pitEnd && s.at + s.length >= pitEnd);
  const pitFrac = (pitEnd - endPiece.at) / endPiece.length;
  await reportCars(cars.map(car => ({ ...car, s: track.exitS, speed: 32,
    pos: [endPiece.a + pitFrac * endPiece.dx, car.pos[1], endPiece.b + pitFrac * endPiece.dz] })));
  const firstLine = track.length - track.exitS, secondLine = firstLine + track.length;
  let armedBeforeLine = false, heldAtUnsafeLine = false;
  for (let m = 40; m < secondLine + 70; m += 34) {
    const gap = Math.min(13, m / 385 * 13);
    const rows = cars.map((car, i) => {
      const unsafe = Math.abs(firstLine - m) < 105;
      const distM = track.exitS + m - (unsafe && i === 1 ? 1 : gap * i);
      const s = (distM + track.length) % track.length;
      const { p, t } = track.samples[Math.floor(s / track.length * track.samples.length)];
      return { ...car, s, pos: p, speed: 96, forward: [t[0], t[2]], dist: distM };
    });
    await reportCars(rows);
    const state = relay.inspect();
    if (!armedBeforeLine && state.restart?.canArm) {
      assert.equal(state.restart.canGreen, false, "operator can schedule before the actual pack is approaching the line");
      const scheduled = (await post("live-flag", { flag: "green" })).live;
      assert.equal(scheduled.flag, "formation");
      assert(scheduled.restart.armed);
      armedBeforeLine = true;
    }
    if (!heldAtUnsafeLine && state.restart?.rollingHeld) {
      assert.equal(state.flag, "formation");
      assert(state.restart.armed, "the operator's intent persists across the unsafe crossing");
      assert.match(state.restart.rollingHeld.reason, /至少 3 米/);
      heldAtUnsafeLine = true;
    }
    if (state.flag === "green") break;
  }
  assert(armedBeforeLine && heldAtUnsafeLine);
  assert.equal(relay.inspect().flag, "green", "the next safe physical crossing releases without a second operator request");
  assert.equal(relay.inspect().restartEpoch, 1);
  assert.equal(relay.inspect().log.filter(e => e.action === "restart-arm").length, 1);

  function movingCar(index, s, speed) {
    const i = track.samples.findIndex(sample => sample.s >= s);
    assert(i > 0);
    const a = track.samples[i - 1], b = track.samples[i], f = (s - a.s) / (b.s - a.s);
    const pos = a.p.map((p, axis) => p + (b.p[axis] - p) * f);
    return { ...cars[index], s, dist: track.length + s, speed, pos, forward: [a.t[0], a.t[2]] };
  }
  async function overtake(start, incident) {
    for (let step = 0; step <= 16; step++) await reportCars([
      movingCar(0, start + 4.2 * step, 151), movingCar(1, start + 9 + 1.7 * step, 61),
      ...(incident ? [incident, ...cars.slice(3)] : cars.slice(2)),
    ], 100);
  }
  await overtake(400);
  assert.deepEqual(relay.inspect().cases, [], "a green-flag pass creates no evidence");
  const vsc = (await post("live-flag", { flag: "vsc" })).live;
  assert.equal(vsc.flag, "vsc");
  await overtake(510);
  const vscCases = (await get("/api/racecontrol")).live.cases;
  assert.equal(vscCases.length, 1);
  assert.equal(vscCases[0].kind, "vsc-pass");
  assert.deepEqual([vscCases[0].detail.overtakerId, vscCases[0].detail.passedId], [ids[0], ids[1]]);
  await post("live-flag", { flag: "green" });
  await reportCars(cars, 18_000);
  assert.equal(relay.inspect().flag, "green");
  const edges = trackMiniLayout(track).edgesM;
  const sector = edges.findIndex((edge, i) => edge > 650 && edge < 1500 && edges[i + 1] - edge > 125);
  assert(sector >= 0);
  const start = edges[sector] + 9;
  const incidentS = start + 91;
  const incident = { ...movingCar(2, incidentS, 9), hazard: true };
  await reportCars([cars[0], cars[1], movingCar(2, incidentS - 5, 170), ...cars.slice(3)], 200);
  await reportCars([cars[0], cars[1], incident, ...cars.slice(3)], 100);
  assert(relay.inspect().zones.some(zone => zone.id === sector + 1 && zone.flag === "double"));
  await overtake(start, incident);
  const yellow = (await get("/api/racecontrol")).live.cases.find(row => row.kind === "yellow-pass");
  assert.deepEqual([yellow?.detail.overtakerId, yellow?.detail.passedId, yellow?.zone],
    [ids[0], ids[1], `MS${String(sector + 1).padStart(2, "0")}`]);
  assert(relay.inspect().drivers.every(row => row.penaltyS === 0), "race control evidence alone issues no sanction");
  assert([spectator, timing].every(view => view.messages.every(msg => !Object.hasOwn(msg, "cases"))));

  Object.assign(results, { ok: true, defaultDrill: 24, minDrill: 2, maxDrill: 24, soloRangeUnchanged: true,
    humanCapacityUnchanged: true, timedQualifyingGrid: qualifying.live.drivers.length, fullTimingFrameBytes: Buffer.byteLength(frame),
    timingCars: cars.length, spectatorCars: spectator.poses.size, posePacketsInOneSecond: rounds * cars.length, aiBlue,
    redQueueCars: queued.drivers.length, rollingRestartReleased: true, drillQueueUsesArrivalOrder: true,
    redService: { unauthorizedRejected: true, wrongEpochRejected: true, nativeJobMatched: true, minimumDuration: true,
      tyreAndRepairVerified: true, releaseCancelsPending: true, statusRetainedInFormation: true },
    timedDrillNativeGrid: true, armedBeforeLine, heldAtUnsafeLine, nextSafeCrossingAutoGreen: true, verifiedTyres: ["medium", "soft"],
    aiStewardEvidence: { kinds: [vscCases[0].kind, yellow.kind], yellowZone: yellow.zone,
      ...vscCases[0].detail, raceControlOnly: true, automaticSanctions: 0 } });
} finally {
  for (const ws of sockets) ws.terminate();
  relay.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(report, JSON.stringify(results, null, 2));
}
console.log(JSON.stringify(results));
