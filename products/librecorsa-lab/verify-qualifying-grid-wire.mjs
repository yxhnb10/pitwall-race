import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const release = path.resolve(process.argv[2]);
const backend = path.resolve(process.argv[4] ?? fileURLToPath(new URL("./racewall/", import.meta.url)));
const fromBackend = name => import(pathToFileURL(path.join(backend, name)));
const [{ managedContactVersion }, { createRaceControl, defaults }, { loadSafetyLayouts }] = await Promise.all([
  fromBackend("contact-sync.mjs"), fromBackend("control.mjs"), fromBackend("race-safety.mjs"),
]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const track = layouts[defaults.trackId];
const dir = await mkdtemp(path.join(tmpdir(), "lc-qualifying-wire-"));
const file = path.join(dir, "race.json");
let clock = 1_861_480_800_000, seq = 0, currentEvent;
const now = () => clock;
let registry = createRaceControl({ file, now });
const relay = registry.attachRelay(wire, layouts);
const http = createServer(async (request, response) => {
  const url = new URL(request.url, origin);
  if (!await registry.manage(request, response, url) && !registry.public(request, response, url)) {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const sockets = [];
const pitHandoffs = [];
const identities = Object.fromEntries([..."ABCDEFJ"].map(name => [name, {
  id: "peer_race_" + name, key: randomBytes(18).toString("hex"),
}]));
const get = () => fetch(origin + "/api/racecontrol").then(response => response.json());
async function post(action, args = {}, status = 200) {
  const state = await get();
  const response = await fetch(origin + "/api/racecontrol", { method: "POST", headers: {
    "content-type": "application/json", origin, "x-race-control-token": state.csrf,
  }, body: JSON.stringify({ action, revision: state.event?.revision ?? 0,
    qualifyingRevision: state.qualifying?.revision ?? 0, liveRevision: state.live?.revision,
    raceId: state.live?.raceId, ...args }) });
  const result = await response.json();
  assert.equal(response.status, status, action + ": " + JSON.stringify(result).slice(0, 160));
  return result;
}
async function eventually(predicate, label) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await delay(5);
  }
  throw Error("Timed out: " + label);
}
function connect(name, { eventCode = currentEvent.code, key: overrideKey, display = name } = {}) {
  const { id, key } = identities[name];
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: eventCode, peer: id, token: overrideKey ?? key,
    v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion }).toString();
  const socket = new wire.WebSocket(url, { origin }), lines = [];
  sockets.push(socket);
  socket.on("error", () => {});
  socket.on("message", (data, binary) => { if (!binary) lines.push(JSON.parse(data)); });
  const ctl = payload => socket.send(JSON.stringify({ from: id, ctl: payload }));
  const peer = { id, name, socket, lines, ctl,
    room: () => lines.findLast(m => m.t === "pitwall")?.room, closed: () => socket.readyState === 3 };
  socket.once("open", () => ctl({ type: "hello", name: display, color: "#abdef9",
    proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION }));
  return peer;
}
async function join(name, overrides) {
  const peer = connect(name, overrides);
  await eventually(() => peer.room()?.self === peer.id, "identified " + name);
  return peer;
}
async function ready(peers) {
  for (const d of peers) d.ctl({ type: "ready", ready: true });
  await eventually(() => peers.every(d => relay.inspect().drivers.some(p => p.id === d.id && p.ready)), "ready selected field");
}
async function publish(stage, meetingId, newLink = true) {
  const isRace = stage === "race", isPractice = stage.startsWith("FP");
  const request = { newLink, preset: { ...defaults, name: stage,
    qualifyingSeries: meetingId, sessionType: isRace ? "race" : isPractice ? "practice" : "qualifying",
    durationMinutes: isRace ? null : 1,
    segment: isRace ? null : stage } };
  const previous = await get(), waiting = previous.live?.awaitingPitCount ?? 0;
  const checkHandoff = meetingId && previous.event?.preset?.qualifyingSeries === meetingId && waiting > 0;
  if (checkHandoff) {
    const refused = await post("publish", request, 409);
    assert.match(refused.error, /车手在回站/);
    assert.equal((await get()).event.code, previous.event.code, "a blocked handoff leaves the prior invitation usable");
    pitHandoffs.push({ from: previous.event.preset.segment, to: stage, waiting, explicitOverride: true });
  }
  const state = await post("publish", checkHandoff ? { ...request, confirmPendingPitReturn: true } : request);
  currentEvent = state.event;
  assert.equal(state.live.results, null, "new room can't borrow another session's result");
  return state;
}
function road(dist, lateral = 0) {
  const s = ((dist % track.length) + track.length) % track.length;
  let lo = 0, hi = track.samples.length - 1;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (track.samples[mid].s < s) lo = mid + 1; else hi = mid; }
  const low = track.samples[Math.max(0, lo - 1)], high = track.samples[lo];
  const ratio = high.s > low.s ? (s - low.s) / (high.s - low.s) : 0;
  return { s, pos: low.p.map((v, i) => v + ratio * (high.p[i] - v) + (i === 0 ? lateral : 0)) };
}
const grid = ({ x, y, z, s, yawRad }) => ({
  s, pos: [x, y, z], speed: 0, quat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)], dist: s - track.length,
});
async function field(at, rows, raceId, waiting = []) {
  clock = at;
  const marker = ++seq;
  const seen = new Set(rows.map(([peer]) => peer));
  for (const [peer, { s, pos, speed, dist = 0, quat = [0, 0, 0, 1] }] of rows) {
    const packet = { peerId: peer.id, name: "Untrusted packet name", driverCode: "XXX", teamColorHex: "#ffffff",
      vehicle: "lc26", trackId: defaults.trackId, timestampMs: marker * 100, seq: marker, pos, speedKmh: speed, trackS: s,
      quat, linVel: [0, 0, speed / 3.6], angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0],
      throttle: .6, brake: 0, race: { id: raceId, dist, fin: 0, best: 1 },
    };
    peer.socket.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    peer.ctl({ type: "ping", t0: marker });
  }
  // Virtual time fast-forwards whole laps. Idle browser clients continue their
  // normal clock pings even after finishing and sending no additional poses.
  for (const peer of waiting) if (!seen.has(peer)) peer.ctl({ type: "ping", t0: marker });
  await eventually(() => [...new Set([...seen, ...waiting])].every(peer =>
    peer.lines.some(line => line.ctl?.type === "pong" && line.ctl.t0 === marker)), "vehicle frames " + marker);
}
async function proveParking(peer, raceId, stage) {
  const self = () => relay.inspect().drivers.find(d => d.id === peer.id);
  const assigned = () => peer.lines.findLast(line => line.ctl?.lobby?.race?.id === raceId)?.ctl.lobby.race.grid;
  await eventually(() => assigned()?.includes(peer.id), `${stage} receives a real pit-box slot from the timed lobby`);
  const ownIndex = assigned().indexOf(peer.id);
  const own = track.serviceBoxes[ownIndex], wrong = track.serviceBoxes[ownIndex + 1];
  assert(own && wrong && wrong.m > own.m, `${stage} fixture uses two distinct authored pit boxes`);
  const sample = spot => ({ s: road(track.entryS + spot.m).s, pos: [spot.x, spot.y, spot.z], speed: 0 });
  assert.notEqual(self().returnedToPit, true, `${stage} the individual finish itself does not certify parking`);
  for (let i = 0; i < 5; i++) await field(clock + 350, [[peer, sample(wrong)]], raceId);
  assert.notEqual(self().returnedToPit, true, `${stage} a long dwell in somebody else's box cannot certify parking`);
  await field(clock + 1200, [[peer, sample(own)]], raceId);
  assert.notEqual(self().returnedToPit, true, `${stage} a single stationary sample in the assigned box cannot certify parking`);
  for (let i = 0; i < 4; i++) await field(clock + 350, [[peer, sample(own)]], raceId);
  assert.equal(self().returnedToPit, true, `${stage} confirms stationary return to the assigned authored pit box`);
  await eventually(() => peer.room()?.drivers?.find(d => d.id === peer.id)?.returnedToPit === true,
    `${stage} broadcasts the personal return confirmation to the driver`);
  return { peer: peer.name, wrongBoxRejected: true, singleSampleRejected: true, continuousAssignedBoxAccepted: true };
}
async function time(peers, speeds, expected, { stage, waitingDriver, standalone = false } = {}) {
  await ready(peers);
  const start = (await post("live-start")).live;
  assert.equal(start.drivers.every(d => d.bestLapMs === null), true);
  let ms = 100;
  const position = peer => {
    const speed = speeds[peer.name];
    const lateral = peer.name === "F" && ms > 15_000 && ms < 32_000 ? 70 : 0;
    return [peer, { ...road(-35 + ms * speed, lateral), speed: speed * 3600 }];
  };
  const racer = peers.find(peer => peer.name === "A"), waiting = peers.find(peer => peer.name === waitingDriver);
  const busy = waiting ? [racer, waiting] : [racer];
  const travel = async (until, continuing = busy) => {
    while (ms <= until) {
      await field(start.startsAt + ms, continuing.map(position), start.raceId, peers);
      ms += 800;
    }
  };
  const offences = state => (state.qualifying?.practiceOffences ?? []).filter(row => row.raceId === start.raceId);
  const audits = state => (state.live.log ?? []).filter(row => row.action === "qualifying-extra-crossing");

  await travel(95_000, peers);
  const individuallyFinished = await get();
  assert.equal(individuallyFinished.live.phase, waiting ? "racing" : "finished", `${stage} closes naturally after eligible flying laps`);
  assert.equal(individuallyFinished.live.drivers.find(row => row.id === racer.id).runComplete, true);
  if (waiting) assert.equal(individuallyFinished.live.drivers.find(row => row.id === waiting.id).runComplete, false);
  assert.equal(offences(individuallyFinished).length, 0, `${stage} first crossing signals an individual finish`);
  assert.equal(audits(individuallyFinished).length, 0);
  if (waiting) {
    await post("publish", { newLink: true, preset: { ...defaults, name: "premature Q2", qualifyingSeries: currentEvent.preset.qualifyingSeries,
      sessionType: "qualifying", segment: "Q2", durationMinutes: 1 } }, 409);
  }
  // An extra crossing cannot be invented by a packet that jumps from the
  // middle of the course to the timing line and claims extra completed laps.
  const witness = peers.find(peer => peer.name === "C" && !busy.includes(peer));
  if (witness) for (const s of [track.length - 24, 8]) {
    await field(start.startsAt + ms, [...busy.map(position), [witness, { ...road(s), speed: 115, dist: 3 * track.length }]], start.raceId, peers);
    ms += 800;
  }
  await travel(140_000);
  const beforeExtra = await get();
  assert.equal(offences(beforeExtra).length, 0, `${stage} continued road movement does not count until the second crossing`);
  assert.equal(audits(beforeExtra).length, 0);
  await travel(156_000);
  const crossed = await get(), audit = audits(crossed);
  assert.equal(crossed.live.phase, waiting ? "racing" : "finished");
  assert.equal(audit.length, 1, `${stage} records this action once after the second physical crossing`);
  assert.deepEqual([audit[0].driver, audit[0].name, audit[0].places], [racer.id, "A", 5]);
  assert(Number.isFinite(audit[0].crossingAt) && audit[0].crossingAt > start.startsAt + 140_000 && audit[0].crossingAt < start.startsAt + 156_000);
  assert.equal(crossed.live.drivers.find(row => row.id === racer.id).practiceGridDrop, 5);
  if (standalone) assert.equal(offences(crossed).length, 0, "standalone Q never alters another weekend");
  else {
    const added = offences(crossed);
    assert.equal(added.length, 1);
    assert.deepEqual([added[0].segment, added[0].name, added[0].raceId, added[0].places, added[0].applied],
      [stage, "A", start.raceId, 5, !waiting]);
  }
  await travel(240_000, busy);
  const final = await get();
  assert.equal(final.live.phase, "finished");
  assert.deepEqual(final.live.results.rows.filter(row => row.bestLapMs !== null).map(row => row.name), [...expected]);
  assert.equal(final.live.results.rows.find(row => row.name === "A").practiceGridDrop, 5);
  assert.equal(audits(final).length, 1, `${stage} another completed lap cannot add a second offence`);
  if (!standalone) {
    assert.equal(offences(final).length, 1);
    assert.equal(offences(final)[0].applied, true, `${stage} offence carries forward only after the relevant stage is sealed`);
  }
  const parking = await proveParking(racer, start.raceId, stage);
  return { final, raceId: start.raceId, crossingAt: audit[0].crossingAt, firstWhileAnotherFlying: Boolean(waiting), parking };
}
const names = rows => rows.map(row => row.name);

