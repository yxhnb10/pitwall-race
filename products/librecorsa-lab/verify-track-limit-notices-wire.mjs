import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { trackLimitDisplay } from "./racewall/track-limit-notice.mjs";

assert(process.argv[2] && process.argv[3], "pass the release directory and output file");
const release = resolve(process.argv[2]), output = resolve(process.argv[3]);
const backend = resolve(process.argv[4] ?? join(dirname(fileURLToPath(import.meta.url)), "racewall"));
const fromBackend = file => import(pathToFileURL(join(backend, file)));
const [{ defaults }, { createRaceRelay }, { loadSafetyLayouts }, { judgeWhiteLine }] = await Promise.all([
  fromBackend("control.mjs"), fromBackend("multiplayer.mjs"), fromBackend("race-safety.mjs"), fromBackend("white-line-judge.mjs"),
]);
const wire = createRequire(import.meta.url)(join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(join(release, "web")), trackId = "rwanda_official_short", layout = layouts[trackId];
const tyres = wire.raceTyreSpec("lc26", "soft");
assert(layout?.whiteLines && tyres);

function pose(s, lateral = 0) {
  const i = layout.samples.findIndex(p => p.s >= s), p = layout.samples[i], a = layout.samples[i - 1];
  const f = (s - a.s) / (p.s - a.s), [x, , z] = p.t;
  const pos = a.p.map((v, j) => v + (p.p[j] - v) * f);
  pos[0] += lateral * z; pos[2] -= lateral * x; pos[1] += tyres.cgHeight;
  return { s, dist: s, speed: 60, pos, forward: [x, z], cmp: "soft", hazard: false, removed: false };
}
async function until(cb, label) {
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    if (cb()) return;
    await pause(14);
  }
  throw Error(label);
}

async function scenario(sessionType) {
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId, mode: "solo", managedSolo: true, sessionType,
    ...(sessionType !== "race" && { segment: sessionType === "practice" ? "FP1" : "Q1", durationMinutes: 12 }),
    race: { ...defaults.race, opponents: 2, pitStops: 0, laps: 8, aiStart: "direct" },
  } };
  let t = Date.now(), room, pong, nativeFrame = 0;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const query = new URLSearchParams({ event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: "2" });
  const runner = new wire.WebSocket(origin.replace("http:", "ws:") + "/api/race-session?" + query, { origin });
  runner.on("error", () => {});
  runner.on("message", (body, binary) => {
    if (binary) return;
    const p = JSON.parse(body);
    if (p.t === "drill") room = p.room;
    if (p.t === "drill-pong") pong = p.at;
  });
  async function send(pilot, advance = 210) {
    t += advance;
    runner.pong();
    runner.send(JSON.stringify({ t: "drill-frame", id: room.raceId, nativeFrame: ++nativeFrame,
      cars: [pilot, pose(720), pose(616)].map((p, i) => ({ grid: i + 1, id: `ai_${i + 1}`, ...p })) }));
    const stamp = t;
    runner.send(JSON.stringify({ t: "drill-ping", at: stamp }));
    await until(() => pong === stamp, "runner must accept sampled frame");
  }
  const own = () => room?.drivers.find(d => d.id === room.pilotId);
  try {
    await until(() => room?.mode === "drill", "expected real runner connection");
    assert.equal(room.pilotId, "ai_1");
    runner.send(JSON.stringify({ t: "drill-ready", count: 3 }));
    await until(() => relay.inspect().drivers.every(d => d.ready), "expected a ready field");
    relay.command({ action: "live-start", raceId: null, liveRevision: relay.inspect().revision }, "QA");
    await until(() => room?.raceId, "expected a server-assigned start");
    t = relay.inspect().startsAt + 2600;
    const episodeCount = sessionType === "race" ? 5 : 1, events = [];
    for (let index = 0; index < episodeCount; index++) {
      const station = 1010 + index * 10;
      const centre = pose(station), off = pose(station + 3, 12);
      const judge = p => judgeWhiteLine(layout, { ...p, trackS: p.s }, tyres);
      assert.equal(judge(centre)?.outside, false);
      assert.deepEqual(judge(off), { outside: true, wheelsOutside: 4 });
      await send(centre);
      await send(centre);
      await send(off);
      const expected = sessionType !== "race" ? "lap-deleted" : index === 2 ? "warning" : index === 4 ? "penalty" : "strike";
      if (sessionType === "race") {
        assert.equal(relay.inspect().drivers[0].trackLimits.strikes, index, "no early sanction while a return is possible");
        for (let tick = 0; tick < 20; tick++) await send(off, 300);
      }
      const count = sessionType === "race" ? index + 1 : 0;
      await until(() => own()?.trackLimits?.notice?.kind === expected && own()?.trackLimits?.strikes === count,
        `expected ${expected} for ${sessionType} at ${station}: ${JSON.stringify(own()?.trackLimits)}`);
      const state = structuredClone(own().trackLimits), copy = trackLimitDisplay(state);
      assert.equal(copy?.kind, index === 3 ? "warning" : expected);
      assert.equal(own().penaltyS, expected === "penalty" ? 5 : 0);
      if (expected === "warning" || expected === "penalty") {
        assert.equal(state.notice.seconds, 5);
        assert.match(`${copy.title} ${copy.message}`, /5 秒/);
      }
      if (expected === "penalty") assert.match(state.last, /第 5 次四轮越过白线，加罚 5 秒/);
      await send(off);
      const unchanged = relay.inspect().drivers.find(d => d.id === "ai_1");
      assert.equal(unchanged.trackLimits.strikes, count, "staying outside does not add another strike");
      assert.equal(unchanged.penaltyS, own().penaltyS);
      assert(room.drivers.filter(d => d.id !== "ai_1").every(d => !d.trackLimits?.notice), "no false notice on other cars");
      events.push({ state, copy, penaltyS: own().penaltyS });
    }
    // A quiet green race need not otherwise broadcast a new room state.
    t += 7200;
    await until(() => !own()?.trackLimits?.notice, "room must expire a transient notice without another infringement");
    if (sessionType === "race") assert.equal(trackLimitDisplay(own()?.trackLimits)?.kind, "warning");
    else assert.equal(trackLimitDisplay(own()?.trackLimits), null);
    return { sessionType, driver: room.pilotId, events, noticeExpired: true };
  } finally {
    runner.terminate(); relay.close(); server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

const cases = [];
for (const sessionType of ["race", "practice", "qualifying"]) cases.push(await scenario(sessionType));
await writeFile(output, JSON.stringify({ ok: true, mode: "managed pilot", transport: "loopback WebSocket", cases }, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, raceKinds: cases[0].events.map(e => e.copy.kind), timedKinds: cases.slice(1).map(c => c.events[0].copy.kind), output }));
