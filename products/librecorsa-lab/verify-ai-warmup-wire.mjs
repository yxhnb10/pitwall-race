import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts, warmupRows } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const proofFile = process.argv[3] ?? path.join(release, "ai-warmup-wire-report.json");
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const report = [];
const schedules = Object.entries(layouts).filter(([id]) => id === "sepang_practice").flatMap(([id, layout]) =>
  ["frame-first", "tick-first"].map(order => ({ trackId: id, layout, order })));
for (const { trackId, layout, order } of schedules) {
  let clock = 1_861_480_800_000;
  mock.timers.enable({ apis: ["setInterval"] });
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
  const get = route => fetch(origin + route).then(res => res.json());
  async function post(action, fields = {}, status = 200) {
    const { event, live, csrf } = await get("/api/racecontrol");
    const response = await fetch(origin + "/api/racecontrol", { method: "POST", headers: { origin,
      "content-type": "application/json", "x-race-control-token": csrf }, body: JSON.stringify({ action,
      revision: event?.revision ?? 0, liveRevision: live?.revision, raceId: live?.raceId, ...fields }) });
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  }
  async function until(read, label) {
    for (let i = 0; i < 350; i++) {
      const value = read();
      if (value) return value;
      await delay(5);
    }
    throw Error("Timed out: " + label);
  }
  function socket(route) {
    const ws = new wire.WebSocket(origin.replace("http:", "ws:") + route, { origin });
    sockets.push(ws);
    const frames = [];
    ws.on("error", () => {});
    ws.on("message", (raw, binary) => { if (!binary) frames.push(JSON.parse(raw)); });
    return { ws, frames, send: m => ws.send(JSON.stringify(m)) };
  }
  try {
    const preset = { ...defaults, mode: "drill", name: "满编暖胎圈协议回归", trackId,
      race: { ...defaults.race, opponents: 24, laps: 8 } };
    const savedDirect = (await post("publish", { preset })).event;
    assert.equal(savedDirect.preset.race.aiStart, "direct");
    await post("publish", { preset: { ...preset, race: { ...preset.race, aiStart: "unknown" } } }, 400);
    preset.race.aiStart = "warmup";
    const { event, watchCode } = await post("publish", { preset });
    assert.equal((await get("/api/race-event?code=" + event.code)).race.aiStart, "warmup");
    const viewer = socket("/api/race-broadcast?code=" + watchCode + "&timing=1");
    const runner = socket("/api/race-session?" + new URLSearchParams({ event: event.code, peer: "peer_ai_runner",
      token: randomBytes(18).toString("hex"), v: wire.PROTOCOL_VERSION, pv: "2" }));
    await until(() => runner.frames.some(m => m.t === "drill"), "runner connected");
    runner.send({ t: "drill-ready", count: 24 });
    await until(() => relay.inspect().drivers.every(d => d.ready), "all cars ready");
    const { live } = await post("live-start");
    assert.equal(live.warmup.stage, "hold");
    assert.equal(live.startsAt, null);
    await post("live-warmup-lights", {}, 409);
    const grid = layout.grid.slice(0, 24).map((slot, i) => ({ grid: i + 1, s: slot.s, speed: 0, pos: [slot.x, slot.y, slot.z],
      forward: [Math.sin(slot.yawRad), Math.cos(slot.yawRad)], dist: layout.length * 5, cmp: "soft" }));
    let nativeFrame = 0;
    async function frame(cars, step = 1400, advance = true) {
      clock += step;
      const at = clock;
      if (nativeFrame !== null && advance) nativeFrame++;
      runner.send({ t: "drill-frame", id: live.raceId, cars, nativeFrame });
      runner.send({ t: "drill-ping", at });
      await until(() => runner.frames.some(m => m.t === "drill-pong" && m.at === at), "pose frame processed");
    }
    await frame(grid, live.warmup.releaseAt - clock);
    assert.equal(relay.inspect().warmup.stage, "lap");
    mock.timers.tick(500);
    await until(() => viewer.frames.some(m => m.warmupStage === "lap" && m.elapsedMs === 0), "read-only timing shows warmup and frozen clock");
    const road = raw => {
      const s = (raw + layout.length) % layout.length;
      const { p, t } = layout.samples[Math.floor(s / 5)];
      return { s, pos: p, speed: 96, forward: [t[0], t[2]] };
    };
    await frame(grid.map(c => ({ ...c, ...road(c.s + 1200) })), 80);
    assert.equal(relay.inspect().warmup.canStart, false, "distance claim and discontinuous position do not grant a lap");
    await frame(grid);
    for (let travel = 36; travel < layout.length - 20; travel += 36) {
      await frame(grid.map(c => ({ ...c, ...road(c.s + travel) })));
    }
    await frame(grid.map((c, i) => i === 23 ? { ...c, forward: c.forward.map(x => -x) } : c));
    assert.equal(relay.inspect().warmup.drivers.filter(d => d.gridReady).length, 23);
    assert.equal(relay.inspect().warmup.drivers.at(-1).gridStatus, "heading");
    await post("live-warmup-lights", {}, 409);
    await frame(grid.map((c, i) => i === 23 ? { ...c, speed: 1.9 } : c), 40);
    assert.equal(relay.inspect().warmup.drivers.at(-1).gridStatus, "stop");
    await post("live-warmup-lights", {}, 409);
    const [{ s, x, y, z, yawRad }] = layout.grid;
    const witness = { id:"a", warmupRun:{ t:clock, complete:true, m:layout.length },
      motion:{ s,t:clock,speed:1.9,pit:null,pos:[x,y,z],forward:[Math.sin(yawRad),Math.cos(yawRad)] } };
    const gridRoom = { layout,warmup:{},start:{grid:["a"]} };
    assert.equal(warmupRows(gridRoom,[witness],clock)[0].gridReady,true);
    assert.equal(warmupRows({...gridRoom,drill:true},[{...witness,pilot:true}],clock)[0].gridReady,true);
    await frame(grid);
    const ready = relay.inspect();
    assert.equal(ready.warmup.canStart, true);
    assert.equal(ready.elapsedMs, 0);
    assert(ready.drivers.every(d => d.countedLaps === 0 && d.lap === null));
    runner.send({ t: "drill-visibility", visible: false, nativeFrame });
    await until(() => relay.inspect().warmup.runnerVisibility === "stale", "visibility change waits for fresh frames");
    await frame(grid, 40, false);
    assert.equal(relay.inspect().warmup.canStart, false);
    await post("live-warmup-lights", {}, 409);
    await frame(grid, 40);
    assert.equal(relay.inspect().warmup.canStart, true, "a background runner sending fresh telemetry remains usable");
    runner.send({ t: "drill-visibility", visible: true, nativeFrame });
    await until(() => relay.inspect().warmup.runnerVisibility === "stale", "waiting for a new native frame");
    await frame(grid, 40, false);
    assert.equal(relay.inspect().warmup.canStart, false, "resending the last pose does not clear the gate");
    await frame(grid.map((c, i) => i === 23 ? { ...c, pos: null } : c), 40);
    assert.equal(relay.inspect().warmup.canStart, false, "a new frame counter alone does not prove physical poses for every car");
    await frame(grid, 40);
    assert.equal(relay.inspect().warmup.runnerVisibility, "visible");
    assert.equal(relay.inspect().warmup.canStart, true);
    await post("live-warmup-lights");
    runner.send({ t: "drill-visibility", visible: false, nativeFrame });
    await until(() => relay.inspect().warmup.stage === "lap", "hiding aborts armed lights");
    runner.send({ t: "drill-visibility", visible: true, nativeFrame });
    await until(() => relay.inspect().warmup.runnerVisibility === "stale", "foregrounding waits for fresh poses");
    await frame(grid, 40);
    await post("live-warmup-lights");
    clock += 1701;
    mock.timers.tick(500);
    assert.equal(relay.inspect().warmup.runnerVisibility, "stale");
    assert.equal(relay.inspect().warmup.stage, "lap", "an unresponsive visible window loses its armed lights too");
    await frame(grid, 40);
    const attempt = (await post("live-warmup-lights")).live.warmup;
    await frame(grid.map((c, i) => i === 23 ? { ...c, speed: 9 } : c), 40);
    const held = relay.inspect();
    assert.equal(held.warmup.stage, "lap");
    assert.equal(held.warmup.lightsOutHostMs, null);
    assert(held.warmup.drivers.every(d => d.progress >= layout.length - 7));
    await frame(grid, 40);
    const lights = (await post("live-warmup-lights")).live.warmup;
    assert(lights.lightsOutHostMs > attempt.lightsOutHostMs);
    while (lights.lightsOutHostMs - clock > 1000) await frame(grid, 1000);
    await frame(grid, lights.lightsOutHostMs - clock - 1);
    assert.equal(relay.inspect().phase, "grid");
    assert.equal(relay.inspect().elapsedMs, 0);
    if (order === "tick-first") {
      clock += 32;
      mock.timers.tick(500);
      assert.equal(relay.inspect().phase, "racing", "the periodic authority tick went green before the queued frame");
      await frame(grid, 0);
    } else {
      await frame(grid, 32);
    }
    const racing = relay.inspect();
    assert.equal(racing.phase, "racing");
    assert.equal(racing.startsAt, lights.lightsOutHostMs);
    assert.equal(racing.warmup, null);
    assert(racing.drivers.every(d => d.countedLaps === 0 && d.countedDistM === null),
      order + ": a stale five-lap warmup sample must never become race progress");
    const signedGrid = grid.map(d => ({ ...d, dist: d.s > layout.length / 2 ? d.s - layout.length : d.s }));
    await frame(signedGrid, 80);
    const launched = relay.inspect();
    assert(launched.drivers.every((d, i) => d.countedLaps === 0 && d.countedDistM === signedGrid[i].dist),
      "genuine starting positions are accepted without crediting a lap");
    report.push({ trackId, order, verifiedCars: 24, skippedStartingCorrectly: true, wrongHeadingBlocked: true,
      backgroundWithFreshFramesAllowed: true, hidingAbortedArmedLights: true, staleFeedAbortedArmedLights: true, freshNativePosesRequired: true,
      abortedLightsHoldRace: true, countStayedAtZero: true, actualStartAtLightsOut: true, validLaunchAccepted: true });
  } finally {
    for (const ws of sockets) ws.terminate();
    relay.close();
    mock.timers.reset();
    await new Promise(resolve => server.close(resolve));
  }
}
await writeFile(proofFile, JSON.stringify({ ok: true, report }, null, 2));
console.log(JSON.stringify({ ok: true, report }));
