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
const baseline = process.argv.includes("--baseline");
if (!upstream || !releaseArg) throw Error("Usage: node verify-voluntary-pit-browser.mjs <upstream> <release> [--baseline]");
const release = path.resolve(releaseArg), web = path.join(release, "web");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const trackId = "rwanda_official_short", layout = loadSafetyLayouts(web)[trackId], expectedPitKmh = 80;
if (!baseline) assert.equal(layout.pitKmh, expectedPitKmh);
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
const report = { ok: false, baseline, localOnly: true, realDriverPages: 1, companionSeat: "authored warmup telemetry fixture",
  trackId, pageErrors: [] };
let browser, page, fixture, warmTimer;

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
    const now = Date.now(), progress = Math.min(layout.length, (now - releaseAt) * .048);
    const parked = progress <= 0 || progress >= layout.length;
    const pose = parked ? { trackS: slot.s, pos: [slot.x, slot.y, slot.z], yaw: slot.yawRad } : road(slot.s + progress);
    const packet = { peerId: id, name: "Pit QA partner", driverCode: "FIX", teamColorHex: "#cfff24", vehicle: "lc26", trackId,
      timestampMs: now, seq: ++seq, pos: pose.pos, quat: [0, Math.sin(pose.yaw / 2), 0, Math.cos(pose.yaw / 2)],
      linVel: [0, 0, 0], angVel: [0, 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0],
      throttle: parked ? 0 : .35, brake: 0, trackS: pose.trackS, speedKmh: parked ? 0 : 172.8,
      race: { id: raceId, dist: pose.trackS - layout.length, fin: null, best: null } };
    fixture.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
  }, 340);
}

