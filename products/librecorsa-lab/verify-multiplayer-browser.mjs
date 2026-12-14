import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";

const [upstream, release, priorGateFile] = process.argv.slice(2);
const checkPhaseMap = process.env.PITWALL_QA_PHASE_MAP === "1";
const checkTouchManual = process.env.PITWALL_QA_MANUAL_TOUCH === "1";
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const nativeWire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const temp = await mkdtemp(path.join(os.tmpdir(), "pitwall-league-"));
const statePath = path.join(temp, "event.json");
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const slot = createServer(), port = await listen(slot);
await close(slot);
const origin = "http://127.0.0.1:" + port;
const dist = path.resolve(release, "web");
const registry = createRaceControl({ file: statePath, publicOrigin: origin });
const game = createPreview(dist, { registry });
const steward = createPreview(dist, { registry, controlOnly: true });
await listen(game, port);
const adminOrigin = "http://127.0.0.1:" + await listen(steward);
const qa = { errors: [] };
let browser;
let admin;
const driverPages = [];

function collectNativeEngine(page) {
  let latest = null;
  page.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/api/race-session") return;
    const memory = new nativeWire.StateInfoMemory();
    socket.on("framesent", ({ payload }) => {
      if (!Buffer.isBuffer(payload) || payload.length > nativeWire.MAX_STATE_BYTES) return;
      const decoded = nativeWire.decodeState(payload, memory);
      if (!decoded.ok) return;
      const packet = nativeWire.sanitizePacket(decoded.packet);
      if (!packet || !Number.isFinite(packet.rpm) || !Number.isSafeInteger(packet.gear)) return;
      if (decoded.info) memory.set(packet.peerId, decoded.info);
      latest = { rpm: packet.rpm, gear: packet.gear, speedKmh: packet.speedKmh, throttle: packet.throttle, at: performance.now() };
    });
  });
  return () => latest;
}
async function waitNativeEngine(read, accept, label, timeoutMs = 4000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const s = read();if (s && accept(s)) return s;
    await new Promise(resolve => setTimeout(resolve, 45));
  }
  assert.fail(label + " · last native engine sample " + JSON.stringify(read()));
}
async function manualWithTouch(page, engine) {
  await page.bringToFront();
  const clutch = button(page, "按住离合");
  const throttle = page.getByRole("slider", { name: /throttle|油门|油門/i }).first();
  await clutch.waitFor();
  await page.keyboard.press("n"); // Fixture precondition only; recovery uses touch.
  await waitNativeEngine(engine, x => x.gear === 0, "native neutral selected for the mobile first-gear check");
  await button(page, "挂一挡").tap();
  await waitNativeEngine(engine, x => x.gear === 1, "mobile first gear uses the native gear selector");
  const a = await clutch.boundingBox(), b = await throttle.boundingBox();
  assert(a && b && a.height >= 44, "real pedal button is reachable on the touch viewport");
  const left = { id: 1, x: a.x + a.width / 2, y: a.y + a.height / 2 };
  const right = { id: 2, x: b.x + b.width / 2, y: b.y + 3 };
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  try {
    await touch("touchStart", [left, right]);
    await page.waitForFunction(() => document.querySelector(".league-manual-touch [data-held=true]"));
    const held = await waitNativeEngine(engine, x => x.rpm > 4000 && x.throttle > .55 && x.speedKmh < .9, "two simultaneous touches hold clutch and rev the actual engine");
    await touch("touchCancel", []);
    await page.waitForFunction(() => document.querySelector(".league-manual-touch [data-held=false]"));
    const rearmAt = performance.now();
    await touch("touchStart", [left, right]);
    await page.waitForFunction(() => document.querySelector(".league-manual-touch [data-held=true]"));
    await waitNativeEngine(engine, x => x.at >= rearmAt + 240 && x.rpm > 4000 && x.throttle > .55 && x.speedKmh < .9,
      "fresh native frames prove clutch can rearm after a cancelled touch");
    const releaseAt = performance.now();
    await touch("touchEnd", [left]);
    await waitNativeEngine(engine, x => x.at >= releaseAt + 120 && x.throttle > .55,
      "the throttle finger continues delivering input after only the clutch finger lifts");
    await page.waitForFunction(() => window.__labDrivingState?.()?.speed > 4, null, { timeout: 9000 });
    return { firstGear:true, heldTogether:true, cancelledAndRearmed:true, releasedClutchIndependently:true, preRevRpm:held.rpm,
      releaseSpeedKmh:(await proof(page)).speed * 3.6 };
  } finally {
    await touch("touchCancel", []).catch(() => {});
    await cdp.detach();
  }
}

