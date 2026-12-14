import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

// Authority-only protocol fixture. Positions and finish packets are authored input,
// not a physical lap or a substitute for the native managed-pilot browser race.
const release = path.resolve(process.argv[2]);
const backend = process.argv[4] ?? fileURLToPath(new URL("./racewall", import.meta.url));
const load = file => import(pathToFileURL(path.resolve(backend, file)));
const [{ defaults }, { createRaceRelay, raceArchiveKey }, { loadSafetyLayouts }, { watchCode }, { trackMiniLayout }] = await Promise.all([
  load("control.mjs"), load("multiplayer.mjs"), load("race-safety.mjs"), load("broadcast-feed.mjs"), load("live-timing.mjs"),
]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "sepang_practice", track = layouts[trackId], lapLength = track.length, mini = trackMiniLayout(track);
const nonce = bytes => randomBytes(bytes).toString("base64url");
const event = { active: true, revision: 1, code: nonce(12), preset: { ...defaults, trackId, mode: "solo", managedSolo: true,
  sessionType: "race", race: { ...defaults.race, opponents: 2, pitStops: 1, laps: 2, aiStart: "direct", damage: "off" } } };
let now = 1_800_000_000_000, snap, timing, marshal, pong, nativeFrame = 0;
const saved = [];
const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => now, persist: entry => saved.push(structuredClone(entry)), vscRandom: () => 0 });
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
server.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const connect = (endpoint, qs) => new wire.WebSocket(origin.replace("http", "ws") + endpoint + "?" + new URLSearchParams(qs), { origin });
const runner = connect("/api/race-session", { event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
  v: wire.PROTOCOL_VERSION, pv: "2" });
const watch = connect("/api/race-broadcast", { code: watchCode(event), compact: 1 });
const decode = createTimingDecoder();
for (const ws of [runner, watch]) ws.on("error", () => {});
runner.on("message", (body, binary) => {
  if (binary) return;
  const p = JSON.parse(body);
  if (p.t === "drill") snap = p.room;
  if (p.t === "drill-pong") pong = p.at;
  if (p.t === "pitwall-marshal") marshal = p;
});
watch.on("message", (body, binary) => { if (!binary) timing = decode(JSON.parse(body)) ?? timing; });
const inspect = () => relay.inspect();
const action = (action, args = {}) => {
  const current = inspect();
  relay.command({ action, raceId: current.raceId, liveRevision: current.revision, ...args }, "Loopback QA");
};
async function until(predicate, label) {
  const end = performance.now() + 6000;
  while (performance.now() < end) {
    if (predicate()) return;
    await pause(10);
  }
  throw new Error(`Timed out: ${label}`);
}
const wrap = value => ((value % lapLength) + lapLength) % lapLength;
function onRoad(dist, speed = 114, lateral = 0, extra = {}) {
  const s = wrap(dist);
  const index = track.samples.findIndex(p => p.s >= s), current = track.samples[index < 0 ? track.samples.length - 1 : index];
  const prev = track.samples[Math.max(0, index - 1)];
  const f = current.s === prev.s ? 0 : Math.min(1, Math.max(0, (s - prev.s) / (current.s - prev.s)));
  const [x, , z] = current.t;
  const pos = prev.p.map((v, i) => v + f * (current.p[i] - prev.p[i]));
  pos[0] += lateral * z; pos[2] -= lateral * x; pos[1] += .287;
  return { dist, s, speed, pos, forward: [x, z], cmp: "soft", pitWork: false, removed: false, hazard: false, ...extra };
}
function pitAt(m, speed = 58) {
  const lane = track.lane.find(p => p.at + p.length >= m), f = (m - lane.at) / lane.length;
  const dist = track.entryS + m;
  return { dist, s: wrap(dist), speed, pos: [lane.a + f * lane.dx, lane.y + f * lane.dy, lane.b + f * lane.dz],
    forward: [lane.dx / lane.length, lane.dz / lane.length], cmp: "soft", pitWork: false, removed: false, hazard: false };
}
let poses = [onRoad(0), onRoad(0), onRoad(0)];
async function frame(advance, ...next) {
  now += advance;
  poses = poses.map((p, index) => next[index] ?? p);
  runner.pong(); watch.pong();
  const cars = poses.map((p, i) => ({ time: null, laps: null, best: null, basePenalty: 0, id: `ai_${i + 1}`, grid: i + 1, ...p }));
  runner.send(JSON.stringify({ t: "drill-frame", id: snap.raceId, nativeFrame: ++nativeFrame, cars }));
  runner.send(JSON.stringify({ t: "drill-ping", at: nativeFrame }));
  await until(() => pong === nativeFrame, "frame acknowledged");
}
const driver = id => inspect().drivers.find(d => d.id === id);
const resultRow = id => inspect().results?.rows?.find(d => d.peer === id);
const label = flag => `MS${String(flag).padStart(2, "0")}`;
async function observeLocal(s, flag) {
  const own = mini.edgesM.findIndex(edge => edge > s), entry = track.marshalStations.filter(m => m <= mini.edgesM[own-1]).length || track.marshalStations.length;
  const exit = track.marshalStations.filter(m => m < mini.edgesM[own]).length % track.marshalStations.length + 1;
  await until(() => inspect().zones.some(p => p.id === own && p.flag === flag), `${label(own)} authority ${flag}`);
  for (const [sink, read] of Object.entries({ runner: () => marshal, watch: () => timing })) {
    await until(() => read()?.panelSignals?.some(p => p.station === entry && p.flag === flag) &&
      read()?.panelSignals?.some(p => p.station === exit && p.flag === "green"), `${sink} ${label(own)} entrance ${flag} and exit green`);
  }
}
const box = track.serviceBoxes[0];
const stopPose = { ...pitAt(box.m, 0), pos: [box.x, box.y, box.z], pitWork: true };
async function pitRoute(from, to) {
  for (let m = from; m < to; m += 4) await frame(275, pitAt(m));
  await frame(275, pitAt(to));
}
async function bayStep(intoBay) {
  const line = pitAt(box.m, 18);
  for (let i = 1; i <= 6; i++) {
    const f = intoBay ? i / 6 : 1 - i / 6;
    await frame(200, { ...line, pos: line.pos.map((x, j) => x + f * (stopPose.pos[j] - x)) });
  }
}