const proof = () => page.evaluate(() => ({ driver: window.__labDrivingState?.(), pit: window.__labPitState?.() }));
async function place(spec) {
  assert(await page.evaluate(value => window.__labPitPlace?.(value) === true, spec), "loopback fixture placement accepted: " + spec.kind);
}
const button = (name) => page.getByRole("button", { name, exact: true });
try {
  const p = await command("publish", { preset: { ...defaults, trackId, name: "Pit voluntary native QA",
    race: { ...defaults.race, laps: 3, pitStops: 0 } } });
  assert.equal(p.event.preset.race.pitStops, 0);
  report.raceRules = { requiredStops: 0, mode: p.event.preset.mode, sessionType: p.event.preset.sessionType };
  browser = await chromium.launch({ channel: "chrome", headless: true, args: [
    "--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  ] });
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", error => report.pageErrors.push(error.message));
  page.on("requestfailed", request => {
    if (/\/(?:api\/|tracks\/)/.test(new URL(request.url()).pathname)) {
      (report.failedRequests ??= []).push({ path: new URL(request.url()).pathname, detail: request.failure()?.errorText });
    }
  });
  page.setDefaultTimeout(45000);
  await page.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  await page.bringToFront();
  await page.goto(origin + "/drive/?" + new URLSearchParams({ proof: "1", pitQa: "1", event: p.event.code }),
    { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const state = window.__labDrivingState?.();
    return state?.assetsReady && state.assetStatus?.originalTrack;
  }, null, { timeout: 105000, polling: 200 });
  await page.waitForFunction(() => typeof window.__labPitPlace === "function" && typeof window.__labPitState === "function");
  if (!await page.locator("[data-title-menu]").isVisible()) await page.keyboard.press("Enter");
  await page.getByLabel("参赛车手名").fill("Pit stop driver");
  console.log("Native pit QA scene and real circuit loaded");
  await button("进入候场").click();
  await page.waitForFunction(() => window.__labDrivingState?.()?.roomOnline);
  await button("准备发车").click();
  await button("取消准备").waitFor();
  const partner = await seat(p.event.code);
  await until(async () => (await state()).live.drivers.filter(d => d.ready).length === 2, "the real driver and warmup helper are ready");
  const warm = (await command("live-start")).live;
  const order = warm.warmup.drivers.find(d => d.id === partner).order;
  fixtureWarmup(partner, warm.warmup.releaseAt, warm.raceId, layout.grid[order - 1]);
  await page.waitForFunction(() => window.__labDrivingState?.()?.room?.warmup?.stage === "lap");
  assert(await page.evaluate(() => window.__labWarmupAutomation?.("guide") === true));
  console.log("Native driver following the approved warmup, 0 required pit stops");
  await page.waitForFunction(() => window.__labWarmupAutomation?.("park", { ahead: 0, across: 0 }) === true,
    null, { timeout: 360000, polling: "raf" });
  await page.keyboard.down("ArrowDown");
  try {
    await until(async () => (await state()).live.warmup?.canStart === true, "both cars stop in their original boxes", 20000);
    await command("live-warmup-lights");
    await page.waitForFunction(() => {
      const s = window.__labDrivingState?.();
      return s?.room?.phase === "racing" && s.room.flag === "green" && s.race?.phase === "racing";
    });
  } finally { await page.keyboard.up("ArrowDown"); }
  clearInterval(warmTimer);
  const initial = await proof();
  const assigned = initial.driver.pitBox.assignment;
  assert.equal(assigned.index, 0);
  assert.equal(initial.driver.pitBox.boxes.length, 24);
  assert.equal(typeof initial.pit.enabled, "boolean");
  report.initial = { requiredStops: initial.pit.pit?.stopsRequired ?? 0, physicsPitEnabled: initial.pit.enabled,
    initialCompound: initial.pit.compound, assignedBox: assigned.number };

  // Place just behind the painted start line and drive across it with the
  // real rigid body. The baseline can be observed anywhere inside the zone.
  const laneM = baseline ? initial.pit.limitStartM + 38 : initial.pit.limitStartM - 7;
  await place({ kind: "lane", laneM, offsetM: 0, speedMs: baseline ? 18 : 12 });
  if (!baseline) {
    await page.waitForFunction(() => {
      const p = window.__labPitState?.(), s = window.__labDrivingState?.();
      return p?.lane?.inLimitZone === false && s?.limiterMs == null && !p.pit?.limiterAuto;
    }, null, { timeout: 5000 });
    const before = await proof();
    assert(before.pit.lane.laneM < before.pit.limitStartM);
    report.entryBoundary = { beforeLaneM: before.pit.lane.laneM, lineLaneM: before.pit.limitStartM, autoBefore: false };
  }
  await page.waitForFunction(expectDisabled => {
    const pit = window.__labPitState?.(), s = window.__labDrivingState?.();
    return pit?.lane?.inLimitZone === true && s?.pitBox?.marked?.visible === true &&
      (expectDisabled ? !pit.enabled && s.limiterMs == null : pit.pit?.limiterAuto === true && Number.isFinite(s.limiterMs));
  }, baseline, { timeout: 7000 });
  const lane = await proof();
  assert(lane.pit.lane.inLimitZone);
  assert(lane.driver.pitBox.marked?.visible);
  report.lane = { realTrackInLimitZone: true, limiterMs: lane.driver.limiterMs, marker: lane.driver.pitBox.marked.index };
  assert.equal(lane.driver.pitBox.marked.index, assigned.index);
  if (baseline) {
    assert(!lane.pit.enabled && !lane.pit.pit && lane.driver.limiterMs == null,
      "baseline driver enters the real limit zone but gets no automatic limiter or pit telemetry");
    await place({ kind: "box", index: assigned.index });
    await delay(3200);
    const disabled = await proof();
    assert(disabled.pit.lane && disabled.pit.pit == null && !disabled.pit.controlsLocked);
    assert.equal(disabled.pit.compound, initial.pit.compound);
    report.assignedBoxWithNoService = true;
    report.ok = true;
  } else {
    assert.equal(lane.pit.enabled, true);
    assert.equal(lane.pit.pit.stopsRequired, 0);
    assert.equal(lane.pit.pit.limiterAuto, true);
    const measuredPitKmh = Math.round(lane.driver.limiterMs * 3.6);
    assert.equal(measuredPitKmh, expectedPitKmh);
    assert(lane.pit.lane.laneM >= lane.pit.limitStartM);
    Object.assign(report.entryBoundary, { afterLaneM: lane.pit.lane.laneM, autoAfter: true, limitKmh: measuredPitKmh });
    await page.keyboard.down("ArrowUp");
    try {
      await page.waitForFunction(limit => {
        const pit = window.__labPitState?.(), s = window.__labDrivingState?.();
        const kmh = Math.abs(s?.speed) * 3.6;
        return pit?.lane?.inLimitZone && kmh >= limit - 3 && kmh <= limit + 2;
      }, expectedPitKmh, { timeout: 8500 });
      await page.waitForTimeout(550);
      const limited = await proof();
      assert(limited.pit.lane?.inLimitZone && limited.pit.pit?.limiterAuto);
      report.lane.actualKmhUnderThrottle = Math.abs(limited.driver.speed) * 3.6;
      assert(report.lane.actualKmhUnderThrottle >= expectedPitKmh - 3 &&
        report.lane.actualKmhUnderThrottle <= expectedPitKmh + 2, "full throttle must stay close to the 80 km/h cap");
    } finally { await page.keyboard.up("ArrowUp"); }

    const compound = initial.pit.compound === "hard" ? "medium" : "hard";
    assert(await page.evaluate(wish => window.__labPitPlan?.(wish) === true, compound));
    await place({ kind: "box", index: assigned.index + 7 });
    await delay(1000);
    const wrong = await proof();
    assert(wrong.pit.lane?.inLimitZone);
    assert.equal(wrong.pit.controlsLocked, false);
    assert.equal(wrong.pit.pit.stopsMade, 0);
    assert.notEqual(wrong.pit.pit.phase, "servicing");
    assert.equal(wrong.pit.compound, initial.pit.compound);
    report.otherBoxIgnored = true;

    await place({ kind: "box", index: assigned.index });
    await page.waitForFunction(() => {
      const p = window.__labPitState?.();
      return p?.pit?.phase === "servicing" && p.controlsLocked;
    }, null, { timeout: 8500 });
    const service = await proof();
    assert.equal(service.pit.pit.stopsRequired, 0);
    assert.equal(service.pit.pit.boxIndex, assigned.index);
    await page.waitForFunction(desired => {
      const p = window.__labPitState?.();
      return p?.pit?.stopsMade === 1 && p.compound === desired && !p.controlsLocked;
    }, compound, { timeout: 12500 });
    const released = await proof();
    assert(released.pit.wear.every(wear => wear >= 0 && wear < .3));
    assert.equal(released.pit.pit.limiterAuto, true, "the speed limit survives the tyre release while in the lane");
    await delay(500);
    assert.equal((await proof()).pit.pit.stopsMade, 1, "same box visit cannot count twice");
    report.service = { phase: service.pit.pit.phase, crewLockedControls: true, boxIndex: assigned.index,
      requestedCompound: compound, fittedCompound: released.pit.compound, freshWearPct: released.pit.wear, voluntaryStopsMade: 1 };

    await place({ kind: "lane", laneM: released.pit.limitEndM - 7, speedMs: 12 });
    await page.waitForFunction(() => {
      const p = window.__labPitState?.();
      return p?.lane?.inLimitZone === true && p.pit?.limiterAuto === true;
    }, null, { timeout: 5000 });
    const beforeExit = await proof();
    assert(beforeExit.pit.lane.laneM < beforeExit.pit.limitEndM);
    await page.waitForFunction(() => {
      const p = window.__labPitState?.(), s = window.__labDrivingState?.();
      return p?.lane?.inLimitZone === false && p.lane.laneM >= p.limitEndM && !p.pit?.limiterAuto && s?.limiterMs == null;
    }, null, { timeout: 8000 });
    const afterExit = await proof();
    report.exitBoundary = { beforeLaneM: beforeExit.pit.lane.laneM, afterLaneM: afterExit.pit.lane.laneM, lineLaneM: afterExit.pit.limitEndM,
      autoBefore: true, autoAfter: false };
    await place({ kind: "track", s: (layout.exitS + 110) % layout.length, speedMs: 21 });
    await page.waitForFunction(() => {
      const p = window.__labPitState?.(), s = window.__labDrivingState?.();
      return p?.pit?.phase === "track" && !p.lane && !p.pit.limiterAuto && s?.limiterMs == null;
    }, null, { timeout: 7500 });
    report.exit = { released: true, automaticLimiterOff: true, stopsMade: (await proof()).pit.pit.stopsMade };
    report.ok = true;
  }
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.ok = false;
  report.error = String(error.stack || error).replace(/[?&]event=[\w-]+/g, "?event=[checking]");
  if (page) report.last = await proof().then(({ driver, pit }) => ({
    phase: driver?.room?.phase, flag: driver?.room?.flag, nativePhase: driver?.race?.phase,
    s: driver?.s, speed: driver?.speed, pit,
    warmup: driver?.room?.warmup?.drivers?.find(d => d.id === driver.room.self),
    placement: driver?.position, box: driver?.pitBox?.assignment, assets: driver?.assetStatus,
  })).catch(() => null);
  if (page) report.screenText = await page.locator("body").innerText({ timeout: 2500 }).then(s => s.slice(-1800)).catch(() => null);
  process.exitCode = 1;
} finally {
  clearInterval(warmTimer);
  fixture?.terminate();
  await browser?.close();
  await Promise.all([close(game), close(steward)]);
  const file = path.join(release, baseline ? "voluntary-pit-before-browser-result.json" : "voluntary-pit-browser-result.json");
  await writeFile(file, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
