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
import { sampleNeutralLap, startNeutralLap } from "./racewall/neutral-laps.mjs";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "neutral-laps-wire-result.json"));
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const trackId = "rwanda_official_short", track = layouts[trackId], L = track.length;
const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
  ...defaults, mode: "drill", name: "Red lap count proof", trackId, race: { ...defaults.race, opponents: 2, laps: 2 },
} };
let clock = 1_862_000_000_000, serial = 0;
const relay = createRaceRelay(wire, { event: () => event, now: () => clock, layouts });
const http = createServer();
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + http.address().port;
http.on("upgrade", (req, socket, head) => {
  if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
});
const params = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
  v: String(wire.PROTOCOL_VERSION), pv: "2" });
const ws = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-session?" + params, { origin });
ws.on("error", () => {});
const rooms = [], pongs = new Set();
ws.on("message", (data, binary) => {
  if (binary) return;
  const pkt = JSON.parse(data.toString());
  if (pkt.t === "drill") rooms.push(pkt.room);
  if (pkt.t === "drill-pong") pongs.add(pkt.at);
});
const send = body => ws.send(JSON.stringify(body));
const wrap = x => (x % L + L) % L;
const road = (s, kmh = 90) => {
  s = wrap(s);
  const samples = track.samples;
  const next = samples.findIndex(row => row.s > s), i = next < 0 ? 0 : next;
  const a = samples[(i + samples.length - 1) % samples.length], b = samples[i];
  const f = wrap(s - a.s) / wrap(b.s - a.s);
  return { s, speed: kmh, pos: a.p.map((x, j) => x + (b.p[j] - x) * f) };
};
function pitRoad(m, kmh = 42) {
  const q = track.lane.find(x => x.at + x.length >= m) ?? track.lane.at(-1);
  const f = (m - q.at) / q.length;
  const pos = [q.a + q.dx * f, q.y + q.dy * f, q.b + q.dz * f];
  let best = Infinity, s = track.exitS;
  for (let i = 0; i < track.samples.length; i++) {
    const a = track.samples[i], b = track.samples[(i + 1) % track.samples.length];
    const dx = b.p[0] - a.p[0], dz = b.p[2] - a.p[2], d = dx * dx + dz * dz;
    const u = Math.max(0, Math.min(1, ((pos[0] - a.p[0]) * dx + (pos[2] - a.p[2]) * dz) / d));
    const dist = Math.hypot(pos[0] - a.p[0] - u * dx, pos[2] - a.p[2] - u * dz);
    if (dist < best) { best = dist; s = wrap(a.s + u * wrap(b.s - a.s)); }
  }
  return { s, speed: kmh, pos };
}
async function until(fn, label) {
  for (let i = 0; i < 240; i++) {
    if (fn()) return;
    await delay(5);
  }
  throw Error("Timed out: " + label);
}
const command = (action, args = {}) => {
  const current = relay.inspect();
  relay.command({ action, liveRevision: current.revision, raceId: current.raceId, ...args }, "Wire test");
};
const state = () => relay.inspect();
const counts = () => state().drivers.map(d => d.countedLaps);
async function frame(cars, ms = 1000) {
  clock += ms;
  ws.pong();
  send({ t: "drill-frame", id: state().raceId, cars: cars.map((c, i) => ({
    grid: i + 1, dist: c.dist ?? 0, speed: c.speed, pos: c.pos, s: c.s,
    best: null, laps: null, time: null, basePenalty: c.basePenalty ?? 0,
  })) });
  const at = ++serial;
  send({ t: "drill-ping", at });
  await until(() => pongs.has(at), "drill frame processed");
}