try {
  await until(() => snap?.mode === "drill" && timing?.phase === "lobby", "managed pilot and spectator admitted");
  assert.equal(snap.pilotId, "ai_1");
  assert.equal(snap.requiredPitStops, 1);
  assert.deepEqual(inspect().drivers.map(d => [d.id, Boolean(d.pilot)]), [["ai_1", true], ["ai_2", false], ["ai_3", false]]);
  assert.throws(() => action("live-start"), /加载完整 AI/);
  runner.send(JSON.stringify({ t: "drill-ready", count: 3 }));
  await until(() => inspect().drivers.every(d => d.ready), "all seats ready");
  action("live-start");
  await until(() => snap?.raceId === inspect().raceId && snap.phase === "grid", "pre-start hold broadcasts");
  const lightsOut = inspect().startsAt;
  await frame(lightsOut - now - 80, onRoad(180, 130));
  assert.equal(inspect().elapsedMs, 0);
  assert.equal(driver("ai_1").countedLaps, 0);
  await frame(120, onRoad(2, 12), onRoad(0, 8), onRoad(0, 8));
  assert.equal(inspect().phase, "racing");
  assert.equal(inspect().elapsedMs, 40);

  // No finish can be written from a frame short of the required race distance.
  await frame(4000, onRoad(380, 120, 0, { time: 114, laps: 2 }), onRoad(352), onRoad(341));
  assert.equal(inspect().results?.rows?.some(d => d.timeS != null) ?? false, false);
  await frame(4500, onRoad(840, 90), onRoad(785), onRoad(760));
  await frame(150, onRoad(844, 20, 0, { impactSeq: 1, impactMs: 9 }), onRoad(790), onRoad(765));
  await observeLocal(844, "double");
  for (let i = 0; i < 4; i++) await frame(155, onRoad(849 + i * 4, 99), onRoad(794 + i * 4), onRoad(769 + i * 4));
  await until(() => inspect().zones.length === 0 && marshal?.panelSignals?.length === 0, "cleared blocking incident and successor light");
  await frame(1200, onRoad(946, 20, 15));
  await frame(150, onRoad(947, 7, 15, { impactSeq: 2, impactMs: 8 }));
  await observeLocal(947, "yellow");
  await frame(1500, onRoad(1050, 45));
  await until(() => inspect().zones.length === 0, "removed shoulder incident");

  // Official timers continue under VSC, but the transition has an observed delay.
  const beforeVsc = inspect().elapsedMs;
  action("live-flag", { flag: "vsc" });
  await until(() => inspect().flag === "vsc" && timing?.vsc?.phase === "deployed", "deployed VSC to Watch");
  await frame(600, onRoad(1054, 25));
  assert(inspect().elapsedMs > beforeVsc);
  action("live-flag", { flag: "green" });
  await until(() => timing?.vsc?.phase === "ending", "VSC ending announcement");
  await frame(1000, onRoad(1061, 22));
  assert(inspect().vsc, "green request does not instantly clear VSC");
  await frame(Math.ceil(wire.VSC_ENDING_MAX_S * 1000) + 200, onRoad(1105, 40));
  await until(() => inspect().flag === "green" && timing?.flag === "green", "normal racing resumes after VSC");

  for (let s = 1560; s < track.entryS - 300; s += 690) await frame(9700, onRoad(s), onRoad(s - 70), onRoad(s - 83));
  await pitRoute(track.start - 8, box.m);
  await bayStep(true);
  for (let n = 0; n < 8; n++) await frame(200, stopPose);
  assert.equal(driver("ai_1").completedPitStops, 0, "short stop isn't enough for mandatory credit");
  for (let n = 0; n < 12; n++) await frame(200, stopPose);
  assert.equal(driver("ai_1").completedPitStops, 1);
  assert.equal(driver("ai_2").completedPitStops, 0);
  await bayStep(false);
  await pitRoute(box.m + 4, track.end + 6);
  await until(() => timing?.drivers?.find(d => d.id === "ai_1")?.pitTiming?.finishedAt > 0, "pit exit measured and published");
  assert.equal(inspect().drivers[0].completedPitStops, 1, "one visit counts once");

  // A steward warning independently changes competition time, not the completed stop tally.
  action("live-penalty", { driver: "ai_3", kind: "plus5", reason: "wire fixture" });
  assert.equal(driver("ai_3").penaltyS, 5);
  for (let s = lapLength + 500; s < lapLength * 2 - 80; s += 600) await frame(9000, onRoad(s), onRoad(s - 45), onRoad(s - 80));
  await frame(9800, onRoad(lapLength * 2 - 25, 116, 0, { time: 190, laps: 2 }));
  assert.equal(resultRow("ai_1")?.timeS ?? null, null, "near the line, but still outside crossing tolerance");
  const raw = Math.round(inspect().elapsedMs / 1000);
  await frame(250, onRoad(lapLength * 2 + 2, 115, 0, { time: raw, laps: 2 }));
  assert.equal(resultRow("ai_1").timeS, raw);
  assert.equal(inspect().results.final, false, "pilot receives provisional classification before the rest finish");
  await frame(3300, onRoad(lapLength * 2 + 60, 110, 0, { time: raw - 3, laps: 2 }),
    onRoad(lapLength * 2 + 3, 114, 0, { time: raw + 2, laps: 2 }), onRoad(lapLength * 2 - 90));
  assert.equal(resultRow("ai_1").timeS, raw, "duplicate report cannot rewrite a result");
  await frame(3500, onRoad(lapLength * 2 + 105), onRoad(lapLength * 2 + 54),
    onRoad(lapLength * 2 + 5, 113, 0, { time: raw + 5, laps: 2 }));
  await until(() => inspect().phase === "finished" && inspect().results.final && timing?.phase === "finished", "automatic classification reaches spectator");
  const result = inspect().results;
  assert.deepEqual(result.rows.map(r => [r.peer, r.laps, r.completedPitStops, r.pitStopPenaltyS, r.penaltyS]),
    [["ai_1", 2, 1, 0, 0], ["ai_2", 2, 0, 30, 30], ["ai_3", 2, 0, 30, 35]]);
  const archived = saved.at(-1);
  assert.equal(raceArchiveKey(archived), "solo");
  assert.deepEqual(archived.results, result);
  assert.equal(archived.log.filter(row => row.action === "finish").length, 1);
  assert.deepEqual(archived.log.filter(row => row.action === "pit-stop-missed").map(row => row.driver).sort(), ["ai_2", "ai_3"]);

  const proof = { ok: true, scope: "loopback authority fixture, authored protocol positions and finish claims", trackId,
    mode: "managed-solo", grid: result.rows.map(row => row.grid), pilot: "ai_1", laps: 2,
    start: { rejectsUnready: true, holdsBeforeLightsOut: true, racingClockStartsAtGreen: true },
    flags: { localOnRoadDouble: true, offRoadSingle: true, successorClear: true, vscDeployAndDelayedGreen: true },
    pit: { shortStopRejected: true, assignedBoxOnce: true, physicalGateTelemetryAccepted: true },
    finish: { noEarlyClassification: true, firstReportImmutable: true, automatic: true, dedicatedArchive: "solo",
      rows: result.rows.map(({ peer, laps, completedPitStops, penaltyS }) => ({ peer, laps, completedPitStops, penaltyS })) } };
  if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(proof, null, 2) + "\n");
  console.log(JSON.stringify(proof));
} finally {
  runner.terminate(); watch.terminate(); relay.close();
  await new Promise(resolve => server.close(resolve));
}
