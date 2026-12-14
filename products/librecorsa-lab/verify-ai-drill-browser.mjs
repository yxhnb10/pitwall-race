import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";
import { ai60PaceMs, getAi60Reference, loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { checkBroadcastHeading, waitForNoObserverWheel, waitForObserverWheel } from "./racewall/verify-broadcast-browser-motion.mjs";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

const [upstream, release] = process.argv.slice(2);
const scScenario = process.argv.includes("--safety-car");
const fullField = scScenario || process.argv.includes("--full-field");
const carCount = fullField ? 24 : 3;
const gridSlots = Array.from({ length: carCount }, (_, i) => i + 1);
const driverIds = gridSlots.map(grid => `ai_${grid}`);
const followedId = fullField ? "ai_24" : "ai_2";
const followedName = fullField ? "AI 24" : "AI 02";
const reportName = scScenario ? "safety-car-browser-result.json" : fullField ? "ai-drill-24-browser-result.json" : "ai-drill-browser-result.json";
const standing = process.argv.includes("--standing-restart");
const verifyRedRestart = standing || process.argv.includes("--red-restart");
const restartOnly = standing && !scScenario && process.argv.includes("--restart-only");
const verifyRedService = verifyRedRestart && process.argv.includes("--red-service");
const evidence = process.argv.find(arg => arg.startsWith("--evidence="))?.slice("--evidence=".length) ||
  (standing ? path.join(release, "standing-restart-qa") : release);
await mkdir(evidence, { recursive: true });
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const data = path.join(await mkdtemp(path.join(os.tmpdir(), "pitwall-drill-")), "race.json");
const open = (s, port = 0) => new Promise(resolve => s.listen(port, "127.0.0.1", () => resolve(s.address().port)));
const close = s => new Promise(resolve => s.close(resolve));
const slot = createServer(), port = await open(slot);
await close(slot);
const origin = "http://127.0.0.1:" + port;
const registry = createRaceControl({ file: data, publicOrigin: origin });
const dist = path.join(release, "web");
const game = createPreview(dist, { registry });
const control = createPreview(dist, { registry, controlOnly: true });
await open(game, port);
const adminOrigin = "http://127.0.0.1:" + await open(control);
let browser, admin, observer, broadcast;
const proof = { requestedAiCars: carCount, errors: [] };
const read = () => observer.evaluate(() => window.__labDrivingState?.());
const button = (page, name) => page.getByRole("button", { name, exact: true });
const distances = field => Object.fromEntries(field.cars.map(c => [c.grid, c.dist]));
const order = field => field.cars.filter(c => !c.retired).slice().sort((a, b) => b.dist - a.dist).map(c => c.grid);
function verifyNeutralProgress(before, after, { shortSample = false, parked = false } = {}) {
  assert.equal(after.drill.elapsed, before.drill.elapsed, "red flag keeps the race clock frozen");
  const previous = new Map(before.drill.cars.map(c => [c.grid, c]));
  const first = new Map(before.drillRoom.drivers.map(d => [d.grid, d]));
  const last = new Map(after.drillRoom.drivers.map(d => [d.grid, d]));
  const length = after.drillRoom.trackLength;
  const observedMs = Math.max(0, after.drillRoom.serverTime - before.drillRoom.serverTime || 0);
  const lineZone = Math.min(length / 4, Math.max(160, observedMs * .106 + 15));
  return after.drill.cars.map(car => {
    const prev = previous.get(car.grid), a = first.get(car.grid), b = last.get(car.grid);
    assert(prev && a && b && Number.isInteger(a.countedLaps) && Number.isInteger(b.countedLaps),
      "every original starter has an authoritative completed lap count");
    assert.equal(car.best, prev.best, "neutral laps do not replace best lap time");
    assert.equal(car.time, prev.time, "neutral laps do not trigger a native finish time");
    const credits = b.countedLaps - a.countedLaps;
    assert(credits >= 0, "neutral laps never lower the scored count");
    if (shortSample && credits > 0) {
      assert.equal(credits, 1, "at most one lap can be completed in a short red-flag window");
      assert(length > 0 && Number.isFinite(a.trackS) && Number.isFinite(b.trackS) &&
        a.trackS > length - lineZone && b.trackS < lineZone,
        "short red-flag credit must have a forward timing-line crossing");
    }
    if (parked) {
      assert.equal(credits, 0, "parked cars cannot add laps during restart lights");
      assert(Math.abs(car.dist - prev.dist) <= 3, "stationary restart cannot move the scored distance");
    }
    const officialTrackTravelM = length > 0 && Number.isFinite(a.trackS) && Number.isFinite(b.trackS)
      ? ((b.trackS - a.trackS + 1.5 * length) % length) - .5 * length : null;
    return { grid: car.grid, credits, authoritativeDistanceM: b.countedDistM, officialTrackTravelM,
      localDistanceM: car.dist, traveledM: car.dist - prev.dist };
  });
}
const screenshot = (page, name) => page.screenshot({ path: path.join(evidence,
  (scScenario ? "safety-car-" : fullField ? "ai-drill-24-" : "") + name + ".png"), animations: "disabled" });
const until = async (read, label, timeout = 35000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw Error("Timed out: " + label);
};

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const drillContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  admin = await drillContext.newPage();
  const monitor = page => { page.on("pageerror", e => proof.errors.push(e.message)); page.setDefaultTimeout(35000); };
  monitor(admin);
  await admin.goto(adminOrigin);
  await admin.getByLabel("赛事类型").selectOption("drill");
  if (await admin.locator("#aiStart").count()) await admin.getByLabel("演练发车程序").selectOption("direct");
  await admin.getByLabel("赛事名称").fill(`全 AI 赛控联调 · ${carCount} 台`);
  await admin.getByLabel("赛道布局").selectOption("sepang_practice");
  const quantity = admin.getByLabel("AI 车手数量");
  if (fullField) {
    assert.equal(await quantity.getAttribute("max"), "24", "Race Control exposes the 24-car limit");
    assert.equal(await quantity.inputValue(), "24", "AI drill opens with a full 24-car grid by default");
  } else await quantity.fill(String(carCount));
  await admin.getByLabel("正赛圈数").fill(scScenario ? "8" : "2");
  if (scScenario) {
    // Keep every original starter eligible in the full-field recall case.
    await admin.locator("#damage").selectOption("off");
  }
  await button(admin, "发布给车手").click();
  const viewer = admin.getByRole("link", { name: /打开 AI 演练运行窗口/ });
  await viewer.waitFor();
  assert.equal(await button(admin, "同步发车").isDisabled(), true);
  const link = new URL(await viewer.getAttribute("href"));
  link.searchParams.set("proof", "1");
  await admin.context().addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  // The Race Control roster is repainted while polling. Open the captured link with the
  // loopback proof query directly instead of mutating an anchor that may be replaced.
  observer = await admin.context().newPage();
  monitor(observer);
  await observer.setViewportSize({ width: 1280, height: 720 });
  await observer.bringToFront();
  await observer.goto(link.href, { waitUntil: "domcontentloaded" });
  await observer.waitForURL(u => u.origin === origin && u.pathname === "/drive/" && u.searchParams.has("proof"));
  await observer.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 200 });
  await observer.keyboard.press("Enter");
  await button(observer, "启用观赛窗口").click();
  await admin.getByText(`${carCount} 辆 AI 赛车已准备`, { exact: false }).waitFor({ timeout: 90000 });
  const aiTv = observer.locator('.ai-drill-hud.race-tv-frame');
  await button(admin, "同步发车").click();
  const lightSample = await observer.waitForFunction(count => {
    const d = window.__labDrivingState?.()?.drill;
    return d?.phase === "lights" && d.lights >= 1 && d.cars.length === count && d.cars.every(c => Math.abs(c.speed) < 1) ? d : false;
  }, carCount, { polling: 100 });
  const onGrid = await lightSample.jsonValue();
  await lightSample.dispose();
  assert.deepEqual(onGrid.cars.map(c => c.grid).sort((a, b) => a - b), gridSlots);
  assert.equal(new Set(onGrid.cars.map(c => `${c.pos[0]}:${c.pos[2]}`)).size, carCount, "native grid uses distinct positions");
  const stationary = Object.fromEntries(onGrid.cars.map(c => [c.grid, c.pos]));
  // Let the field clear the adjacent pit exit before deploying at the back straight.
  // The SC needs to reach the merge before the lead car returns from T15.
  const firstSafetyDeployment = scScenario ? (async () => {
    const deploy = admin.locator("#live-sc-deploy");
    await until(() => deploy.isEnabled(), "first eligible safety-car deployment", 50_000);
    const before = await until(async () => {
      const drill = (await read())?.drill;
      return drill?.cars?.some(car => car.dist > 4100) ? drill : null;
    }, "field reaches Sepang back straight", 300000);
    proof.safetyCarDeployment = { raceElapsedS: before?.elapsed,
      leaderProgressM: before?.cars?.length ? Math.round(Math.max(...before.cars.map(car => car.dist))) : null };
    await deploy.click({ timeout: 7000 });
    return null;
  })().catch(error => error) : null;
  // The public-style runner frame mounts only when the server starts the grid;
  // the ready lobby above intentionally keeps the native menu visible.
  await aiTv.locator('.broadcast-stage-pylon').waitFor();
  proof.runnerTvFrame = await aiTv.evaluate(frame => {
    const tower=frame.querySelector('.broadcast-stage-pylon').getBoundingClientRect(),
      direction=frame.querySelector('.race-tv-direction').getBoundingClientRect(),
      operator=frame.querySelector('.race-tv-operator').getBoundingClientRect(), box=frame.getBoundingClientRect();
    return { x:(tower.left-box.left)/box.width,y:(tower.top-box.top)/box.height,
      directionCenter:(direction.left+direction.width*.5-box.left)/box.width,
      columnsClear:tower.right<direction.left&&direction.right<operator.left };
  });
  assert(Math.abs(proof.runnerTvFrame.x-.047)<.008 && Math.abs(proof.runnerTvFrame.y-.04)<.008 &&
    Math.abs(proof.runnerTvFrame.directionCenter-.5)<.04 && proof.runnerTvFrame.columnsClear,
    `all-AI spectator uses the TV layout: ${JSON.stringify(proof.runnerTvFrame)}`);
  assert.deepEqual(await aiTv.getByRole("group",{name:"转播镜头"}).getByRole("button").allTextContents(),["赛道镜头","车载","座舱","追车","空中"]);
  if (fullField) {
    const launched = new Set();
    const deadline = Date.now() + 75000;
    while (launched.size < carCount && Date.now() < deadline) {
      const d = await read();
      if (d?.drill?.phase === "racing" && d.race?.standings.length === carCount && d.race.standings.every(r => !r.isPlayer)) {
        for (const c of d.drill.cars) {
          const grid = stationary[c.grid];
          if (grid && !c.retired && c.speed > 12 && Math.hypot(c.pos[0] - grid[0], c.pos[2] - grid[2]) > 3) launched.add(c.grid);
        }
      }
      if (launched.size < carCount) await new Promise(resolve => setTimeout(resolve, 200));
    }
    proof.nativeGridSlots = onGrid.cars.map(c => c.grid).sort((a, b) => a - b);
    proof.nativeDistinctGridPositions = Object.keys(stationary).length;
    proof.launchedGridSlots = [...launched].sort((a, b) => a - b);
    assert.deepEqual(proof.launchedGridSlots, gridSlots, "every native AI car leaves its own grid slot and accelerates");
    // Read the authenticated passive status wholesale. Runner socket status is pushed
    // on control changes rather than every frame and its revision can remain stable.
    const changed = new Set();
    const until = Date.now() + 25000;
    let first, latest;
    while (changed.size < carCount && Date.now() < until) {
      const res = await admin.request.get(adminOrigin + "/api/racecontrol", { timeout: 4000 });
      assert(res.ok(), "Race Control status is available in the mounted preview");
      const { live } = await res.json();
      await res.dispose();
      if (live?.phase === "racing" && live.drivers?.length === carCount && driverIds.every(id =>
        live.drivers.some(d => d.id === id && d.connected && d.ready && Number.isFinite(d.speed) && Number.isFinite(d.trackS)))) {
        if (!first) first = live;
        else for (const d of live.drivers) {
          const old = first.drivers.find(f => f.id === d.id);
          if (Math.abs(d.trackS - old.trackS) > .25) changed.add(d.id);
        }
        latest = live;
      }
      if (changed.size < carCount) await new Promise(resolve => setTimeout(resolve, 250));
    }
    proof.relayTelemetryDrivers = driverIds.filter(id => changed.has(id));
    assert.deepEqual(proof.relayTelemetryDrivers, driverIds, "authoritative live telemetry updates for all 24 AI drivers");
    assert.deepEqual(latest.drivers.map(d => d.grid).sort((a, b) => a - b), gridSlots);
    assert(latest.serverTime > first.serverTime);
    proof.relayTelemetryServerTime = [first.serverTime, latest.serverTime];
  } else await observer.waitForFunction(count => {
    const d = window.__labDrivingState?.();
    return d?.drill?.cars.every(c => c.speed > 12) && d?.race?.standings.length === count && d.race.standings.every(r => !r.isPlayer);
  }, carCount);
  const running = await read();
  proof.allAiCars = running.drill.cars.length;
  if (fullField) {
    assert(Array.isArray(running.drillPitBoxes), "the native AI field exposes its assigned pit bays");
    proof.drillPitBoxes = running.drillPitBoxes.slice().sort((a, b) => a.grid - b.grid);
    assert.deepEqual(proof.drillPitBoxes, gridSlots.map(grid => ({ grid, index: grid - 1 })),
      "all 24 native AI cars have their own distinct bay, including the back row");
  }
  const roster = observer.locator(".ai-drill-board");
  assert.equal(await roster.locator("li").count(), carCount);
  proof.singleSpectatorWindow = true;
  proof.sharedLights = true;
  console.log(`${carCount} real, non-player simulator cars released from the synced grid`);
  let spectatorTiming;
  if (!restartOnly) {
  if (firstSafetyDeployment) {
    const failure = await firstSafetyDeployment;
    if (failure) throw failure;
  }
  if (fullField) {
    const cameraGroup = aiTv.getByRole("group", { name: "转播镜头" });
    const cockpit = aiTv.getByRole("region", { name: "车载仪表" });
    const pickCamera = label => cameraGroup.getByRole("button", { name: label, exact: true }).press("Enter");
    const car = aiTv.getByRole("button", { name: /^跟拍 AI 03(?: · #\d+)?$/ });
    await car.press("Enter");
    await observer.waitForFunction(() => window.__labDrivingState?.()?.drillView?.driver === "ai_3");
    assert.equal(await cockpit.count(), 0, "runner track camera carries no cockpit instrument");
    await screenshot(observer, "runner-track-camera");
    await pickCamera("车载");
    const nativeCockpit = await until(() => observer.evaluate(() => {
      const frame = window.__labDrivingState?.(), view = frame?.drillView;
      const model = frame?.drill?.cars.find(item => item.id === "ai_3");
      const instrument = document.querySelector(".ai-drill-hud .broadcast-cockpit");
      const shownKmh = Number(instrument?.querySelector(".broadcast-cockpit-speed strong")?.textContent);
      const accelerator = instrument?.querySelector('[data-pedal="throttle"] dd')?.textContent;
      const brake = instrument?.querySelector('[data-pedal="brake"] dd')?.textContent;
      const engine = instrument?.querySelector(".broadcast-cockpit-engine")?.textContent;
      return view?.driver === "ai_3" && view.camera === "tv_pod" && model?.speed > 20 &&
        Math.abs(shownKmh - model.speed) < 10 && accelerator?.endsWith("%") && brake?.endsWith("%") && engine?.includes("rpm")
        ? { ...view, measuredKmh: model.speed, shownKmh, accelerator, brake, engine } : null;
    }), "native all-AI runner selects a car for the TV pod and shows its genuine telemetry", 25000);
    await waitForNoObserverWheel(observer);
    await screenshot(observer, "runner-tv-pod-camera");
    await pickCamera("座舱");
    await observer.waitForFunction(() => {
      const view = window.__labDrivingState?.()?.drillView;
      return view?.driver === "ai_3" && view.camera === "cockpit";
    });
    await cockpit.waitFor({ state: "detached" });
    const firstPersonWheel = await waitForObserverWheel(observer, "ai_3");
    await screenshot(observer, "runner-first-person-camera");
    await pickCamera("车载");
    await cockpit.waitFor();
    await waitForNoObserverWheel(observer);
    await pickCamera("座舱");
    await waitForObserverWheel(observer, "ai_3");
    await pickCamera("追车");
    await observer.waitForFunction(() => {
      const view = window.__labDrivingState?.()?.drillView;
      return view?.driver === "ai_3" && view.camera === "chase";
    });
    await cockpit.waitFor({ state: "detached" });
    await waitForNoObserverWheel(observer);
    await screenshot(observer, "runner-chase-camera");
    proof.runnerTvCamera = { ...nativeCockpit, firstPersonWheel, haloHidesInFirstPerson: true, cockpitHidesOnChase: true,
      wheelHidesOnTvPod: true, wheelHidesOnChase: true };
    await pickCamera("赛道镜头");
  }
  const watchUrl = new URL(await admin.getByRole("link", { name: /打开比赛转播/ }).getAttribute("href"));
  assert.notEqual(watchUrl.searchParams.get("code"), link.searchParams.get("event"));
  watchUrl.searchParams.set("proof", "1");
  broadcast = await browser.newPage({ viewport: { width: 1366, height: 840 } });
  const scFrames = [];
  if (fullField) broadcast.on("websocket", ws => {
    if (new URL(ws.url()).pathname !== "/api/race-broadcast") return;
    const decodeTiming = createTimingDecoder();
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload === "string" && payload.startsWith("{")) {
        const item = decodeTiming(JSON.parse(payload));
        if (item) {
          spectatorTiming = item;
          if (scScenario && item.safetyCar) scFrames.push(item);
        }
      }
    });
  });
  await broadcast.addInitScript(() =>
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } })));
  monitor(broadcast);
  await broadcast.goto(watchUrl.href);
  await broadcast.waitForFunction(() => window.__labDrivingState?.()?.broadcast?.rendered, null, { timeout: 105000, polling: 220 });
  // Capture the completed render state in the same browser evaluation that finds it.
  // Polling readiness and then reading another frame can instead sample a culled rig.
  const paintIds = gridSlots.map(grid => `A${String(grid).padStart(2, "0")}`);
  const allPaints = async page => {
    const sample = await page.waitForFunction(ids => {
      const p = window.__labDrivingState?.()?.paints ?? {};
      if (Object.keys(p).filter(x => /^A\d{2}$/.test(x)).length !== ids.length ||
        ids.some(id => typeof p[id] !== "string" || !p[id])) return false;
      return Object.fromEntries(ids.map(id => [id, p[id]]));
    }, paintIds, { timeout: 30000, polling: 140 });
    try { return await sample.jsonValue(); } finally { await sample.dispose(); }
  };
  const [paintRunner, paintViewer] = await Promise.all([allPaints(observer), allPaints(broadcast)]);
  const liveryChecks = gridSlots.map(grid => {
    const key = `A${String(grid).padStart(2, '0')}`;
    assert.equal(paintRunner[key], paintViewer[key], `${key}: the live rig and the broadcast rig need the same paint`);
    return [key, paintRunner[key]];
  });
  proof.liveryParity = Object.fromEntries(liveryChecks);
  const chooseBroadcast = async label => {
    const choice = button(broadcast, label);
    // The same accessible button works with keyboard input while the live table reorders.
    await choice.waitFor({ state: "visible" });
    await choice.press("Enter");
  };
  const towerRows = broadcast.locator(".broadcast-board tbody tr");
  await broadcast.waitForFunction(count => document.querySelectorAll(".broadcast-board tbody tr").length === count, carCount);
  if (fullField) {
    const deadline = Date.now() + 18000;
    const allPoses = timing => timing?.drivers.length === carCount && driverIds.every(id =>
      timing.drivers.some(d => d.id === id && d.hasPose && Number.isFinite(d.speed)));
    while (!allPoses(spectatorTiming) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert(allPoses(spectatorTiming), "public timing feed has a current 3D pose for every car");
    proof.broadcastPoseDrivers = spectatorTiming.drivers.map(d => d.id);
    await broadcast.waitForFunction(count => Number(document.querySelector(".broadcast-board tbody tr:last-child td")?.textContent) === count, carCount);
    const tower = await towerRows.evaluateAll(rows => rows.map(row => ({
      rank: Number(row.querySelector("td")?.textContent), driver: row.querySelector("th button")?.getAttribute("title"),
    })));
    const ranks = tower.map(row => row.rank);
    assert.deepEqual(scScenario ? ranks.sort((a, b) => a - b) : ranks, gridSlots);
    assert.deepEqual(tower.map(row => row.driver).sort(), gridSlots.map(grid => `AI ${String(grid).padStart(2, "0")}`));
    const lastRow = towerRows.last();
    await lastRow.scrollIntoViewIfNeeded();
    const lastBounds = await lastRow.boundingBox();
    assert(lastBounds && lastBounds.height > 0 && lastBounds.y >= 0 && lastBounds.y + lastBounds.height <= 840,
      "the final timing row is reachable on desktop");
    proof.towerRows = tower;
    proof.towerLastRowReached = true;
    await screenshot(broadcast, "broadcast-last-row");
    await broadcast.evaluate(() => window.scrollTo(0, 0));
  }
  await chooseBroadcast("跟拍 " + followedName);
  await broadcast.waitForFunction(id => window.__labDrivingState?.()?.broadcast?.rendered === id, followedId);
  proof.broadcastFollowedId = followedId;
  if (fullField) {
    const chooseBay = async (id, index) => {
      const label = `AI ${String(index + 1).padStart(2, "0")}`;
      await chooseBroadcast("跟拍 " + label);
      await broadcast.waitForFunction(({ id, index }) => {
        const d = window.__labDrivingState?.(), marked = d?.pitBox?.marked;
        return d?.broadcast?.rendered === id && marked?.index === index && marked.visible === true;
      }, { id, index });
      const bay = await broadcast.evaluate(() => window.__labDrivingState?.()?.pitBox);
      assert.equal(bay.marked.index, index);
      assert.equal(bay.visibleMarkers, 1, "only the currently followed AI driver's 3D pit bay is highlighted");
      assert.equal(await button(broadcast, "跟拍 " + label).getAttribute("aria-pressed"), "true");
      return { followed: id, index, visible: true, visibleMarkers: 1 };
    };
    proof.broadcastPitBoxes = [await chooseBay("ai_24", 23), await chooseBay("ai_1", 0), await chooseBay("ai_24", 23)];
  }
  const cams = [], headings = [], onboardAnchor = {};
  const watchHalo = broadcast.getByRole("region", { name: "车载仪表" });
  for (const [label, mode] of [["赛道镜头", "tv_side"], ["车载", "tv_pod"], ["座舱", "cockpit"], ["追车", "chase"], ["空中", "helicopter"]]) {
    await chooseBroadcast(label);
    await broadcast.waitForFunction(m => window.__labDrivingState?.()?.broadcast?.camera === m, mode);
    await broadcast.waitForTimeout(600);
    const view = (await broadcast.evaluate(() => window.__labDrivingState?.())).broadcast;
    cams.push(view.position);
    if (mode === 'tv_pod' || mode === 'cockpit') {
      const [[x, y, z], [fx, , fz]] = [view.position.map((p, i) => p - view.motion.position[i]), view.motion.forward];
      onboardAnchor[mode] = { along: x * fx + z * fz, height: y };
    }
    if (mode === "cockpit") {
      await watchHalo.waitFor({ state: "detached" });
      const wheel = await waitForObserverWheel(broadcast, followedId);
      await screenshot(broadcast, "broadcast-first-person-wheel");
      // Both exits start from a visibly promoted cockpit wheel rather than
      // passing on an initially absent mesh that was never restored.
      await chooseBroadcast("车载");
      await watchHalo.waitFor();
      await waitForNoObserverWheel(broadcast);
      await chooseBroadcast("座舱");
      await watchHalo.waitFor({ state: "detached" });
      await waitForObserverWheel(broadcast, followedId);
      await chooseBroadcast("追车");
      await waitForNoObserverWheel(broadcast);
      proof.watchFirstPersonWheel = { wheel, wheelHidesOnTvPod: true, wheelHidesOnChase: true };
      await chooseBroadcast("座舱");
    }
    headings.push(await checkBroadcastHeading(broadcast, mode, followedId));
  }
  assert(cams.every(p => p.length === 3 && p.every(Number.isFinite)));
  assert(cams.slice(1).every((p, i) => i === 1 || p.some((e, j) => Math.abs(e - cams[i][j]) > 1)));
  assert(Math.hypot(onboardAnchor.tv_pod.along - onboardAnchor.cockpit.along, onboardAnchor.tv_pod.height - onboardAnchor.cockpit.height) > .08,
    `TV pod and first person use distinct chassis-relative camera anchors: ${JSON.stringify(onboardAnchor)}`);
  assert.equal(await broadcast.getByRole("row").count(), carCount + 1);
  await chooseBroadcast("赛道镜头");
  await broadcast.waitForTimeout(300);
  await screenshot(broadcast, "broadcast-desktop");
  await broadcast.setViewportSize({ width: 390, height: 844 });
  await chooseBroadcast("车载");
  await broadcast.waitForFunction(() => window.__labDrivingState?.()?.broadcast?.camera === "tv_pod");
  assert(await broadcast.locator(".race-broadcast").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await screenshot(broadcast, "broadcast-mobile");
  proof.broadcastCameras = cams.length;
  proof.broadcastOnboardAnchors = onboardAnchor;
  proof.broadcastHeadings = headings;
  proof.broadcastFollowedDriver = true;
  await observer.bringToFront();
  if (scScenario) {
    const report = proof.safetyCar = {};
    await broadcast.setViewportSize({ width: 1366, height: 840 });
    const deploy = admin.locator("#live-sc-deploy");
    const call = admin.locator("#live-sc-in");
    const allowWaveBy = admin.locator("#live-sc-wave-by");
    const deployed = await until(() => spectatorTiming?.flag === "sc" && spectatorTiming.safetyCar, "public safety car deployment");
    assert(deployed.pose && [deployed.pose.x, deployed.pose.y, deployed.pose.z, deployed.pose.yaw].every(Number.isFinite));
    assert.equal(deployed.lights, "amber");
    await admin.locator("#live-phase[data-flag=sc]").waitFor();
    await broadcast.locator("[data-broadcast-sc]").waitFor();
    await broadcast.waitForFunction(() => {
      const s = window.__labDrivingState?.()?.safetyCarRender;
      return s?.visible && s.model && s.vehicle === "amg-gt3" && s.lights === "amber" && s.position.every(Number.isFinite) &&
        s.ground?.groundedWheels === 4 && s.ground.wheelClearancesM.every(gap => Number.isFinite(gap) && gap >= 0 && gap <= .085);
    }, null, { timeout: 90000, polling: 160 });
    const amber = (await broadcast.evaluate(() => window.__labDrivingState?.())).safetyCarRender;
    await broadcast.waitForFunction(prior => {
      const car = window.__labDrivingState?.()?.safetyCarRender;
      return car?.visible && car.model && car.lights === "amber" && Math.hypot(car.position[0] - prior[0], car.position[2] - prior[2]) > 3;
    }, amber.position, { timeout: 90000, polling: 160 });
    assert.equal(await towerRows.count(), carCount, "SC is a physical scene entity outside the driver classification");
    report.rendered = { vehicle: amber.vehicle, model: amber.model, amber: true, advances: true, classifiedDrivers: carCount, ground: amber.ground };
    await screenshot(broadcast, "broadcast-amber");
    await screenshot(observer, "runner-amber");
    console.log("Real safety car model, amber and motion verified");
    const logSc = setInterval(async () => {
      const sc = spectatorTiming?.safetyCar;
      if (!sc) return;
      const live = await read().catch(() => null);
      const cars = live?.drill?.cars.slice().filter(c => !c.retired).sort((a, b) => b.dist - a.dist) ?? [];
      const lead = cars.find(c => `ai_${c.grid}` === sc.leader);
      const length = live?.drillRoom?.trackLength;
      const ds = lead && sc.pose && length ? ((sc.pose.s - lead.s) % length + length) % length : null;
      const gaps = cars.slice(1).map((c, i) => Number((cars[i].dist - c.dist).toFixed(1))).sort((a, b) => a - b);
      const summary = c => c ? { grid: c.grid, s: c.s, dist: Math.round(c.dist), speed: Math.round(c.speed) } : null;
      console.log(JSON.stringify({ phase: sc.phase, s: sc.pose?.s, queued: sc.queued, total: sc.total,
        cleared: sc.drivers?.filter(d => d.cleared).length, leader: sc.leader, lead: summary(lead),
        front: summary(cars[0]), tail: summary(cars.at(-1)), medianGapM: gaps[Math.floor(gaps.length / 2)] ?? null,
        scAheadTrackM: ds == null ? null : Math.round(ds), firstDriverStates: sc.drivers?.slice(0, 5).map(d => [d.id, d.state, d.gapM]) }));
    }, 15000);
    try {
      assert(await call.isDisabled() || spectatorTiming?.safetyCar?.canCallIn, "in-lap request is gated by the safety-car procedure");
      report.waveByAuthorizations = [];
      let lastWaveCheck = 0;
      const ready = await until(async () => {
        const sc = spectatorTiming?.safetyCar;
        if (sc?.canCallIn && sc.queued === carCount && sc.total === carCount) return sc;
        if (sc?.canWaveBy !== true || report.waveByAuthorizations.length >= 2 || Date.now() - lastWaveCheck < 1100) return null;
        lastWaveCheck = Date.now();
        // A slow backmarker can be physically picked up before the race leader. Prove the blocked order
        // from one authoritative status sample, then use the operator's real, scoped control.
        const res = await admin.request.get(adminOrigin + "/api/racecontrol", { timeout: 3500 });
        let live;
        try { if (res.ok()) ({ live } = await res.json()); } finally { await res.dispose(); }
        const actual = live?.safetyCar;
        const length = live?.trackLength;
        if (live?.flag !== "sc" || actual?.phase !== "collecting" || actual.route !== "track" ||
          actual.canWaveBy !== true || !Number.isFinite(actual.pose?.s) || !(length > 0)) return null;
        const leader = live.drivers.find(d => d.id === actual.leader);
        if (!leader?.connected || !Number.isFinite(leader.trackS) || !Number.isInteger(leader.lap)) return null;
        const gap = s => ((actual.pose.s - s) % length + length) % length;
        const leaderGap = gap(leader.trackS);
        if (!(leaderGap > 28 && leaderGap < length * .55)) return null;
        const onTrack = new Set(actual.drivers.filter(d => d.state === "follow" || d.state === "catch-up").map(d => d.id));
        const between = live.drivers.filter(d => d.id !== leader.id && d.connected && !d.retired && !d.dq &&
          onTrack.has(d.id) && Number.isFinite(d.trackS) && gap(d.trackS) > 4 && gap(d.trackS) < leaderGap - 5);
        if (!between.length || !between.every(d => Number.isInteger(d.lap) && d.lap < leader.lap) ||
          !await allowWaveBy.isEnabled()) return null;
        const priorFrames = scFrames.length;
        await allowWaveBy.click({ timeout: 4500 });
        const permission = await until(() => scFrames.slice(priorFrames).find(f => f.safetyCar?.waveBy?.length)?.safetyCar,
          "Race Control authorizes the observed blocked safety-car order", 7000);
        const previouslyLapped = new Set(live.drivers.filter(d => d.lap < leader.lap).map(d => d.id));
        assert(permission.waveBy.every(id => id !== leader.id && previouslyLapped.has(id)), "only lapped cars may be waved through in this test");
        assert(permission.waveBy.some(id => between.some(d => d.id === id)), "at least one known blocker receives the permit");
        report.waveByAuthorizations.push({ leader: leader.id, leaderLap: leader.lap, leaderGap,
          observedBlockers: between.map(d => ({ id: d.id, lap: d.lap, gapM: gap(d.trackS) })), permitted: permission.waveBy });
        console.log(JSON.stringify({ safetyCarWaveBy: permission.waveBy, leader: leader.id }));
        return null;
      }, "all 24 native drivers actually queue behind safety car", 800000);
      report.queue = { queued: ready.queued, total: ready.total, leader: ready.leader };
      await chooseBroadcast("跟拍 AI " + ready.leader?.slice(3).padStart(2, "0"));
      await chooseBroadcast("追车");
      await broadcast.waitForFunction(id => {
        const s = window.__labDrivingState?.();
        return s?.broadcast?.rendered === id && s.broadcast.camera === "chase";
      }, ready.leader);
      await screenshot(broadcast, "broadcast-queued");
      await broadcast.getByRole("button", { name: "跟拍领跑", exact: true }).click();
      await broadcast.getByRole("button", { name: "车载", exact: true }).click();
      await screenshot(broadcast, "broadcast-following-safety-car");
      await call.click({ timeout: 50000 });
      const calledIn = await until(() => scFrames.find(frame => frame.safetyCar?.phase === "in-this-lap"), "public in-this-lap transition", 50000);
      assert.equal(calledIn.safetyCar.lights, "off");
      await broadcast.waitForFunction(() => window.__labDrivingState?.()?.safetyCarRender?.lights === "off");
      await screenshot(broadcast, "broadcast-in-this-lap");
      const noPass = report.recallNoPass = { checks: 0, nearestLeaderBehindM: null, maxLeaderAheadM: null };
      let lastSampleAt = 0;
      const released = await until(async () => {
        const sc = spectatorTiming?.safetyCar;
        if (sc?.phase === "in-this-lap" && sc.route === "track" && Date.now() - lastSampleAt >= 1200) {
          lastSampleAt = Date.now();
          const pair = await observer.evaluate(() => {
            const r = window.__labDrivingState?.()?.drillRoom, live = r?.safetyCar;
            if (live?.phase !== "in-this-lap" || live.route !== "track") return null;
            const lead = r.drivers.find(d => d.id === live.leader);
            return { length: r.trackLength, safetyCarS: live.pose?.s, leaderS: lead?.trackS, id: lead?.id };
          });
          if (pair && [pair.length, pair.safetyCarS, pair.leaderS].every(Number.isFinite)) {
            const { length, leaderS, safetyCarS } = pair;
            const ahead = ((leaderS - safetyCarS + length * 1.5) % length) - length / 2;
            noPass.checks++;
            noPass.maxLeaderAheadM = Math.round(Math.max(ahead, noPass.maxLeaderAheadM ?? -Infinity) * 10) / 10;
            noPass.nearestLeaderBehindM = -noPass.maxLeaderAheadM;
            assert(ahead <= 5, `P1 ${pair.id} passed the SC by ${ahead.toFixed(1)} m before it peeled into pit lane`);
          }
        }
        return scFrames.find(frame => frame.flag === "green" && frame.safetyCar.drivers?.some(d => d.cleared) &&
          frame.safetyCar.drivers.some(d => !d.cleared));
      }, "timing line enforces per-car release after global green", 270000);
      assert(noPass.checks >= 3, "multiple authoritative road positions during the in-lap prove P1 stays behind SC until peel-in");
      const leader = released.safetyCar.leader ?? ready.leader;
      assert(released.safetyCar.drivers.some(d => d.id === leader && d.cleared), "leader clears before the full pack");
      assert(released.safetyCar.drivers.some(d => d.id !== leader && !d.cleared), "a follower is still held when global green first appears");
      // A late car can still be on the previous lap. Allow a full short-layout lap
      // under restart pace, rather than timing out before its next valid crossing.
      await until(() => spectatorTiming?.flag === "green" && !spectatorTiming.safetyCar, "all 24 cars clear SC restrictions", 235000);
      report.release = { leader, deferredDrivers: released.safetyCar.drivers.filter(d => !d.cleared).map(d => d.id),
        complete: true, phases: [...new Set(scFrames.map(frame => frame.safetyCar.phase))] };
      await deploy.click();
      await until(() => spectatorTiming?.flag === "sc" && spectatorTiming.safetyCar, "second deployment before red interruption");
    } finally { clearInterval(logSc); }
  } else {
  // Exercise ordinary neutralization on a normally moving field. An obstructing
  // car can legitimately be passed and its followers can legitimately stop.
  // Require every car in the original field to be clear before the flag.
  let clearSince = null;
  proof.vscExerciseWindow = await until(async () => {
    const s = await read();
    const d = s?.drill;
    if (s?.drillRoom?.flag !== "green" || d?.phase !== "racing" || d.cars?.length !== carCount ||
        !Number.isFinite(d.elapsed) || !d.cars.every(c => !c.retired && !c.hazard &&
          Number.isFinite(c.dist) && Number.isFinite(c.speed) && c.speed >= 30)) {
      clearSince = null;
      return null;
    }
    const distances = d.cars.map(c => c.dist).sort((a, b) => b - a);
    const minGapM = Math.min(...distances.slice(1).map((cur, i) => distances[i] - cur));
    if (minGapM < 6) { clearSince = null; return null; }
    clearSince ??= d.elapsed;
    if (d.elapsed - clearSince < .85) return null;
    return { cars: carCount, raceTimeS: d.elapsed, stableForS: d.elapsed - clearSince, minGapM,
      minSpeedKmh: Math.min(...d.cars.map(c => c.speed)) };
  }, "a clear-track VSC exercise with all cars in motion", 105000);
  await button(admin, "部署虚拟安全车").click();
  await broadcast.locator(".broadcast-flag").filter({ hasText: /^虚拟安全车（VSC）$/ }).waitFor();
  await observer.locator(".ai-drill-hud [role=status]").filter({ hasText: /虚拟安全车|VSC/ }).waitFor();
  await observer.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.drillRoom?.vsc?.phase === "deployed" && s.drill?.cars.every(c => Number.isFinite(c.vscCapMs));
  });
  const vscA = await read();
  await observer.waitForFunction(elapsed => window.__labDrivingState?.()?.drillRoom.elapsedMs > elapsed + 1700,
    vscA.drillRoom.elapsedMs);
  const vscB = await read();
  // Save the exact two observations the assertions compare, not a later failure snapshot.
  proof.vscSampleFrames = [vscA, vscB].map(s => {
    const room = s.drillRoom;
    const byGrid = new Map(room.drivers.map(d => [d.grid, d]));
    return { serverTime: room.serverTime, localRaceTimeS: s.drill.elapsed,
      elapsedMs: room.elapsedMs, flag: room.flag, vscPhase: room.vsc?.phase, order: order(s.drill),
      cars: s.drill.cars.map(c => {
        const d = byGrid.get(c.grid);
        return { grid: c.grid, dist: c.dist, s: c.s, pos: c.pos, speed: c.speed,
          hazard: c.hazard, retired: c.retired, pit: d?.vscPit ?? null,
          targetKmh: d?.vscTargetKmh ?? null, paceMs: c.vscCapMs, limited: c.limited };
      }) };
  });
  const runningCars = [...vscA.drill.cars, ...vscB.drill.cars].filter(c => !c.retired);
  const pace = runningCars.map(c => c.vscCapMs);
  const nativePace = getAi60Reference(loadSafetyLayouts(dist)[vscA.trackId], vscA.carId);
  assert(nativePace, "the drill uses the same-car AI60 reference");
  assert(runningCars.every(c => Number.isFinite(c.vscCapMs) && c.vscCapMs > 0 &&
    c.vscCapMs <= Math.max(...[-8, 0, 8].map(d => ai60PaceMs(nativePace, c.s + d))) + .12),
    "local AI cap is bounded by the shared AI60 speed at its real course position");
  assert(pace.some(cap => Math.abs(cap * 3.6 - 100) >= 4) && Math.max(...pace) - Math.min(...pace) > .5,
    "track position changes the AI VSC reference pace");
  assert(runningCars.every(c => !c.limited), "VSC does not use the old straight 100 km/h limiter");
  assert.deepEqual(order(vscB.drill), order(vscA.drill), "AI keeps running order through neutralization");
  assert(vscB.drillRoom.elapsedMs > vscA.drillRoom.elapsedMs);
  await screenshot(observer, "ai-drill-vsc");
  await screenshot(broadcast, "broadcast-vsc");
  const endingAt = Date.now();
  await button(admin, "结束虚拟安全车").click();
  await broadcast.locator(".broadcast-flag").filter({ hasText: /^虚拟安全车即将结束$/ }).waitFor();
  await observer.waitForFunction(() => window.__labDrivingState?.()?.drillRoom.vsc?.phase === "ending");
  assert.equal(await button(admin, "等待恢复绿旗").isDisabled(), true);
  await observer.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.drillRoom?.flag === "green" && s.drillRoom.vsc == null;
  }, null, { timeout: 18000 });
  const endingMs = Date.now() - endingAt;
  assert(endingMs >= 9950 && endingMs < 17750, "VSC ends in the 10–15s window plus browser signal latency");
  proof.virtualSafetyCar = { aiPaceKmh: pace.map(cap => Math.round(cap * 3.6)), ai60ReferenceLapS: nativePace.lapS, holdOrder: true, raceClockContinues: true,
    noWholeFieldLimiter: true, broadcastDeployAndEnding: true, endingMs };
  await broadcast.close();
  }
  }
  await observer.bringToFront();
  if (verifyRedRestart) {
    // Race naturally from the grid to the first-lap pit approach. Suspending here keeps
    // the browser test bounded without teleporting the field into the pit lane.
    await observer.waitForFunction(() => {
      const cars = window.__labDrivingState?.()?.drill?.cars;
      return cars?.some(c => c.s >= 4400 && c.s <= 4800 && c.dist > 4000 && !c.retired);
    }, null, { timeout: 180000, polling: 220 });
    proof.reachedPitApproachFromGrid = true;
  }
  // Wait for the authenticated steward panel to observe the new live revision,
  // since driver WebSocket green arrives before its normal status poll.
  if (scScenario) await admin.locator("#live-phase[data-flag=sc]").waitFor();
  else await admin.locator("#live-phase").filter({ hasText: /^绿旗$/ }).waitFor();
  await button(admin, "出示红旗").click();
  await observer.waitForFunction(() => window.__labDrivingState?.()?.race?.stewardsRed === true);
  if (scScenario) {
    await until(() => spectatorTiming?.flag === "red" && !spectatorTiming.safetyCar, "red cancels the SC phases in public timing");
    await broadcast.waitForFunction(() => !window.__labDrivingState?.()?.safetyCarRender?.visible);
    assert.equal((await read()).drillRoom.safetyCar, null);
    proof.safetyCar.redPreempts = true;
    await screenshot(broadcast, "broadcast-red-preemption");
    await broadcast.close();
  }
  const heldFrame = await read();
  const held = heldFrame.drill;
  // Official room progress is a slower stream than the local physics. Check
  // a new authoritative frame rather than guessing how a fixed delay lands.
  await until(async () => {
    const frame = await read();
    const evidence = verifyNeutralProgress(heldFrame, frame, { shortSample: true });
    const bodyMoves = frame.drill.cars.some((c, i) => c.pos.some((value, j) => Math.abs(value - held.cars[i].pos[j]) > .5));
    const authorityMoves = evidence.some(d => d.traveledM > .5 && Number.isFinite(d.authoritativeDistanceM) &&
      Math.abs(d.authoritativeDistanceM - d.localDistanceM) <= 1);
    // A restarted SC run can lose its scored-distance anchor. Until a verified line or pit release, check the
    // actual authoritative track movement and that both displays retain the same score, without inventing laps.
    const authorityTracksRedMotion = scScenario && evidence.some(d => d.officialTrackTravelM > .5) &&
      evidence.every(d => Number.isFinite(d.authoritativeDistanceM) && Math.abs(d.authoritativeDistanceM - d.localDistanceM) <= 1);
    proof.redNeutralProgressComparison = { beforeMs: heldFrame.drillRoom.serverTime, afterMs: frame.drillRoom.serverTime,
      bodyMoves, authorityMoves, authorityTracksRedMotion, evidence };
    return bodyMoves && (authorityMoves || authorityTracksRedMotion);
  }, "red-flag motion continues with synchronized authoritative progress", 5000);
  assert.equal(await button(admin, "放行编队").isDisabled(), true);
  proof.aiReturnsUnderRed = true;
  proof.redClockFrozenWithScoredDistance = true;
  if (verifyRedRestart) {
    const restartMethod = admin.locator("#live-restart-method");
    if (standing) {
      await admin.locator("#live-restart-label").filter({ hasText: "红旗重启方式" }).waitFor();
      await restartMethod.selectOption("standing");
    }
    const logState = async stage => {
      const d = await read();
      console.log(JSON.stringify({ stage, phase: d?.drillRoom?.flag, restart: d?.drillRoom?.restart,
        cars: d?.drill?.cars.map(c => ({ grid: c.grid, speed: c.speed, s: c.s, pos: c.pos, hazard: c.hazard })) }));
    };
    const print = setInterval(() => void logState("red-restart-progress").catch(() => {}), 15000);
    try {
      await observer.waitForFunction(() => window.__labDrivingState?.()?.drillRoom?.restart?.canRelease, null, { timeout: 240000, polling: 250 });
      await logState("pit-queue-ready");
      if (verifyRedService) {
        const form = admin.locator("#live-ai-red-service");
        const selectable = form.locator('#live-ai-red-driver option[value="ai_1"]');
        await selectable.waitFor({ state: "attached" });
        const before = (await read()).drill.cars.find(c => c.grid === 1)?.cmp;
        assert(before, "native runner exposes its actual fitted compound");
        const compound = before === "hard" ? "soft" : "hard";
        await form.getByLabel("车辆", { exact: true }).selectOption("ai_1");
        await form.getByLabel("换胎", { exact: true }).selectOption(compound);
        const when = Date.now();
        await form.getByRole("button", { name: "下达车辆服务", exact: true }).click();
        const completed = await until(async () => {
          const response = await admin.request.get(adminOrigin + "/api/racecontrol");
          const live = (await response.json()).live;
          const row = live.restart?.drivers.find(d => d.id === "ai_1");
          if (row?.service?.state === "cancelled") throw Error("native service cancelled while in the assigned queue position");
          return row?.service?.state === "done" && row;
        }, "Race Control acknowledges a real tyre service", 18000);
        assert(completed.parked && completed.service.compound === compound && Date.now() - when >= 2000);
        assert.equal((await read()).drill.cars.find(c => c.grid === 1)?.cmp, compound);
        await until(async () => /1 台已完成/.test(await admin.locator("#live-red-service-count").textContent()),
          "completed service is visible to the operator", 6000);
        await screenshot(admin, "red-ai-service-complete");
        proof.redService = { driver: completed.id, before, compound, elapsedMs: Date.now() - when, physicallyParked: true };
      }
      if (await restartMethod.count()) assert.equal(await restartMethod.inputValue(), standing ? "standing" : "rolling");
      await button(admin, standing ? "放行前往发车格" : "放行编队").click();
      await observer.waitForFunction(method => {
        const r = window.__labDrivingState?.()?.drillRoom?.restart;
        return r?.stage === "countdown" && (r.method ?? "rolling") === method;
      }, standing ? "standing" : "rolling");
      await observer.waitForFunction(() => {
        const d = window.__labDrivingState?.();
        return d?.drillRoom?.flag === "formation" && d.drillRoom.restart?.stage === "formation";
      });
      proof.redCountdownAndFormation = true;
      await observer.waitForFunction(() => window.__labDrivingState?.()?.drillRoom?.restart?.canGreen, null, { timeout: 310000, polling: 175 });
      await logState(standing ? "standing-grid-ready" : "formation-at-restart-line");
      const onFormationLap = await read();
      proof.redFormationCredits = verifyNeutralProgress(heldFrame, onFormationLap)
        .map(({ grid, credits }) => ({ grid, credits }));
      if (standing) {
        const grid = await read();
        assert(grid.drillRoom.restart.drivers.every(c => c.gridReady && c.gridTarget));
        assert(grid.drill.cars.every(c => c.speed <= 3));
        await button(admin, "启动静止发车灯").click();
        await observer.waitForFunction(() => {
          const r = window.__labDrivingState?.()?.drillRoom?.restart;
          return r?.stage === "lights" && r.lightsOutHostMs > r.lightsStartHostMs;
        });
        await observer.locator('.ai-drill-lights[aria-label="重启发车灯"] [data-lit="true"]').first().waitFor();
        const lit = await read();
        assert.equal(lit.drillRoom.restart.stage, "lights");
        const duringLights = lit.drill;
        assert(duringLights.cars.every(c => c.speed <= 1));
        verifyNeutralProgress(grid, lit, { parked: true });
        proof.standingGridAndLights = true;
      } else await admin.locator("#live-green").click();
      await observer.waitForFunction(() => {
        const s = window.__labDrivingState?.();
        return s?.drillRoom?.flag === "green" && s.drillRoom.restart === null && s.drillRoom.restartEpoch === 1;
      });
      // The timing reference is realigned at green. Test actual credit after the
      // hand-off instead of comparing against the pre-red incomplete lap distance.
      await observer.waitForFunction(elapsed => window.__labDrivingState?.()?.drill?.elapsed > elapsed + .3, held.elapsed);
      const afterGreen = (await read()).drill;
      await observer.waitForFunction(previous => {
        const s = window.__labDrivingState?.();
        return s?.drill?.elapsed > previous.elapsed + 2 && s.drill.cars.every(c => c.dist > previous.dist[c.grid] + 10);
      }, { elapsed: afterGreen.elapsed, dist: distances(afterGreen) });
      await logState("green-and-scoring-resumed");
      if (standing) proof.redRestartAfterLightsOut = true;
      else proof.redRestartAtTimingLine = true;
    } finally { clearInterval(print); }
  }

  if (!restartOnly) {
  const pick = async name => {
    const select = admin.getByLabel("车手", { exact: true });
    const item = select.locator("option").filter({ hasText: name });
    await item.waitFor({ state: "attached" });
    await select.selectOption(await item.getAttribute("value"));
  };
  await pick("AI 01");
  await admin.getByLabel("判罚原因").fill("AI 黄旗判罚验证");
  await button(admin, "下达判罚").click();
  await observer.waitForFunction(() => window.__labDrivingState?.()?.drillRoom?.drivers.find(d => d.id === "ai_1")?.penaltyS === 5);
  const details = observer.locator(".ai-drill-details");
  if (await details.count() && !await details.evaluate(node => node.open)) await details.locator("summary").click();
  await roster.locator("li").filter({ has: observer.getByText("AI 01", { exact: true }) }).getByText("+5s", { exact: true }).waitFor();
  proof.directedPenalty = true;
  await pick("AI 02");
  await admin.getByLabel("类型", { exact: true }).selectOption("dq");
  await admin.getByLabel("判罚原因").fill("AI 取消资格验证");
  await button(admin, "下达判罚").click();
  await button(admin, "确认执行").click();
  await observer.waitForFunction(() => window.__labDrivingState?.()?.drill?.cars.find(c => c.grid === 2)?.retired === true);
  proof.aiDisqualification = true;
  await button(admin, "结束并结算").click();
  await button(admin, "确认执行").click();
  await admin.getByRole("heading", { name: "演练赛果" }).waitFor();
  const archive = JSON.parse(await readFile(data + ".drill.json", "utf8"));
  assert.equal(archive.mode, "drill");
  assert(archive.results.final);
  assert.deepEqual(archive.results.rows.map(r => r.peer).sort(), [...driverIds].sort());
  assert.equal(archive.results.rows.find(r => r.peer === "ai_1").penaltyS, 5);
  assert(archive.results.rows.find(r => r.peer === "ai_2").dq);
  await assert.rejects(access(data + ".series.json"), { code: "ENOENT" });
  await screenshot(admin, "ai-drill-result");
  assert.deepEqual(proof.errors, []);
  proof.separateResults = true;
  proof.archivedCars = archive.results.rows.length;
  }
  proof.ok = true;
} catch (cause) {
  proof.error = String(cause.stack || cause.message).replace(/([?&](?:event|token)=)[\w-]+/g, "$1[testing]");
  proof.status = await admin?.locator("#live-result").textContent({ timeout: 1500 }).catch(() => null);
  if (observer) {
    const info = await read().catch(() => null);
    if (info) proof.diagnostics = { phase: info.phase, ready: info.assetsReady, drill: info.drill,
      room: info.drillRoom && { phase: info.drillRoom.phase, flag: info.drillRoom.flag, restart: info.drillRoom.restart,
        safetyCar: info.drillRoom.safetyCar } };
    await screenshot(observer, "ai-drill-diagnostic").catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([close(game), close(control)]);
  await writeFile(path.join(evidence, reportName), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
}
