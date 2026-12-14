import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { broadcastApi } from "./racewall/broadcast-feed.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, release, dest = release] = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
const native = process.argv.includes("--native");
const require = createRequire(import.meta.url);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = require(path.resolve(release, "race-runtime.cjs"));
const dist = path.resolve(release, "web");
const output = path.resolve(dest);
await mkdir(output, { recursive: true });
const temp = await mkdtemp(path.join(os.tmpdir(), "pitwall-force-close-"));
const file = path.join(temp, "event.json");
const archive = file + ".series.json";
const drillArchive = file + ".drill.json";
const layout = loadSafetyLayouts(dist).rwanda_official_short;
const trackId = "rwanda_official_short";
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));
const slot = createServer(), port = await listen(slot);
await close(slot);
const origin = "http://127.0.0.1:" + port;
let clock = Date.now(), seq = 0;
const registry = createRaceControl({ file, publicOrigin: origin, now: () => clock });
const game = createPreview(dist, { registry });
const steward = createPreview(dist, { registry, controlOnly: true });
await listen(game, port);
const adminOrigin = "http://127.0.0.1:" + await listen(steward);
const serverRelay = registry.attachRelay();
const get = async () => {
  const res = await fetch(adminOrigin + "/api/racecontrol");
  assert.equal(res.status, 200);
  return res.json();
};
const post = (state, action, options = {}, auth = {}) => fetch(adminOrigin + "/api/racecontrol", {
  method: "POST",
  headers: { Origin: adminOrigin, "X-Race-Control-Token": state.csrf, "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ revision: state.event?.revision ?? 0, action, ...options }),
});
const send = async (action, options, expected = 200) => {
  const res = await post(await get(), action, options);
  const body = await res.json();
  assert.equal(res.status, expected, action + ": " + (body.error ?? ""));
  return body;
};
const live = (action, options = {}) => {
  const room = serverRelay.inspect();
  return send(action, { liveRevision: room.revision, raceId: room.raceId, ...options });
};
const preset = { ...defaults, trackId, name: "强制关闭 · 隔离验证", race: { ...defaults.race, laps: 1, opponents: 3 } };
const publish = (mode = "multiplayer", newLink = false) => send("publish", { preset: { ...preset, mode }, newLink });
const until = async (fn, label) => {
  for (let i = 0; i < 700; i++) {
    const value = fn();
    if (value) return value;
    await delay(7);
  }
  throw new Error("Timed out: " + label);
};
const sockets = [];
function socket(url) {
  const ws = new wire.WebSocket(url, { origin });
  const client = { ws, messages: [], closeCode: null, rejected: null, nativeSeq: null };
  sockets.push(ws);
  ws.on("error", () => {});
  ws.on("unexpected-response", (_, r) => { client.rejected = r.statusCode; r.resume(); ws.terminate(); });
  ws.on("close", code => { client.closeCode = code; });
  const memory = new wire.StateInfoMemory();
  ws.on("message", (data, binary) => {
    if (!binary) client.messages.push(JSON.parse(data.toString()));
    else {
      const frame = wire.decodeState(data, memory);
      if (frame.ok) {
        if (frame.info) memory.set(frame.packet.peerId, frame.info);
        client.nativeSeq = frame.packet.seq;
      }
    }
  });
  return client;
}
function watch(code) {
  return socket(new URL(broadcastApi + "?code=" + code, origin.replace("http", "ws")));
}
function driver(state, id) {
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: state.event.code, peer: id, token: randomBytes(18).toString("hex"),
    v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const conn = socket(url);
  return { ...conn, id, ctl: ctl => conn.ws.send(JSON.stringify({ from: id, ctl })), raw: c => conn.ws.send(JSON.stringify(c)),
    conn };
}
async function field(state, start = true) {
  const drivers = [driver(state, "peer_alpha"), driver(state, "peer_bravo")];
  const viewer = watch(state.watchCode);
  await until(() => drivers.every(d => d.messages.some(m => m.t === "welcome")) &&
    viewer.messages.some(m => m.type === "timing"), "two drivers and viewer connected");
  drivers.forEach((d, i) => {
    d.ctl({ type: "hello", name: ["Alpha", "Bravo"][i], code: ["ALP", "BRA"][i], color: "#CFFF24",
      proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
    d.ctl({ type: "ready", ready: true });
  });
  await until(() => serverRelay.inspect()?.drivers.filter(d => d.ready).length === 2, "both ready");
  const running = start ? await live("live-start") : await get();
  return { drivers, viewer, raceId: running.live.raceId };
}
const wrap = s => ((s % layout.length) + layout.length) % layout.length;
const parked = slot => ({ trackS: slot.s, pos: [slot.x, slot.y, slot.z],
  quat: [0, Math.sin(slot.yawRad / 2), 0, Math.cos(slot.yawRad / 2)], speedKmh: 0 });
const onRoad = s => ({ trackS: wrap(s), pos: layout.samples.find(sample => sample.s >= wrap(s))?.p ?? layout.samples.at(-1).p, speedKmh: 98 });
function packet(driver, raceId, distance, pose) {
  const row = { peerId: driver.id, name: driver.id, driverCode: driver.id.slice(-3).toUpperCase(), teamColorHex: "#CFFF24",
    vehicle: "lc26", trackId, timestampMs: seq * 200, seq, pos: [12, 1, 40], quat: [0, 0, 0, 1],
    linVel: [0, 0, 10], angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: .4, brake: 0,
    trackS: wrap(distance), speedKmh: 36, race: { id: raceId, dist: distance, fin: null, best: null }, ...pose };
  driver.ws.send(wire.encodeState(row, wire.stateInfoJson(row)));
}
async function tickField(ctx, delta, poses) {
  clock += delta;
  // Keep the passive viewer connected as many minutes of logical lap time
  // elapse before some real-time heartbeat intervals get a chance to run.
  if (ctx.viewer.ws.readyState === 1) ctx.viewer.ws.pong();
  seq++;
  ctx.drivers.forEach((d, i) => packet(d, ctx.raceId, poses[i].dist, poses[i].pose));
  await until(() => ctx.drivers.every(d => d.conn.nativeSeq === seq), "latest driver telemetry relayed");
}
async function launchOfficial(ctx) {
  const grid = layout.grid.slice(0, 2);
  const staticGrid = grid.map(slot => ({ dist: slot.s - layout.length, pose: parked(slot) }));
  await tickField(ctx, serverRelay.inspect().warmup.releaseAt - clock, staticGrid);
  assert.equal(serverRelay.inspect().warmup.stage, "lap");
  for (let travel = 38; travel < layout.length - 22; travel += 38) {
    await tickField(ctx, 1400, grid.map(slot => ({ dist: travel, pose: onRoad(slot.s + travel) })));
  }
  await tickField(ctx, 1400, staticGrid);
  assert.equal(serverRelay.inspect().warmup.canStart, true);
  const lights = (await live("live-warmup-lights")).live.warmup;
  while (clock < lights.lightsOutHostMs) await tickField(ctx, Math.min(1000, lights.lightsOutHostMs - clock), staticGrid);
  assert.equal(serverRelay.inspect().phase, "racing");
}
async function disconnected(ctx) {
  await until(() => ctx.drivers.every(d => d.conn.closeCode !== null) && ctx.viewer.closeCode !== null, "all peers disconnected");
  for (const d of ctx.drivers) {
    assert.equal(d.conn.closeCode, 4009);
    assert(d.messages.some(m => m.t === "pitwall-error" && m.reason === "force-close" && m.text), d.id + " received an explicit close notice");
    assert(!d.messages.some(m => m.ctl?.type === "results" && m.ctl.final));
  }
  assert.equal(ctx.viewer.closeCode, 4009);
  assert(ctx.viewer.messages.some(m => m.type === "closed" && m.reason === "force-close"), "viewer received an explicit close notice");
}
async function inaccessible(state) {
  assert.equal((await fetch(origin + "/api/race-event?code=" + state.event.code)).status, 404);
  assert.equal((await fetch(origin + broadcastApi + "?code=" + state.watchCode)).status, 404);
  const reconnect = driver(state, "peer_alpha").conn, watchAgain = watch(state.watchCode);
  await until(() => reconnect.rejected && watchAgain.rejected, "direct reconnect to retired room refused");
  assert.deepEqual([reconnect.rejected, watchAgain.rejected], [404, 404]);
}
const wasClosed = async (before, after) => {
  assert.equal(after.event.active, false);
  assert.equal(after.event.revision, before.event.revision + 1);
  assert.equal(after.live, null);
  assert.equal(after.watchCode, null);
  assert.equal(JSON.parse(await readFile(file, "utf8")).active, false);
};
async function verifyPublicAuthority() {
  const publicOrigin = "https://race.pitwallf1.tech";
  const fakePass = {
    lookup: req => req.headers.cookie === "test-seat=steward" ? { csrf: "test-token", name: "Steward" } : null,
    authorized: async () => approved,
    clear: () => "test-seat=; Max-Age=0",
  };
  let approved = true;
  const hosted = createRaceControl({ publicOrigin, pass: fakePass });
  const http = createServer((req, res) => void hosted.manage(req, res, new URL(req.url, publicOrigin), { web: true }));
  const socketPort = await listen(http);
  const invoke = (payload, headers) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: socketPort, path: "/api/racecontrol", method: "POST", headers: {
      Host: new URL(publicOrigin).host, Origin: publicOrigin, "Content-Type": "application/json", ...headers,
    } }, res => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
    req.once("error", reject);
    req.end(JSON.stringify(payload));
  });
  const auth = { Cookie: "test-seat=steward", "X-Race-Control-Token": "test-token" };
  const forced = { revision: 1, action: "force-close", raceId: null };
  try {
    assert.equal(await invoke({ revision: 0, action: "publish", preset: { ...preset, mode: "solo" } }, auth), 200);
    assert.equal(await invoke(forced), 401);
    assert.equal(await invoke(forced, { ...auth, "X-Race-Control-Token": "wrong" }), 403);
    assert.equal(await invoke(forced, { ...auth, Origin: "https://other.invalid" }), 403);
    approved = false;
    assert.equal(await invoke(forced, auth), 401);
    approved = true;
    assert.equal(await invoke(forced, auth), 200);
    assert.equal(await invoke({ ...forced, revision: 2 }, auth), 400);
  } finally { await close(http); }
}

