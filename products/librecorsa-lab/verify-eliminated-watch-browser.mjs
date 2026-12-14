import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { managedContactVersion } from "./racewall/contact-sync.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, releaseArg] = process.argv.slice(2);
assert(upstream && releaseArg, "Usage: node verify-eliminated-watch-browser.mjs <Playwright dependency directory> <release>");
const release = path.resolve(releaseArg), web = path.join(release, "web");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const codec = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const trackId = "rwanda_official_short", track = loadSafetyLayouts(web)[trackId];
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const reserve = createServer(), port = await listen(reserve);
await close(reserve);
const origin = "http://127.0.0.1:" + port;
let advance = 0;
const now = () => Date.now() + advance;
const registry = createRaceControl({ publicOrigin: origin, now });
const game = createPreview(web, { registry, now }), control = createPreview(web, { registry, now, controlOnly: true });
await listen(game, port);
const controlOrigin = "http://127.0.0.1:" + await listen(control);
const api = controlOrigin + "/api/racecontrol", state = () => fetch(api).then(response => response.json());
const actions = [], sockets = [];
const report = { ok: false, fixture: "real Chrome viewer, real race-control relay, one scripted telemetry entrant", errors: [] };
let browser, driver, nativeId;
async function until(read, label, ms = 18_000, interval = 50) {
  const expires = performance.now() + ms;
  do {
    const result = await read();
    if (result) return result;
    await delay(interval);
  } while (performance.now() < expires);
  throw Error("Timed out: " + label);
}
async function send(action, extra = {}) {
  actions.push(action);
  const before = await state();
  const response = await fetch(api, { method: "POST", headers: { origin: controlOrigin, "content-type": "application/json",
    "x-race-control-token": before.csrf }, body: JSON.stringify({ action, revision: before.event?.revision ?? 0,
    qualifyingRevision: before.qualifying?.revision ?? 0, raceId: before.live?.raceId, liveRevision: before.live?.revision, ...extra }) });
  const data = await response.json();
  assert.equal(response.status, 200, data.error ?? action);
  return data;
}
function dial(route, query) {
  const url = new URL(route, origin.replace("http", "ws"));
  url.search = new URLSearchParams(query);
  const ws = new codec.WebSocket(url, { origin }), frames = [];
  sockets.push(ws);
  ws.on("error", error => report.errors.push(error.message));
  ws.on("message", (payload, binary) => { if (!binary) frames.push(JSON.parse(payload)); });
  return { ws, frames };
}
const runnerId = "peer_qualifies_for_q2", runnerName = "Track Gate Probe", key = randomBytes(18).toString("hex");
async function joinRunner(invite) {
  const runner = dial("/api/race-session", { event: invite, peer: runnerId, token: key,
    v: String(codec.PROTOCOL_VERSION), pv: managedContactVersion });
  runner.ctl = ctl => runner.ws.send(JSON.stringify({ from: runnerId, ctl }));
  await until(() => runner.frames.some(frame => frame.t === "welcome"), "scripted driver received the real room");
  runner.ctl({ type: "hello", name: runnerName, vehicle: "lc26", color: "#a8def9",
    proto: codec.PROTOCOL_VERSION, sim: codec.SIM_VERSION });
  await until(async () => (await state()).live?.drivers.some(row => row.id === runnerId), "scripted driver is identified");
  return runner;
}
function onRoad(distance) {
  const s = ((distance % track.length) + track.length) % track.length;
  let min = 0, max = track.samples.length - 1;
  while (min < max) { const mid = (min + max) >>> 1; if (track.samples[mid].s < s) min = mid + 1; else max = mid; }
  const a = track.samples[Math.max(0, min - 1)], b = track.samples[min];
  const f = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
  return { s, pos: a.p.map((x, i) => x + (b.p[i] - x) * f) };
}
let seq = 0;
function packet(runner, raceId, { s, pos, speed, quat = [0, 0, 0, 1] }) {
  const msg = { peerId: runnerId, name: runnerName, driverCode: "TGP", teamColorHex: "#a8def9", vehicle: "lc26", trackId,
    timestampMs: ++seq * 100, seq, pos, trackS: s, speedKmh: speed, quat, linVel: [0, 0, speed / 3.6],
    angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: speed > 0 ? .6 : 0, brake: speed > 0 ? 0 : 1,
    race: { id: raceId, dist: 0, fin: 0, best: null } };
  runner.ws.send(codec.encodeState(msg, codec.stateInfoJson(msg)));
  return seq;
}
const frameLog = { routes: [], driverTerminal: null };
try {
  const weekend = (await send("qualifying-create", { name: "排位转播验收", trackId, vehicle: "lc26",
    practiceSegments: [], capacity: { q1: 4, q2: 2, q3: 1 } })).qualifying;
  const q1 = await send("publish", { preset: { ...defaults, name: "Q1", trackId, qualifyingSeries: weekend.id,
    sessionType: "qualifying", segment: "Q1", durationMinutes: 1 } });
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
    "--ignore-gpu-blocklist", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  driver = await browser.newPage({ viewport: { width: 390, height: 844 } });
  driver.on("pageerror", error => report.errors.push(error.message));
  driver.on("websocket", socket => {
    const route = new URL(socket.url()).pathname;
    frameLog.routes.push(route);
    if (route !== "/api/race-session") return;
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      try { const msg = JSON.parse(payload); if (msg.t === "pitwall-error") frameLog.driverTerminal = msg; } catch {}
    });
  });
  driver.setDefaultTimeout(26_000);
  await driver.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-CN" } }));
  });
  await driver.goto(origin + "/drive/?" + new URLSearchParams({ proof: "1", pitQa: "1", event: q1.event.code }), { waitUntil: "domcontentloaded" });
  await driver.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 110_000 });
  if (!await driver.locator("[data-title-menu]").isVisible()) await driver.keyboard.press("Enter");
  await driver.getByLabel("参赛车手名", { exact: true }).fill("Q1 Garage Probe");
  await driver.getByRole("button", { name: "进入候场", exact: true }).click();
  await driver.getByRole("button", { name: "准备出站", exact: true }).click();
  await driver.getByRole("button", { name: "取消准备", exact: true }).waitFor();
  nativeId = (await state()).live.drivers[0].id;

  const runner = await joinRunner(q1.event.code);
  runner.ctl({ type: "ready", ready: true });
  await until(async () => (await state()).live.drivers.filter(d => d.ready).length === 2, "both Q1 entries ready");
  const oldWatch = dial("/api/race-broadcast", { code: q1.watchCode });
  await until(() => oldWatch.frames.some(f => f.type === "timing" && f.segment === "Q1"), "normal public spectator is connected to Q1");
  const started = (await send("live-start")).live;
  await driver.waitForFunction(() => {
    const r = window.__labDrivingState?.(), bay = r?.pitBox?.assignment;
    return r?.phase === "driving" && bay?.index === 0 && Math.hypot(r.position[0] - bay.x, r.position[2] - bay.z) < 2;
  });
  const serveFrom = Math.max(100, now() - started.startsAt + 20);
  assert(serveFrom < 12_000, "browser is staged with sufficient Q1 time left for one flying lap");
  // Script actual successive samples at the exact authored centerline. The
  // race result is earned from interpolated gate times, never injected as a result.
  for (let ms = serveFrom; ms < serveFrom + 72_000; ms += 800) {
    advance = started.startsAt + ms - Date.now();
    const marker = packet(runner, started.raceId, { ...onRoad(-35 + (ms - serveFrom) * .080), speed: 288 });
    runner.ctl({ type: "ping", t0: marker });
    await until(() => runner.frames.some(f => f.ctl?.type === "pong" && f.ctl.t0 === marker), "server processed timed sample", 2000, 30);
  }
  const sealed = await until(async () => {
    const s = await state();
    return s.live?.phase === "finished" && s.live.drivers.some(d => d.id === nativeId && d.returnedToPit) && s;
  }, "native driver parked and Q1 is sealed");
  const q1Rows = sealed.qualifying.segments.Q1.rows;
  const fast = q1Rows.find(row => row.name === runnerName), eliminated = q1Rows.find(row => row.name === "Q1 Garage Probe");
  assert(fast?.advanced && Number.isFinite(fast.bestLapMs) && Math.abs(fast.bestLapMs - track.length * 12.5) < 20);
  assert(eliminated && eliminated.bestLapMs === null && !eliminated.advanced);
  assert.deepEqual(sealed.automaticNext, { stage: "Q2", status: "awaiting-pit", remaining: 1 });
  await driver.locator('[data-timed-finish="parked"]').getByRole("heading", { name: "本节结束", exact: true }).waitFor();
  report.q1 = { legitimateFastLapMs: fast.bestLapMs, eliminatedWithoutLap: true, nativeParkedBeforeHandoff: true };

  const navigation = driver.waitForURL(url => url.pathname === "/watch/" && url.searchParams.has("code"), { timeout: 22_000 });
  const bay = track.serviceBoxes[1];
  const yaw = Math.atan2(bay.sin, bay.cos);
  for (let i = 0; i < 7 && runner.ws.readyState === 1; i++) {
    packet(runner, started.raceId, { ...onRoad(track.entryS + bay.m), speed: 0, pos: [bay.x, bay.y, bay.z],
      quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] });
    await delay(310);
  }
  await navigation;
  const q2 = await state();
  assert.equal(q2.live.segment, "Q2");
  assert.equal(q2.live.phase, "lobby");
  assert.equal(q2.live.raceId, null);
  const watchUrl = new URL(driver.url());
  assert.equal(watchUrl.searchParams.get("code"), q2.watchCode);
  assert(!watchUrl.searchParams.has("event"), "public spectator URL does not disclose the driver invitation");
  assert.deepEqual(frameLog.driverTerminal?.spectate, { code: q2.watchCode, stage: "Q2" });
  assert.equal(frameLog.driverTerminal?.next, undefined, "eliminated driver must never receive a Q2 driving handoff");
  const closed = await until(() => oldWatch.frames.find(f => f.type === "closed"), "current spectator gets a next-stage signal");
  assert.deepEqual(closed.nextWatch, { code: q2.watchCode, stage: "Q2" });
  assert.equal(closed.next, undefined);
  await driver.locator(".race-broadcast").getByRole("heading", { name: "计时塔", exact: true }).waitFor({ timeout: 80_000 });
  const back = await driver.evaluate(() => JSON.parse(sessionStorage.getItem("pitwall-weekend-watch-return") ?? "null"));
  assert.equal(back?.driverCode, q1.event.code, "eliminated driver retains own return link privately");
  assert.equal(back?.watchCode, q2.watchCode);
  assert.equal(await driver.getByRole("link", { name: /返回正赛候场/ }).count(), 0, "return CTA is absent in Q2");
  await joinRunner(q2.event.code);
  await driver.getByRole("button", { name: "跟拍 " + runnerName, exact: true }).waitFor();
  const nowQ2 = await state();
  assert.deepEqual(nowQ2.live.drivers.map(row => row.id), [runnerId], "only the qualified entry joins the next driver roster");
  assert.deepEqual(frameLog.routes.filter(route => route === "/api/race-session"), ["/api/race-session"]);
  assert(frameLog.routes.includes("/api/race-broadcast"));
  assert.deepEqual(actions, ["qualifying-create", "publish", "live-start"]);
  assert.deepEqual(report.errors, []);
  await driver.screenshot({ path: path.join(release, "eliminated-driver-watch-q2.png") });
  report.handoff = { autoWatchStage: "Q2", noDrivingInvite: true, priorSpectatorNextWatch: true,
    manualStartUnchanged: true, sharedTowerShowsOnlyQualified: true, keepsPrivateReturnInvite: true };
  report.ok = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.routes = frameLog.routes;
  try {
    const last = await state();
    report.last = { phase: last.live?.phase, stage: last.live?.segment, next: last.automaticNext,
      drivers: last.live?.drivers.map(d => ({ name: d.name, live: d.connected, parked: d.returnedToPit, bestLapMs: d.bestLapMs })) };
  } catch {}
  try { await driver?.screenshot({ path: path.join(release, "eliminated-driver-watch-failure.png"), timeout: 2000 }); } catch {}
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.terminate();
  await browser?.close();
  await Promise.all([close(game), close(control)]);
  await writeFile(path.join(release, "eliminated-driver-watch-browser-result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