try {
  const created = (await post("qualifying-create", { name: "正式排位车阵", trackId: defaults.trackId, vehicle: "lc26",
    capacity: { q1: 6, q2: 4, q3: 2 } })).qualifying;
  assert.equal(created.nextStage, "FP1", "new meetings link first practice by default");
  const practice = await publish("FP1", created.id);
  const practicePeers = [await join("B"), await join("C")];
  await ready(practicePeers);
  const fp = (await post("live-start")).live;
  let ms = 100;
  const practiceTravel = async (until, continuing = practicePeers) => {
    while (ms <= until) {
      await field(fp.startsAt + ms, continuing.map(peer => {
        const speed = peer.name === "B" ? .080 : .079;
        return [peer, { ...road(-35 + ms * speed), speed: speed * 3600 }];
      }), fp.raceId, practicePeers);
      ms += 800;
    }
  };
  await practiceTravel(95_000);
  const finishedFP = await get();
  assert.equal(finishedFP.live.phase, "finished");
  assert.equal(finishedFP.qualifying.nextStage, "Q1");
  assert.equal(finishedFP.qualifying.practiceOffences.length, 0, "first post-chequered crossing is the finish");
  await practiceTravel(140_000, practicePeers.slice(0, 1));
  assert.equal((await get()).qualifying.practiceOffences.length, 0, "excess lap must cross the line before penalty");
  await practiceTravel(155_000, practicePeers.slice(0, 1));
  const penalisedFP = await get(), journal = penalisedFP.qualifying.practiceOffences;
  assert.equal(journal.length, 1);
  assert.deepEqual({ name: journal[0].name, applied: journal[0].applied, places: journal[0].places, race: journal[0].raceId },
    { name: "B", applied: true, places: 5, race: fp.raceId });
  assert.equal(penalisedFP.live.results.rows.find(row => row.name === "B").practiceGridDrop, 5);
  await practiceTravel(230_000, practicePeers.slice(0, 1));
  assert.equal((await get()).qualifying.practiceOffences.length, 1, "later crossings must not repeat the automatic penalty");
  const fpParking = await proveParking(practicePeers[0], fp.raceId, "FP1");
  await field(clock + 350, [[practicePeers[1], { ...road(5400), speed: 70 }]], fp.raceId, practicePeers);
  assert.equal((await get()).live.awaitingPitCount, 1, "only the active driver who has not parked blocks publication");

  const q1 = await publish("Q1", created.id);
  assert.notEqual(practice.event.code, q1.event.code);
  await eventually(() => practicePeers[0].lines.some(line => line.next?.code === q1.event.code && line.next.stage === "Q1"),
    "practice driver receives a scoped next-stage invite");
  const field1 = [];
  for (const name of "EFDCBA") field1.push(await join(name));
  await eventually(connect("J").closed, "Q1 maximum capacity");
  const q1Proof = await time(field1, { A: .080, B: .079, C: .078, D: .077, E: .034, F: .075 }, "ABCDE", { stage: "Q1", waitingDriver: "E" });
  const final1 = q1Proof.final;
  assert.equal(final1.qualifying.segments.Q1.rows.find(row => row.name === "F").bestLapMs, null);
  assert.equal(final1.qualifying.segments.Q1.rows.find(row => row.name === "F").attempt, "flying");
  assert.equal(final1.qualifying.nextStage, "Q2");
  const q2 = await publish("Q2", created.id);
  assert.notEqual(q1.event.code, q2.event.code);
  const approved = field1.find(peer => peer.name === "B"), eliminated = field1.find(peer => peer.name === "E");
  await eventually(() => [approved, field1.find(peer => peer.name === "A")].every(peer =>
    peer.lines.some(line => line.next?.code === q2.event.code && line.next.stage === "Q2")),
    "both clean and penalized advancing drivers receive the next invite");
  await eventually(eliminated.closed, "eliminated driver's old session closes");
  assert(!eliminated.lines.some(line => line.next?.stage === "Q2"), "eliminated driver receives no next-stage invite");
  await eventually(connect("A", { eventCode: q1.event.code }).closed, "old invitation refused");
  await eventually(connect("A", { key: randomBytes(18).toString("hex") }).closed, "wrong credential refused");
  await eventually(connect("E").closed, "eliminated entrant refused");
  const field2 = [];
  for (const name of "BCAD") field2.push(await join(name));
  const q2Proof = await time(field2, { A: .078, B: .076, C: .08, D: .077 }, "CADB", { stage: "Q2" });
  const final2 = q2Proof.final;
  assert.equal(final2.qualifying.nextStage, "Q3");
  const q3 = await publish("Q3", created.id);
  assert.notEqual(q2.event.code, q3.event.code);
  await eventually(() => field2.filter(peer => "AC".includes(peer.name)).every(peer =>
    peer.lines.some(line => line.next?.code === q3.event.code && line.next.stage === "Q3")), "both Q3 qualifiers receive handoff");
  assert(field2.filter(peer => "BD".includes(peer.name)).every(peer => !peer.lines.some(line => line.next?.stage === "Q3")));
  await eventually(connect("D").closed, "Q2 cutoff carries forward");
  const field3 = [await join("C"), await join("A")];
  const q3Proof = await time(field3, { A: .080, C: .077 }, "AC", { stage: "Q3" });
  const final3 = q3Proof.final;
  assert.equal(final3.qualifying.nextStage, "grid");
  assert.deepEqual(names(final3.qualifying.classification), [..."ACDBEF"]);
  const byName = Object.fromEntries(final3.qualifying.classification.map(row => [row.name, row]));
  const update = { qualifyingId: created.id };
  await post("qualifying-penalty", { ...update, entrantId: byName.A.id, places: 1 });
  assert.equal(byName.E.allowed, false, "the slow Q1 witness needs a discretion entry under the existing 107% rule");
  await post("qualifying-allow", { ...update, entrantId: byName.E.id, allowed: true });
  await post("qualifying-allow", { ...update, entrantId: byName.F.id, allowed: true });
  const locked = await post("qualifying-lock", update);
  const orderedGrid = [..."CDBAEF"];
  assert.deepEqual(names(locked.qualifying.grid), orderedGrid);
  assert.deepEqual(names(locked.qualifying.classification), [..."ACDBEF"]);
  assert.equal(locked.qualifying.grid.find(row => row.name === "B").automaticGridDrop, 5);
  assert.equal(locked.qualifying.grid.find(row => row.name === "A").manualGridDrop, 1);
  assert.equal(locked.qualifying.grid.find(row => row.name === "A").automaticGridDrop, 15);
  assert.equal(locked.qualifying.grid.find(row => row.name === "A").gridDrop, 16);
  assert.deepEqual(locked.qualifying.practiceOffences.map(row => [row.segment, row.name, row.places]),
    [["FP1", "B", 5], ["Q1", "A", 5], ["Q2", "A", 5], ["Q3", "A", 5]]);

  const observed = await publish("race", created.id);
  assert.notEqual(observed.event.code, q3.event.code);
  const participants = {};
  for (const name of "FAEBDC") participants[name] = await join(name);
  await ready(Object.values(participants));
  const live = (await post("live-start")).live;
  assert.deepEqual(live.drivers.sort((a, b) => a.grid - b.grid).map(row => row.name), orderedGrid);

  const order = orderedGrid.map(name => participants[name]);
  const standing = order.map((peer, i) => [peer, grid(track.grid[i])]);
  await field(live.warmup.releaseAt, standing, live.raceId);
  for (let meters = 38; meters < track.length; meters += 38) {
    await field(clock + 1400, order.map((peer, i) =>
      [peer, { ...road(track.grid[i].s + meters), speed: 98, dist: meters }]), live.raceId);
  }
  await field(clock + 1400, standing, live.raceId);
  await eventually(() => relay.inspect().warmup?.canStart, "same ordered car positions on marked race grid");
  await post("live-warmup-lights");
  for (let i = 0; i < 12 && relay.inspect().phase !== "racing"; i++) {
    await field(clock + 1000, standing, live.raceId);
  }
  assert.equal(relay.inspect().phase, "racing");
  const sealed = await post("live-finish");
  assert.equal(sealed.qualifying.nextStage, "complete");
  assert.equal(sealed.live.results.final, true);

  const raw = await readFile(file + ".qualifying.json", "utf8");
  const serialized = JSON.parse(raw);
  for (const d of Object.values(identities)) assert(!raw.includes(d.key));
  assert.deepEqual(Object.keys(serialized.practices), ["FP1"]);
  assert.deepEqual(Object.keys(serialized.segments), ["Q1", "Q2", "Q3"]);
  assert.equal(serialized.practices.FP1.archive.results.rows.find(row => row.name === "B").practiceGridDrop, 5);
  for (const [stage, proof] of [["Q1", q1Proof], ["Q2", q2Proof], ["Q3", q3Proof]]) {
    const round = serialized.segments[stage];
    assert.equal(round.raceId, proof.raceId);
    assert.equal(round.archive.results.rows.find(row => row.name === "A").practiceGridDrop, 5);
    assert.equal(serialized.practiceOffences.filter(row => row.segment === stage && row.raceId === proof.raceId).length, 1);
    assert(round.archive.log?.some(entry => entry.action === "qualifying-extra-crossing" && entry.name === "A"),
      `${stage} also retains the event in its own archived steward log`);
  }
  assert.equal(serialized.raceArchive.results.id, live.raceId);
  const restoredRegistry = createRaceControl({ file, now });
  const restored = restoredRegistry.attachRelay(wire, layouts);
  const previousRegistry = registry;
  registry = restoredRegistry;
  try {
    assert.equal(restored.inspect().results?.id, live.raceId, "active race restores its scoped standings");
    const afterRestart = (await get()).qualifying;
    assert.deepEqual(afterRestart.practiceOffences, sealed.qualifying.practiceOffences);
    assert.deepEqual(afterRestart.grid, sealed.qualifying.grid);
    assert.deepEqual(afterRestart.classification, sealed.qualifying.classification);
  } finally { registry = previousRegistry; restored.close(); }

  await publish("Q1");
  const singleQ = await time([await join("A"), await join("C")], { A: .080, C: .078 }, "AC", { stage: "standalone Q1", standalone: true });
  const singleArchive = JSON.parse(await readFile(file + ".multiplayer-Q1.json", "utf8"));
  assert.equal(singleArchive.results.id, singleQ.raceId);
  assert.equal(singleArchive.results.rows.find(row => row.name === "A").practiceGridDrop, 5);
  assert(singleArchive.log.some(entry => entry.action === "qualifying-extra-crossing" && entry.name === "A"));
  assert.deepEqual((await get()).qualifying.practiceOffences, sealed.qualifying.practiceOffences, "standalone only creates its own journal");
  const report = {
    release, backend, transport: "real localhost HTTP and WebSockets using the authored track geometry",
    classification: names(sealed.qualifying.classification), lockedGrid: names(sealed.qualifying.grid),
    restoredSeals: [...Object.keys(serialized.practices), ...Object.keys(serialized.segments)], completedRace: sealed.qualifying.nextStage,
    practicePenalty: { name: "B", places: 5, repeatedCrossingDeduplicated: true, admittedHandoff: true, eliminatedHandoffBlocked: true },
    qualifyingPenalties: { name: "A", automaticPlaces: 15, manualPlaces: 1, totalPlaces: 16,
      crossings: [q1Proof, q2Proof, q3Proof].map(({ raceId, crossingAt, firstWhileAnotherFlying }) => ({ raceId, crossingAt, firstWhileAnotherFlying })),
      firstCrossingNotPenalized: true, invalidJumpNotPenalized: true, laterCrossingsDeduplicated: true,
      rankAndAdvancementUnchanged: true, restoredFromStorage: true },
    personalPitReturn: { FP1: fpParking, Q1: q1Proof.parking, Q2: q2Proof.parking, Q3: q3Proof.parking },
    pitHandoffs,
    standaloneQ: { finalResults: true, automaticMeetingGridUnchanged: true, secondCrossingArchived: true, personalPitReturn: singleQ.parking },
    timing: "server track gates", denied: ["capacity", "stale invitation", "wrong token", "eliminated driver"],
  };
  if (process.argv[3]) await writeFile(path.resolve(process.argv[3]), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
} finally {
  for (const d of sockets) d.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
