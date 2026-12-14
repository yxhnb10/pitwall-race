import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

const release = path.resolve(process.argv[2]);
const backend = process.argv[4] ?? fileURLToPath(new URL("./racewall", import.meta.url));
const shortTapePath = process.argv[5];
const load = file => import(pathToFileURL(path.resolve(backend, file)));
const [{ defaults }, { createRaceRelay }, { inPit, loadSafetyLayouts }, { watchCode }, { trackMiniLayout }] = await Promise.all([
  load("control.mjs"), load("multiplayer.mjs"), load("race-safety.mjs"), load("broadcast-feed.mjs"), load("live-timing.mjs"),
]);
const wire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.resolve(release, "web"));
async function until(cb, label) {
  const deadline = performance.now() + 6500;
  while (performance.now() < deadline) {
    if (cb()) return;
    await pause(15);
  }
  throw new Error("Timeout " + label);
}

async function scenario(trackId, layout, sessionType, solo) {
  const segment = sessionType === "practice" ? "FP1" : sessionType === "qualifying" ? "Q1" : undefined;
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId, mode: solo ? "solo" : "drill", managedSolo: solo, sessionType, segment, durationMinutes: 12,
    race: { ...defaults.race, opponents: solo ? 2 : 3, pitStops: 0, laps: 8, aiStart: "direct" },
  } };
  let t = Date.now(), room, watch, marshal, pong, nativeFrame = 0;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const connect = (endpoint, params) => new wire.WebSocket(origin.replace("http:", "ws:") + endpoint + "?" + new URLSearchParams(params), { origin });
  const runner = connect("/api/race-session", { event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: "2" });
  const viewer = connect("/api/race-broadcast", { code: watchCode(event), compact: "1" });
  const decode = createTimingDecoder();
  for (const ws of [runner, viewer]) ws.on("error", () => {});
  runner.on("message", (body, binary) => {
    if (binary) return;
    const p = JSON.parse(body);
    if (p.t === "drill") room = p.room;
    if (p.t === "pitwall-marshal") marshal = p;
    if (p.t === "drill-pong") pong = p.at;
  });
  viewer.on("message", (body, binary) => { if (!binary) watch = decode(JSON.parse(body)) ?? watch; });
  const mini = trackMiniLayout(layout), panelCount = mini.edgesM.length - 1;
  const stationAt = s => mini.edgesM.findIndex(edge => edge > s);
  const at = (offset, speed = 24, lateral = 0, extra = {}) => {
    const idx = layout.samples.findIndex(p => p.s >= offset);
    const p = layout.samples[idx], a = layout.samples[idx - 1], f = (offset - a.s) / (p.s - a.s), [x, , z] = p.t;
    const pos = a.p.map((v, i) => v + (p.p[i] - v) * f);
    pos[0] += lateral * z; pos[2] -= lateral * x; pos[1] += .287;
    return { s: offset, dist: offset, speed, pos, forward: [x, z], cmp: "soft", hazard: false, removed: false, ...extra };
  };
  const poses = [at(842), at(720), at(616)];
  async function frame(i, pose, advance = 180, distinct = true) {
    t += advance;
    if (distinct) nativeFrame++;
    poses[i] = pose;
    runner.pong(); viewer.pong();
    runner.send(JSON.stringify({ t: "drill-frame", id: room.raceId, nativeFrame, cars: poses.map((p, j) => ({ grid: j + 1, id: `ai_${j + 1}`, ...p })) }));
    const stamp = t;
    runner.send(JSON.stringify({ t: "drill-ping", at: stamp }));
    await until(() => pong === stamp, "accepted scoped drill frame");
  }
  const inspect = () => relay.inspect();
  const noPolicy = () => inspect().zones.length === 0;
  async function displaysAt(s, flag) {
    const own = stationAt(s), entry = own === 1 ? panelCount : own - 1;
    await until(() => inspect().zones.some(p => p.id === own && p.flag === flag), "authority flag " + flag);
    for (const [name, read] of [["runner", () => marshal], ["watch", () => watch]]) {
      try {
        await until(() => read()?.panelSignals?.some(p => p.station === entry && p.flag === flag) &&
          read()?.panelSignals?.some(p => p.station === own && p.flag === "green"), "native entrance warning and exit green");
      } catch {
        throw Error(`${trackId}/${sessionType}/${name}: target ${entry}=${flag}, ${own}=green; ` +
          `live=${inspect().phase}/${inspect().flag}; latest=${JSON.stringify(read()?.panelSignals)}`);
      }
    }
  }
  async function displaysClear() {
    assert(noPolicy());
    await until(() => marshal?.panelSignals?.length === 0 && watch?.panelSignals?.length === 0,
      "removed or resolved obstruction clears the zone and successor green");
  }
  try {
    await until(() => room?.mode === "drill" && watch?.phase === "lobby", "runner and public observer");
    if (solo) assert.equal(room.pilotId, "ai_1");
    runner.send(JSON.stringify({ t: "drill-ready", count: 3 }));
    await until(() => inspect().drivers.every(d => d.ready), "ready field");
    relay.command({ action: "live-start", raceId: null, liveRevision: inspect().revision }, "QA");
    await until(() => room?.raceId, "official start assignment");
    t = inspect().startsAt + 2600;
    for (let i = 0; i < 3; i++) await frame(0, at(840 + i));
    assert(noPolicy(), "ordinary vehicles above the slow threshold stay green");
    await frame(0, at(843, 19.9));
    assert.equal(inspect().zones[0]?.cause, "slow", "the first accepted 19.9 km/h sample immediately triggers single yellow");
    await displaysAt(843, "yellow");
    for (let i = 0; i < 4; i++) await frame(0, at(843 + i, 20));
    await displaysClear();
    await frame(0, at(846, 19.9), 180, false);
    assert(noPolicy(), "an unchanged native frame cannot activate the speed warning");
    const pitM = layout.start + 60;
    const segment = layout.lane.find(p => p.at + p.length >= pitM);
    const pitF = (pitM - segment.at) / segment.length;
    const pitPos = [segment.a + segment.dx * pitF, segment.y + segment.dy * pitF + .287, segment.b + segment.dz * pitF];
    const pitDist = p => Math.hypot(p.p[0] - pitPos[0], p.p[2] - pitPos[2]);
    const pitRoad = layout.samples.reduce((a, b) => pitDist(a) < pitDist(b) ? a : b);
    assert(pitDist(pitRoad) < 28 && Math.abs(pitRoad.p[1] - pitPos[1]) < 6 && inPit(layout, pitPos, pitRoad.s) != null,
      "the proof uses a physically modelled pit lane immediately beside the course");
    const pitPose = { ...at(pitRoad.s, 5, 0, { hazard: true }), pos: pitPos };
    await frame(0, pitPose, 1000);
    await frame(0, pitPose);
    assert(noPolicy(), "a slow car serving a valid pit-lane visit stays clear");
    await frame(0, at(846, 21, 0, { impactMs: 2, impactSeq: 1 }), 1000);
    assert(noPolicy(), "minor contact stays green");
    await frame(0, at(847, 19.9));
    await displaysAt(847, "yellow");
    await frame(0, at(848, 6, 0, { impactMs: 9, impactSeq: 2 }));
    await displaysAt(848, "double");
    assert.equal(inspect().zones[0]?.cause, "incident", "verified on-track collision takes precedence over slow single yellow");
    for (let i = 0; i < 4; i++) await frame(0, at(851 + i * 5, 103));
    await displaysClear();
    const shoulder = 946;
    await frame(0, at(shoulder - 2, 24, 15), 1000);
    await frame(0, at(shoulder, 23, 15, { impactMs: 8, impactSeq: 2 }));
    assert(noPolicy(), "same native impact cannot be replayed at a different pose");
    await frame(0, at(shoulder + 1, 7, 15, { impactMs: 8, impactSeq: 3 }));
    await displaysAt(shoulder + 1, "yellow");
    await frame(0, at(1230, 2));
    await displaysClear();
    await frame(0, at(1233, 25));

    await frame(1, at(721, 2, 0, { impactMs: 8, impactSeq: 1, retired: true }));
    await displaysAt(721, "double");
    await frame(1, at(721, 0, 0, { retired: true }), 500);
    await frame(1, at(721, 0, 0, { retired: true }), 500);
    await frame(1, at(721, 0, 0, { retired: true }), 500);
    await displaysAt(721, "double");
    for (let i = 0; i < 4; i++) await frame(1, at(721, 0, 0, { retired: true }), 500, false);
    await displaysClear();

    await frame(1, at(721, 0, 0, { retired: true, impactMs: 9, impactSeq: 2 }));
    await displaysAt(721, "double");
    await frame(1, at(721, 0, 0, { retired: true, removed: true }));
    await displaysClear();
    const captureShortRace = shortTapePath && trackId === "rwanda_official_short" && sessionType === "race";
    const refuge = captureShortRace ? (mini.edgesM[8] + mini.edgesM[9]) / 2 : 950;
    await frame(0, at(refuge - 2, 26, 15), 1_000);
    for (let i = 0; i < 4; i++) await frame(0, at(refuge, 21, 15, { hazard: true }), 200);
    assert(noPolicy(), "a brief white-line departure above the slow threshold does not signal an incident");
    await frame(0, at(refuge + 2, 20, 15, { hazard: true }), 200);
    assert(noPolicy(), "a car still travelling through runoff at the threshold stays clear without an impact");
    for (let i = 0; i < 9; i++) await frame(0, at(refuge + 2, 0, 45, { hazard: true }), 180);
    assert(noPolicy(), "unrelated space away from the track does not light a panel");
    await frame(0, at(refuge + 2, 24));
    await frame(0, at(refuge + 2, 0, 0, { hazard: true }));
    await displaysAt(refuge + 2, "yellow");
    assert.equal(inspect().zones[0]?.cause, "slow", "a slowdown without a verified incident cannot become double yellow");
    for (let i = 0; i < 4; i++) await frame(0, at(refuge + 2 + i, 22), 180);
    await displaysClear();
    await frame(0, at(refuge, 12, 15), 1_000);
    for (let i = 0; i < 8; i++) await frame(0, at(refuge + 2, 0, 15, { hazard: true }), 180);
    await displaysAt(refuge + 2, "yellow");
    const runoffSignal = captureShortRace ? structuredClone(watch) : null;
    if (solo) {
      const id = stationAt(refuge + 2);
      await until(() => marshal?.zones?.some(z => z.id === id && z.flag === "yellow"), "pilot compact authoritative zone");
      const oldUntil = marshal.zones.find(z => z.id === id).until;
      for (let i = 0; i < 28; i++) await frame(0, at(refuge + 2, 0, 15, { hazard: true }), 220);
      await until(() => marshal?.zones?.some(z => z.id === id && z.until > oldUntil && z.until > t),
        "staying stranded refreshes the pilot warning past the original deadline");
    }
    for (let i = 0; i < 4; i++) await frame(0, at(refuge + 2 + i, 25, 15, { hazard: true }), 180);
    await displaysClear();
    if (captureShortRace) {
      assert.equal(stationAt(refuge + 2), 9);
      await writeFile(shortTapePath, JSON.stringify({ source: "actual loopback relay, managed-solo runoff test", labels: ["short-runoff-yellow", "short-runoff-cleared"],
        frames: [runoffSignal, structuredClone(watch)] }, null, 2) + "\n");
    }
    return { trackId, sessionType, mode: solo ? "managed-solo" : "drill", minorContactStaysGreen: true,
      doubleOnRoad: true, singleOffRoad: true, staleImpactRejected: true, nextGreenClears: true,
      speedRecoveryClears: true, teleportClears: true, retiredPhysicalBlockPersists: true, retiredPausedExpires: true, removedDisappears: true,
      noFlagForJustExceedingBoundary: true, noFlagForRemoteOrUnconfirmedHazard: true, singleYellowAfterSustainedRunoffStop: true,
      pilotCompactZoneRenewed: solo, slowRecoveryClearsSingleYellow: true,
      immediateBelow20: true, at20Clears: true, verifiedIncidentOutranksSlow: true, validPitBelow20StaysClear: true };
  } finally {
    runner.terminate(); viewer.terminate(); relay.close();
    await new Promise(done => server.close(done));
  }
}

const matrix = Object.entries(layouts).flatMap(([id, l]) => ["race", "practice", "qualifying"].map((type, i) =>
  scenario(id, l, type, i !== 2)));
const result = { ok: true, cases: await Promise.all(matrix) };
if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