const proof = page => page.evaluate(() => window.__labDrivingState?.());
const ownWarmup = state => state?.room?.warmup?.drivers.find(d => d.id === state.room.self);
const connected = page => page.waitForFunction(() => window.__labDrivingState?.()?.roomOnline, null, { timeout: 15000 });
const shot = (page, name) => page.screenshot({ path: path.join(release, name + ".png"), animations: "disabled" });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const noSpill = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const mapSelector = phase => `svg[data-pitwall-phase-map="${phase}"]`;
const mapPoint = el => [Number(el.getAttribute("cx")), Number(el.getAttribute("cy"))];
async function mapReady(page, phase, { pit = false, target = false } = {}) {
  const map = page.locator(mapSelector(phase) + ":visible").first();
  await map.waitFor({ timeout: 10000 });
  await map.locator("[data-pitwall-map-self]").waitFor();
  if (pit) {
    await map.locator("[data-pitwall-pit-route] > path").first().waitFor();
    assert((await map.locator("[data-pitwall-pit-route] > path").first().getAttribute("d")).length > 120);
    await map.locator("[data-pitwall-pit-entry]").waitFor();
  }
  if (target) await map.locator("[data-pitwall-map-target]").waitFor();
  return map;
}
async function movedDot(page, phase, selector, before) {
  await page.waitForFunction(({ map, selector, before }) => {
    const visible = [...document.querySelectorAll(map)].find(m => m.getBoundingClientRect().width > 0);
    const dot = visible?.querySelector(selector);
    return dot && Math.hypot(Number(dot.getAttribute("cx")) - before[0], Number(dot.getAttribute("cy")) - before[1]) > .7;
  }, { map: mapSelector(phase), selector, before }, { timeout: 14000 });
}
function collect(page) {
  page.setDefaultTimeout(45000);
  page.on("pageerror", error => qa.errors.push(String(error.message).slice(0, 200)));
}
async function ready(page, name, link) {
  const lookup = { driver: name, statuses: [], failures: [], retries: 0 };
  (qa.driverNumberLookups ??= []).push(lookup);
  const isNumber = request => new URL(request.url()).pathname === "/api/race/driver-number";
  page.on("response", response => {
    if (isNumber(response.request())) lookup.statuses.push(response.status());
  });
  page.on("requestfailed", request => {
    if (isNumber(request)) lookup.failures.push(request.failure()?.errorText);
  });
  await page.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, keys: { clutch: ["Digit0"] }, ui: { language: "en" } }));
  });
  await page.bringToFront();
  await page.goto(link, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000, polling: 200 });
  if (!await page.locator("[data-title-menu]").isVisible()) await page.keyboard.press("Enter");
  console.log(name + " loaded the circuit");
  assert.equal(await page.getByRole("button", { name: /^race ai/i }).count(), 0);
  const driverName = page.getByLabel("参赛车手名");
  const retry = button(page, "重试");
  await driverName.or(retry).first().waitFor();
  if (await retry.isVisible()) {
    // The mobile browser can abort its first lookup while compiling the circuit.
    // Use the same retry a driver sees once the real assets have finished loading.
    lookup.retries++;
    await retry.click();
  }
  await driverName.fill(name);
  await button(page, "进入候场").click();
  await connected(page);
  await button(page, "准备发车").click();
  await button(page, "取消准备").waitFor();
  console.log(name + " marked ready on the server");
  assert(await noSpill(page));
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  admin = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  collect(admin);
  await admin.goto(adminOrigin);
  await admin.waitForFunction(() => {
    const publish = document.querySelector("#publish");
    return publish && !publish.disabled;
  });
  assert.equal(await admin.getByLabel("赛事类型").inputValue(), "multiplayer");
  assert.equal(await admin.getByLabel("AI 对手数量").isVisible(), false);
  await admin.getByLabel("赛事名称").fill("PITWALL 真人联调");
  await admin.getByLabel("赛道布局").selectOption("sepang_practice");
  await admin.getByLabel("正赛圈数").fill("2");
  await button(admin, "发布给车手").click();
  await admin.getByRole("heading", { name: "赛中指挥" }).waitFor();
  const invite = new URL(await admin.getByLabel("车手链接").inputValue());
  invite.searchParams.set("proof", "1");
  const p = await fetch(origin + "/api/race-event?code=" + invite.searchParams.get("event")).then(r => r.json());
  assert.equal(p.mode, "multiplayer");
  assert.equal(p.race.opponents, 0);
  assert.equal(await button(admin, "放行暖胎圈").isDisabled(), true);
  const [a, b] = await Promise.all([browser.newPage({ viewport: { width: 1280, height: 720 } }),
    browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })]);
  driverPages.push(a, b);
  collect(a); collect(b);
  const nativeEngine = collectNativeEngine(a);
  const mobileEngine = checkTouchManual ? collectNativeEngine(b) : null;
  await ready(a, "Alpha", invite.href);
  await ready(b, "Bravo", invite.href);
  await shot(b, "league-driver-phone-lobby");
  await admin.getByText("2 / 2 位在线车手已准备", { exact: false }).waitFor();
  await shot(admin, "league-race-control-grid");
  console.log("Two human drivers entered the same validated lobby");
  await button(admin, "放行暖胎圈").click();
  await Promise.all([a, b].map(page => page.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.room?.warmup?.stage === "hold" && s.race?.fieldSize === 2;
  })));
  const [gridA, gridB] = await Promise.all([proof(a), proof(b)]);
  assert.equal(gridA.room.raceId, gridB.room.raceId);
  assert.equal(gridA.room.warmup.releaseAt, gridB.room.warmup.releaseAt);
  assert.equal(gridA.room.startsAt, null);
  assert.equal(gridB.room.startsAt, null);
  assert.equal(gridA.race.fieldSize, 2);
  assert.equal(gridB.race.fieldSize, 2);
  assert.notEqual(gridA.race.position, gridB.race.position);
  assert.equal(gridA.speed, 0);
  assert.equal(gridB.speed, 0);
  await Promise.all([a, b].map(page => page.getByLabel("暖胎圈绿灯", { exact: true }).waitFor()));
  assert.equal(await button(admin, "启动正式发车灯").isDisabled(), true);
  console.log("Both driver pages received the shared green warmup signal");
  let warmupOwn, warmupPeer;
  if (checkPhaseMap) {
    const mapA = await mapReady(a, "warmup", { target: true });
    const mapB = await mapReady(b, "warmup", { target: true });
    await mapB.locator(`[data-pitwall-map-peer="${gridA.room.self}"]`).waitFor();
    warmupOwn = await mapA.locator("[data-pitwall-map-self]").evaluate(mapPoint);
    warmupPeer = await mapB.locator(`[data-pitwall-map-peer="${gridA.room.self}"]`).evaluate(mapPoint);
    assert.equal(await mapA.locator("[data-pitwall-map-target]").getAttribute("data-pitwall-map-target"), "P1");
    assert.equal(await mapB.locator("[data-pitwall-map-target]").getAttribute("data-pitwall-map-target"), "P2");
  }
  await a.bringToFront();
  await a.keyboard.down("ArrowUp");
  await a.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.speed > 2 && s.room?.warmup?.stage === "lap" && s.room.elapsedMs === 0;
  });
  if (checkPhaseMap) {
    await movedDot(a, "warmup", "[data-pitwall-map-self]", warmupOwn);
    await movedDot(b, "warmup", `[data-pitwall-map-peer="${gridA.room.self}"]`, warmupPeer);
    assert.equal((await proof(a)).room.elapsedMs, 0);
    await a.keyboard.up("ArrowUp");
    const touchSizes = [];
    for (const [width, height] of [[667, 375], [844, 390], [956, 440]]) {
      await b.setViewportSize({ width, height });
      const phaseMap = await mapReady(b, "warmup", { target: true });
      const box = await phaseMap.boundingBox();
      assert(box && box.width <= 74 && box.height <= 74, `touch-landscape phase map stayed compact at ${width}x${height}`);
      assert(await noSpill(b));
      const sizes = await b.evaluate(() => [...document.querySelectorAll('[role="slider"].touch-none[aria-valuemax="100"]')]
        .map(el => { const r = el.getBoundingClientRect(); return [el.getAttribute("aria-valuemin"), r.width, r.height]; }));
      assert.equal(sizes.filter(([min, w, h]) => min === "0" && w >= 64 && w <= 86 && h >= 76 && h <= 103).length, 2,
        `compact pedals retain plenty of touch area at ${width}x${height}`);
      assert(sizes.some(([min, w, h]) => min === "-100" && w >= 160 && w <= 221 && h >= 48 && h <= 56));
      touchSizes.push({ width, height, sizes });
      if (width === 844) await shot(b, "league-warmup-landscape-map");
    }
    await b.setViewportSize({ width: 390, height: 844 });
    await a.bringToFront();
    await a.keyboard.down("ArrowUp");
    await a.waitForFunction(() => window.__lcRaceWallCapture?.()?.frame?.throttle > .8);
    qa.phaseMapWarmup = { ownAndRemoteDotsMove: true, assignedTargets: ["P1", "P2"], clockNotStarted: true,
      touchSizes };
  }
  await a.keyboard.down("x");
  const aero = await a.evaluate(() => new Promise(resolve => {
    const samples = [];
    const capture = () => {
      const frame = window.__lcRaceWallCapture?.()?.frame;
      samples.push({ throttle: frame?.throttle, aero: frame?.aero });
      if (samples.length >= 12) resolve(samples);
      else requestAnimationFrame(capture);
    };
    requestAnimationFrame(capture);
  }));
  await a.keyboard.up("x");
  await a.keyboard.up("ArrowUp");
  assert(aero.some(sample => sample.throttle > .8), "challenge the warmup aero lock under throttle");
  assert(aero.every(sample => sample.aero === "Z_MODE"), "warmup must keep straight mode closed while X is pressed");
  qa.straightModeLockedDuringWarmup = true;
  for (const page of [a, b]) assert(await page.evaluate(() => window.__labWarmupAutomation?.("guide")));
  // Guide an actual LC26 car all the way around the circuit, then use a local proof-only
  // fixture within the last few metres to reproduce a stop at each edge of the box.
  const stops = [{ ahead: 2.75, across: 1.25 }, { ahead: -2.75, across: -1.25 }];
  const parked = await Promise.all([a, b].map(async (page, i) => {
    if (i === 1) {
      await page.waitForFunction(() => window.__labWarmupAutomation?.("park", { ahead: 0, across: -3 }) === true,
        null, { timeout: 510000, polling: "raf" });
      await page.keyboard.down("ArrowDown");
      await page.waitForFunction(() => {
        const s = window.__labDrivingState?.();
        const own = s?.room?.warmup?.drivers.find(d => d.id === s.room.self);
        return own?.gridStatus === "position" && !own.gridReady;
      }, null, { timeout: 15000, polling: 150 });
      qa.rejectsParkingOutsideTheBox = true;
    }
    await page.waitForFunction(offset => window.__labWarmupAutomation?.("park", offset) === true,
      stops[i], { timeout: 510000, polling: "raf" });
    await page.keyboard.down("ArrowDown");
    await page.waitForFunction(() => {
      const s = window.__labDrivingState?.();
      return s?.room?.warmup?.drivers.some(d => d.id === s.room.self && d.gridReady) && s.room.elapsedMs === 0;
    }, null, { timeout: 45000, polling: 150 });
    const result = await proof(page), own = ownWarmup(result), target = own.gridTarget;
    const dx = result.position[0] - target.x, dz = result.position[2] - target.z;
    const sin = Math.sin(target.yawRad), cos = Math.cos(target.yawRad);
    const ahead = dx * sin + dz * cos, across = dx * cos - dz * sin, radius = Math.hypot(dx, dz);
    assert(Math.abs(ahead - stops[i].ahead) < .2 && Math.abs(across - stops[i].across) < .2, "park at the measured grid edge");
    assert(radius > 2.8, "the historical radius would reject this real parked pose");
    assert(Math.abs(result.speed * 3.6) <= 3, "car remains stationary after parking");
    await shot(page, i === 0 ? "league-grid-edge-desktop" : "league-grid-edge-phone");
    return { result, own, ahead, across, radius };
  }));
  qa.warmupGridEdges = parked.map(({ result, own, ahead, across, radius }, i) => ({
    viewport: [a, b][i].viewportSize(), order: own.order, ahead, across, radius, speedKmh: result.speed * 3.6, progress: own.progress,
  }));
  if (priorGateFile) {
    const previous = await import(pathToFileURL(path.resolve(priorGateFile)).href);
    const oldLayouts = previous.loadSafetyLayouts(dist);
    qa.priorGateRejectsSamePoses = parked.map(({ result, own }) => {
      const layout = oldLayouts[result.trackId], t = 1800000000000;
      const driver = { id: "self", warmupRun: { m: own.progress, t },
        motion: { t, s: result.s, pos: result.position, speed: Math.abs(result.speed) * 3.6, pit: null,
          forward: [result.right[2], -result.right[0]] } };
      const grid = Array.from({ length: own.order - 1 }, (_, n) => "other-" + n).concat(driver.id);
      return !previous.warmupRows({ warmup: { releaseAt: t - 300000 }, layout, start: { grid } }, [driver], t)[0].gridReady;
    });
    assert.deepEqual(qa.priorGateRejectsSamePoses, [true, true]);
  }
  await admin.locator("#live-summary").filter({ hasText: "已就位 2 / 2" }).waitFor();
  await shot(admin, "league-grid-edge-race-control");
  qa.completedWarmupLap = true;
  await button(admin, "启动正式发车灯").click();
  await Promise.all([a, b].map(page => page.locator(".league-physical-start").filter({ hasText: "正式发车 · 等待熄灯" }).waitFor({ state: "attached" })));
  const [readyA, readyB] = await Promise.all([proof(a), proof(b)]);
  assert.equal(readyA.room.warmup.lightsOutHostMs, readyB.room.warmup.lightsOutHostMs);
  assert.equal(readyA.room.raceId, gridA.room.raceId);
  assert.equal(readyA.room.elapsedMs, 0);
  qa.manualFiveLightStart = true;
  qa.sharedStart = true;
  await a.bringToFront();
  const idle = nativeEngine()?.rpm ?? 3000;
  await a.keyboard.up("ArrowDown");
  await a.keyboard.down("0");
  await a.keyboard.down("ArrowUp");
  const preRev = await waitNativeEngine(nativeEngine, x => x.rpm > Math.max(4000, idle + 600) && x.gear === 1 && x.throttle > .55,
    "native engine pre-revs in first gear under the official lights");
  const held = await proof(a);
  assert.equal(held.room.warmup?.stage, "lights", "engine proof occurs before the actual lights have gone out");
  const heldDelta = Math.hypot(held.position[0] - readyA.position[0], held.position[2] - readyA.position[2]);
  assert(heldDelta < .4 && Math.abs(held.speed) < .25, "an engine on throttle still cannot drive through the official hold");
  await Promise.all([a, b].map(page => page.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.room?.phase === "racing" && s.race?.phase === "racing" && s.room.elapsedMs > 0;
  })));
  for (const page of [a, b]) await page.keyboard.up("ArrowDown");
  if (checkPhaseMap) await a.locator(mapSelector("warmup")).waitFor({ state: "detached" });
  console.log("Both simulators released their held grid on the shared clock");
  const clutchHeld = await proof(a);
  assert(Math.abs(clutchHeld.speed) < .25, "throttle with the real clutch held does not launch after lights-out");
  await a.keyboard.up("0");
  await a.waitForFunction(() => window.__labDrivingState?.()?.speed > 4);
  qa.nativeManual = { preRevRpm:preRev.rpm, firstGear:true, beforeLightsTravelM:heldDelta, heldClutchAfterLights:true,
    releasedClutchTravelKmh:(await proof(a)).speed * 3.6 };
  await a.keyboard.up("ArrowUp");
  if (mobileEngine) qa.nativeTouchManual = await manualWithTouch(b, mobileEngine);
  await b.waitForFunction(() => window.__lcRaceWallCapture?.()?.frame?.field.some(car => !car.ai && car.name === "Alpha"));
  assert.equal(await admin.locator("#live-yellow").count(), 0);
  await button(admin, "部署虚拟安全车").click();
  await Promise.all([a, b].map(async page => {
    await page.locator(".league-hud [role=status]").filter({ hasText: /虚拟安全车|VSC/ }).waitFor();
    await page.waitForFunction(() => {
      const s = window.__labDrivingState?.();
      return s?.room?.flag === "vsc" && s.room.vsc?.phase === "deployed" && s.race?.vsc?.phase === "deployed" &&
        Number.isFinite(s.race.vsc.deltaS) && Number.isFinite(s.race.vsc.speedKmh);
    });
    const phase = await proof(page);
    assert.equal(phase.limiterMs == null, true, "VSC advises the human driver without a hard limiter");
    assert.match(await page.locator("[data-vsc-delta]").textContent(), /[+−-]\d+(?:\.\d+)?/,
      "the native driving HUD shows signed time delta");
  }));
  const vscStart = await proof(a);
  await a.waitForFunction(elapsed => window.__labDrivingState?.()?.room.elapsedMs > elapsed, vscStart.room.elapsedMs);
  assert.equal((await proof(a)).room.startsAt, vscStart.room.startsAt);
  const administratorDelta = admin.locator('#live-roster [data-vsc-state="positive"], #live-roster [data-vsc-state="negative"]').first();
  await administratorDelta.waitFor();
  assert.match(await administratorDelta.textContent(), /[+−-]\d+\.\d+/);
  qa.virtualSafetyCar = { nativeDelta: vscStart.race.vsc.deltaS, nativeReferenceKmh: vscStart.race.vsc.speedKmh,
    noHardLimiter: true, raceClockContinues: true, administratorSignedDelta: true };
  await shot(a, "league-driver-vsc");
  await button(admin, "结束虚拟安全车").click();
  await button(admin, "等待恢复绿旗").waitFor();
  assert.equal(await button(admin, "等待恢复绿旗").isDisabled(), true);
  await Promise.all([a, b].map(page => page.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.room?.vsc?.phase === "ending" && s.race?.vsc?.phase === "ending";
  })));
  qa.virtualSafetyCar.ending = true;
  await button(admin, "出示红旗").click();
  await Promise.all([a, b].map(page => page.getByText("红旗 · 返回维修区", { exact: true }).waitFor()));
  await a.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.race?.stewardsRed === true && s?.room?.vsc == null && s.race.vsc == null;
  });
  qa.virtualSafetyCar.redPreemptsEnding = true;
  await a.waitForFunction(() => {
    const state = window.__labDrivingState?.();
    const own = state?.room?.drivers?.find(d => d.id === state.room.self);
    return Number.isFinite(own?.redDeltaS) && Number.isFinite(own?.redTargetKmh);
  });
  const displayedRedDelta = a.locator("[data-red-delta] b").filter({ hasText: /[+−-]\d+(?:\.\d+)?/ });
  await displayedRedDelta.waitFor({ state: "visible" });
  const red = await proof(a);
  assert.equal(red.limiterMs == null, true, "red Delta advises drivers on track without applying a hard limiter");
  let redOwn, redPeer;
  if (checkPhaseMap) {
    const mapA = await mapReady(a, "red", { pit: true, target: true });
    const mapB = await mapReady(b, "red", { pit: true, target: true });
    redOwn = await mapA.locator("[data-pitwall-map-self]").evaluate(mapPoint);
    redPeer = await mapB.locator(`[data-pitwall-map-peer="${gridA.room.self}"]`).evaluate(mapPoint);
    await shot(b, "league-red-phone-map");
  }
  await a.keyboard.down("ArrowUp");
  await a.waitForFunction(p => window.__labDrivingState?.()?.position.some((v, i) => Math.abs(v - p[i]) > 0.8), red.position);
  if (checkPhaseMap) {
    await movedDot(a, "red", "[data-pitwall-map-self]", redOwn);
    await movedDot(b, "red", `[data-pitwall-map-peer="${gridA.room.self}"]`, redPeer);
    await a.keyboard.up("ArrowUp");
    await b.setViewportSize({ width: 844, height: 390 });
    await mapReady(b, "red", { pit: true, target: true });
    await shot(b, "league-red-landscape-map");
    await b.setViewportSize({ width: 390, height: 844 });
    qa.phaseMapRed = { pitEntryAndQueueVisible: true, ownAndRemoteDotsMove: true, raceClockFrozen: true };
  }
  assert.equal((await proof(a)).room.flag, "red");
  assert.equal((await proof(a)).room.elapsedMs, red.room.elapsedMs);
  assert.equal((await proof(a)).noOffTrackReturn, true);
  assert.equal(await button(admin, "放行编队").isDisabled(), true);
  await shot(a, "league-driver-red");
  await a.keyboard.up("ArrowUp");
  qa.redKeepsCarsDrivable = true;
  qa.redUsesDynamicDelta = true;
  console.log("Both driver clients saw the red instruction and retained manual driving, with the race clock suspended");

  await admin.locator("#live-phase").filter({ hasText: "红旗" }).waitFor();

  const driverField = admin.getByLabel("车手", { exact: true });
  const pickDriver = async name => {
    await driverField.waitFor();
    const option = driverField.locator("option").filter({ hasText: name });
    await option.waitFor({ state: "attached" });
    await driverField.selectOption(await option.getAttribute("value"));
  };
  await pickDriver("Alpha");
  await admin.getByLabel("判罚原因").fill("虚拟安全车违规测试");
  const receiveSanction = () => admin.waitForResponse(response => {
    if (!response.url().endsWith("/api/racecontrol") || response.request().method() !== "POST") return false;
    return response.request().postDataJSON()?.action === "live-penalty";
  });
  const firstSanction = receiveSanction();
  await button(admin, "下达判罚").click();
  const firstReply = await firstSanction;
  assert.equal(firstReply.status(), 200, (await firstReply.json()).error);
  await a.waitForFunction(() => window.__labDrivingState?.()?.room?.penaltyS === 5);
  assert.equal((await proof(b)).room.penaltyS, 0);
  await pickDriver("Bravo");
  await admin.getByLabel("类型", { exact: true }).selectOption("dq");
  await admin.getByLabel("判罚原因").fill("取消资格联调");
  await button(admin, "下达判罚").click();
  await admin.getByRole("dialog").waitFor();
  const finalSanction = receiveSanction();
  await button(admin, "确认执行").click();
  const finalReply = await finalSanction;
  assert.equal(finalReply.status(), 200, (await finalReply.json()).error);
  await b.getByText("取消资格 · DSQ", { exact: true }).waitFor();
  assert.equal((await proof(a)).room.dq, false);
  await button(admin, "结束并结算").click();
  await button(admin, "确认执行").click();
  await admin.getByRole("heading", { name: "最终赛果" }).waitFor();
  const live = await fetch(adminOrigin + "/api/racecontrol").then(r => r.json()).then(r => r.live);
  assert.equal(live.results.final, true);
  assert.equal(live.results.classificationBasis.kind, "no-result");
  assert.equal(live.results.classificationBasis.lap, 0);
  assert.deepEqual(live.results.rows, []);
  const archive = JSON.parse(await readFile(statePath + ".series.json", "utf8"));
  assert.deepEqual(archive.results, live.results);
  assert(archive.log.some(entry => entry.action === "plus5" && entry.name === "Alpha"));
  assert(archive.log.some(entry => entry.action === "dq" && entry.name === "Bravo"));
  qa.earlyRedNoClassification = true;
  for (const width of [1440, 1024, 768, 390, 320]) {
    await admin.setViewportSize({ width, height: width > 800 ? 900 : 844 });
    assert(await noSpill(admin), "Race Control horizontal overflow at " + width);
    if (width === 1440 || width === 390) await shot(admin, "league-results-" + width);
  }
  assert.deepEqual(qa.errors, []);
  qa.isolatedBrowsers = 2;
  qa.realCars = true;
  qa.sanctionedOnlyIntendedDriver = true;
  qa.savedClassification = true;
  qa.ok = true;
} catch (err) {
  qa.error = String(err.stack || err).replace(/([?&](?:event|token)=)[\w-]+/g, "$1[testing]");
  if (admin) qa.stewardStatus = await admin.locator("#live-result").textContent({ timeout: 1500 }).catch(() => null);
  qa.driverDiagnostics = await Promise.all(driverPages.map(async (page, i) => {
    await shot(page, "league-driver-error-" + i).catch(() => {});
    return page.evaluate(() => {
      const { assetsReady, assetStatus, phase, roomOnline, room, position, right, speed, s } = window.__labDrivingState?.() ?? {};
      const own = room?.warmup?.drivers.find(d => d.id === room.self);
      return { assetsReady, assetStatus, phase, roomOnline, roomPhase: room?.phase, warmupStage: room?.warmup?.stage,
        position, right, speed, s, warmup: own ? { order: own.order, progress: own.progress, gridReady: own.gridReady, gridTarget: own.gridTarget } : null,
        visible: document.body.innerText.slice(0, 360) };
    }).catch(() => null);
  }));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([close(game), close(steward)]);
  await writeFile(path.resolve(release, "league-browser-result.json"), JSON.stringify(qa, null, 2));
  console.log(JSON.stringify(qa));
}
