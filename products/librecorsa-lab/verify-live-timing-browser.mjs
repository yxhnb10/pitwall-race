import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { broadcastApi } from "./racewall/broadcast-feed.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { trackMiniLayout } from "./racewall/live-timing.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, release, dest = release] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const dist = path.resolve(release, "web"), out = path.resolve(dest);
await mkdir(out, { recursive: true });
const trackId = "rwanda_official_short", layout = loadSafetyLayouts(dist)[trackId];
const { edgesM } = trackMiniLayout(layout);
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const temp = createServer(), port = await listen(temp);
await close(temp);
const origin = "http://127.0.0.1:" + port;
let clock = Date.now(), seq = 0, browser;
const registry = createRaceControl({ publicOrigin: origin, now: () => clock });
const game = createPreview(dist, { registry, now: () => clock });
const admin = createPreview(dist, { registry, controlOnly: true });
await new Promise(resolve => game.listen(port, "127.0.0.1", resolve));
const adminOrigin = "http://127.0.0.1:" + await listen(admin);
const relay = registry.attachRelay();
const errors = [], sockets = [], transfers = { control: [], engineer: [], spectator: [] };
const awaitValue = async (read, name) => {
  for (let attempt = 0; attempt < 600; attempt++) {
    const found = read();
    if (found) return found;
    await delay(8);
  }
  throw Error("Timed out: " + name);
};
const get = () => fetch(adminOrigin + "/api/racecontrol").then(r => r.json());
const command = async (action, extra = {}) => {
  const state = await get();
  const res = await fetch(adminOrigin + "/api/racecontrol", { method: "POST",
    headers: { Origin: adminOrigin, "X-Race-Control-Token": state.csrf, "Content-Type": "application/json" },
    body: JSON.stringify({ revision: state.event?.revision ?? 0, liveRevision: state.live?.revision, raceId: state.live?.raceId, action, ...extra }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, body.error);
  return body;
};
function connect(url, id = "") {
  const ws = new wire.WebSocket(url, { origin });
  sockets.push(ws);
  const out = { ws, id, messages: [], lastSeq: null };
  const memory = new wire.StateInfoMemory();
  ws.on("error", e => errors.push(e.message));
  ws.on("message", (data, binary) => {
    if (!binary) out.messages.push(JSON.parse(data.toString()));
    else {
      const frame = wire.decodeState(data, memory);
      if (frame.ok) {
        if (frame.info) memory.set(frame.packet.peerId, frame.info);
        out.lastSeq = frame.packet.seq;
      }
    }
  });
  return out;
}
const wrap = s => ((s % layout.length) + layout.length) % layout.length;
const parked = slot => ({ trackS: slot.s, pos: [slot.x, slot.y, slot.z],
  quat: [0, Math.sin(slot.yawRad / 2), 0, Math.cos(slot.yawRad / 2)], speedKmh: 0 });
const road = s => ({ trackS: wrap(s), pos: layout.samples.find(sample => sample.s >= wrap(s))?.p ?? layout.samples.at(-1).p, speedKmh: 98 });
const latest = viewer => viewer.messages.findLast(m => m.type === "timing");

try {
  const event = await command("publish", { preset: { ...defaults, trackId, mode: "multiplayer", race: { ...defaults.race, laps: 3 }, name: "实时计时三端验证" } });
  const watcher = connect(new URL(broadcastApi + "?code=" + event.watchCode + "&timing=1", origin.replace("http", "ws")));
  const drivers = ["Alpha", "Bravo"].map((name, i) => {
    const id = "peer_" + name;
    const url = new URL("/api/race-session", origin.replace("http", "ws"));
    url.search = new URLSearchParams({ event: event.event.code, peer: id, token: randomBytes(18).toString("hex"),
      v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
    return Object.assign(connect(url, id), { outName: name, code: i ? "BRA" : "ALP" });
  });
  await awaitValue(() => drivers.every(d => d.messages.some(m => m.t === "welcome")) && latest(watcher), "two seats and timing feed");
  for (const d of drivers) {
    const control = ctl => d.ws.send(JSON.stringify({ from: d.id, ctl }));
    control({ type: "hello", name: d.outName, code: d.code, color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
    control({ type: "ready", ready: true });
  }
  await awaitValue(() => relay.inspect().drivers.every(d => d.ready) && relay.inspect().drivers.length === 2, "both ready");
  const start = (await command("live-start")).live.raceId;
  async function tick(ms, poses) {
    clock += ms;
    watcher.ws.pong();
    seq++;
    for (const [i, d] of drivers.entries()) {
      const { distM, pose } = poses[i];
      const packet = { peerId: d.id, name: d.outName, driverCode: d.code, teamColorHex: "#CFFF24", vehicle: "lc26", trackId,
        timestampMs: seq * 200, seq, linVel: [0, 0, pose.speedKmh / 3.6], angVel: [0, 0, 0], steerAngle: 0,
        wheelRPMs: [0, 0, 0, 0], throttle: .4, brake: 0, quat: [0, 0, 0, 1], race: { id: start, dist: distM, fin: null, best: null }, ...pose };
      d.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
    }
    await awaitValue(() => drivers.every(d => d.lastSeq === seq), "native telemetry frame " + seq);
  }
  const grid = layout.grid.slice(0, 2);
  const parkedField = grid.map(slot => ({ distM: slot.s - layout.length, pose: parked(slot) }));
  await tick(relay.inspect().warmup.releaseAt - clock, parkedField);
  for (let d = 38; d < layout.length - 22; d += 38) await tick(1400, grid.map(slot => ({ distM: d, pose: road(slot.s + d) })));
  await tick(1400, parkedField);
  assert.equal(relay.inspect().warmup.canStart, true);
  const lights = (await command("live-warmup-lights")).live.warmup;
  while (clock < lights.lightsOutHostMs) await tick(Math.min(1000, lights.lightsOutHostMs - clock), parkedField);
  assert.equal(relay.inspect().phase, "racing");
  console.log("Race Control started isolated two-driver race after warm-up.");

  const headers = { Origin: origin, "Content-Type": "application/json" };
  const res = await fetch(origin + "/api/racewall/open", { method: "POST", headers,
    body: JSON.stringify({ name: "Alpha", circuit: { id: trackId, lengthM: layout.length,
      line: layout.samples.filter((_, i) => i % 15 === 0).map(({ p }) => [p[0], p[2]]) } }) });
  assert.equal(res.status, 201);
  const seat = await res.json();
  let deskSeq = 0;
  async function refreshSeat(lap = 1) {
    const r = await fetch(origin + "/api/racewall/frame?id=" + seat.id, { method: "POST",
      headers: { ...headers, Authorization: "Bearer " + seat.driverKey },
      body: JSON.stringify({ seq: ++deskSeq, phase: "driving", mode: "multiplayer", manual: true, circuit: trackId,
        location: [12, 30], speed: 98, gear: 4, lap, sector: 1, timingCode: event.watchCode }) });
    assert.equal(r.status, 200);
  }
  await refreshSeat();
  console.log("Engineer pairing frame with timing code accepted.");
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  const panes = [];
  for (const name of Object.keys(transfers)) {
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
    page.setDefaultTimeout(30000);
    page.on("pageerror", error => errors.push(name + ": " + error.message));
    page.on("websocket", socket => {
      const url = new URL(socket.url());
      if (url.pathname !== broadcastApi) return;
      transfers[name].push(url.searchParams.get("timing"));
      if (process.env.PITWALL_TIMING_TRACE) {
        let heard = performance.now(), count = 0;
        console.log(name, "opened", Math.round(heard));
        socket.on("framereceived", () => { count++; heard = performance.now(); });
        socket.on("close", () => console.log(name, "closed", Math.round(performance.now()), "frames", count,
          "silent ms", Math.round(performance.now()-heard)));
      }
    });
    if (name === "spectator") {
      // Exercise the real broadcast UI with a failed 3D scene fetch. Timing continues through its
      // original authenticated broadcast WebSocket, independent of expensive GPU startup in CI.
      await page.route("**/tracks/" + trackId + "/track_data.json", route => route.abort());
    }
    const route = name === "control" ? adminOrigin + "/" : name === "engineer"
      ? origin + "/engineer/#" + seat.id + "." + seat.engineerKey : origin + "/watch/?code=" + event.watchCode;
    await page.goto(route, { waitUntil: "domcontentloaded" });
    if (name !== "engineer") {
      const summary = page.locator(name === "control" ? "#live-timing-detail > summary" : ".broadcast-timing-detail > summary");
      await summary.waitFor();
      await summary.click();
    }
    const timing = page.locator(".race-live-timing");
    await timing.getByText("实时更新", { exact: true }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    panes.push({ name, page, timing });
    console.log(name + " received canonical timing.");
  }
  console.log("Control, Engineer and Spectator obtained live timing at 390 CSS px.");
  const activeMarks = timing => timing.locator('.race-timing-mini-mark[data-color]:not([data-color=""])');
  for (const { timing } of panes) assert.equal(await activeMarks(timing).count(), 0);
  let visualTime = 0;
  let seatClock = clock;
  async function sequence(startM, stopM) {
    for (let d = startM; d <= stopM; d += 36) {
      const positions = [d, d - 16];
      await tick(1300, positions.map(distM => ({ distM, pose: road(distM) })));
      if (clock - seatClock >= 2600) {
        seatClock = clock;
        await refreshSeat(Math.floor(d / layout.length) + 1);
      }
      visualTime += 1300;
      if (visualTime >= 10_000) {
        visualTime = 0;
        // Give Chromium time to answer the relay's WebSocket ping during accelerated laps.
        await delay(620);
      }
    }
    await refreshSeat(Math.floor(stopM / layout.length) + 1);
  }
  const first = Math.ceil((edgesM[2] + 20) / 36) * 36;
  await sequence(-36, first);
  const early = await awaitValue(() => latest(watcher)?.drivers.find(d => d.code === "ALP")?.mini?.cells?.filter(Boolean).length >= 2 && latest(watcher), "first measured minis");
  const earlyAlpha = early.drivers.find(d => d.code === "ALP");
  assert(earlyAlpha.mini.cells[0], "first mini starts at the observed start line");
  const expected = earlyAlpha.mini.cells[0];
  const firstTitle = "S1.1 · " + (expected[0] / 1000).toFixed(3) + " 秒";
  for (const pane of panes) {
    const { name, page, timing } = pane;
    const row = timing.getByRole("row").filter({ hasText: "Alpha" });
    const firstMark = row.locator(".race-timing-mini-mark[title^=" + JSON.stringify(firstTitle) + "]");
    await firstMark.waitFor();
    assert.equal(await row.locator(".race-timing-mini-mark").first().getAttribute("data-color"), expected[1]);
    assert.equal(await activeMarks(row).count(), earlyAlpha.mini.cells.filter(Boolean).length);
    assert.equal(await row.locator(".race-timing-rank").textContent(), String(earlyAlpha.position));
    const scroller = timing.locator(".race-timing-scroll");
    await scroller.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    pane.miniScrollLeft = await firstMark.evaluate(node => {
      const scroller = node.closest(".race-timing-scroll");
      const sticky = node.closest("tr").querySelector(".race-timing-driver");
      const hidden = Math.max(0, sticky.getBoundingClientRect().right + 4 - node.getBoundingClientRect().left);
      scroller.scrollLeft -= Math.ceil(hidden);
      return scroller.scrollLeft;
    });
    await timing.screenshot({ path: path.join(out, name + "-timing-first.png"), animations: "disabled" });
    const positions = await firstMark.evaluate(node => {
      const port = node.closest(".race-timing-scroll").getBoundingClientRect();
      const driver = node.closest("tr").querySelector(".race-timing-driver").getBoundingClientRect();
      const mark = node.getBoundingClientRect();
      return { port: [port.left, port.right], driver: [driver.left, driver.right], mark: [mark.left, mark.right] };
    });
    const { port, driver, mark } = positions;
    assert(driver[0] >= port[0] - 1 && driver[0] <= port[0] + 2 && mark[0] >= driver[1] && mark[1] <= port[1],
      name + " sticky driver and mini are fully visible side by side " + JSON.stringify(positions));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  console.log("All three surfaces displayed two observed minis, remaining cells stayed blank.");
  const afterLine = Math.ceil((layout.length + edgesM[1] + 20) / 36) * 36;
  await sequence(first + 36, afterLine);
  const later = await awaitValue(() => latest(watcher)?.drivers.find(d => d.code === "ALP")?.mini?.lastLapMs != null && latest(watcher), "first measured lap");
  const lapMs = later.drivers.find(d => d.code === "ALP").mini.lastLapMs;
  const lapTime = Math.floor(lapMs / 60000) + ":" + ((lapMs % 60000) / 1000).toFixed(3).padStart(6, "0");
  for (const { name, timing, miniScrollLeft } of panes) {
    const row = timing.getByRole("row").filter({ hasText: "Alpha" });
    await row.getByText(lapTime, { exact: true }).first().waitFor();
    assert(await row.locator(".race-timing-mini").getAttribute("aria-label").then(x => x?.includes("第 2 圈")));
    const scroller = timing.locator(".race-timing-scroll");
    assert.equal(await scroller.evaluate(node => node.scrollLeft), miniScrollLeft, name + " stays at the same scroll position across updates");
    await timing.screenshot({ path: path.join(out, name + "-timing-minis.png"), animations: "disabled" });
    await scroller.evaluate(node => { node.scrollLeft = 0; });
    await timing.screenshot({ path: path.join(out, name + "-timing-lap.png"), animations: "disabled" });
  }
  console.log("All three surfaces displayed the completed first lap and minis for lap two.");

  await command("live-flag", { flag: "red" });
  const red = await awaitValue(() => latest(watcher)?.flag === "red" && latest(watcher), "red flag canonical");
  await tick(2500, [afterLine + 12, afterLine - 4].map(distM => ({ distM, pose: road(distM) })));
  await refreshSeat(2);
  const frozen = await awaitValue(() => latest(watcher)?.serverTime > red.serverTime && latest(watcher), "red flag still broadcasting");
  assert.equal(frozen.elapsedMs, red.elapsedMs);
  assert.deepEqual(frozen.drivers.find(d => d.code === "ALP").mini, red.drivers.find(d => d.code === "ALP").mini);
  for (const { timing } of panes) await timing.getByRole("row").filter({ hasText: "Alpha" }).getByText(lapTime, { exact: true }).first().waitFor();
  assert.deepEqual(transfers, { control: ["1"], engineer: ["1"], spectator: [null] });
  assert.deepEqual(errors, []);
  const report = { ok: true, sameCell: expected, sameLapMs: lapMs, noPrefilledCells: true, redFrozen: true,
    stickyDriverAndMinisAt390Px: true, stableHorizontalPosition: true,
    spectatorScene: "3D track fetch deliberately aborted; broadcast timing and transport are real", transfers, errors };
  await writeFile(path.join(out, "three-surface-timing.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  for (const ws of sockets) ws.terminate();
  await browser?.close();
  await Promise.all([close(admin), close(game)]);
}
