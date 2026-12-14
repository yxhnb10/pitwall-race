import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { managedContactVersion } from "./racewall/contact-sync.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const report = process.argv[3] ?? path.join(release, "mandatory-pit-wire-result.json");
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const track = layouts.rwanda_official;
const tmp = await mkdtemp(path.join(os.tmpdir(), "pitwall-required-stop-")), file = path.join(tmp, "event.json");
let clock = 1_800_000_000_000;
const ctl = createRaceControl({ file, now: () => clock });
const relay = ctl.attachRelay(wire, layouts);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  if (!(await ctl.manage(req, res, url)) && !ctl.public(req, res, url)) res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`, endpoint = origin + "/api/racecontrol";
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const until = async (fn, what) => {
  for (let n = 0; n < 100; n++) { const value = fn(); if (value) return value; await sleep(10); }
  throw Error(`Timed out waiting for ${what}`);
};
const wrap = s => ((s % track.length) + track.length) % track.length;
const road = s => ({ s: wrap(s), pos: track.samples[Math.min(track.samples.length - 1, Math.floor(wrap(s) / 5))].p, speed: 100 });
const grid = ({ x, y, z, s, yawRad }) => ({ s, pos: [x, y, z], speed: 0, quat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)] });
const pit = m => {
  const p = track.lane.find(p => p.at + p.length >= m), f = (m - p.at) / p.length;
  return { s: wrap(track.entryS + m), pos: [p.a + f * p.dx, p.y + f * p.dy, p.b + f * p.dz], speed: 72 };
};
const bay = box => ({ s: wrap(track.entryS + box.m), pos: [box.x, box.y, box.z], speed: 0 });
let code, id, seq = 0;
const checkRows = () => relay.inspect().drivers;
async function join(peerId, name, token = randomBytes(18).toString("hex")) {
  const uri = new URL("/api/race-session", origin.replace("http", "ws"));
  uri.search = new URLSearchParams({ event: code, peer: peerId, token, v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const ws = new wire.WebSocket(uri, { origin }), messages = [], incoming = new Map(), memory = new wire.StateInfoMemory();
  sockets.push(ws);
  const send = ctl => ws.send(JSON.stringify({ from: peerId, ctl }));
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    if (!binary) { messages.push(JSON.parse(data)); return; }
    const frame = wire.decodeState(data, memory);
    if (frame.ok) {
      if (frame.info) memory.set(frame.packet.peerId, frame.info);
      incoming.set(frame.packet.peerId, frame.packet.seq);
    }
  });
  await until(() => messages.some(m => m.t === "welcome"), "welcome");
  if (!checkRows().some(d => d.id === peerId)) send({ type: "hello", name, code: name.slice(0, 3), color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => checkRows().some(d => d.id === peerId && d.connected), "driver roster");
  return { id: peerId, token, ws, send, incoming, messages,
    pose(dist, { pos, s, speed, quat = [0, 0, 0, 1] }, n) {
      const pkt = { peerId, name, driverCode: name.slice(0, 3), teamColorHex: "#CFFF24", vehicle: "lc26",
        trackId: "rwanda_official", timestampMs: n * 200, seq: n, pos, quat, linVel: [0, 0, speed / 3.6], angVel: [0, 0, 0],
        steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0, trackS: s, speedKmh: speed,
        race: { id, dist, fin: null, best: null } };
      ws.send(wire.encodeState(pkt, wire.stateInfoJson(pkt)));
    },
  };
}
function action(type, fields) {
  const live = relay.inspect();
  return relay.command({ action: type, liveRevision: live.revision, raceId: live.raceId, ...fields }, "Fixture Steward");
}

try {
  const initial = await (await fetch(endpoint)).json();
  let revision = 0;
  const publish = (race, more = {}) => fetch(endpoint, { method: "POST",
    headers: { origin, "content-type": "application/json", "x-race-control-token": initial.csrf },
    body: JSON.stringify({ revision, action: "publish", preset: { ...defaults, name: "Required stop fixture", ...more, race: { ...defaults.race, ...race } } }),
  });
  for (const pitStops of [-1, .5, 2, 4]) assert.equal((await publish({ laps: 2, pitStops })).status, 400);
  const timed = await (await publish({ laps: 2, pitStops: 1 }, { sessionType: "practice", segment: "FP1", durationMinutes: 5 })).json();
  assert.equal(timed.event.preset.race.pitStops, 0, "practice cannot have required stops");
  assert.equal(timed.live.requiredPitStops, undefined);
  revision = timed.event.revision;
  const saved = await (await publish({ laps: 2, pitStops: 1 })).json();
  code = saved.event.code;
  assert.equal(saved.event.preset.race.pitStops, 1);
  assert.equal(saved.live.requiredPitStops, 1);
  const invite = await (await fetch(origin + "/api/race-event?code=" + code)).json();
  assert.equal(invite.race.pitStops, 1);

  let a = await join("peer_fixtureA", "AAA"), b = await join("peer_fixtureB", "BBB");
  a.send({ type: "ready", ready: true }); b.send({ type: "ready", ready: true });
  await until(() => checkRows().length === 2 && checkRows().every(d => d.ready), "both drivers ready");
  action("live-start");
  id = relay.inspect().raceId;
  const sendBoth = async (advance, dist, x, y = x, bDist = dist) => {
    clock += advance;
    ++seq;
    a.pose(dist, x, seq); b.pose(bDist, y, seq);
    await until(() => a.incoming.get(b.id) === seq && b.incoming.get(a.id) === seq, `accepted poses #${seq} at ${dist.toFixed(1)} m`);
  };
  const ga = track.grid[0], gb = track.grid[1];
  await sendBoth(relay.inspect().warmup.releaseAt - clock, ga.s - track.length, grid(ga), grid(gb), gb.s - track.length);
  for (let n = 38; n < track.length - 22; n += 38) await sendBoth(1400, n, road(ga.s + n), road(gb.s + n));
  await sendBoth(1400, 0, grid(ga), grid(gb));
  await until(() => relay.inspect().warmup.canStart, "completed warmup");
  action("live-warmup-lights");
  while (relay.inspect().phase !== "racing") await sendBoth(1000, 0, grid(ga), grid(gb));
  const green = relay.inspect().startsAt;
  assert(a.messages.some(m => m.room?.contactMode === "server-v1"), "current production wire uses managed contact");
  assert(checkRows().every(d => d.completedPitStops === 0));
  for (let dist = 750; dist <= 5250; dist += 750) await sendBoth(10000, dist, road(dist));
  action("live-flag", { flag: "vsc" });
  const first = track.serviceBoxes[0], second = track.serviceBoxes[1];
  for (let m = track.start - 4; m < first.m; m += 4) await sendBoth(200, 5266 + m, pit(m));
  for (let n = 0; n <= 12; n++) await sendBoth(200, 5500, bay(first), bay(first));
  assert.equal(checkRows().find(d => d.id === a.id).completedPitStops, 1, "real box and dwell are accepted under VSC");
  assert.equal(checkRows().find(d => d.id === b.id).completedPitStops, 0, "same position is the wrong bay for P2");
  assert(second.m > first.m);
  const disconnected = new Promise(resolve => a.ws.once("close", resolve));
  a.ws.close(); await disconnected;
  a = await join(a.id, "AAA", a.token);
  for (let n = 0; n <= 13; n++) await sendBoth(200, 5500, bay(first));
  assert.equal(checkRows().find(d => d.id === a.id).completedPitStops, 1, "reconnect in the same bay cannot double count");
  action("live-flag", { flag: "green" });
  // Skip all telemetry at the first pit exit. Two observations on the
  // circuit support an independent second visit even after that outage.
  await sendBoth(12_000, track.length + 1000, road(1000));
  await sendBoth(250, track.length + 1005, road(1005));
  for (let dist = 1600; dist < 5200; dist += 650) await sendBoth(9000, track.length + dist, road(dist));
  await sendBoth(6000, track.length + 5250, road(5250));
  for (let m = track.start - 4; m < first.m; m += 4) await sendBoth(200, track.length + 5266 + m, pit(m));
  for (let n = 0; n <= 12; n++) await sendBoth(200, track.length + 5500, bay(first), bay(first));
  assert.equal(checkRows().find(d => d.id === a.id).completedPitStops, 2, "new entry after missing exit evidence is counted");
  await sendBoth(15000, track.length * 2, road(0));
  const elapsedS = (clock - green) / 1000;
  const finish = (driver, sec) => driver.send({ type: "finish", id, timeS: sec, laps: 2, penaltyS: 0, bestLapMs: 78500 });
  finish(b, elapsedS - 10);
  await until(() => relay.inspect().results?.rows.some(r => r.peer === b.id && r.timeS !== null), "P2 finish with penalty");
  finish(b, elapsedS - 11);
  finish(a, elapsedS - 4);
  await until(() => relay.inspect().phase === "finished", "final classification");
  const result = relay.inspect().results;
  assert.deepEqual(result.rows.map(r => [r.peer, r.completedPitStops, r.penaltyS, r.pitStopPenaltyS]), [[a.id, 2, 0, 0], [b.id, 0, 30, 30]]);
  assert.equal(result.rows[1].timeS, elapsedS + 20);
  const archive = JSON.parse(await readFile(file + ".series.json", "utf8"));
  assert.deepEqual(archive.results, result);
  const notes = archive.log.filter(e => e.action === "pit-stop-missed");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].driver, b.id);
  assert.equal(notes[0].seconds, 30);

  // All-AI uses the same observed bay/dwell and final penalty, with separate archives.
  revision = saved.event.revision;
  const mode = { mode: "drill" };
  assert.equal((await publish({ laps: 2, opponents: 2, pitStops: 2 }, mode)).status, 400);
  const drillTimed = await (await publish({ laps: 2, opponents: 2, pitStops: 1 },
    { ...mode, sessionType: "qualifying", segment: "Q1", durationMinutes: 5 })).json();
  assert.equal(drillTimed.event.preset.race.pitStops, 0);
  assert.equal(drillTimed.live.requiredPitStops, undefined);
  revision = drillTimed.event.revision;
  const drillDefault = await (await publish({ laps: 2, opponents: 2 }, mode)).json();
  assert.equal(drillDefault.event.preset.race.pitStops, 0);
  revision = drillDefault.event.revision;
  const drillRace = await (await publish({ laps: 2, opponents: 2, pitStops: 1 }, mode)).json();
  assert.equal(drillRace.live.requiredPitStops, 1);
  const drillInvite = await (await fetch(origin + "/api/race-event?code=" + drillRace.event.code)).json();
  assert.equal(drillInvite.race.pitStops, 1);
  const drillUri = new URL("/api/race-session", origin.replace("http", "ws"));
  drillUri.search = new URLSearchParams({ event: drillRace.event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: "2" });
  const runner = new wire.WebSocket(drillUri, { origin }), runnerMessages = [];
  sockets.push(runner);
  runner.on("error", () => {});
  runner.on("message", (raw, binary) => { if (!binary) runnerMessages.push(JSON.parse(raw)); });
  await until(() => runnerMessages.some(m => m.t === "drill" && m.room.requiredPitStops === 1), "AI runner receives stop rule");
  const send = data => runner.send(JSON.stringify(data));
  send({ t: "drill-ready", count: 2 });
  await until(() => checkRows().length === 2 && checkRows().every(d => d.ready), "AI drivers ready");
  action("live-start");
  const drillStart = relay.inspect();
  clock = drillStart.startsAt;
  let frameCount = 0;
  const drillBoth = async (advance, dist, x = road(dist), y = x, finish = false) => {
    clock += advance;
    const tick = ++frameCount;
    const time = (clock - drillStart.startsAt) / 1000;
    send({ t: "drill-frame", id: drillStart.raceId, cars: [x, y].map(({ pos, s, speed }, i) => ({
      grid: i + 1, dist, pos, s, speed, best: null, time: finish ? time - i * 2 : null,
      laps: finish ? 2 : Math.floor(dist / track.length), basePenalty: finish && i === 0 ? 5 : 0,
    })) });
    send({ t: "drill-ping", at: tick });
    await until(() => runnerMessages.some(m => m.t === "drill-pong" && m.at === tick), `AI frame ${tick} accepted`);
  };
  for (let dist = 750; dist <= 5250; dist += 750) await drillBoth(10_000, dist);
  for (let m = track.start - 4; m < first.m; m += 4) await drillBoth(200, 5266 + m, pit(m));
  const observedBay = bay(first);
  for (let n = 0; n <= 23; n++) await drillBoth(100, 5500, observedBay);
  assert.deepEqual(checkRows().map(d => [d.id, d.completedPitStops]), [["ai_1", 1], ["ai_2", 0]], "AI stops must use the assigned bay");
  for (let n = 0; n < 8; n++) await drillBoth(100, 5500, observedBay);
  assert.equal(checkRows()[0].completedPitStops, 1, "AI dwelling in the same bay counts once");
  await drillBoth(95_000, track.length * 2, road(0), road(0), true);
  await until(() => relay.inspect().phase === "finished", "final AI classification");
  const drillResult = relay.inspect().results;
  assert.deepEqual(drillResult.rows.map(r => [r.peer, r.completedPitStops, r.penaltyS, r.pitStopPenaltyS]),
    [["ai_1", 1, 5, 0], ["ai_2", 0, 30, 30]]);
  const drillArchive = JSON.parse(await readFile(file + ".drill.json", "utf8"));
  assert.deepEqual(drillArchive.results, drillResult);
  assert.deepEqual(drillArchive.log.filter(e => e.action === "pit-stop-missed").map(e => [e.driver, e.seconds]), [["ai_2", 30]]);
  assert.deepEqual(JSON.parse(await readFile(file + ".series.json", "utf8")), archive, "AI results leave the official archive intact");
  await writeFile(report, JSON.stringify({ passed: true, requiredStops: 1, driverCounts: [2, 0], automaticPenaltyS: 30,
    wrongBayRejected: true, vscServiceAccepted: true, reconnectDeduped: true, recoveredMissingExit: true, archivedOnce: true,
    aiDrill: { defaultStops: 0, timedStops: 0, observedStops: [1, 0], penalties: [5, 30], isolatedArchive: true } }, null, 2));
  console.log("Required-stop wire: official and AI drill publish, assigned bay, independent +30 s penalty and isolated archives passed.");
} finally {
  for (const ws of sockets) ws.terminate();
  relay.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  for (const filename of [file, file + ".series.json", file + ".drill.json"]) await unlink(filename).catch(e => { if (e.code !== "ENOENT") throw e; });
  await rmdir(tmp);
}
