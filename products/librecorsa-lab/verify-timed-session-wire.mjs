import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "timed-session-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const storage = await mkdtemp(path.join(tmpdir(), "lc-timed-wire-"));
const file = path.join(storage, "official.json");
let clock = 1_861_480_800_000, seq = 0, invite = null;
const now = () => clock;
const control = createRaceControl({ file, now });
const relay = control.attachRelay(wire, layouts);
const http = createServer(async (request, response) => {
  const url = new URL(request.url, origin);
  if (await control.manage(request, response, url)) return;
  if (!control.public(request, response, url)) response.writeHead(404).end();
});
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const timingSockets = new Set();
const results = {};
const until = async (check, label) => {
  for (let i = 0; i < 160; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw Error("Timed out: " + label);
};
async function controlState() {
  const resp = await fetch(origin + "/api/racecontrol");
  assert.equal(resp.status, 200);
  return resp.json();
}
async function post(action, args = {}, expectedStatus = 200) {
  const state = await controlState();
  const response = await fetch(origin + "/api/racecontrol", { method: "POST",
    headers: { "content-type": "application/json", "x-race-control-token": state.csrf, origin },
    body: JSON.stringify({ action, revision: state.event?.revision ?? 0, liveRevision: state.live?.revision,
      raceId: state.live?.raceId, ...args }),
  });
  const value = await response.json();
  assert.equal(response.status, expectedStatus, action + ": " + JSON.stringify(value).slice(0, 220));
  return value;
}
async function publish(kind, segment, minutes, trackId = "rwanda_official") {
  const state = await post("publish", { preset: { ...defaults, name: segment ?? "正赛", trackId,
    sessionType: kind, segment, durationMinutes: minutes, race: { ...defaults.race } } });
  invite = state.event;
  return state;
}
function dial(id, key = randomBytes(18).toString("hex")) {
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: invite.code, peer: id, token: key, v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion }).toString();
  const ws = new wire.WebSocket(url, { origin });
  const received = [], messages = [], memory = new wire.StateInfoMemory();
  sockets.push(ws);
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    if (!binary) { messages.push(JSON.parse(data)); return; }
    const decoded = wire.decodeState(data, memory);
    if (decoded.ok) {
      received.push(decoded.packet);
      if (received.length > 400) received.shift();
      if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
    }
  });
  const peer = { id, key, ws, received, messages,
    ctl: ctl => ws.send(JSON.stringify({ from: id, ctl })),
    room: () => messages.findLast(e => e.t === "pitwall")?.room,
    start: () => messages.findLast(e => e.ctl?.type === "lobby")?.ctl.lobby.race,
  };
  return peer;
}
async function join(id, name, key) {
  const d = dial(id, key);
  await until(() => d.messages.find(p => p.t === "welcome"), "welcome " + id);
  d.ctl({ type: "hello", name, color: "#abdef9", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => d.room()?.self === id, "identified " + id);
  return d;
}
async function ready(...peers) {
  for (const d of peers) d.ctl({ type: "ready", ready: true });
  await until(() => relay.inspect().drivers.filter(d => peers.some(p => p.id === d.id)).every(d => d.ready), "driver readiness");
}
async function viewer(state) {
  const url = new URL("/api/race-broadcast", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ code: state.watchCode, timing: "1" }).toString();
  const ws = new wire.WebSocket(url, { origin }), messages = [];
  sockets.push(ws);
  timingSockets.add(ws);
  ws.on("close", () => timingSockets.delete(ws));
  ws.on("error", () => {});
  ws.on("message", (data, binary) => { assert(!binary); messages.push(JSON.parse(data)); });
  await until(() => messages.some(a => a.type === "timing"), "watch timing");
  return messages;
}
function road(dist, lateral = 0, trackId = invite.preset.trackId) {
  const track = layouts[trackId];
  const s = ((dist % track.length) + track.length) % track.length;
  let lo = 0, hi = track.samples.length - 1;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (track.samples[mid].s < s) lo = mid + 1; else hi = mid; }
  const low = track.samples[Math.max(0, lo - 1)], high = track.samples[lo];
  const ratio = high.s > low.s ? (s - low.s) / (high.s - low.s) : 0;
  return { s, pos: low.p.map((x, i) => x + ratio * (high.p[i] - x) + (i === 0 ? lateral : 0)) };
}
async function field(at, rows, raceId) {
  // The fake server clock runs ~80× faster than wall time; acknowledge the
  // wire heartbeat between simulated observations before jumping it again.
  for (const socket of timingSockets) if (socket.readyState === 1) socket.pong();
  clock = at;
  const marker = ++seq;
  for (const [peer, distance, speed, lateral = 0] of rows) {
    const { s, pos } = road(distance, lateral);
    const packet = { peerId: peer.id, name: "Untrusted packet name", driverCode: "BOT", teamColorHex: "#ffffff",
      vehicle: "lc26", trackId: invite.preset.trackId, timestampMs: marker * 100, seq: marker,
      pos, speedKmh: speed, trackS: s, quat: [0, 0, 0, 1], linVel: [0, 0, speed / 3.6],
      angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0,
      race: { id: raceId, dist: 19000, fin: 1, best: 1000 },
    };
    peer.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    peer.ctl({ type: "ping", t0: marker });
  }
  await until(() => rows.every(([p]) => p.messages.some(i => i.ctl?.type === "pong" && i.ctl.t0 === marker)), "processed vehicle frames");
  return marker;
}

