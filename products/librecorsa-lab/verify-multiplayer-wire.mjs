import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { ai60PaceMs, getAi60Reference, loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { broadcastApi, watchCode } from "./racewall/broadcast-feed.mjs";
import { trackMiniLayout } from "./racewall/live-timing.mjs";

const release = path.resolve(process.argv[2]);
const reportFile = process.argv[3] ? path.resolve(process.argv[3]) : path.join(release, "race-wire-result.json");
const replayFile = process.argv[4] ? path.resolve(process.argv[4]) : path.join(path.dirname(reportFile), "marshal-panel-authoritative-replay.json");
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
let testEvent = { code: randomBytes(12).toString("base64url"), revision: 1, active: true,
  preset: { ...defaults, name: "隔离联机赛事", race: { ...defaults.race, laps: 1 } } };
let clock = 1_800_000_000_000, saved;
const layouts = loadSafetyLayouts(path.join(release, "web"));
const track = layouts.sepang_practice;
const minis = trackMiniLayout(track);
const stationAt = s => minis.edgesM.findIndex(edge => edge > s);
const panelGreenCount = frame => (frame?.panelSignals ?? []).filter(p => p.flag === "green").length;
const panelCount = track.marshalStations.length;
const allPanels = (f, flag) => f?.panelSignals?.length === panelCount &&
  f.panelSignals.every((panel, i) => panel.station === i + 1 && panel.flag === flag);
const replay = { schemaVersion: 1, source: "actual loopback spectator WebSocket", labels: [], frames: [] };
function capturePanel(label, f) {
  replay.labels.push(label);
  const { type, trackId, phase, flag, serverTime, panelSignals, zones, allGreenUntil, restartStage, restartMethod,
    restartArmed, restartLightsStartHostMs, restartLightsOutHostMs } = f;
  replay.frames.push({ type, trackId, phase, flag, serverTime, panelSignals, zones, allGreenUntil, restartStage, restartMethod,
    restartArmed, restartLightsStartHostMs, restartLightsOutHostMs });
}
const ai60 = getAi60Reference(track, "lc26");
const race = createRaceRelay(wire, { layouts, event: () => testEvent, now: () => clock,
  vscRandom: () => .5, persist: v => { saved = structuredClone(v); } });
const http = createServer();
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!race.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const marshalObservers = new Set();
const record = {};
const until = async (fn, label) => {
  for (let i = 0; i < 140; i++) { const out = fn(); if (out) return out; await delay(12); }
  throw Error("Timed out: " + label);
};
const road = raw => {
  const s = ((raw % track.length) + track.length) % track.length;
  return { trackS: s, pos: track.samples[Math.min(track.samples.length - 1, Math.floor(s / 5))].p };
};
const gridPose = (slot, offsetYaw = 0) => {
  const yaw = slot.yawRad + offsetYaw;
  return { trackS: slot.s, pos: [slot.x, slot.y, slot.z], quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], speedKmh: 0 };
};
function pit(m) {
  const s = track.lane.find(x => x.at + x.length >= m);
  const f = (m - s.at) / s.length;
  return { trackS: 250, pos: [s.a + s.dx * f, 45, s.b + s.dz * f] };
}
function dialWatch(code, from = origin) {
  const url = new URL(broadcastApi, origin.replace("http", "ws"));
  url.searchParams.set("code", code);
  const ws = new wire.WebSocket(url, { origin: from });
  sockets.push(ws);
  ws.on("error", () => {});
  return ws;
}
function dial(id, token = randomBytes(18).toString("hex"), from = origin, pv = managedContactVersion) {
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: testEvent.code, peer: id, token, v: String(wire.PROTOCOL_VERSION), pv });
  const ws = new wire.WebSocket(url, { origin: from });
  sockets.push(ws);
  const states = [], frames = [], memory = new wire.StateInfoMemory();
  const peer = { id, token, ws, states, frames,
    ctl: (ctl, from = id) => ws.send(JSON.stringify({ from, ctl })),
    ready: () => peer.ctl({ type: "ready", ready: true }),
    snapshot: () => states.findLast(c => c.t === "pitwall")?.room,
    packet: (raceId, distance, seq, extras = {}) => {
      const pkt = { peerId: id, name: id, driverCode: id.slice(-3).toUpperCase(), teamColorHex: "#CFFF24",
        vehicle: "lc26", trackId: "sepang_practice", timestampMs: seq * 200, seq,
        pos: [12, 1, 40], quat: [0, 0, 0, 1], linVel: [0, 0, 10], angVel: [0, 0, 0], steerAngle: 0,
        wheelRPMs: [0, 0, 0, 0], throttle: 0.5, brake: 0, trackS: distance % 5895, speedKmh: 36,
        race: { id: raceId, dist: distance, fin: null, best: null }, ...extras,
      };
      ws.send(wire.encodeState(pkt, wire.stateInfoJson(pkt)));
    },
  };
  ws.on("error", () => {});
  ws.on("message", (payload, binary) => {
    if (binary) {
      const frame = wire.decodeState(payload, memory);
      if (frame.ok) {
        frames.push(frame.packet);
        if (frame.info) memory.set(frame.packet.peerId, frame.info);
      }
    } else states.push(JSON.parse(payload.toString()));
  });
  return peer;
}
async function join(id, name) {
  const p = dial(id);
  await until(() => p.states.some(s => s.t === "welcome"), "welcome");
  p.ctl({ type: "hello", name, code: name.slice(0, 3), color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => p.snapshot()?.self === id, "roster");
  return p;
}
function send(action, extra = {}) {
  const live = race.inspect();
  return race.command({ action, liveRevision: live.revision, raceId: live.raceId, ...extra }, "Test Steward");
}
try {
  const crossSite = dial("peer_bad00", undefined, "http://site.invalid");
  await until(() => crossSite.ws.readyState === 3, "cross-origin refused");
  assert.equal(race.inspect().drivers.length, 0);
  const a = await join("peer_driverA", "Alpha");
  const viewCode = watchCode(testEvent);
  assert.notEqual(viewCode, testEvent.code);
  const badCode = dialWatch(testEvent.code), badOrigin = dialWatch(viewCode, "http://site.invalid");
  await until(() => badCode.readyState === 3 && badOrigin.readyState === 3, "broadcast invite and origin isolation");
  const liveViewer = dialWatch(viewCode), viewerSnapshots = [], batches = [];
  liveViewer.on("message", (data, binary) => binary ? batches.push(data) : viewerSnapshots.push(JSON.parse(data)));
  const readerOnly = dialWatch(viewCode);
  await until(() => readerOnly.readyState === 1 && viewerSnapshots.length, "spectators attach separately");
  readerOnly.send(JSON.stringify({ action: "live-flag", flag: "red" }));
  const closed = new Promise(resolve => readerOnly.once("close", resolve));
  assert.equal(await closed, 1008);
  assert.equal(race.inspect().drivers.length, 1);
  a.ready();
  await until(() => race.inspect().drivers[0]?.ready, "driver ready");
  assert.throws(() => send("live-start"), { status: 409 });
  let b = await join("peer_driverB", "Bravo");
  const c = await join("peer_driverC", "Charlie");
  b.ready(); c.ready();
  await until(() => race.inspect().drivers.filter(d => d.ready).length === 3, "all ready");
  a.ctl({ type: "abort", id: "wrong" });
  a.ctl({ type: "ready", ready: false }, b.id);
  send("live-start");
  assert.throws(() => send("live-start"), { status: 409 });
  const ga = await until(() => a.states.findLast(x => x.ctl?.lobby?.race)?.ctl.lobby.race, "start A");
  const gb = await until(() => b.states.findLast(x => x.ctl?.lobby?.race)?.ctl.lobby.race, "start B");
  assert.deepEqual(ga, gb);
  assert.deepEqual(ga.grid, [a.id, b.id, c.id]);
  assert.equal(race.inspect().phase, "grid");
  assert.equal(race.inspect().startsAt, null);
  assert.equal(race.inspect().warmup.stage, "hold");
  assert.equal(race.running(), false, "authorized race configuration can still be withdrawn during pre-start staging");
  assert.throws(() => send("live-warmup-lights"), { status: 409 });
  assert.throws(() => send("live-flag", { flag: "red" }), { status: 409 });
  const late = dial("peer_later");
  await until(() => late.ws.readyState === 3, "late join refused");
  const wrongToken = dial(b.id);
  await until(() => wrongToken.ws.readyState === 3, "driver identity protected");
  assert.equal(b.ws.readyState, 1);
  let seq = 0;
  const sendField = async (rows, step = 600) => {
    for (const observer of marshalObservers) if (observer.readyState === 1) observer.pong();
    clock += step;
    const n = ++seq;
    for (const [d, dist, sample] of rows) d.packet(ga.id, dist, n, sample);
    if (rows.some(([d]) => d === b)) {
      await until(() => a.frames.some(f => f.peerId === b.id && f.seq === n), "bridge latest motion");
    }
    if (rows.some(([d]) => d === a)) {
      await until(() => b.frames.some(f => f.peerId === a.id && f.seq === n), "bridge latest motion");
    }
  };
  const warmField = [a, b, c];
  const warmGrid = warmField.map((driver, i) => [driver, track.grid[i].s - track.length, gridPose(track.grid[i])]);
  const releaseWarmup = race.inspect().warmup.releaseAt;
  await sendField(warmGrid, releaseWarmup - clock - 1);
  assert.equal(race.inspect().warmup.stage, "hold");
  await sendField(warmGrid, 1);
  await until(() => race.inspect().warmup.stage === "lap", "official warmup green signal");
  await until(() => viewerSnapshots.some(v => v.warmupStage === "lap" && v.phase === "grid" && v.warmupReleaseAt === releaseWarmup),
    "official warmup green appears on the read-only broadcast");
  assert.equal(race.inspect().phase, "grid");
  assert.equal(race.inspect().elapsedMs, 0);
  assert.throws(() => send("live-warmup-lights"), { status: 409 });

  // A lone large position jump and a claimed scored distance never satisfy warmup.
  await sendField([[a, track.length, { ...road(1700), speedKmh: 95 }]]);
  assert(Math.abs(race.inspect().warmup.drivers[0].progress) < .001, "grid precision to one millimetre after wire encoding");
  assert.equal(race.inspect().drivers[0].lap, null);
  assert.equal(race.inspect().warmup.canStart, false);
  await sendField(warmGrid);
  for (let travel = 38; travel < track.length - 22; travel += 38) {
    await sendField(warmField.map((driver, i) => [driver, travel, { ...road(track.grid[i].s + travel), speedKmh: 98 }]), 1400);
    if (travel < 100) {
      assert.equal(race.inspect().elapsedMs, 0);
      assert.equal(race.inspect().warmup.canStart, false);
      const relayed = b.frames.findLast(f => f.peerId === a.id);
      assert.equal(relayed.speedKmh, 98, "warmup motion is relayed");
      assert.equal(relayed.race.dist, Math.fround(track.grid[0].s - track.length), "warmup lap is never a race lap");
    }
  }
  await sendField([warmGrid[0], warmGrid[1], [c, warmGrid[2][1], gridPose(track.grid[2], Math.PI)]], 1400);
  assert.equal(race.inspect().warmup.canStart, false);
  assert.deepEqual(race.inspect().warmup.drivers.map(d => d.gridReady), [true, true, false]);
  assert.equal(race.inspect().zones.length, 0);
  await sendField(warmGrid);
  await until(() => race.inspect().warmup.canStart, "completed warmup at authored grid");
  assert(race.inspect().warmup.drivers.every(d => d.progress >= track.length - 7));
  assert.equal(race.inspect().startsAt, null);
  send("live-warmup-lights");
  assert.equal(race.inspect().warmup.stage, "lights");
  assert.equal(race.running(), false);
  assert.throws(() => send("live-warmup-lights"), { status: 409 });
  await sendField([warmGrid[0], [b, warmGrid[1][1], { ...warmGrid[1][2], speedKmh: 8 }], warmGrid[2]]);
  await until(() => race.inspect().warmup.stage === "lap", "movement cancels original start lights");
  assert.equal(race.inspect().warmup.lightsOutHostMs, null);
  assert(race.inspect().warmup.drivers.every(d => d.progress >= track.length - 7), "the completed warmup persists after a cancelled light sequence");
  await sendField(warmGrid);
  send("live-warmup-lights");
  const warmLights = race.inspect().warmup;
  assert.equal(warmLights.lightsStartHostMs, clock + 4000);
  assert.equal(warmLights.lightsOutHostMs, clock + 9500);
  const warmupViewer = dialWatch(viewCode);
  warmupViewer.on("message", (data, binary) => { if (!binary) viewerSnapshots.push(JSON.parse(data)); });
  await until(() => viewerSnapshots.some(v => v.warmupStage === "lights" && v.warmupLightsStartHostMs === warmLights.lightsStartHostMs &&
    v.warmupLightsOutHostMs === warmLights.lightsOutHostMs), "official warmup lights timing on the read-only broadcast");
  for (let i = 0; i < 9; i++) await sendField(warmGrid, 1000);
  await sendField(warmGrid, 499);
  assert.equal(race.inspect().phase, "grid");
  assert.equal(race.inspect().startsAt, null);
  assert.equal(race.inspect().elapsedMs, 0);
  clock++;
  await until(() => race.inspect().phase === "racing", "validated original lights out");
  const firstStart = race.inspect().startsAt;
  assert.equal(firstStart, warmLights.lightsOutHostMs);
  assert.equal(race.inspect().raceId, ga.id, "warmup and official start use one race ID");
  assert.equal(race.inspect().warmup, null);
  assert.equal(race.inspect().elapsedMs, 0);
  assert(race.inspect().drivers.every(driver => driver.lap === null));
  assert.equal(race.running(), true, "official green restores the live race configuration lock");
  clock = firstStart + 8000;
  const incidentView = dialWatch(viewCode), incidentFrames = [];
  marshalObservers.add(incidentView);
  incidentView.on("message", (bytes, binary) => { if (!binary) incidentFrames.push(JSON.parse(bytes.toString())); });
  await until(() => incidentFrames.find(f => f.type === "timing" && f.phase === "racing"), "spectator attached for local incident signals");
  for (let i = 0; i < 5; i++) {
    incidentView.pong();
    await sendField([[a, 120 + i * 2, { ...road(120 + i * 2), speedKmh: 24 }],
      [b, 92 + i * 4, { ...road(92 + i * 4), speedKmh: 130 }]]);
  }
  assert.equal(race.inspect().flag, "green");
  assert.deepEqual(race.inspect().zones, [], "ordinary simulated slow traffic never creates a local yellow");
  function incidentPose(s, speedKmh, lateral = 0, hazard = false) {
    const { pos, trackS } = road(s), first = road(s - 7).pos, last = road(s + 7).pos;
    const yaw = Math.atan2(last[0] - first[0], last[2] - first[2]), ms = speedKmh / 3.6;
    return { trackS, speedKmh, pos: [pos[0] + Math.cos(yaw) * lateral, pos[1] + .287, pos[2] - Math.sin(yaw) * lateral],
      quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel: [Math.sin(yaw) * ms, 0, Math.cos(yaw) * ms],
      hz: hazard, angVel: [0, hazard ? 1.55 : 0, 0] };
  }
  async function incidentFrame(pose, dt = 180) {
    if (incidentView.readyState === 1) incidentView.pong();
    await sendField([[a, 128, pose], [b, 108, { ...road(108), speedKmh: 130 }]], dt);
  }
  async function expectLocal(pose, expected, cause = "incident") {
    const minisector = stationAt(pose.trackS);
    assert(minisector >= 1);
    const row = await until(() => race.inspect().zones.find(z => z.minisector === minisector), `incident in actual minisector ${minisector}`);
    assert.deepEqual([row.id, row.minisector, row.flag, row.cause, row.startS, row.endS],
      [minisector, minisector, expected, cause, minis.edgesM[minisector - 1], minis.edgesM[minisector]]);
    const warningStation = track.marshalStations.filter(m => m <= row.startS).length || panelCount;
    const exitStation = track.marshalStations.filter(m => m < row.endS).length % panelCount + 1;
    const frame = await until(() => incidentFrames.findLast(f => f.serverTime >= clock && f.panelSignals?.some(
      p => p.station === warningStation && p.flag === expected)), `live marshal warning at minisector entrance ${warningStation}`);
    assert.deepEqual(frame.panelSignals, [{ station: warningStation, flag: expected }, { station: exitStation, flag: "green" }]
      .sort((a, b) => a.station - b.station), "only the hazard entrance and exit panels are lit");
    assert.equal(frame.flag, "green", "local accident does not change whole-race status");
    for (const peer of [a, b]) {
      const nativeFrame = await until(() => peer.states.findLast(f => f.t === "pitwall-marshal" &&
        // The compact feed publishes the first changed state. Identical
        // 40ms follow-up hazard samples do not force another compact packet.
        f.serverTime >= clock - 160 && f.panelSignals.some(p => p.station === warningStation && p.flag === expected)),
      `compact marshal feed for ${peer.id}`);
      assert.equal(nativeFrame.raceId, frame.raceId);
      assert.equal(nativeFrame.trackId, frame.trackId);
      assert.deepEqual(nativeFrame.panelSignals, frame.panelSignals);
      assert(nativeFrame.zones?.some(zone => zone.id === minisector && zone.cause === cause && zone.flag === expected));
      const seat = await until(() => peer.snapshot()?.panelSignals?.some(p => p.station === warningStation && p.flag === expected) &&
        peer.snapshot(), `marshal snapshot for ${peer.id}`);
      assert.deepEqual(seat.panelSignals, nativeFrame.panelSignals);
    }
    capturePanel(cause === "slow" ? "local-slow" : `local-${expected}`, frame);
    return { minisector, warningStation, exitStation, until: row.until, flag: row.flag };
  }
  const rollingSlow = incidentPose(130, 19.9);
  await incidentFrame(rollingSlow);
  assert.equal(race.inspect().zones[0]?.cause, "slow", "one authorized frame at 19.9 km/h is enough");
  const low = await expectLocal(rollingSlow, "yellow", "slow");
  assert.deepEqual([low.minisector, low.warningStation, low.exitStation], [1, panelCount, 2],
    "the first minisector uses the start/finish board for its warning and the first board past the line for green");
  for (let i = 0; i < 8; i++) await incidentFrame(rollingSlow, 740);
  for (const peer of [a, b]) await until(() => peer.states.some(m => m.t === "pitwall-marshal" &&
    m.zones?.some(z => z.id === low.minisector && z.cause === "slow" && z.until > low.until && z.until > clock)),
    "the compact low-speed zone deadline remains fresh for human drivers");
  for (let i = 0; i < 4; i++) await incidentFrame(incidentPose(130 + i, 20));
  assert.deepEqual(race.inspect().zones, [], "20.0 km/h clears the independent low-speed signal");

  await incidentFrame(incidentPose(134, 148));
  const partlyOnRoad = incidentPose(141, 24, 0, true);
  // A real 25 Hz feed can spread the impact over several packets.
  await incidentFrame(incidentPose(136, 117, 0, true), 40);
  await incidentFrame(incidentPose(138, 86, 0, true), 40);
  await incidentFrame(incidentPose(140, 54, 0, true), 40);
  await incidentFrame(partlyOnRoad, 40);
  const doubleYellow = await expectLocal(partlyOnRoad, "double");
  await incidentFrame(incidentPose(146, 96), 180);
  await incidentFrame(incidentPose(151, 104), 200);
  assert.equal(race.inspect().zones.length, 1, "one normal-motion sample and a brief recovery do not prematurely clear double yellow");
  await incidentFrame(incidentPose(155, 110), 150);
  assert(clock < doubleYellow.until, "moving recovery is observed before the original automatic timeout");
  assert.deepEqual(race.inspect().zones, [], "350ms of nonhazardous motion clears the incident early");
  capturePanel("local-cleared-on-motion", await until(() => incidentFrames.findLast(f => f.serverTime >= clock && f.panelSignals?.length === 0),
    "motion recovery clears the spectator panel"));

  // Start a new coherent path in the last minisector, right of the circuit and
  // away from pit lane. Give it two believable samples before sudden loss.
  const last = track.length - 82;
  await incidentFrame(incidentPose(last - 8, 140, 15));
  await incidentFrame(incidentPose(last, 142, 15));
  const offWhiteLine = incidentPose(last + 7, 21, 15, true);
  await incidentFrame(offWhiteLine);
  const singleYellow = await expectLocal(offWhiteLine, "yellow");
  assert.deepEqual([singleYellow.minisector, singleYellow.warningStation, singleYellow.exitStation],
    [minis.edgesM.length - 1, panelCount, 1], "the last minisector warns at the last board and clears across the line");
  assert.equal(race.inspect().zones.length, 1, "an incident flags only its own minisector");
  await incidentFrame(incidentPose(last + 16, 92), singleYellow.until - clock + 1);
  capturePanel("local-cleared", await until(() => incidentFrames.findLast(f => f.serverTime >= clock && f.panelSignals?.length === 0),
    "expired local signal clears from spectator feed"));
  incidentView.close();
  marshalObservers.delete(incidentView);
  record.localFlags = { ordinarySlowClear: true, immediateBelow20: true, at20Clears: true, humanSlowZoneHeartbeat: true,
    doubleYellow, singleYellow, nextPanelWrap: true, expired: true,
    sameFramesOnOfficialDriverAndSpectator: true, incidentPreservedAt25Hz: true,
    clearsOnRecoveredMotionMs: 350 };
  const batch = await until(() => batches.find(frame => frame.length > 2), "broadcast native frame");
  const view = wire.decodeState(batch.subarray(2, 2 + batch.readUInt16LE(0)), new wire.StateInfoMemory());
  assert(view.ok && view.packet.name === "Alpha");
  assert.equal(race.inspect().drivers.length, 3);
  assert.throws(() => send("live-flag", { flag: "yellow" }), { status: 400 });
  const vscView = dialWatch(viewCode), vscFrames = [];
  marshalObservers.add(vscView);
  vscView.on("message", (bytes, binary) => { if (!binary) vscFrames.push(JSON.parse(bytes)); });
  await until(() => vscFrames.some(frame => frame.type === "timing"), "spectator attached for VSC");
  const straightApproach = track.length - 45;
  const lowerReference = track.samples.find(sample => sample.s >= 650 &&
    (ai60 ? ai60PaceMs(ai60, sample.s) * 3.6 : sample.v) <= 130);
  assert(lowerReference, "fixture has a slower corner separate from the start/finish straight");
  const inPitPosition = { ...pit(track.end - 12), speedKmh: 0 };
  const vscCar = id => race.inspect().drivers.find(driver => driver.id === id);
  const heartbeat = () => {
    for (const ws of [a.ws, b.ws, c.ws, vscView]) if (ws.readyState === 1) ws.pong();
  };
  await sendField([[a, 128, { ...road(straightApproach), speedKmh: 320 }],
    [b, 108, { ...road(lowerReference.s), speedKmh: 12 }], [c, 70, inPitPosition]]);
  send("live-flag", { flag: "vsc" });
  const deployedAt = clock, vscRaceElapsed = race.inspect().elapsedMs;
  await until(() => a.snapshot()?.vsc?.phase === "deployed" && b.snapshot()?.flag === "vsc" &&
    vscFrames.some(frame => frame.flag === "vsc" && frame.vsc?.phase === "deployed"), "driver and spectator VSC deployment");
  assert.deepEqual(race.inspect().vsc, { phase: "deployed", startedAt: deployedAt }, "the reference clock is separate from the race clock");
  assert.equal(race.inspect().startsAt, firstStart);
  assert(vscCar(a.id).trackS > track.length - 50);
  assert.equal(vscCar(a.id).vscDeltaS, 1.2, "the new baseline grants the original initial delta");
  const referenceTargets = [];
  const fastStepM = ai60 ? 92 : 80, fastSpeed = fastStepM / .9 * 3.6;
  let crossing;
  for (let i = 1; i <= 7; i++) {
    heartbeat();
    await sendField([[a, 128 + i, { ...road(straightApproach + i * fastStepM), speedKmh: fastSpeed }],
      [b, 108 + i, { ...road(lowerReference.s + i * 3), speedKmh: 12 }], [c, 70, inPitPosition]], 900);
    const fast = vscCar(a.id), slow = vscCar(b.id), pitDriver = vscCar(c.id);
    if (i === 1) {
      assert(fast.trackS < 50, "fast car crossed the timing line");
      assert(Number.isFinite(fast.vscDeltaS) && Math.abs(fast.vscDeltaS - 1.2) < 2,
        "the timing line measures only ordinary forward travel");
      crossing = fast.vscDeltaS;
    }
    assert(Number.isFinite(fast.vscTargetKmh) && Number.isFinite(slow.vscTargetKmh));
    assert.equal(pitDriver.vscPit, true);
    assert.equal(pitDriver.vscDeltaS, null);
    assert.equal(pitDriver.vscTargetKmh, null);
    referenceTargets.push([fast.vscTargetKmh, slow.vscTargetKmh]);
  }
  const fast = vscCar(a.id), slow = vscCar(b.id);
  assert(fast.vscDeltaS < 0 && slow.vscDeltaS > 1.2, "running ahead loses delta and lifting gains delta");
  assert(referenceTargets.some(([straight, corner]) => straight > 100 && straight - corner >= 15), "reference pace varies by track position");
  assert(race.inspect().elapsedMs > vscRaceElapsed, "the scored race clock continues under VSC");
  assert.equal(b.frames.findLast(frame => frame.peerId === a.id).race.dist, 135, "VSC travel is scored as usual");
  await until(() => vscFrames.some(frame => frame.vsc?.phase === "deployed" &&
    frame.drivers.some(driver => driver.id === a.id && driver.vscDeltaS < 0) &&
    frame.drivers.some(driver => driver.id === b.id && driver.vscDeltaS > 1.2)), "spectator sees signed deltas");
  assert(race.inspect().drivers.every(driver => driver.penaltyS === 0), "Sparse 900 ms frames are insufficient for an automatic pace verdict");
  heartbeat();
  await sendField([[a, 135, { ...road(straightApproach + 7 * fastStepM), speedKmh: 0 }], [c, 70, inPitPosition]], 1900);
  assert.equal(vscCar(b.id).vscDeltaS, null, "old state does not pretend to have a live delta");
  assert.equal(vscCar(b.id).vscTargetKmh, null);
  send("live-flag", { flag: "green" });
  const endingTime = clock;
  assert.deepEqual(race.inspect().vsc, { phase: "ending", startedAt: deployedAt }, "the hidden green instant is not exposed");
  await until(() => a.snapshot()?.vsc?.phase === "ending" && vscFrames.some(frame => frame.vsc?.phase === "ending"), "all surfaces show VSC ending");
  clock = endingTime + 12_499;
  heartbeat();
  await delay(300);
  assert.equal(race.inspect().flag, "vsc", "VSC stays live through the deterministic 12.5 second ending");
  clock++;
  await until(() => race.inspect().flag === "green" && vscFrames.some(frame => frame.flag === "green" && frame.serverTime === clock), "VSC returns to green automatically");
  const vscGreenAt = clock;
  capturePanel("vsc-green", await until(() => vscFrames.find(frame => frame.serverTime === vscGreenAt && allPanels(frame, "green")),
    "actual VSC green activates every marshal panel"));
  for (const ms of [10_000, 20_000, 29_999]) {
    clock = vscGreenAt + ms;
    heartbeat();
    await until(() => vscFrames.some(frame => frame.serverTime === clock && panelGreenCount(frame) === panelCount), "VSC full green hold still active");
  }
  clock++;
  heartbeat();
  capturePanel("vsc-green-expired", await until(() => vscFrames.find(frame => frame.serverTime === clock && panelGreenCount(frame) === 0),
    "full green expires at exactly 30 seconds"));
  assert.equal(race.inspect().vsc, null);
  assert(race.inspect().log.some(entry => entry.action === "vsc-ending") && race.inspect().log.some(entry => entry.action === "vsc-green"));
  record.vsc = { positiveDelta: slow.vscDeltaS, negativeDelta: fast.vscDeltaS, crossingDelta: crossing,
    targets: referenceTargets, pitExcluded: true, staleExcluded: true, endingMs: vscGreenAt - endingTime,
    sparseSamplesNotPenalized: true, fullGreenHoldMs: clock - vscGreenAt, panelCount };
  send("live-flag", { flag: "vsc" });
  send("live-flag", { flag: "green" });
  send("live-flag", { flag: "red" });
  await until(() => a.snapshot()?.flag === "red" && b.snapshot()?.flag === "red", "red delivered");
  async function restartFrame(label, signal, restartStage, test = () => true) {
    const f = await until(() => vscFrames.findLast(x => x.type === "timing" && x.serverTime === clock &&
      x.restartStage === restartStage && (signal ? allPanels(x, signal) : Array.isArray(x.panelSignals) &&
        x.panelSignals.every(p => p.flag !== "rs" && p.flag !== "ss")) && test(x)), label);
    capturePanel(label, f);
    return f;
  }
  await restartFrame("red-return", "red", "return");
  const frozen = race.inspect().elapsedMs;
  assert.equal(race.inspect().vsc, null, "red clears any pending VSC ending");
  clock += 13_000;
  heartbeat();
  await delay(300);
  assert.equal(race.inspect().flag, "red", "a cancelled VSC ending cannot undo red");
  assert.equal(race.inspect().elapsedMs, frozen, "red pauses the race clock immediately");
  record.vsc.redPreemption = true;
  assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
  assert.throws(() => send("live-restart"), { status: 409 });
  await sendField([[a, 128, { ...pit(track.end - 12), speedKmh: 0 }],
    [b, 108, { ...pit(track.end - 20), speedKmh: 0 }],
    [c, 70, { ...pit(track.end - 28), speedKmh: 0 }]]);
  await until(() => race.inspect().restart.canRelease, "all arrived at physical queue positions");
  assert.equal(race.inspect().elapsedMs, frozen);
  send("live-restart");
  assert.equal(race.inspect().restart.method, "rolling", "legacy restart selection remains rolling");
  await restartFrame("rs-resume-command", "rs", "countdown", f => f.restartMethod === "rolling");
  const releaseAt = race.inspect().resumeAt;
  assert.equal(releaseAt, clock + 10_000);
  for (let i = 0; i <= 10; i++) {
    await sendField([[a, 128, { ...pit(track.end - 12), speedKmh: 0 }],
      [b, 108, { ...pit(track.end - 20), speedKmh: 0 }], [c, 70, { ...pit(track.end - 28), speedKmh: 0 }]], 1000);
  }
  await until(() => race.inspect().flag === "formation", "staggered formation released");
  await restartFrame("rs-formation", "rs", "formation", f => f.restartMethod === "rolling");
  assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
  await sendField([[a, 128, pit(track.end + 6)], [b, 108, pit(track.end + 4)], [c, 70, pit(track.end + 2)]]);
  const elapsedFormation = track.length - track.exitS;
  let armed = false;
  for (let m = 55; m < elapsedFormation + 70; m += 38) {
    await sendField([[a, 128, { ...road(track.exitS + m), speedKmh: 96 }],
      [b, 108, { ...road(track.exitS + m - 14), speedKmh: 96 }], [c, 70, { ...road(track.exitS + m - 28), speedKmh: 96 }]], 1400);
    if (!armed && race.inspect().restart?.canArm) {
      assert(race.inspect().restart.drivers.find(d => d.order === 1).formed);
      assert.equal(race.inspect().restart.canGreen, false, "can schedule before the train approaches the line");
      assert.equal(race.inspect().elapsedMs, frozen);
      send("live-flag", { flag: "green" });
      armed = true;
      await restartFrame("rs-armed-awaiting-line", "rs", "formation", f => f.restartArmed);
      assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
    }
    if (armed && m >= elapsedFormation + 8) break;
  }
  assert(armed);
  await until(() => race.inspect().flag === "green", "race restart at the timing line");
  await restartFrame("rs-cleared-at-leader-line", null, null, f => f.flag === "green");
  assert.equal(race.inspect().restartEpoch, 1);
  assert.equal(race.inspect().restartMethod, "rolling");
  await sendField([[a, 40, road(40)], [b, 24, road(24)]]);

  // Start a second suspension on the same race, this time choosing an actual
  // standing grid. Reuse the same binary peer traffic and race clock.
  send("live-flag", { flag: "red" });
  const frozenStanding = race.inspect().elapsedMs;
  assert.throws(() => send("live-restart", { restartMethod: "invalid" }), { status: 400 });
  assert.throws(() => send("live-restart", { restartMethod: "standing" }), { status: 409 });
  const parked = [[a, 128, { ...pit(track.end - 12), speedKmh: 0 }],
    [b, 108, { ...pit(track.end - 20), speedKmh: 0 }], [c, 70, { ...pit(track.end - 28), speedKmh: 0 }]];
  await sendField(parked);
  await until(() => race.inspect().restart.canRelease, "parked standing field");
  send("live-restart", { restartMethod: "standing" });
  assert.equal(race.inspect().restart.method, "standing");
  await restartFrame("ss-resume-command", "ss", "countdown", f => f.restartMethod === "standing");
  for (let i = 0; i <= 10; i++) await sendField(parked, 1000);
  await until(() => race.inspect().restart.stage === "formation", "standing formation start");
  await restartFrame("ss-formation", "ss", "formation", f => f.restartMethod === "standing");
  assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
  await sendField([[a, 128, pit(track.end + 6)], [b, 108, pit(track.end + 4)], [c, 70, pit(track.end + 2)]]);
  for (let m = 55; m < elapsedFormation - 130; m += 38) {
    await sendField([[a, 128, { ...road(track.exitS + m), speedKmh: 96 }],
      [b, 108, { ...road(track.exitS + m - 14), speedKmh: 96 }], [c, 70, { ...road(track.exitS + m - 28), speedKmh: 96 }]], 1400);
  }
  await sendField([[a, 128, road(track.length - 116)], [b, 108, road(track.length - 130)], [c, 70, road(track.length - 144)]], 1400);
  await sendField([[a, 128, road(track.length - 78)], [b, 108, road(track.length - 92)], [c, 70, road(track.length - 106)]], 1400);
  await sendField([[a, 128, road(track.length - 40)], [b, 108, road(track.length - 54)], [c, 70, road(track.length - 68)]], 1400);
  const targets = race.inspect().restart.drivers;
  assert.deepEqual(targets.map(d => [d.id, d.order, d.gridTarget.s]), [[a.id, 1, track.grid[0].s], [b.id, 2, track.grid[1].s], [c.id, 3, track.grid[2].s]]);
  assert.equal(targets.every(d => !d.gridReady), true);
  const grid = (driver, index, extras = {}, offset = 0) => {
    return [driver, 128 - index * 20, { ...gridPose(track.grid[index], offset), ...extras }];
  };
  await sendField([grid(a, 0), [b, 108, { ...road(track.grid[1].s - 4), speedKmh: 0 }],
    [c, 70, { ...road(track.grid[2].s - 8), speedKmh: 0 }]], 1400);
  let standing = race.inspect().restart;
  assert.equal(standing.drivers[0].gridReady, true);
  assert.equal(standing.drivers[0].paceKmh, 0);
  assert(standing.drivers.slice(1).every(d => !d.gridReady && d.paceKmh >= 7), "following cars can crawl into their staggered slots");
  await sendField([grid(a, 0), grid(b, 1), grid(c, 2, {}, Math.PI)], 600);
  assert.deepEqual(race.inspect().restart.drivers.map(d => d.gridReady), [true, true, false], "wrong-way car blocks standing start");
  assert.equal(race.inspect().restart.canGreen, false);
  assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
  const gridded = [grid(a, 0), grid(b, 1), grid(c, 2)];
  await sendField(gridded);
  await until(() => race.inspect().restart?.canGreen, "all authored standing slots verified");
  const lights = () => {
    send("live-flag", { flag: "green" });
    const v = race.inspect();
    assert.equal(v.flag, "formation");
    assert.equal(v.restart.stage, "lights");
    assert.equal(v.restart.canGreen, false);
    assert.equal(v.restart.lightsStartHostMs, clock + 4000);
    assert.equal(v.restart.lightsOutHostMs, clock + 9500);
    assert.equal(v.elapsedMs, frozenStanding);
    assert.throws(() => send("live-flag", { flag: "green" }), { status: 409 });
    return v.restart;
  };
  lights();
  await sendField([grid(a, 0, { speedKmh: 8 }), grid(b, 1), grid(c, 2)]);
  await until(() => race.inspect().restart?.stage === "formation", "motion cancels standing lights");
  await restartFrame("ss-remains-after-light-cancel", "ss", "formation", f => f.restartMethod === "standing");
  assert.equal(race.inspect().restart.lightsOutHostMs, null);
  assert.equal(race.inspect().elapsedMs, frozenStanding);
  await sendField(gridded);
  lights();
  clock += 1800;
  await until(() => race.inspect().restart?.stage === "formation", "stale grid telemetry cancels standing lights");
  assert.equal(race.inspect().restartEpoch, 1);
  assert.equal(race.inspect().elapsedMs, frozenStanding);
  await sendField(gridded, 200);
  // The simulated clock advances several minutes in seconds of wall time; a
  // live observer reconnects here after the deliberate heartbeat timeout.
  const standingViewer = dialWatch(viewCode);
  standingViewer.on("message", (data, binary) => { if (!binary) viewerSnapshots.push(JSON.parse(data)); });
  await until(() => standingViewer.readyState === 1, "fresh observer at standing grid");
  standing = lights();
  await until(() => viewerSnapshots.some(v => v.restartStage === "lights" && v.restartMethod === "standing" &&
    v.restartLightsStartHostMs === standing.lightsStartHostMs && v.restartLightsOutHostMs === standing.lightsOutHostMs), "standing lamps sent to spectators");
  await restartFrame("ss-during-lights", "ss", "lights", f => f.restartLightsOutHostMs === standing.lightsOutHostMs);
  for (let i = 0; i < 9; i++) await sendField(gridded, 1000);
  await sendField(gridded, 499);
  assert.equal(clock, standing.lightsOutHostMs - 1);
  assert.equal(race.inspect().flag, "formation", "no green before lights-out");
  await restartFrame("ss-one-ms-before-lights-out", "ss", "lights");
  assert.equal(race.inspect().elapsedMs, frozenStanding);
  assert.equal(b.frames.findLast(f => f.peerId === a.id).race.dist, 40, "standing formation and lamps do not count toward scored distance");
  clock++;
  await until(() => race.inspect().flag === "green", "confirmed lights-out resumed live race");
  await restartFrame("ss-cleared-at-lights-out", null, null, f => f.flag === "green");
  record.restartPanels = { rsFromResumeThroughLeaderLine: true, ssFromResumeThroughLightsOut: true,
    ssSurvivesCancelledLights: true, panelCount };
  assert.equal(race.inspect().restartEpoch, 2);
  assert.equal(race.inspect().restartMethod, "standing");
  assert.equal(race.inspect().elapsedMs, frozenStanding);
  assert(race.inspect().log.some(e => e.action === "restart-lights-abort"));
  assert(race.inspect().log.some(e => e.action === "restart-green" && e.restartMethod === "standing"));
  await sendField(gridded.map(([driver, , sample]) => [driver, sample.trackS - track.length, sample]));
  await sendField([[a, 40, road(40)], [b, 24, road(24)]]);
  assert.equal(race.inspect().drivers[0].lap, 1, "standing rebase and first timing-line crossing preserve the completed-lap count");
  const previousBravo = b;
  previousBravo.ws.terminate();
  await until(() => !race.inspect().drivers.find(d => d.id === previousBravo.id).connected, "disconnected member visible");
  b = dial(previousBravo.id, previousBravo.token);
  await until(() => b.snapshot()?.raceId === ga.id, "same driver's race restored");
  assert.equal(b.snapshot().startsAt, firstStart);
  assert.equal(b.snapshot().drivers.find(d => d.id === b.id).name, "Bravo");
  send("live-penalty", { kind: "plus10", driver: a.id, reason: "测试扣时" });
  send("live-penalty", { kind: "dq", driver: c.id, reason: "测试取消资格" });
  await until(() => a.snapshot()?.penaltyS === 10 && c.snapshot()?.dq === true, "directed sanctions");
  assert.equal(b.snapshot().penaltyS, 0);
  assert.equal(saved.log.at(-1).reason, "测试取消资格");
  assert.throws(() => send("live-penalty", { kind: "plus5", driver: b.id, reason: " " }), { status: 400 });

  // Attempt to report a finish before its claimed time. Keep the claim ahead
  // of the now-longer marshal fixture's host clock, then send real timing.
  const impossibleEarly = race.inspect().elapsedMs / 1000 + 120;
  a.ctl({ type: "finish", id: ga.id, timeS: impossibleEarly, penaltyS: 0, laps: 1, bestLapMs: 55000 });
  const oldCountA = a.frames.length, oldCountB = b.frames.length;
  for (let i = 1; i <= 12; i++) {
    clock += 5000;
    a.packet(ga.id, Math.min(5895, i * 493), ++seq);
    b.packet(ga.id, Math.min(5895, i * 493 - 50), seq);
    const count = i;
    await until(() => b.frames.length >= oldCountB + count && a.frames.length >= oldCountA + count, "car pose relay");
  }
  a.ctl({ type: "finish", id: ga.id, timeS: 61, penaltyS: 0, laps: 1, bestLapMs: 61000 });
  // B's report follows its line crossing, and the server sorts Alpha behind Bravo after the +10 seconds.
  b.ctl({ type: "finish", id: ga.id, timeS: 63, penaltyS: 0, laps: 1, bestLapMs: 63000 });
  clock += 1000;
  b.packet(ga.id, 5895, ++seq);
  await until(() => race.inspect().phase === "finished", "server classified the entire grid");
  assert.deepEqual(race.inspect().results.rows.map(r => [r.name, r.timeS, !!r.dq]), [
    ["Bravo", 63, false], ["Alpha", 71, false], ["Charlie", null, true],
  ]);
  assert.equal(saved.results.final, true);
  const after = race.inspect().elapsedMs;
  clock += 3300;
  assert.equal(race.inspect().elapsedMs, after);
  send("live-reset");
  assert.equal(race.inspect().phase, "lobby");
  assert.equal(race.inspect().drivers.length, 0);
  assert.equal(race.inspect().results.rows[2].dq, true);
  await until(() => [a, b, c].every(p => p.ws.readyState === 3), "completed sockets closed");
  const full = [];
  for (let i = 0; i < 24; i++) full.push(await join("peer_field_" + i, "Driver " + (i + 1)));
  const extra = dial("peer_overflow");
  await until(() => extra.ws.readyState === 3, "25th driver refused");
  assert.equal(race.inspect().drivers.length, 24);

  testEvent = { ...testEvent, code: randomBytes(12).toString("base64url"), preset: { ...testEvent.preset,
    mode: "drill", race: { ...testEvent.preset.race, opponents: 3 } } };
  assert.equal(race.inspect().mode, "drill");
  const runner = dial("peer_ai_runner", undefined, undefined, "2");
  await until(() => runner.states.some(v => v.t === "drill"), "isolated AI drill runner connected");
  runner.ws.send(JSON.stringify({ t: "drill-ready", count: 3 }));
  await until(() => race.inspect().drivers.every(d => d.ready), "AI drill ready");
  send("live-start");
  assert.equal(race.inspect().warmup, null);
  assert.equal(race.inspect().startsAt, clock + 10500);
  assert.throws(() => send("live-warmup-lights"), { status: 409 });
  record.ok = true;
  await writeFile(replayFile, JSON.stringify(replay, null, 2) + "\n");
  record.commonGrid = ga.grid.length;
  record.maximumSeatsTested = full.length;
  record.rules = ["ready minimum", "shared start", "green-light formation lap is required and unscored", "complete observed warmup with real staggered grid positions",
    "AI drill retains the original start",
    "official lights gate and cancelled lights preserve warmup", "late join refused", "same-origin", "peer identity",
    "VSC dynamic signed delta and finish-line wrap", "VSC ending and red precedence", "verified local single/double yellow and next green",
    "red stops clock", "pit queue blocks early restart", "rolling restart at timing line", "standing starts from authored grid with synchronized lights",
    "standing rejects wrong-way and moving cars", "standing cancels stale or moved stops", "standing preserves scored laps", "read-only broadcast with independent seats",
    "reconnect same driver", "server penalty changes rank", "DSQ", "durable results"];
} finally {
  for (const ws of sockets) ws.terminate();
  race.close();
  await new Promise(resolve => http.close(resolve));
  await writeFile(reportFile, JSON.stringify(record, null, 2));
}
console.log(JSON.stringify(record));
