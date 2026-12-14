import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, release] = process.argv.slice(2);
const checkContact = process.argv.includes("--solid-contact");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const web = path.resolve(release, "web");
const trackId = "sepang_practice";
const safetyLayouts = loadSafetyLayouts(web);
const layout = safetyLayouts[trackId], expectedPitKmh = 80;
for (const id of ["spa_francorchamps_practice", "sepang_practice"]) {
  assert.equal(safetyLayouts[id]?.pitKmh, expectedPitKmh, `${id}: official pit cap`);
  assert(safetyLayouts[id]?.whiteLines, `${id}: official white-line profile is still verified`);
}
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve(server.address().port));
});
const stop = server => new Promise(resolve => server.close(resolve));
const reservation = createServer();
const port = await listen(reservation);
await stop(reservation);
const origin = "http://127.0.0.1:" + port;
let offsetMs = 0;
const now = () => Date.now() + offsetMs;
const registry = createRaceControl({ publicOrigin: origin, now });
const game = createPreview(web, { registry, now });
const control = createPreview(web, { registry, controlOnly: true, now });
await listen(game, port);
const controlOrigin = "http://127.0.0.1:" + await listen(control);
const report = { ok: false, protocol: wire.PROTOCOL_VERSION, errors: [] }, seats = new Set();
let browser, driver;
const state = () => fetch(controlOrigin + "/api/racecontrol").then(r => r.json());
const hud = () => driver.evaluate(() => ({ ...window.__labDrivingState?.(), pit: window.__lcRaceWallCapture?.()?.frame?.pit }));
const save = name => driver.screenshot({ path: path.join(release, "timed-" + name + ".png"), animations: "disabled" });
const horizontalDistance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
async function activePitBox(index) {
  await driver.waitForFunction(index => {
    const state = window.__labDrivingState?.(), bay = state?.pitBox;
    return state?.phase === "driving" && bay?.assignment?.index === index && bay.marked?.index === index &&
      bay.marked.visible === true && Number.isFinite(bay.pitLaneM);
  }, index);
  const v = await hud();
  const { assignment, marked, boxes, pitLaneM, visibleMarkers } = v.pitBox;
  assert.equal(assignment.number, index + 1);
  assert.equal(marked.index, index);
  assert.equal(visibleMarkers, 1, "only the assigned 3D box is highlighted");
  assert.equal(v.pit, true, "the marker is shown in the simulator's actual pit lane");
  assert.equal(boxes.length, 33);
  assert.deepEqual(boxes.map(b => b.index), Array.from({ length: 33 }, (_, i) => i));
  assert(boxes.every(b => [b.x, b.z, b.laneM].every(Number.isFinite)), "every bay has a native center");
  assert(boxes.every((a, i) => !i || (a.laneM > boxes[i - 1].laneM && horizontalDistance(a, boxes[i - 1]) >= 6)),
    "native bay positions progress along the lane with enough room for the painted 6 m slots");
  assert(boxes.every((a, i) => boxes.slice(i + 1).every(b => horizontalDistance(a, b) >= 6)), "no physical bay is shared");
  assert(horizontalDistance(assignment, boxes[index]) < .01, "assignment and native bay centers match");
  assert(Math.abs(assignment.laneM - boxes[index].laneM) < .01);
  return { ...v, selectedPitBox: { index, number: index + 1, laneM: pitLaneM, visible: true, visibleMarkers } };
}
async function send(action, extra = {}) {
  const previous = await state();
  const res = await fetch(controlOrigin + "/api/racecontrol", {
    method: "POST", headers: { Origin: controlOrigin, "X-Race-Control-Token": previous.csrf, "Content-Type": "application/json" },
    body: JSON.stringify({ action, revision: previous.event?.revision ?? 0, liveRevision: previous.live?.revision,
      raceId: previous.live?.raceId, ...extra }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, body.error ?? action);
  return body;
}
async function until(read, label) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (value) return value;
    await wait(25);
  }
  throw Error("Timed out: " + label);
}
function simulatedSeat(event, index) {
  const peer = "peer_native_probe_" + String(index).padStart(2, "0");
  const url = new URL("/api/race-session", origin.replace(/^http:/, "ws:"));
  url.search = new URLSearchParams({ event, peer, token: randomBytes(18).toString("hex"), v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  const ws = new wire.WebSocket(url, { origin });
  ws.qaPeer = peer;
  seats.add(ws);
  ws.on("error", error => report.errors.push(error.message));
  ws.on("message", (payload, binary) => {
    if (binary) return;
    const frame = JSON.parse(payload);
    if (frame.t === "welcome") {
      for (const ctl of [{ type: "hello", name: "Car " + index, code: "C" + String(index).padStart(2, "0"),
        color: "#cfff24", trackId, vehicle: "lc26", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION }, { type: "ready", ready: true }]) {
        ws.send(JSON.stringify({ from: peer, ctl }));
      }
    }
  });
  return ws;
}
async function verifyNativePitContact(ws, bay) {
  assert.equal(bay.contact.shared, true);
  const peer = ws.qaPeer, raceId = bay.room.raceId, [x, y, z] = bay.position;
  const [rx, , rz] = bay.right;
  const length = Math.hypot(rx, rz);
  assert(length > .8);
  const ux = -rz / length, uz = rx / length, yaw = Math.atan2(ux, uz);
  let seq = 0;
  const frame = (offset, closing = 0) => {
    const packet = { peerId: peer, name: "Car 2", driverCode: "C02", teamColorHex: "#cfff24", vehicle: "lc26", trackId,
      seq: ++seq, timestampMs: now(), pos: [x + ux * offset, y, z + uz * offset],
      quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel: [-ux * closing, 0, -uz * closing],
      angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0,
      trackS: bay.s, speedKmh: closing * 3.6, race: { id: raceId, dist: bay.s, fin: null, best: null } };
    ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  };
  for (let i = 0; i < 10; i++) { frame(8); await wait(38); }
  const before = await until(async () => {
    const info = (await hud()).contact;
    const other = info.peers.find(p => p.id === peer);
    return other && !other.passThrough && info;
  }, "healthy peer is solid in the practice garage");
  const lost = await until(async () => {
    const other = (await hud()).contact.peers.find(p => p.id === peer);
    return other?.stale && other.passThrough && other;
  }, "losing fresh telemetry makes only this stale peer pass-through");
  for (let i = 0; i < 12; i++) { frame(8); await wait(38); }
  for (let i = 1; i <= 28; i++) {
    frame(8 - i * .16, 4);
    await wait(38);
    if ((await hud()).contact.count > before.count) break;
  }
  const resolved = await until(async () => {
    const state = await hud();
    return state.contact.count > before.count && state.contact.last?.peerId === peer && state;
  }, "the actual driver's simulation applies an authoritative pit collision");
  assert(resolved.contact.last.closingMs > 0, "real impact, not just overlap correction");
  assert(Math.hypot(resolved.contact.last.dvx, resolved.contact.last.dvz) > .1, "native collision has an impulse");
  return { healthySolid: true, seriousStaleGhost: lost.passThrough, authoritativeImpact: resolved.contact.last,
    nativeStateChanged: Math.hypot(resolved.position[0] - x, resolved.position[2] - z) > .01 };
}
async function publish(sessionType, segment, durationMinutes) {
  const published = await send("publish", { preset: { ...defaults, mode: "multiplayer", name: segment + " timed browser proof",
    trackId, sessionType, segment, durationMinutes, race: defaults.race } });
  return published.event.code;
}
async function driveIn(event, segment) {
  await driver.goto(origin + "/drive/?" + new URLSearchParams({ proof: "1", event }), { waitUntil: "domcontentloaded" });
  await driver.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 110_000 });
  if (!await driver.locator("[data-title-menu]").isVisible()) await driver.keyboard.press("Enter");
  assert((await driver.locator(".league-lobby header p").textContent()).includes(segment));
  await driver.getByLabel("参赛车手名").fill("Browser Driver");
  await driver.getByRole("button", { name: "进入候场", exact: true }).click();
  await driver.getByRole("button", { name: "准备出站", exact: true }).click();
  await driver.getByRole("button", { name: "取消准备", exact: true }).waitFor();
}
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  driver = await browser.newPage({ viewport: { width: 390, height: 844 } });
  driver.setDefaultTimeout(25_000);
  driver.on("pageerror", error => report.errors.push(error.message));
  await driver.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-CN" } }));
  });

  const fp = await publish("practice", "FP1", 3);
  await driveIn(fp, "FP1");
  const contactSeat = checkContact ? simulatedSeat(fp, 2) : null;
  if (contactSeat) await until(async () => (await state()).live.drivers.filter(d => d.ready).length === 2, "contact companion ready");
  await save("practice-lobby");
  const start = await send("live-start");
  assert.equal(start.live.warmup, null);
  await driver.locator('[data-timed-session="practice"][data-timed-phase="waiting"]').waitFor();
  await driver.keyboard.down("ArrowUp");
  await wait(350);
  assert(Math.abs((await hud()).speed) < .6, "vehicle stays held until timed green");
  await driver.keyboard.up("ArrowUp");
  await driver.locator('[data-timed-session="practice"][data-timed-phase="open"]').waitFor();
  await driver.waitForFunction(() => window.__lcRaceWallCapture?.()?.frame?.pit);
  assert.equal((await hud()).room.drivers.length, contactSeat ? 2 : 1);
  assert.equal((await hud()).room.timedStaging, "pit");
  const firstBay = await activePitBox(0);
  assert(horizontalDistance({ x: firstBay.position[0], z: firstBay.position[2] }, firstBay.pitBox.assignment) < 2,
    "FP1 stages inside its own first bay");
  await save("practice-box-01");
  if (contactSeat) {
    report.pitContact = await verifyNativePitContact(contactSeat, firstBay);
    assert(report.pitContact.nativeStateChanged, "shared impact moved the native LC26 body");
    contactSeat.terminate();
  }
  assert.match(await driver.locator(".league-timed-best").textContent(), /—/);
  assert.equal(await driver.locator(".ai-drill-lights").count(), 0);
  assert.equal((await hud()).race.phase, "racing");
  await driver.keyboard.down("ArrowUp");
  await driver.waitForFunction(() => window.__labDrivingState?.()?.speed > 5);
  await driver.keyboard.up("ArrowUp");
  const pitDriving = await hud();
  assert.equal(pitDriving.pit, true);
  const practicePitKmh = Math.round(pitDriving.limiterMs * 3.6);
  assert.equal(practicePitKmh, expectedPitKmh);
  // Hold the brakes while advancing the session clock. The first probe has
  // turned the car toward the pit building, so coasting into it would make the
  // later mobility assertion test a wall instead of the finished-session mode.
  await driver.keyboard.down("ArrowDown");
  await driver.waitForFunction(() => Math.abs(window.__labDrivingState?.()?.speed ?? Infinity) < .25);
  await send("live-flag", { flag: "red" });
  const red = driver.locator("[data-red-delta]");
  await red.getByText("维修区限速 · Delta 暂停").waitFor();
  const paused = await driver.locator(".league-timed-clock").textContent();
  await wait(1500);
  assert.equal(await driver.locator(".league-timed-clock").textContent(), paused, "red freezes the official countdown");
  await save("practice-red");
  await send("live-flag", { flag: "green" });
  await red.waitFor({ state: "hidden" });
  let final;
  for (let i = 0; i < 100; i++) {
    offsetMs += 4000;
    await wait(95);
    final = (await state()).live;
    if (final?.timedPhase === "finished") break;
  }
  assert.equal(final?.timedPhase, "finished");
  await driver.getByText("本节结束", { exact: true }).waitFor();
  assert.equal(await driver.locator(".league-timed-clock").textContent(), "00:00");
  const atFlag = await hud();
  await driver.keyboard.up("ArrowDown");
  await driver.keyboard.down("ArrowUp");
  await driver.waitForFunction(p => window.__labDrivingState?.()?.position.some((coord, i) => Math.abs(coord - p[i]) > .7), atFlag.position);
  await driver.keyboard.up("ArrowUp");
  report.practice = { pitStart: true, pitLimiterKmh: practicePitKmh, noWarmup: true, redClockPaused: true, drivableAfterFinish: true,
    pitBox: firstBay.selectedPitBox };
  await send("close");
  console.log("Practice passed in actual native browser.");

  const q = await publish("qualifying", "Q2", 18);
  for (let i = 1; i <= 23; i++) simulatedSeat(q, i);
  await until(async () => (await state()).live.drivers.filter(d => d.ready).length === 23, "23 simulated seats ready");
  await driveIn(q, "Q2");
  assert.match(await driver.locator(".league-grid-head").textContent(), /24\s*\/\s*24/);
  await save("qualifying-lobby-24");
  await send("live-start");
  await driver.locator('[data-timed-session="qualifying"][data-timed-phase="open"]').waitFor();
  await driver.waitForFunction(() => window.__labDrivingState?.()?.phase === "driving" && window.__labDrivingState?.()?.race?.phase === "racing");
  const qState = await activePitBox(23);
  assert.equal(qState.room.drivers.length, 24);
  assert.equal(qState.room.timedStaging, "pit");
  assert.equal(layout.pitCapacity, 33);
  const pitPosition = { x: qState.position[0], z: qState.position[2] };
  assert(horizontalDistance(pitPosition, qState.pitBox.assignment) < 2, "24th native car stages inside its own bay");
  assert(qState.pitBox.boxes.slice(0, 23).every(box => horizontalDistance(pitPosition, box) > 5),
    "the browser's actual position is distinct from every other driver's bay");
  assert.equal(await driver.locator(".league-timed-best b").textContent(), "—", "previous practice cannot appear as a Q2 lap");
  assert(await driver.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await save("qualifying-24");
  await driver.keyboard.down("ArrowUp");
  try {
    await driver.waitForFunction(center => {
      const s = window.__labDrivingState?.();
      return s?.speed > 1.5 && Math.hypot(s.position[0] - center.x, s.position[2] - center.z) > 3.5;
    }, pitPosition);
  } finally { await driver.keyboard.up("ArrowUp"); }
  const departedBay = await activePitBox(23);
  const qualifyingPitKmh = Math.round(departedBay.limiterMs * 3.6);
  assert.equal(qualifyingPitKmh, expectedPitKmh);
  await save("qualifying-box-24-departure");
  report.qualifying = { segment: "Q2", field: 24, browserSlot: 24, noPreviousLap: true, phoneViewport: 390, pitLimiterKmh: qualifyingPitKmh,
    nativePitBays: qState.pitBox.boxes.length, pitBox: qState.selectedPitBox, droveOutOfOwnBay: true };
  assert.deepEqual(report.errors, []);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack || error.message).replace(/[?&]event=[\w-]+/g, "?event=[checking]");
  if (driver) {
    await save("unexpected").catch(() => {});
    report.lastDriver = await hud().then(v => ({ phase: v.phase, roomPhase: v.room?.phase, timedPhase: v.room?.timedPhase,
      speed: v.speed, staging: v.room?.timedStaging, timing: v.room?.remainingMs, pit: v.pit, limiter: v.limiterMs,
      roster: v.room?.drivers.length, position: v.position, assetsReady: v.assetsReady,
      pitBox: v.pitBox && { assignment: v.pitBox.assignment, marked: v.pitBox.marked, pitLaneM: v.pitBox.pitLaneM,
        count: v.pitBox.boxes?.length } })).catch(() => null);
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const ws of seats) ws.terminate();
  await Promise.all([game, control].map(stop));
  await writeFile(path.join(release, "timed-native-browser-result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