try {
  for (const bad of [{ sessionType: "practice", segment: "Q1", durationMinutes: 30 },
    { sessionType: "qualifying", segment: "Q2", durationMinutes: 91 }, { sessionType: "practice", segment: "FP1", durationMinutes: 1.1 }]) {
    await post("publish", { preset: { ...defaults, name: "invalid config", ...bad } }, 400);
  }
  const fp = await publish("practice", "FP1", 1);
  assert.equal(fp.live.remainingMs, 60_000);
  assert.equal(fp.live.timedPhase, "waiting");
  const fpa = await join("peer_fp_alpha", "Practice");
  await ready(fpa);
  const liveA = (await post("live-start")).live;
  assert.equal(liveA.warmup, null);
  assert.equal(liveA.phase, "grid");
  const startA = liveA.startsAt;
  await field(startA + 1000, [[fpa, -20, 120]], liveA.raceId);
  await field(startA + 1700, [[fpa, 20, 180]], liveA.raceId);
  const fpb = await join("peer_fp_bravo", "Late seat");
  assert.equal(fpb.start()?.id, liveA.raceId);
  assert(fpb.start().grid.includes(fpb.id));
  assert.equal(fpa.room().timedStaging, "pit");
  assert.equal(fpb.room().timedStaging, "pit");
  (await post("live-flag", { flag: "vsc" }, 409));
  const stoppedAt = (await post("live-flag", { flag: "red" })).live.remainingMs;
  await field(clock + 700, [[fpa, 45, 125]], liveA.raceId);
  await field(clock + 700, [[fpa, 62, 96]], liveA.raceId);
  const redDriver = relay.inspect().drivers.find(d => d.id === fpa.id);
  assert.equal(Number.isFinite(redDriver.redDeltaS), true, "red offers signed dynamic delta");
  assert.equal(Number.isFinite(redDriver.redTargetKmh), true);
  assert.equal(relay.inspect().remainingMs, stoppedAt);
  clock += 5000;
  assert.equal(relay.inspect().remainingMs, stoppedAt, "red freezes session clock");
  await post("live-restart", { restartMethod: "rolling" }, 409);
  const resume = (await post("live-flag", { flag: "green" })).live;
  assert.equal(resume.remainingMs, stoppedAt);
  assert.equal(resume.restart, null);
  await post("live-penalty", { driver: fpa.id, kind: "plus5", reason: "timed rules" }, 400);
  const fpFinish = await post("live-finish");
  assert.equal(fpFinish.live.timedPhase, "finished");
  assert.deepEqual(fpFinish.live.results.rows.map(d => d.position), [null, null], "outlap is not a timed result");
  assert.equal(fpFinish.sessionArchives["multiplayer-FP1"].results.final, true);
  results.practice = { singleDriverStart: true, lateSeat: true, redDelta: redDriver.redDeltaS, pausedMs: resume.pausedMs, noOutlapResult: true };

  await publish("practice", "FP2", 1);
  const [fpFront, fpBack] = [await join("peer_fp_finish_a", "Practice first"), await join("peer_fp_finish_b", "Practice second")];
  await ready(fpFront, fpBack);
  const fp2 = (await post("live-start")).live;
  const finishAt = fp2.startsAt + 60_000;
  const practiceFrame = (offset, a, b) => field(finishAt + offset,
    [[fpFront, a, 180], [fpBack, b, 180]], fp2.raceId);
  await practiceFrame(-300, -26, -110);
  await practiceFrame(200, -7, -87);
  assert.equal(relay.inspect().timedPhase, "chequered");
  assert(relay.inspect().drivers.every(row => !row.runComplete));
  await practiceFrame(800, 29, -58);
  assert.equal(relay.inspect().drivers.find(row => row.id === fpFront.id).runComplete, true);
  assert.equal(relay.inspect().drivers.find(row => row.id === fpBack.id).runComplete, false);
  assert.equal(relay.inspect().timedPhase, "chequered");
  await practiceFrame(1700, 70, 12);
  const automatic = await until(() => relay.inspect().results?.final && relay.inspect(), "practice ends automatically after the last control-line crossing");
  assert.equal(automatic.timedPhase, "finished");
  assert(automatic.results.rows.every(row => row.position === null), "the closing outlap cannot count as a valid flying lap");
  results.practice.automaticFlagFinish = true;
  results.practice.individualFinish = true;
  const practiceLength = layouts[invite.preset.trackId].length;
  let callbackAt = 1700;
  for (let dist = 120; dist <= practiceLength + 30; dist += 50) {
    callbackAt += 900;
    await practiceFrame(callbackAt, dist, 12);
  }
  const flagged = await until(() => relay.inspect().drivers.find(row => row.id === fpFront.id)?.practiceGridDrop === 5,
    "second verified finish crossing attaches a five-place grid penalty");
  assert.equal(flagged, true);
  assert.equal(relay.inspect().drivers.find(row => row.id === fpBack.id).practiceGridDrop, undefined);
  assert.equal(relay.inspect().results.rows.find(row => row.peer === fpFront.id).practiceGridDrop, 5);
  assert.equal(relay.inspect().log.filter(row => row.action === "practice-extra-crossing").length, 1);
  results.practice.extraCrossingOnlyOnce = true;

  const q1 = await publish("qualifying", "Q1", 2);
  const [a, b, c] = [await join("peer_q1_alpha", "Alpha"), await join("peer_q1_bravo", "Bravo"), await join("peer_q1_cutcar", "Cut car")];
  const view = await viewer(q1);
  await ready(a, b, c);
  const open = (await post("live-start")).live;
  const start = open.startsAt, id = open.raceId;
  const length = layouts[invite.preset.trackId].length;
  a.ctl({ type: "finish", id, timeS: 1, penaltyS: 0, laps: 50, bestLapMs: 1000 });
  function drive(ms) {
    return field(start + ms, [[a, -20 + ms * .070, 252], [b, -100 + ms * .080, 288],
      [c, -70 + Math.min(ms, 64_000) * .100, ms < 64000 ? 360 : 0, (ms >= 40_000 && ms < 45_000) || ms >= 64_000 ? 70 : 0]], id);
  }
  await drive(100);
  for (let i = 400; i <= 100_000; i += 800) await drive(i);
  assert.equal(relay.inspect().phase, "racing");
  results.firstLapsDebug = { race: relay.inspect(), viewing: view.at(-1) };
  const frame = await until(() => view.findLast(t => t.drivers?.some(d => Number.isFinite(d.mini?.bestLapMs) && d.id === a.id)), "shared valid-lap ranking");
  delete results.firstLapsDebug;
  assert.equal(frame.drivers[0].id, b.id);
  assert.equal(frame.drivers[0].position, 1);
  assert.equal(frame.drivers.find(d => d.id === c.id).position, null, "course cut lacks a valid ranking");
  assert.equal(frame.drivers.find(d => d.id === c.id).mini.bestLapMs, null);
  for (let i = 100_400; i <= 121_200; i += 800) await drive(i);
  assert.equal(relay.inspect().timedPhase, "chequered");
  assert.equal(relay.inspect().remainingMs, 0);
  const closedSeat = dial("peer_after_cutoff");
  await until(() => closedSeat.ws.readyState === 3, "new seats closed at checkered");
  for (let i = 122_000; i <= 170_000; i += 800) await drive(i);
  const qFinish = await controlState();
  const finalRows = qFinish.live.results.rows;
  assert.equal(qFinish.live.phase, "finished");
  assert.deepEqual(finalRows.map(d => [d.name, d.position, d.laps]), [["Bravo", 1, 2], ["Alpha", 2, 2], ["Cut car", null, 0]]);
  assert(Math.abs(finalRows[0].timeS - length / 80) <= .01);
  assert(Math.abs(finalRows[1].timeS - length / 70) <= .01);
  await until(() => view.some(t => t.timedPhase === "finished" && t.drivers[0]?.id === b.id), "shared final result");
  const cool = await drive(171_000);
  await until(() => a.received.some(p => p.peerId === b.id && p.seq === cool && p.speedKmh >= 280), "cool-down poses remain live");
  assert.deepEqual(relay.inspect().results.rows, finalRows, "cool-down frames cannot revise classification");
  const q2 = await publish("qualifying", "Q2", 1);
  assert.equal(q2.live.remainingMs, 60_000);
  assert.equal(q2.live.results, null);
  assert.equal(q2.sessionArchives["multiplayer-Q1"].results.rows[0].name, "Bravo");
  assert.equal(JSON.parse(await readFile(file + ".multiplayer-Q1.json", "utf8")).segment, "Q1");
  assert.equal(JSON.parse(await readFile(file + ".multiplayer-FP1.json", "utf8")).segment, "FP1");
  const q2Peer = await join("peer_q2_redflag", "Red test");
  await ready(q2Peer);
  const openQ2 = (await post("live-start")).live;
  const q2Start = openQ2.startsAt;
  const q2Id = openQ2.raceId;
  for (let ms = 100; ms < 61_000; ms += 800) {
    await field(q2Start + ms, [[q2Peer, -20 + ms * .045, 162]], q2Id);
  }
  assert.equal(relay.inspect().timedPhase, "chequered");
  const redQ2 = (await post("live-flag", { flag: "red" })).live;
  assert.equal(redQ2.timedPhase, "finished");
  assert.equal(redQ2.flag, "red", "classification leaves emergency red return active");
  assert.equal(redQ2.results.rows[0].position, null, "an emergency red voids the remaining flying lap");
  await field(clock + 600, [[q2Peer, -20 + 61_500 * .045, 162]], q2Id);
  await field(clock + 600, [[q2Peer, -20 + 62_100 * .045, 162]], q2Id);
  assert.equal(Number.isFinite(relay.inspect().drivers[0].redDeltaS), true);
  clock += 5000;
  const released = (await post("live-flag", { flag: "green" })).live;
  assert.equal(released.flag, "green");
  assert.equal(released.elapsedMs, redQ2.elapsedMs, "post-classification release cannot rewind the archived clock");
  const restoredControl = createRaceControl({ file, now });
  const restoredRelay = restoredControl.attachRelay(wire, layouts);
  assert.deepEqual(Object.keys(restoredRelay.inspectSessionArchives()).sort(), ["multiplayer-FP1", "multiplayer-FP2", "multiplayer-Q1", "multiplayer-Q2"]);
  restoredRelay.close();
  const oldPath = path.join(storage, "old-official.json");
  const { sessionType, segment, durationMinutes, ...oldPreset } = defaults;
  const oldEvent = { code: randomBytes(12).toString("base64url"), active: true, revision: 1, updatedAt: clock,
    preset: { ...oldPreset, name: "旧赛事" } };
  const oldResult = { mode: "multiplayer", code: oldEvent.code, at: clock, raceId: "official-old-result", log: [],
    results: { type: "result", id: "official-old-result", final: true, rows: [] } };
  await writeFile(oldPath, JSON.stringify(oldEvent));
  await writeFile(oldPath + ".series.json", JSON.stringify(oldResult));
  const oldRelay = createRaceControl({ file: oldPath, now }).attachRelay(wire, layouts);
  assert.equal(oldRelay.inspect().sessionType, "race");
  assert.equal(oldRelay.inspect().remainingMs, null);
  assert.deepEqual(oldRelay.inspect().results, oldResult.results);
  oldRelay.close();
  results.qualifying = { fastest: finalRows[0].bestLapMs, runnerUp: finalRows[1].bestLapMs,
    withoutLegalLap: finalRows[2].name, acceptedFlyingLapsAtCutoff: true, newSeatRefusedAtCutoff: true,
    survivingArchiveIncludesSeparateRounds: true, emergencyRedAfterCheckered: true, legacyRacePreserved: true };

  if (process.env.PITWALL_VERIFY_TIMED_WITHOUT_24 !== "1") {
    results.rosters = [];
    results.fullTimedGarages = [];
    for (const trackId of Object.keys(layouts)) {
      const wholeField = await publish("race", null, null, trackId);
      const fieldView = await viewer(wholeField);
      const seats = [];
      for (let i = 0; i < 24; i++) seats.push(await join("peer_full_" + i, "Driver " + (i + 1)));
      await ready(...seats);
      const overflow = dial("peer_twenty_fifth");
      await until(() => overflow.ws.readyState === 3, "25th seat refused");
      const grid = (await post("live-start")).live;
      assert.equal(grid.drivers.length, 24);
      assert.equal(grid.warmup.drivers.length, 24);
      await until(() => seats.every(d => d.start()?.grid.length === 24), "24-seat shared native grid");
      const rawLobby = seats[0].messages.findLast(e => e.ctl?.type === "lobby").ctl;
      const nativeLobby = wire.sanitizeControl(rawLobby);
      assert.equal(nativeLobby?.lobby?.players.length, 24, "native lobby parser retains the full authorized roster");
      assert.equal(nativeLobby?.lobby?.race?.grid.length, 24, "native start parser retains the final four authored slots");
      const boxes = grid.warmup.drivers.map(d => d.gridTarget);
      assert.equal(new Set(boxes.map(box => [box.x, box.z].join(","))).size, 24);
      const frameNo = await field(grid.warmup.releaseAt + 400, seats.map((seat, i) => [seat, boxes[i].s, 27]), grid.raceId);
      await until(() => seats[0].received.some(p => p.peerId === seats[23].id && p.seq === frameNo), "full last seat motion reaches peers");
      await until(() => fieldView.some(frame => frame.drivers?.length === 24 && frame.drivers.every(row => row.hasPose)), "entire field present in spectator timing");
      await post("force-close");
      results.rosters.push({ trackId, ready: 24, distinctWarmupGrid: 24, allPosesRelayed: true, twentyFifthRefused: true });

      const track = layouts[trackId];
      const { pitLane } = JSON.parse(await readFile(path.join(release, "web", "tracks", trackId, "track_data.json"), "utf8"));
      assert.equal(track.pitCapacity, 24, `${trackId} has 24 official timed bays`);
      assert.equal(pitLane.boxes.length, track.pitCapacity, `${trackId} published mesh agrees with relay capacity`);
      assert(pitLane.boxes.every(box => box.length === 4 && box.every(Number.isFinite)), `${trackId} has grounded coordinate and heading data`);
      const bayDistances = pitLane.boxes.flatMap(([x, , z], i) => pitLane.boxes.slice(i + 1).map(([otherX, , otherZ]) => Math.hypot(x - otherX, z - otherZ)));
      assert(Math.min(...bayDistances) >= 4, `${trackId} provides physically distinct positions for all 24 cars`);
      await publish("practice", "FP2", 2, trackId);
      const garage = [];
      for (let i = 0; i < track.pitCapacity; i++) garage.push(await join("peer_full_bays_" + i, "Garage " + (i + 1)));
      await ready(...garage);
      const opened = (await post("live-start")).live;
      assert.equal(opened.drivers.length, 24);
      await until(() => garage.every(d => d.room()?.timedStaging === "pit" && d.start()?.id === opened.raceId), "full timed field starts in garages");
      const garageIndices = garage.map(d => d.start().grid.indexOf(d.id));
      assert.deepEqual(garageIndices, Array.from({ length: 24 }, (_, i) => i));
      for (const [index, driver] of garage.entries()) {
        assert(pitLane.boxes[garageIndices[index]], `seat ${index + 1} has an authored pit bay`);
        assert(driver.messages.findIndex(e => e.t === "pitwall" && e.room.raceId === opened.raceId && e.room.timedStaging === "pit") <
          driver.messages.findIndex(e => e.ctl?.type === "lobby" && e.ctl?.lobby?.race?.id === opened.raceId),
          "private staging message reaches driver before native start packet");
      }
      await post("force-close");
      results.fullTimedGarages.push({ trackId, garageCapacity: track.pitCapacity, authoredBays: pitLane.boxes.length,
        eachDriverStagedInOwnBay: true, minimumBaySeparationM: Math.round(Math.min(...bayDistances) * 100) / 100 });
    }

    const track = layouts.rwanda_official_short;
    // Test a future/older chassis layout with fewer bays without shrinking the real track fixture.
    const shallowBays = 22;
    layouts.rwanda_official_short = { ...track, pitCapacity: shallowBays };
    try {
      await publish("practice", "FP2", 2, "rwanda_official_short");
      const garage = [];
      for (let i = 0; i < shallowBays; i++) garage.push(await join("peer_garage_" + i, "Garage " + (i + 1)));
      await ready(...garage);
      const mixed = (await post("live-start")).live;
      const late = [];
      for (let i = shallowBays; i < 24; i++) late.push(await join("peer_latecell_" + i, "Late " + (i + 1)));
      assert(late.every(d => d.room().timedStaging === "grid"));
      const first = garage[0];
      first.ws.terminate();
      const reconnect = await join(first.id, "Garage 1", first.key);
      await until(() => reconnect.start()?.grid.length === 24, "timed late full roster in reduced-bay fixture");
      assert.equal(reconnect.room().timedStaging, "pit");
      assert(reconnect.messages.findIndex(e => e.t === "pitwall" && e.room.raceId === mixed.raceId) <
        reconnect.messages.findIndex(e => e.ctl?.type === "lobby" && e.ctl?.lobby?.race?.id === mixed.raceId),
        "timed staging reaches a reconnecting seat before its start packet");
      await post("force-close");
      results.timedStaging = { fixture: "reduced-bay-capacity", garageCapacity: shallowBays,
        lateGridSeats: late.length, garageSeatRetainedOnReconnect: true };
    } finally { layouts.rwanda_official_short = track; }
  }
  results.ok = true;
} finally {
  for (const ws of sockets) ws.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
  await writeFile(report, JSON.stringify(results, null, 2));
  // Only remove the unique, explicitly verified directory dedicated to this test.
  assert.equal(path.dirname(storage), path.resolve(tmpdir()));
  assert(path.basename(storage).startsWith("lc-timed-wire-"));
  await rm(storage, { recursive: true, force: true });
}
console.log(JSON.stringify(results));