async function nativeTerminal(browser) {
  const event = await publish("multiplayer", true);
  const racer = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  const observer = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const count = new Map([[racer, 0], [observer, 0]]);
  for (const [page, endpoint] of [[racer, "/api/race-session"], [observer, broadcastApi]]) {
    page.on("pageerror", error => record.errors.push(error.message));
    page.on("websocket", socket => {
      if (new URL(socket.url()).pathname === endpoint) count.set(page, count.get(page) + 1);
    });
  }
  const peer = driver(event, "peer_nativeB");
  await until(() => peer.messages.some(m => m.t === "welcome"), "second start seat is live");
  peer.ctl({ type: "hello", name: "QA Peer", code: "QAP", color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  peer.ctl({ type: "ready", ready: true });
  await racer.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  await racer.goto(origin + "/drive/?event=" + event.event.code + "&proof=1", { waitUntil: "domcontentloaded" });
  await racer.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000, polling: 200 });
  if (!await racer.locator("[data-title-menu]").isVisible()) await racer.keyboard.press("Enter");
  await racer.getByLabel("参赛车手名").fill("QA Native");
  await racer.getByRole("button", { name: "进入候场", exact: true }).click();
  await racer.getByRole("button", { name: "准备发车", exact: true }).click();
  await racer.getByRole("button", { name: "取消准备", exact: true }).waitFor();
  await observer.goto(origin + "/watch/?code=" + event.watchCode, { waitUntil: "domcontentloaded" });
  await observer.getByRole("button", { name: "跟拍 QA Native", exact: true }).waitFor();
  const started = await live("live-start");
  clock = started.live.warmup.releaseAt + 1;
  await racer.waitForFunction(() => window.__labDrivingState?.()?.room?.warmup?.stage === "lap");
  await racer.bringToFront();
  await racer.keyboard.down("ArrowUp");
  await racer.waitForFunction(() => window.__labDrivingState?.()?.speed > 1);
  await wasClosed(event, await send("force-close", { raceId: started.live.raceId }));
  await observer.getByText("赛事已由裁判强制关闭，转播已结束。", { exact: true }).waitFor();
  assert.equal(await observer.getByText("车手进入候场后，计时塔会自动更新。", { exact: true }).count(), 0);
  await observer.screenshot({ path: path.join(output, "force-close-viewer.png"), animations: "disabled" });
  await racer.getByText("赛事已由裁判强制关闭。", { exact: true }).waitFor();
  await racer.bringToFront();
  await racer.keyboard.up("ArrowUp");
  await racer.keyboard.down("ArrowUp");
  const freeze = await racer.evaluate(() => window.__labDrivingState()?.position);
  await delay(1800);
  const final = await racer.evaluate(() => window.__labDrivingState()?.position);
  await racer.keyboard.up("ArrowUp");
  assert.deepEqual(final, freeze, "held throttle does not advance a retired simulation");
  assert.equal(await racer.getByRole("button", { name: "进入候场", exact: true }).count(), 0);
  assert.equal(await observer.getByRole("button", { name: "跟拍 QA Native", exact: true }).count(), 0);
  assert.deepEqual([...count.values()], [1, 1], "terminal sockets do not reconnect");
  await racer.screenshot({ path: path.join(output, "force-close-driver.png"), animations: "disabled" });
  await racer.close(); await observer.close();
}