const proof = { ok: false };
try {
  const motion = (s, t, kmh = 90) => ({ ...road(s, kmh), t, pit: null });
  const observed = startNeutralLap(track, { distM: L - 20, laps: 0 }, motion(L - 20, 0), 100);
  assert(sampleNeutralLap(track, observed, motion(L + 3, 1000), 2));
  assert.equal(observed.laps, 1);
  assert(!sampleNeutralLap(track, observed, motion(L - 3, 1300), 2));
  assert(!sampleNeutralLap(track, observed, motion(L + 2, 1600), 2), "re-crossing the same line is not a second lap");
  const initialGrid = startNeutralLap(track, { distM: -20, laps: 0 }, motion(L - 20, 0), 100);
  assert(!sampleNeutralLap(track, initialGrid, motion(L + 8, 1000), 2), "the original first crossing is still a race start");
  const jump = startNeutralLap(track, { distM: 50, laps: 0 }, motion(50, 0), 0);
  assert(!sampleNeutralLap(track, jump, motion(L - 15, 500), 2));
  assert(!sampleNeutralLap(track, jump, motion(7, 1500), 2), "an arrival by teleport does not complete a lap");
  assert.equal(jump.laps, 0);
  const stale = startNeutralLap(track, { distM: L - 20, laps: 0 }, motion(L - 20, 0), 0);
  assert(!sampleNeutralLap(track, stale, motion(4, 7000), 2), "a line crossing observed across a telemetry gap is not credited");
  let pitGate = false;
  for (let m = track.start + 6; m < track.end; m += 6) {
    const before = pitRoad(m - 6, 55), after = pitRoad(m, 55);
    if (before.s < L - 30 || after.s > 30) continue;
    const lap = startNeutralLap(track, { distM: before.s, laps: 0 }, { ...before, t: 0 }, 0);
    assert(sampleNeutralLap(track, lap, { ...after, t: 450 }, 2), "genuine transit across the pit lane timing line counts");
    pitGate = true;
    break;
  }
  assert(pitGate, "the pilot actually passed the authored timing line while in the pit lane");
  proof.direct = { onlyForward: true, noRepeatGate: true, noCreditOriginalLaunch: true, noCreditPlacement: true,
    noCreditGap: true, realPitLaneGateCounts: true };

  await until(() => rooms.length, "runner admitted");
  send({ t: "drill-ready", count: 2 });
  await until(() => state().drivers.every(d => d.ready), "two ready");
  command("live-start");
  clock = state().startsAt + 80_000;
  await frame([{ ...road(L - 43, 112), dist: L - 43, basePenalty: 3 }, { ...road(2400, 112), dist: 2400 }]);
  assert.deepEqual(counts(), [0, 0]);
  command("live-flag", { flag: "red" });
  const frozen = state().elapsedMs;
  await frame([road(L - 17), { ...road(L - 30), dist: 2 * L }]);
  await frame([road(9), { ...road(0), dist: 2 * L }]);
  assert.deepEqual(counts(), [1, 0], "a real red-return crossing counts and the fake adjacent crossing does not");
  assert.equal(state().elapsedMs, frozen);

  const queue = [track.end - 12, track.end - 20];
  await frame(queue.map(m => pitRoad(m, 0)));
  assert(state().restart.canRelease);
  assert.deepEqual(counts(), [1, 0], "pit placement does not invent completed laps");
  command("live-restart", { restartMethod: "rolling" });
  for (let i = 0; i < 10; i++) await frame(queue.map(m => pitRoad(m, 0)));
  assert.equal(state().flag, "formation");
  assert.equal(state().elapsedMs, frozen);
  assert.deepEqual(counts(), [1, 0], "restart countdown and phase transition alone do not count");

  // Move both cars along the authored pit centerline, through the observed
  // merge and then a complete physical formation circuit.
  const laneLength = track.laneLength;
  for (let advance = 9; advance <= laneLength - queue[1]; advance += 9) {
    const targets = queue.map(m => m + advance);
    await frame(targets.map(m => m <= laneLength ? pitRoad(m) : road(track.exitS + m - laneLength, 42)));
  }
  for (let s = track.exitS + 3; s <= track.exitS + 52; s += 9) await frame([road(s + 8, 42), road(s, 42)]);
  const formed = state().restart.drivers.map(d => ({ formed: d.formed, progress: d.progress }));
  proof.postMerge = state().drivers.map(({ id, countedLaps, countedDistM, trackS }) => ({ id, countedLaps, countedDistM, trackS }));
  assert(formed.every(x => x.formed), "both cars visibly merged from authenticated pit telemetry");
  for (let s = track.exitS + 56; s < L - 70; s += 24) await frame([road(s + 8, 86), road(s, 86)]);
  assert(state().restart.canGreen, "completed formation is in order and eligible to be armed");
  command("live-flag", { flag: "green" });
  proof.crossing = [];
  for (let s = L - 68; s <= L + 16; s += 14) {
    await frame([road(s + 8, 50), road(s, 50)]);
    proof.crossing.push({ s, flag: state().flag, drivers: state().drivers.map(({ countedLaps, countedDistM, trackS }) =>
      ({ countedLaps, countedDistM, trackS })) });
    if (state().flag === "green") break;
  }
  assert.equal(state().flag, "green");
  assert.equal(state().elapsedMs, frozen);
  const lead = state().results?.rows.find(row => row.peer === "ai_1");
  proof.result = state().results;
  assert.equal(lead?.laps, 2, "counted neutral distance at the cap produces an official finish without an extra green lap");
  assert.equal(lead.timeS - lead.penaltyS, frozen / 1000);
  assert.equal(lead.bestLapMs, null);
  assert.equal(lead.penaltyS, 3, "automatic cap classification retains a previously earned local penalty");
  assert.equal(state().drivers[0].countedLaps, 2);
  Object.assign(proof, { ok: true, raceLaps: 2, redReturnCounts: [1, 0], frozenMs: frozen,
    countdownDoesNotCount: true, formationThroughPit: formed, finishAtCap: lead, noNeutralFastest: true });
} finally {
  ws.terminate();
  relay.close();
  await new Promise(resolve => http.close(resolve));
  await writeFile(report, JSON.stringify(proof, null, 2) + "\n");
}
console.log(JSON.stringify(proof));
