import { managedContactVersion } from "./racewall/contact-sync.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, releaseArg] = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
const nativeWarmup = process.argv.includes("--native-warmup");
if (!upstream || !releaseArg) throw Error("Usage: node verify-red-service-browser.mjs <upstream> <release> [--native-warmup]");
const release = path.resolve(releaseArg), web = path.join(release, "web");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const trackId = "rwanda_official_short", layout = loadSafetyLayouts(web)[trackId];
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));
const stub = createServer(), port = await listen(stub);
await close(stub);
const origin = "http://127.0.0.1:" + port;
const registry = createRaceControl({ publicOrigin: origin });
const game = createPreview(web, { registry });
const steward = createPreview(web, { registry, controlOnly: true });
await listen(game, port);
const admin = "http://127.0.0.1:" + await listen(steward);
const report = { ok: false, localOnly: true, realDriverPages: 1, companionSeat: "authored warmup telemetry fixture",
  warmupProof: nativeWarmup ? "native guide" : "isolated staged browser warmup poses; native telemetry after start",
  trackId, pageErrors: [] };
let browser, page, fixture, warmTimer, warmupPose, browserWire;

const state = () => fetch(admin + "/api/racecontrol").then(r => r.json());
async function command(action, extra = {}) {
  const current = await state();
  const response = await fetch(admin + "/api/racecontrol", {
    method: "POST", headers: { Origin: admin, "Content-Type": "application/json", "X-Race-Control-Token": current.csrf },
    body: JSON.stringify({ action, revision: current.event?.revision ?? 0, liveRevision: current.live?.revision, raceId: current.live?.raceId, ...extra }),
  });
  const value = await response.json();
  assert.equal(response.status, 200, value.error ?? action);
  return value;
}
async function until(read, label, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw Error("Timed out: " + label);
}
const wrap = raw => ((raw % layout.length) + layout.length) % layout.length;
function road(raw) {
  const s = wrap(raw), p = layout.samples;
  let lo = 0, hi = p.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (p[mid].s < s) lo = mid + 1;
    else hi = mid;
  }
  const i = p[lo].s < s ? 0 : lo, a = p[(i + p.length - 1) % p.length], b = p[i];
  const f = wrap(s - a.s) / wrap(b.s - a.s);
  const pos = a.p.map((x, j) => x + (b.p[j] - x) * f);
  const yaw = Math.atan2(b.p[0] - a.p[0], b.p[2] - a.p[2]);
  return { trackS: s, pos, yaw };
}
const stagedMPerMs = nativeWarmup ? .048 : .086;
function stagedPose(now, releaseAt, slot) {
  const progress = Math.min(layout.length, (now - releaseAt) * stagedMPerMs);
  const parked = progress <= 0 || progress >= layout.length;
  const pose = parked ? { trackS: slot.s, pos: [slot.x, slot.y, slot.z], yaw: slot.yawRad } : road(slot.s + progress);
  const speedMs = parked ? 0 : stagedMPerMs * 1000;
  return { parked, trackS: pose.trackS, pos: pose.pos,
    quat: [0, Math.sin(pose.yaw / 2), 0, Math.cos(pose.yaw / 2)],
    speedKmh: speedMs * 3.6, linVel: [Math.sin(pose.yaw) * speedMs, 0, Math.cos(pose.yaw) * speedMs] };
}
async function stageBrowserWarmupOnly(page) {
  await page.routeWebSocket(url => url.hostname === "127.0.0.1" && url.port === String(port) && url.pathname === "/api/race-session", socket => {
    const upstream = socket.connectToServer();
    browserWire = { upstream, id: new URL(socket.url()).searchParams.get("peer") };
    socket.onMessage(message => {
      if (!warmupPose || typeof message === "string") upstream.send(message);
    });
  });
}
async function seat(code) {
  const id = "peer_pit_fixture_car", token = randomBytes(18).toString("hex");
  const url = new URL("/api/race-session", origin.replace("http", "ws"));
  url.search = new URLSearchParams({ event: code, peer: id, token, v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
  fixture = new wire.WebSocket(url, { origin });
  fixture.on("error", error => report.fixtureError = error.message);
  const controls = ctl => fixture.send(JSON.stringify({ from: id, ctl }));
  fixture.on("message", (value, binary) => {
    if (!binary && JSON.parse(value).t === "welcome") {
      controls({ type: "hello", name: "Pit QA partner", code: "FIX", color: "#cfff24",
        proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION, vehicle: "lc26", trackId });
      controls({ type: "ready", ready: true });
    }
  });
  return id;
}
function fixtureWarmup(id, releaseAt, raceId, slot) {
  let seq = 0;
  warmTimer = setInterval(() => {
    if (fixture.readyState !== fixture.OPEN) return;
    const now = Date.now();
    ++seq;
    const frame = (peerId, name, driverCode, place) => {
      const { parked, ...pose } = stagedPose(now, releaseAt, place);
      const packet = { peerId, name, driverCode, teamColorHex: "#cfff24", vehicle: "lc26", trackId,
        timestampMs: now, seq, ...pose, angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0],
        throttle: parked ? 0 : .35, brake: parked ? 1 : 0,
        race: { id: raceId, dist: pose.trackS - layout.length, fin: null, best: null } };
      return wire.encodeState(packet, wire.stateInfoJson(packet));
    };
    fixture.send(frame(id, "Pit QA partner", "FIX", slot));
    if (warmupPose && browserWire?.id === warmupPose.id) {
      browserWire.upstream.send(Buffer.from(frame(warmupPose.id, "Pit stop driver", "PIT", warmupPose.slot)));
      report.stagedBrowserFrames = (report.stagedBrowserFrames ?? 0) + 1;
    }
  }, 340);
}

const proof = () => page.evaluate(() => ({ driver: window.__labDrivingState?.(), pit: window.__labPitState?.() }));
async function place(spec) {
  assert(await page.evaluate(value => window.__labPitPlace?.(value) === true, spec), "loopback fixture placement accepted: " + spec.kind);
}
const button = (name) => page.getByRole("button", { name, exact: true });
try {
  const p = await command("publish", { preset: { ...defaults, trackId, name: "Red-flag fast-lane service QA",
    race: { ...defaults.race, laps: 3, pitStops: 1 } } });
  assert.equal(p.event.preset.race.pitStops, 1);
  report.raceRules = { requiredStops: 1, mode: p.event.preset.mode, sessionType: p.event.preset.sessionType };
  browser = await chromium.launch({ channel: "chrome", headless: true, args: [
    "--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  ] });
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  if (!nativeWarmup) await stageBrowserWarmupOnly(page);
  page.on("pageerror", error => report.pageErrors.push(error.message));
  page.setDefaultTimeout(30000);
  await page.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  await page.goto(origin + "/drive/?" + new URLSearchParams({ proof: "1", pitQa: "1", event: p.event.code }),
    { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000 });
  await page.waitForFunction(() => typeof window.__labPitPlace === "function" && typeof window.__labPitState === "function" && typeof window.__labRedDamage === "function");
  if (!await page.locator("[data-title-menu]").isVisible()) await page.keyboard.press("Enter");
  await page.getByLabel("参赛车手名").fill("Pit stop driver");
  await button("进入候场").click();
  await page.waitForFunction(() => window.__labDrivingState?.()?.roomOnline);
  await button("准备发车").click();
  await button("取消准备").waitFor();
  const partner = await seat(p.event.code);
  await until(async () => (await state()).live.drivers.filter(d => d.ready).length === 2, "the real driver and warmup helper are ready");
  const warm = (await command("live-start")).live;
  const order = warm.warmup.drivers.find(d => d.id === partner).order;
  fixtureWarmup(partner, warm.warmup.releaseAt, warm.raceId, layout.grid[order - 1]);
  if (!nativeWarmup) {
    const own = warm.warmup.drivers.find(d => d.id !== partner);
    assert.equal(browserWire?.id, own.id, "browser route is attached only to the real local driver's socket");
    warmupPose = { id: own.id, slot: layout.grid[own.order - 1] };
  }
  await page.waitForFunction(() => window.__labDrivingState?.()?.room?.warmup?.stage === "lap");
  if (nativeWarmup) assert(await page.evaluate(() => window.__labWarmupAutomation?.("guide") === true));
  console.log(nativeWarmup ? "Native warmup guide running" : "Staging the unscored warmup through the loopback relay before native red service");
  if (nativeWarmup) {
    await page.waitForFunction(() => window.__labWarmupAutomation?.("park", { ahead: 0, across: 0 }) === true,
      null, { timeout: 360000, polling: "raf" });
    await page.keyboard.down("ArrowDown");
  }
  try {
    await until(async () => (await state()).live.warmup?.canStart === true, "both cars stop in their original boxes", nativeWarmup ? 20000 : 90000);
    await command("live-warmup-lights");
    await page.waitForFunction(() => {
      const s = window.__labDrivingState?.();
      return s?.room?.phase === "racing" && s.room.flag === "green" && s.race?.phase === "racing";
    });
  } finally { await page.keyboard.up("ArrowDown"); }
  warmupPose = null;
  clearInterval(warmTimer);
  const initial = await proof();
  const assigned = initial.driver.pitBox.assignment;
  assert.equal(assigned.index, 0);
  assert.equal(initial.driver.pitBox.boxes.length, 24);
  assert.equal(typeof initial.pit.enabled, "boolean");
  report.initial = { requiredStops: initial.pit.pit?.stopsRequired ?? 0, physicsPitEnabled: initial.pit.enabled,
    initialCompound: initial.pit.compound, assignedBox: assigned.number };

  assert.equal(report.initial.requiredStops, 1);
  const driverId = initial.driver.room.self;
  const liveDriver = async () => (await state()).live.drivers.find(d => d.id === driverId);
  const service = page.locator(".league-red-service");
  const trigger = button("红旗服务");
  assert.equal((await liveDriver()).completedPitStops, 0);
  assert.equal(await service.count(), 0, "green runs never expose the red service panel");

  // The protocol seat handles the mandatory warmup only. Isolate the actual native car for the parked red service.
  await command("live-penalty", { driver: partner, kind: "retire", reason: "The QA warmup helper finished its work." });
  if (process.argv.includes("--verify-solid-sc")) {
    await command("live-safety-car", { mode: "deploy" });
    const before = await until(async () => {
      const view = (await proof()).driver?.safetyCarRender;
      return view?.visible && view.model && view.contactPose?.mode === "live" && view;
    }, "native driver renders the AMG from the acknowledged live collision pose", 12000);
    const after = await until(async () => {
      const view = (await proof()).driver?.safetyCarRender;
      return view?.visible && view.contactPose?.mode === "live" &&
        view.contactPose.sourceAt > before.contactPose.sourceAt && view.position.some((v, i) => Math.abs(v - before.position[i]) > .4) && view;
    }, "native AMG is moving on fresh acknowledged poses", 12000);
    report.safetyCarDriver = { liveAcknowledgedPose: true, model: after.vehicle,
      sourceAgeMs: after.contactPose.sourceAgeMs, correctionM: after.contactPose.correctionM };
  }
  await command("live-flag", { flag: "red" });
  await page.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.room?.flag === "red" && s.room.restart?.stage === "return";
  });
  if (report.safetyCarDriver) {
    await page.waitForFunction(() => window.__labDrivingState?.()?.safetyCarRender?.visible === false);
    report.safetyCarDriver.clearedOnRed = true;
  }
  assert.equal(await service.count(), 0, "on-track red return must not expose the service");
  await place({ kind: "redQueue" });
  const queueSlot = await until(async () => {
    const own = (await state()).live.restart?.drivers.find(d => d.id === driverId);
    return own?.pit != null && own.target != null && !own.parked ? own : null;
  }, "entered the real fast lane and is assigned a queue target without parking", 12500);
  assert.equal(await service.count(), 0, "no service at a pre-target queue position");
  report.notOfferedBeforeParking = true;
  // The HTTP steward can assign the slot before the driver's next snapshot
  // arrives. The native fixture must see the exact target, never its entry fallback.
  await page.waitForFunction(target => {
    const room = window.__labDrivingState?.()?.room;
    return room?.restart?.drivers.find(d => d.id === room.self)?.target === target;
  }, queueSlot.target, { timeout: 8000 });
  await place({ kind: "redQueue" });
  await until(async () => (await state()).live.restart?.drivers.find(d => d.id === driverId)?.parked === true,
    "real driver stationary at the server-assigned queue position", 12500);
  await trigger.waitFor({ timeout: 8500 });
  const seated = await proof();
  assert(Math.abs(seated.pit.speedMs) < 0.9);
  assert(seated.pit.lane);
  const localBefore = seated.pit.pit?.stopsMade ?? 0;
  assert.equal(localBefore, 0);
  assert(await page.evaluate(() => window.__labRedDamage?.() === true), "loopback light-damage setup accepted");
  const beforeDamage = await until(async () => {
    const { pit } = await proof(), value = typeof pit?.damage === "number" ? pit.damage : pit?.damage?.overall;
    return Number.isFinite(value) && value > 0.03 ? value : 0;
  }, "actual native damage set", 7500);

  await trigger.click();
  const select = page.getByLabel("轮胎", { exact: true });
  await select.waitFor();
  const choices = await select.locator("option").evaluateAll(values => values.map(v => v.value));
  assert.equal(choices[0], "", "keeping the fitted tyres is available");
  assert(choices.includes(initial.pit.compound), "fresh tyres of the fitted compound are also available");
  const compound = ["hard", "medium", "soft", "intermediate", "wet", "supersoft"]
    .find(value => value !== initial.pit.compound && choices.includes(value));
  assert(compound, "the actual car has another compound to fit");
  const repair = page.getByRole("checkbox", { name: "维修车损", exact: true });
  await repair.waitFor();
  assert(await repair.isEnabled());
  await select.selectOption(compound);
  await repair.check();
  await page.screenshot({ path: path.join(release, "red-service-native-selection.png"), animations: "disabled" });
  await button("确认服务").click();
  await service.getByText("红旗服务进行中", { exact: true }).waitFor({ timeout: 6500 });
  const readStewardService = async () =>
    (await state()).live.restart?.drivers.find(d => d.id === driverId)?.service;
  const stewardActive = await until(async () => {
    const value = await readStewardService();
    return value?.state === "active" && value;
  }, "steward receives service start from this native car", 4500);
  assert.equal(stewardActive.compound, compound);
  assert.equal(stewardActive.repair, true);
  await service.getByText("红旗服务已完成", { exact: true }).waitFor({ timeout: 20000 });
  const stewardDone = await until(async () => {
    const value = await readStewardService();
    return value?.state === "done" && value;
  }, "steward sees applied tyre change and repair as done", 5000);
  assert.equal(stewardDone.compound, compound);
  assert.equal(stewardDone.repair, true);
  report.steward = { active: stewardActive, done: stewardDone };
  const done = await proof();
  const afterDamage = typeof done.pit.damage === "number" ? done.pit.damage : done.pit.damage?.overall;
  assert.equal(done.pit.compound, compound);
  assert(Number.isFinite(afterDamage) && afterDamage < beforeDamage && afterDamage <= .01, "actual chassis damage repaired");
  assert(done.pit.wear.every(wear => wear >= 0 && wear < .3), "new tyre set has fresh wear readings");
  assert.equal(done.pit.pit?.stopsMade ?? 0, localBefore, "red service is not a regular pit stop client-side");
  const counted = (await liveDriver()).completedPitStops;
  assert.equal(counted, 0, "red service never credits a required stop in server standings");
  assert.equal(await trigger.count(), 0, "completed service cannot restart in the same red episode");
  report.service = { requestedCompound: compound, fittedCompound: done.pit.compound, beforeDamage, afterDamage,
    freshWearPct: done.pit.wear, manualConfirmation: true, nativePitStops: localBefore, authoritativeRequiredCredit: counted };

  // If gravity has started the free car rolling after release, park it again
  // for the independent restart eligibility check.
  await place({ kind: "redQueue" });
  await until(async () => (await state()).live.restart?.canRelease === true, "finished service retains stationary queue release readiness", 12500);
  await command("live-restart", { restartMethod: "rolling" });
  await service.waitFor({ state: "hidden", timeout: 6500 });
  await page.waitForFunction(() => {
    const s = window.__labDrivingState?.();
    return s?.room?.flag === "formation" && s.room.restart?.stage === "formation";
  }, null, { timeout: 20000 });
  assert.equal(await service.count(), 0, "red service stays absent during rolling formation");
  report.restart = { hiddenOnRelease: true, hiddenDuringFormation: true, method: "rolling" };
  assert.deepEqual(report.pageErrors, []);
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.error = String(error.stack || error).replace(/[?&]event=[\w-]+/g, "?event=[checking]");
  if (page) report.last = await proof().then(({ driver, pit }) => ({
    phase: driver?.room?.phase, flag: driver?.room?.flag, nativePhase: driver?.race?.phase, s: driver?.s, speed: driver?.speed, pit,
    ownQueue: driver?.room?.restart?.drivers?.find(d => d.id === driver.room.self),
    warmup: driver?.room?.warmup?.drivers?.find(d => d.id === driver.room.self),
  })).catch(() => null);
  process.exitCode = 1;
} finally {
  clearInterval(warmTimer);
  fixture?.terminate();
  await browser?.close();
  await Promise.all([close(game), close(steward)]);
  await writeFile(path.join(release, "red-service-browser-result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
