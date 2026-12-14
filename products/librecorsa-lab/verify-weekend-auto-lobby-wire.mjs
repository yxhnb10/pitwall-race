import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const release = path.resolve(process.argv[2]), report = path.resolve(process.argv[3] ?? path.join(release, "weekend-auto-lobby-wire-result.json"));
const backend = path.resolve(process.argv[4] ?? fileURLToPath(new URL("./racewall/", import.meta.url)));
const fromBackend = name => import(pathToFileURL(path.join(backend, name)));
const [{ createRaceControl, defaults: baseDefaults }, { managedContactVersion }, { loadSafetyLayouts }] = await Promise.all([
  fromBackend("control.mjs"), fromBackend("contact-sync.mjs"), fromBackend("race-safety.mjs"),
]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const trackId=process.argv.slice(5).find(arg=>arg.startsWith("--track="))?.slice(8) ?? baseDefaults.trackId;
const defaults={...baseDefaults,trackId};
const allPractice=process.argv.includes("--all-practice");
const layouts = loadSafetyLayouts(path.join(release, "web"),[trackId]), track = layouts[trackId];
assert(track,"Authored circuit required");
const tmp = await mkdtemp(path.join(tmpdir(), "pitwall-weekend-auto-lobby-")), file = path.join(tmp, "race.json");
let clock = 1_862_000_000_000, seq = 0;
const registry = createRaceControl({ file, now: () => clock });
const relay = registry.attachRelay(wire, layouts);
const http = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  if (!await registry.manage(req, res, url) && !registry.public(req, res, url)) res.writeHead(404).end();
});
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${http.address().port}`, endpoint = origin + "/api/racecontrol";
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});

const peers = [], viewers = [];
const seats = Object.fromEntries([..."ABCDE"].map(name => [name, { id: `peer_weekend_${name}`, token: randomBytes(18).toString("hex") }]));
const wantSpeeds = { A: .080, B: .079, C: .078, D: .077, E: .076 };
const get = () => fetch(endpoint).then(res => res.json());
const stageOf = state => state.event?.preset?.segment ?? state.event?.preset?.sessionType ?? null;
const timingStage = payload => payload.segment ?? payload.sessionType ?? "race";
async function until(predicate, label, timeout = 5000) {
  const end = performance.now() + timeout;
  do {
    const truth = await predicate();
    if (truth) return truth;
    await delay(5);
  } while (performance.now() < end);
  throw Error(`Timed out: ${label}`);
}
async function post(action, fields = {}, expected = 200) {
  const before = await get();
  const response = await fetch(endpoint, { method: "POST", headers: { origin, "content-type": "application/json",
    "x-race-control-token": before.csrf }, body: JSON.stringify({ action, revision: before.event?.revision ?? 0,
      liveRevision: before.live?.revision, raceId: before.live?.raceId ?? null,
      qualifyingRevision: before.qualifying?.revision ?? 0, ...fields }) });
  const body = await response.json();
  assert.equal(response.status, expected, `${action}: ${body.error ?? response.status}`);
  return body;
}
function connect(name, event, overrides = {}) {
  const { id, token } = seats[name];
  const url = new URL("/api/race-session", origin.replace("http:", "ws:"));
  url.search = new URLSearchParams({ event: event.code, peer: id, token: overrides.token ?? token,
    v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const ws = new wire.WebSocket(url, { origin }), messages = [];
  const peer = { id, name, ws, messages, open: () => ws.readyState === 1, closed: () => ws.readyState === 3,
    room: () => messages.findLast(line => line.t === "pitwall")?.room,
    nativeGrid: raceId => messages.findLast(line => line.ctl?.lobby?.race?.id === raceId)?.ctl.lobby.race.grid,
    handoff: code => messages.find(line => line.t === "pitwall-error" && line.next?.code === code)?.next,
    send: ctl => ws.send(JSON.stringify({ from: id, ctl })),
  };
  peers.push(peer);
  ws.on("error", () => {});
  ws.on("message", (data, binary) => { if (!binary) messages.push(JSON.parse(data)); });
  ws.once("open", () => peer.send({ type: "hello", name, code: name, color: "#abcdff", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION }));
  return peer;
}
async function watch(name, { code, stage }, { timingOnly = false } = {}) {
  const query = new URLSearchParams({ code, ...(timingOnly && { timing: "1" }) });
  const manifest = await fetch(origin + "/api/race-broadcast?" + new URLSearchParams({ code }));
  assert.equal(manifest.status, 200, `${name} receives a usable public broadcast credential`);
  assert.equal(timingStage(await manifest.json()), stage);
  const ws = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-broadcast?" + query, { origin });
  const lines = [];
  const viewer = { name, ws, timingOnly, lines, open: () => ws.readyState === 1, closed: () => ws.readyState === 3,
    end: () => lines.findLast(line => line.type === "closed"),
  };
  viewers.push(viewer);
  ws.on("error", () => {});
  ws.on("close", code => { viewer.closeCode = code; });
  ws.on("message", (data, binary) => { if (!binary) lines.push(JSON.parse(data)); });
  await until(() => lines.some(line => line.type === "timing" && timingStage(line) === stage), `${name} sees ${stage} timing on spectator channel`);
  assert(lines.every(line => !Object.hasOwn(line, "self") && !Object.hasOwn(line, "qualifying") && !Object.hasOwn(line, "penalties")));
  return viewer;
}
async function joins(names, event) {
  const result = [];
  for (const name of names) {
    const p = connect(name, event);
    await until(() => p.room()?.self === p.id, `join ${stageOf({ event })} as ${name}`);
    result.push(p);
  }
  return result;
}
const stillIn = (state, code, stage) => {
  assert.equal(state.event.code, code);
  assert.equal(stageOf(state), stage);
};
const wrap = s => ((s % track.length) + track.length) % track.length;
function road(m, speed = 98) {
  const s = wrap(m);
  let lo = 0, hi = track.samples.length - 1;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (track.samples[mid].s < s) lo = mid + 1; else hi = mid; }
  const a = track.samples[Math.max(0, lo - 1)], b = track.samples[lo];
  const f = a.s === b.s ? 0 : (s - a.s) / (b.s - a.s);
  return { s, speed, pos: a.p.map((value, i) => value + f * (b.p[i] - value)) };
}
function grid(slot) {
  const { x, y, z, s, yawRad } = slot;
  return { s, pos: [x, y, z], speed: 0, quat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)], dist: s - track.length };
}
async function field(at, raceId, posed, idle = [], mayHandoff = false) {
  assert(at >= clock);
  clock = at;
  const marker = ++seq;
  for (const [peer, p] of posed) {
    const pkt = { peerId: peer.id, name: peer.name, driverCode: peer.name, teamColorHex: "#abcdff", vehicle: "lc26", trackId: track.id,
      timestampMs: marker * 100, seq: marker, pos: p.pos, quat: p.quat ?? [0, 0, 0, 1], speedKmh: p.speed, trackS: p.s,
      linVel: [0, 0, p.speed / 3.6], angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], brake: 0, throttle: .6,
      race: { id: raceId, dist: p.dist ?? 0, fin: null, best: null, pitWork: false } };
    peer.ws.send(wire.encodeState(pkt, wire.stateInfoJson(pkt)));
  }
  const sending = [...new Set([...posed.map(([p]) => p), ...idle.filter(p => p.open())])];
  for (const p of sending) p.send({ type: "ping", t0: marker });
  // Control pongs are the native WebSocket equivalent of staying subscribed
  // as this fixture compresses full session durations into seconds.
  for (const v of viewers) if (v.open()) v.ws.pong();
  await until(() => sending.every(p => (mayHandoff && p.closed()) || p.messages.some(line => line.ctl?.type === "pong" && line.ctl.t0 === marker)),
    `sample or scoped close ${marker}`);
}
const pulse = async (to, waiting) => {
  while (clock < to) await field(Math.min(to, clock + 8000), null, [], waiting);
};
async function checkManualStart(peers, state) {
  for (const p of peers) p.send({ type: "ready", ready: true });
  await until(() => relay.inspect().drivers.filter(d => d.ready).length === peers.length, "all new lobby seats ready");
  await pulse(clock + 18_000, peers);
  const live = await get();
  stillIn(live, state.event.code, stageOf(state));
  assert.equal(live.live.raceId, null);
  assert.equal(live.live.phase, "lobby", "even every ready entrant leaves start in Race Control's hands");
  assert(!peers.some(p => p.messages.some(line => line.ctl?.lobby?.race)), "no native start broadcast in automatic lobby");
}
async function finishTimed(state, lineup) {
  await checkManualStart(lineup, state);
  const opened = (await post("live-start")).live, duration = Number(state.event.preset.durationMinutes) * 60_000;
  assert(opened.raceId);
  assert(Number.isFinite(duration) && duration >= 60_000);
  const leadIn = opened.startsAt + duration - 60_000;
  await pulse(leadIn, lineup); // Preserve keepalives even through a real 12–18 min configured duration.
  for (let offset = 100; offset <= 95_000; offset += 800) await field(leadIn + offset, opened.raceId,
    lineup.map(p => [p, road(-35 + offset * wantSpeeds[p.name], wantSpeeds[p.name] * 3600)]), lineup);
  const finished = await get();
  stillIn(finished, state.event.code, stageOf(state));
  assert.equal(finished.live.phase, "finished", "the chequered field seals without opening a new lobby before parking");
  assert.equal(finished.live.raceId, opened.raceId);
  assert(finished.live.results.rows.every(d => d.bestLapMs !== null));
  return finished;
}
function boxPose(box) { return { ...road(track.entryS + box.m, 0), pos: [box.x, box.y, box.z] }; }
async function park(peer, previous, idle, { wrong = false, mayHandoff = false } = {}) {
  const grid = await until(() => peer.nativeGrid(previous.live.raceId), "timed assigned bay from native start scope");
  const slot = grid.indexOf(peer.id);
  assert(slot >= 0);
  const authored = track.serviceBoxes[slot + Number(wrong)];
  assert(authored);
  for (let i = 0; i < 5; i++) await field(clock + 350, previous.live.raceId, [[peer, boxPose(authored)]], idle, mayHandoff && i >= 3);
}
async function parkLast(peer, previous, idle) {
  const order = await until(() => peer.nativeGrid(previous.live.raceId), "last driver's assigned bay");
  const authored = track.serviceBoxes[order.indexOf(peer.id)];
  await field(clock + 350, previous.live.raceId, [[peer, boxPose(authored)]], idle);
  const state = await get();
  stillIn(state, previous.event.code, stageOf(previous));
  assert.notEqual(state.live.drivers.find(d => d.id === peer.id)?.returnedToPit, true, "first stationary packet cannot advance the weekend");
  for (let i = 0; i < 3; i++) await field(clock + 350, previous.live.raceId, [[peer, boxPose(authored)]], idle, i === 2);
}

const handoffs = [], eliminatedWatch = [], viewerHandoffs = [];
async function nextLobby(previous, stage, admitted, eliminated = [], observing = []) {
  const state = await until(async () => {
    const current = await get();
    return stageOf(current) === stage && current.event?.revision > previous.event.revision ? current : null;
  }, `automatic ${stage} lobby`);
  assert.equal(state.event.revision, previous.event.revision + 1, "only one automatic publication per transition");
  assert.equal(state.event.code, previous.event.code, "the same weekend invitation resolves the current stage");
  assert.equal(state.event.preset.qualifyingSeries, previous.event.preset.qualifyingSeries);
  assert.equal(state.event.preset.trackId, previous.event.preset.trackId);
  assert.equal(state.event.preset.vehicle, previous.event.preset.vehicle);
  assert.equal(state.live.phase, "lobby");
  assert.equal(state.live.raceId, null);
  assert.equal(state.live.results, null, "previous stage's grading stays scoped to its own archive");
  for (const peer of admitted) {
    const invite = await until(() => peer.handoff(state.event.code), `${peer.name} receives eligible ${stage} invitation`);
    assert.equal(invite.stage, stage);
    assert(peer.messages.every(line => !line.spectate), `${peer.name} stays in the advancing driver flow`);
  }
  const spectatorInvites = new Map(), continuingViewers = new Map();
  const expectSpectatorLink = (link, context) => {
    assert.deepEqual(link, { code: state.watchCode, stage }, context);
    assert.notEqual(link.code, state.event.code, "spectator credentials cannot be used as driver invitations");
    assert(/^[\w-]{16}$/.test(link.code));
  };
  for (const peer of eliminated) {
    await until(peer.closed, `${peer.name} previous stage closed`);
    assert.equal(peer.handoff(state.event.code), undefined, `${peer.name} cannot follow an ineligible handoff`);
    const message = peer.messages.findLast(line => line.t === "pitwall-error" && line.spectate);
    assert(message && !Object.hasOwn(message, "next"), `${peer.name} receives instead only a spectator route`);
    assert(!Object.values(seats).some(seat => JSON.stringify(message).includes(seat.token)), "no reusable driver credential travels to a spectator");
    expectSpectatorLink(message.spectate, `${peer.name} gets the public ${stage} viewing credential`);
    spectatorInvites.set(peer.name, message.spectate);
    eliminatedWatch.push({ name: peer.name, from: stageOf(previous), to: stage, spectatorOnly: true });
  }
  for (const viewer of observing) {
    await until(viewer.closed, `${viewer.name} previous spectator stream closes`);
    const terminal = viewer.end();
    assert(terminal, `spectator ${viewer.name} receives a closing control message`);
    assert.equal(Object.hasOwn(terminal, "next"), false, "a spectator stream never advertises a driver seat");
    if (viewer.timingOnly) {
      assert.equal(Object.hasOwn(terminal, "nextWatch"), false, "engineering timing subscription keeps its terminal semantics");
      continue;
    }
    expectSpectatorLink(terminal.nextWatch, `${viewer.name} continues from ${stageOf(previous)} to ${stage}`);
    continuingViewers.set(viewer.name, terminal.nextWatch);
    viewerHandoffs.push({ name: viewer.name, from: stageOf(previous), to: stage, readOnly: true });
  }
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted, state.event);
  const publicInvite = await fetch(origin + "/api/race-event?code=" + previous.event.code).then(response => response.json());
  assert.equal(publicInvite.segment ?? publicInvite.sessionType, stage);
  assert.equal(publicInvite.revision, state.event.revision, "the public link cannot reopen the archived phase");
  if (stage === "race") assert.equal(publicInvite.gridPending, true, "the unsealed grid is explicit in the native invite");
  handoffs.push({ from: stageOf(previous), to: stage, seated: admitted.map(p => p.name), eliminated: eliminated.map(p => p.name),
    persisted: true, waitedForLastBay: true, manuallyStartedOnly: true });
  return { ...state, spectatorInvites, continuingViewers };
}

try {
  const practiceSegments=allPractice?["FP1","FP2","FP3"]:["FP1"];
  const meeting = (await post("qualifying-create", { name: "Automatic weekend proof", trackId: track.id, vehicle: "lc26",
    capacity: { q1: 4, q2: 3, q3: 2 }, practiceSegments })).qualifying;
  const fpLobby = await post("publish", { newLink: true, preset: { ...defaults, name: "FP1 fixture", qualifyingSeries: meeting.id,
    sessionType: "practice", segment: "FP1", durationMinutes: 1 } });
  let [a, b] = await joins("AB", fpLobby.event);
  const fp = await finishTimed(fpLobby, [a, b]);
  assert.deepEqual([fp.automaticNext?.stage, fp.automaticNext?.status, fp.automaticNext?.remaining], [practiceSegments[1]??"Q1", "awaiting-pit", 2]);
  await park(a, fp, [b]);
  assert.equal(relay.inspect().drivers.find(d => d.id === a.id).returnedToPit, true);
  await park(b, fp, [a], { wrong: true });
  const wrongBay = await get();
  stillIn(wrongBay, fp.event.code, "FP1");
  assert.equal(wrongBay.automaticNext?.remaining, 1);
  assert.notEqual(relay.inspect().drivers.find(d => d.id === b.id).returnedToPit, true, "wrong bay does not count");
  b.ws.close(1000);
  await until(b.closed, "still-unparked driver disconnects");
  await pulse(clock + 32_000, [a]);
  await delay(350);
  const disconnected = await get();
  stillIn(disconnected, fp.event.code, "FP1");
  assert.equal(disconnected.automaticNext?.remaining, 1, "offline and stale is not the same as checked in");
  [b] = await joins("B", fp.event);
  await parkLast(b, fp, [a]);
  let prev=fp;
  for(const stage of practiceSegments.slice(1)){
    const lobby=await nextLobby(prev,stage,[a,b]);
    [a,b]=await joins("AB",lobby.event);
    prev=await finishTimed(lobby,[a,b]);
    await park(a,prev,[b]);
    await parkLast(b,prev,[a]);
  }
  const q1Lobby = await nextLobby(prev, "Q1", [a, b]);

  const q1Lineup = await joins("ABCD", q1Lobby.event);
  const q1 = await finishTimed(q1Lobby, q1Lineup);
  const [q1A, q1B, q1C, q1D] = q1Lineup;
  for (const p of [q1A, q1B, q1C]) await park(p, q1, q1Lineup.filter(other => other !== p));
  // The eliminated starter still belongs to the old session and must return.
  stillIn(await get(), q1.event.code, "Q1");
  await parkLast(q1D, q1, [q1A, q1B, q1C]);
  const q2Lobby = await nextLobby(q1, "Q2", [q1A, q1B, q1C], [q1D]);
  const deniedD = connect("D", q2Lobby.event);
  await until(deniedD.closed, "Q1-eliminated driver refused by Q2 server");
  assert(deniedD.messages.every(line => !line.spectate && !line.next));
  const watchD2 = await watch("D", q2Lobby.spectatorInvites.get("D"));
  const watchWrite = await watch("read-only probe", q2Lobby.spectatorInvites.get("D"));
  watchWrite.ws.send(JSON.stringify({ type: "view-ping" }));
  await until(watchWrite.closed, "spectator application socket rejects write traffic");
  assert.equal(watchWrite.closeCode, 1008);
  assert.deepEqual((await get()).live.drivers, [], "a spectator subscription never creates a driver roster entry");

  const q2Lineup = await joins("ABC", q2Lobby.event);
  const q2 = await finishTimed(q2Lobby, q2Lineup);
  const [q2A, q2B, q2C] = q2Lineup;
  await park(q2A, q2, [q2B, q2C]);
  await park(q2B, q2, [q2A, q2C]);
  await parkLast(q2C, q2, [q2A, q2B]);
  const q3Lobby = await nextLobby(q2, "Q3", [q2A, q2B], [q2C], [watchD2]);
  const deniedC = connect("C", q3Lobby.event);
  await until(deniedC.closed, "Q2-eliminated driver refused by Q3 server");
  assert(deniedC.messages.every(line => !line.spectate && !line.next));
  const watchD3 = await watch("D", q3Lobby.continuingViewers.get("D"));
  const watchC3 = await watch("C", q3Lobby.spectatorInvites.get("C"));
  const engineerTiming = await watch("engineering fixture", q3Lobby.spectatorInvites.get("C"), { timingOnly: true });
  assert.deepEqual((await get()).live.drivers, []);

  const q3Lineup = await joins("AB", q3Lobby.event);
  const q3 = await finishTimed(q3Lobby, q3Lineup);
  const [q3A, q3B] = q3Lineup;
  await park(q3A, q3, [q3B]);
  // A confirmed return remains valid after disconnect, unlike an unparked entrant.
  q3A.ws.close(1000);
  await until(q3A.closed, "already parked qualifier disconnects");
  await parkLast(q3B, q3, []);
  const raceLobby = await nextLobby(q3, "race", [q3B], [], [watchD3, watchC3, engineerTiming]);
  const raceViewers = await Promise.all(["D", "C"].map(name => watch(name, raceLobby.continuingViewers.get(name))));
  assert.deepEqual((await get()).live.drivers, [], "watching Race does not auto-seat these otherwise race-eligible drivers");
  const watchedCodeAsDriver = connect("D", { code: raceLobby.continuingViewers.get("D").code });
  await until(watchedCodeAsDriver.closed, "a spectator code cannot be used for race-driver upgrade");
  assert(watchedCodeAsDriver.messages.every(line => !line.spectate && !line.next));
  assert.equal(raceLobby.qualifying.locked, false);
  assert.equal(raceLobby.live.gridPending, true);
  assert.deepEqual(raceLobby.qualifying.grid.map(row => row.name), [..."ABCD"]);
  await until(connect("E", raceLobby.event).closed, "driver outside provisional race grid refused");
  const runners = await joins("DCBA", raceLobby.event);
  assert(runners.every(p => p.room()?.gridPending === true));
  await checkManualStart(runners, raceLobby);
  const rejectedRaceLaunch = await post("live-start", {}, 409);
  assert.match(rejectedRaceLaunch.error, /发车|锁定/);
  const locked = await post("qualifying-lock", { qualifyingId: meeting.id });
  stillIn(locked, raceLobby.event.code, "race");
  assert.equal(locked.qualifying.locked, true);
  assert.notEqual(locked.live.gridPending, true);
  assert.equal(locked.live.phase, "lobby", "locking is not starting");
  await until(() => runners.every(p => p.room()?.gridPending === false), "grid locking updates the existing driver lobby without kicking out clients");
  const actual = (await post("live-start")).live;
  assert.equal(actual.phase, "grid");
  assert.deepEqual(actual.drivers.slice().sort((a, b) => a.grid - b.grid).map(d => d.name), [..."ABCD"]);
  const lineup = runners.slice().sort((p, q) => p.name.localeCompare(q.name));
  const formation = lineup.map((p, i) => [p, grid(track.grid[i])]);
  await field(actual.warmup.releaseAt, actual.raceId, formation, lineup);
  for (let meters = 38; meters < track.length; meters += 38) await field(clock + 1400, actual.raceId, lineup.map((p, i) =>
    [p, { ...road(track.grid[i].s + meters), dist: meters }]), lineup);
  await field(clock + 1400, actual.raceId, formation, lineup);
  await until(() => relay.inspect().warmup?.canStart, "race warmup completed");
  await post("live-warmup-lights");
  for (let i = 0; i < 12 && relay.inspect().phase !== "racing"; i++) await field(clock + 1000, actual.raceId, formation, lineup);
  assert.equal(relay.inspect().phase, "racing");
  const ended = await post("live-finish");
  assert.equal(ended.live.phase, "finished");
  assert.equal(ended.qualifying.nextStage, "complete");
  await pulse(clock + 32_000, lineup);
  const stayed = await get();
  stillIn(stayed, raceLobby.event.code, "race");
  assert.equal(stayed.event.revision, raceLobby.event.revision);
  assert.deepEqual(stayed.live.results, ended.live.results);
  assert.equal(stayed.automaticNext, null);
  assert(lineup.every(p => p.open() && p.messages.every(line => !line.next)), "finished race does not leave its page/lobby");
  for (const viewer of raceViewers) {
    assert(viewer.open() && !viewer.end(), "race viewers stay beside the finished race until a separate event opens");
    await until(() => viewer.lines.some(line => line.type === "timing" && line.phase === "finished" && line.raceId === actual.raceId),
      "race spectator confirms finished timing");
  }

  const standaloneLobby = await post("publish", { newLink: true, preset: { ...defaults, name: "Standalone Q1 fixture",
    sessionType: "qualifying", segment: "Q1", durationMinutes: 1 } });
  for (const viewer of raceViewers) {
    await until(viewer.closed, "unrelated event closes the old Race broadcast");
    assert(viewer.end() && !Object.hasOwn(viewer.end(), "nextWatch"), "no cross-event spectator redirect");
  }
  const solo = await joins("AB", standaloneLobby.event);
  const single = await finishTimed(standaloneLobby, solo);
  for (const p of solo) await park(p, single, solo.filter(other => other !== p));
  await pulse(clock + 32_000, solo);
  const singleStays = await get();
  stillIn(singleStays, standaloneLobby.event.code, "Q1");
  assert.equal(singleStays.event.revision, standaloneLobby.event.revision);
  assert.equal(singleStays.live.phase, "finished");
  assert.equal(singleStays.automaticNext, null);
  assert(singleStays.live.drivers.every(d => d.returnedToPit));
  assert(solo.every(p => p.open() && p.messages.every(line => !line.next)));
  assert.equal(singleStays.qualifying.nextStage, "complete", "standalone does not affect the linked weekend");

  const proof = { ok: true, release, backend, transport: "actual localhost HTTP and native WebSockets, simulated times and sampled authored positions",
    handoffs, noAutomaticStart: true, incorrectBayBlocked: true, onlyFreshStationaryDwell: true, unparkedSocketDropBlocks: true,
    reconnectCanParkAndAdvance: true, parkedSocketDropRetainsConfirmation: true, provisionalRaceLobbyBeforeGridLock: true,
    stableWeekendInvitation: true, manualRaceStartAfterLock: true, finishedRaceStays: true, standaloneRemainsFinished: true,
    spectating: { eliminatedWatch, viewerHandoffs, engineeringTimingUnchanged: true, wroteNothingToDriverRoster: true,
      watchCodeCannotDrive: true, rejectsApplicationWrite: true, finishedRaceRetainsSpectators: true, noCrossEventRedirect: true } };
  await writeFile(report, JSON.stringify(proof, null, 2) + "\n");
  console.log(JSON.stringify(proof));
} finally {
  for (const p of peers) p.ws.terminate();
  for (const viewer of viewers) viewer.ws.terminate();
  relay.close();
  http.closeAllConnections();
  await new Promise(resolve => http.close(resolve));
  for (const entry of await readdir(tmp)) await unlink(path.join(tmp, entry));
  await rmdir(tmp);
}