const record = { errors: [] };
let browser;
try {
  await verifyPublicAuthority();
  record.publicAuth = ["signed in", "active role", "same origin", "csrf"];
  let event = await publish();
  const initial = await field(event);
  assert.equal(serverRelay.inspect().warmup.stage, "hold");
  assert.equal((await post(event, "force-close", { revision: event.event.revision - 1, raceId: initial.raceId })).status, 409);
  await send("force-close", { raceId: "another-race" }, 409);
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  const admin = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  admin.on("pageerror", e => record.errors.push(e.message));
  let forcedRequests = 0;
  admin.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/api/racecontrol") && req.postDataJSON()?.action === "force-close") forcedRequests++;
  });
  await admin.goto(adminOrigin);
  const button = admin.locator("#force-close-event"), dialog = admin.locator("#stewards-confirm");
  await button.click();
  await dialog.waitFor();
  assert(await dialog.getByRole("button", { name: "取消", exact: true }).evaluate(el => document.activeElement === el), "cancel receives initial focus");
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await admin.screenshot({ path: path.join(output, "force-close-confirm-390.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await button.evaluate(el => document.activeElement === el), true);
  assert.equal(forcedRequests, 0);
  assert.equal((await get()).event.active, true);
  clock = serverRelay.inspect().warmup.releaseAt + 1;
  await until(() => serverRelay.inspect().warmup.stage === "lap", "warmup green after cancelled closure");
  await button.click();
  const response = admin.waitForResponse(res => res.request().method() === "POST" &&
    res.url().endsWith("/api/racecontrol") && res.request().postDataJSON()?.action === "force-close");
  await dialog.getByRole("button", { name: "确认强制关闭", exact: true }).click();
  const received = await response;
  assert.equal(received.status(), 200);
  assert.equal(received.request().postDataJSON().raceId, initial.raceId);
  await wasClosed(event, await received.json());
  await button.waitFor({ state: "hidden" });
  await disconnected(initial);
  await inaccessible(event);
  await assert.rejects(readFile(archive), { code: "ENOENT" });
  record.warmup = { uiCancel: true, uiConfirm: true, focusReturned: true, driverCount: 2, viewerCount: 1, closedLinks: true, checkpoint: "lap" };
  await browser.close(); browser = null;

  event = await publish("multiplayer", true);
  const completed = await field(event);
  await launchOfficial(completed);
  const settled = await live("live-finish");
  assert.equal(settled.live.results.final, true);
  assert.equal(settled.live.results.rows.length, 2);
  await send("force-close", { raceId: completed.raceId }, 409);
  const settledBytes = await readFile(archive);
  await live("live-reset");
  await until(() => completed.drivers.every(d => d.conn.closeCode !== null), "retire settled heat");

  const racing = await field(event);
  await launchOfficial(racing);
  const red = await live("live-flag", { flag: "red" });
  assert.equal(red.live.flag, "red");
  await send("close", {}, 409);
  await send("force-close", { raceId: completed.raceId }, 409);
  const beforeClose = await readFile(archive);
  assert.deepEqual(beforeClose, settledBytes);
  const closedRace = await send("force-close", { raceId: racing.raceId });
  await wasClosed(event, closedRace);
  await disconnected(racing);
  await inaccessible(event);
  assert.deepEqual(await readFile(archive), settledBytes, "aborting did not rewrite the archived classification");
  const reopened = await publish();
  assert.deepEqual(reopened.live.results, settled.live.results, "the last finalized result remains accessible on the same event");
  record.racing = { redFlag: true, staleRaceRejected: true, resultArchiveIdentical: true, previousFinalAccessible: true };

  const drill = await publish("drill", true);
  const runner = driver(drill, "peer_ai_runner"), viewer = watch(drill.watchCode);
  await until(() => runner.messages.some(m => m.t === "drill") && viewer.messages.some(m => m.type === "timing"), "AI runner and viewer connected");
  runner.raw({ t: "drill-ready", count: drill.event.preset.race.opponents });
  await until(() => serverRelay.inspect().drivers.every(d => d.ready), "AI ready");
  const launched = await live("live-start");
  clock = launched.live.startsAt + 1000;
  await until(() => runner.messages.some(m => m.room?.phase === "racing"), "AI drill starts");
  const closedDrill = await send("force-close", { raceId: launched.live.raceId });
  await wasClosed(drill, closedDrill);
  await disconnected({ drivers: [runner], viewer });
  await inaccessible(drill);
  await assert.rejects(readFile(drillArchive), { code: "ENOENT" });
  assert.deepEqual(await readFile(archive), settledBytes);
  record.drill = { onlineRunnerStopped: true, broadcastClosed: true, noResultWritten: true };
  if (native) {
    browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
      "--ignore-gpu-blocklist", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
    await nativeTerminal(browser);
    record.native = { driverNotice: true, trackPositionFrozen: true, observerNotice: true, currentTowerCleared: true, noRetries: true };
  }
  assert.deepEqual(record.errors, []);
  record.ok = true;
} catch (error) {
  record.error = error.stack || error.message;
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.terminate();
  await Promise.all([close(steward), close(game), browser?.close()]);
  await writeFile(path.join(output, "force-close-result.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
