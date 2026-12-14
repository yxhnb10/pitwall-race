import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { installManagedPilotGuide, setManagedPilotGuide, readManagedPilotGuide } from "./verify-managed-pilot-guide.mjs";

const [, , upstreamArg, exactArg, outputArg, ...args] = process.argv;
assert(upstreamArg && exactArg && outputArg, "Pass upstream, exact extraction, and an evidence folder");
const [upstream, exact, output] = [upstreamArg, exactArg, outputArg].map(p => resolve(p));
const direct = args.includes("--direct");
const includeSafetyCar = !args.includes("--no-sc");
const traceSc = args.includes("--trace-sc");
const scOnly = args.includes("--sc-only");
const finishOnly = args.includes("--finish-only");
assert(!finishOnly || (!includeSafetyCar && !scOnly));
const pitStops = finishOnly ? 0 : 1;
const scClearTimeout = Number(args.find(a => a.startsWith("--sc-clear-timeout="))?.split("=")[1] ?? 100_000);
const laps = Number(args.find(a => a.startsWith("--laps="))?.slice(7) ?? (includeSafetyCar ? 3 : 2));
assert(Number.isInteger(laps) && laps >= (includeSafetyCar ? 3 : 1) && laps <= 4, "Leave enough laps for the early safety car and a normal finish");
const trackId = "sepang_practice", opponents = 2, count = opponents + 1;
const file = name => import(pathToFileURL(join(exact, name)).href);
const diagnosticKey = "pitwall.qa.safety-car-gate-observer", gateTrace = [];
if (traceSc) {
  const target = pathToFileURL(join(exact, "racewall/safety-car.mjs")).href;
  const hook = `globalThis[Symbol.for(${JSON.stringify(diagnosticKey)})]?.(room, driver, prev, sample, { age, ds, limit, plausible, forwardOnRoad, prevOnRoad: prev && roadSample(layout, prev), sampleOnRoad: roadSample(layout, sample) });`;
  const pattern = /(^  const forwardOnRoad = .*;\r?\n)/m;
  registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    const source = Buffer.from(loaded.source).toString();
    assert(pattern.test(source), "diagnostic hook must wrap actual gate observation");
    return { ...loaded, source: source.replace(pattern, `$1  ${hook}\n`) };
  } });
  globalThis[Symbol.for(diagnosticKey)] = (room, driver, prev, sample, check) => {
    if (!prev || gateTrace.length >= 7000 || ![prev, sample].some(p => p.s < 65 || p.s > room.length - 65)) return;
    if (!room.sc || !["enter", "parked"].includes(room.sc.route)) return;
    const pick = p => ({ t: p.t, s: p.s, pos: p.pos, pit: p.pit, speed: p.speed });
    gateTrace.push({ driver: driver.id, lap: driver.progress?.laps, prev: pick(prev), current: pick(sample),
      ...check, releaseAt: room.sc.releaseAt, restartLeader: room.sc.restartLeader,
      lineBefore: room.sc.observed.get(driver.id)?.line ?? null, cleared: room.sc.cleared.has(driver.id) });
  };
}
const [{ createPreview }, { createRaceControl }, { loadSafetyLayouts }, { trackMiniLayout }] = await Promise.all([
  file("preview.mjs"), file("racewall/control.mjs"), file("racewall/race-safety.mjs"), file("racewall/live-timing.mjs"),
]);
const wire = createRequire(import.meta.url)(join(exact, "race-runtime.cjs"));
const { chromium } = createRequire(join(upstream, "package.json"))("playwright-core");
const web = join(exact, "web"), layout = loadSafetyLayouts(web)[trackId];
assert(layout && layout.serviceBoxes.length >= count);
const miniEdges = trackMiniLayout(layout).edgesM;
await mkdir(output, { recursive: true });
const stateDir = await mkdtemp(join(tmpdir(), "pitwall-managed-pilot-race-"));
const state = join(stateDir, "race.json");
const listen = (server, port = 0) => new Promise(done => server.listen(port, "127.0.0.1", () => done(server.address().port)));
const close = server => new Promise(done => server.close(done));
const reserve = createServer(), port = await listen(reserve);
await close(reserve);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: state, publicOrigin: origin });
const game = createPreview(web, { registry }), steward = createPreview(web, { registry, controlOnly: true });
await listen(game, port);
const stewardOrigin = `http://127.0.0.1:${await listen(steward)}`;
const api = `${stewardOrigin}/api/racecontrol`;
const path = join(output, "managed-pilot-race-result.json");
const archiveSha256 = (await readFile(join(exact, ".exact-extracted-sha256"), "utf8")).trim();
assert.match(archiveSha256, /^[a-f0-9]{64}$/);
const report = { ok: false, exact, archiveSha256, origin, requirements: { trackId, laps, opponents, mandatoryStops: pitStops, warmup: !direct, safetyCar: includeSafetyCar, finishOnly },
  nativeControls: "keyboard clutch launch + virtual gamepad axes, unmodified native simulation, real relay clock and finish", errors: [], steps: [] };
let browser, runner, admin, watch, lastLogAt = 0, watchStatus, watchMessages = 0, maxPilotSpeed = 0;
const trackFlags = new Set();
const scTransitions = report.safetyCarWatchTransitions = [];
const raw = () => runner.evaluate(() => window.__labDrivingState?.());
const read = async () => {
  const response = await admin.request.get(api, { timeout: 4500 });
  try { return await response.json(); } finally { await response.dispose(); }
};
const live = () => read().then(r => r.live);
const own = r => r?.drivers?.find(d => d.id === "ai_1");
const ownPose = r => r?.drill?.cars?.find(d => d.id === "ai_1");
const proof = () => writeFile(path, JSON.stringify(report, null, 2) + "\n");

async function milestone(name, details = {}) {
  const current = await live();
  report.steps.push({ name, at: new Date().toISOString(), phase: current?.phase, flag: current?.flag,
    lap: own(current)?.lap, elapsedMs: current?.elapsedMs, ...details });
  await proof();
  console.log(JSON.stringify(report.steps.at(-1)));
}

async function until(fn, label, timeout = 32_000, log = false) {
  const deadline = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    if (log && runner && Date.now() - lastLogAt > 15_000) {
      lastLogAt = Date.now();
      const [frame, control, driver] = await Promise.all([raw(), live(), readManagedPilotGuide(runner)]);
      const car = ownPose(frame), me = own(control);
      maxPilotSpeed = Math.max(maxPilotSpeed, car?.speed ?? 0);
      const sc = control?.safetyCar;
      console.log(JSON.stringify({ waiting: label, phase: control?.phase, flag: control?.flag, lap: me?.lap,
        sc: sc && { phase: sc.phase, route: sc.route, s: sc.pose?.s, canCallIn: sc.canCallIn, leader: sc.leader },
        s: car?.s, speed: car?.speed, progress: me?.countedDistM, pit: frame?.pitLane?.active, guide: driver }));
    }
    await delay(120);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

async function shot(name) {
  await runner.screenshot({ path: join(output, name + ".png"), animations: "disabled", timeout: 25_000 });
}

function monitor(watchCode) {
  assert(/^[-\w]{16}$/.test(watchCode));
  watch = new wire.WebSocket(`${origin.replace(/^http/, "ws")}/api/race-broadcast?code=${watchCode}`, { origin });
  watch.on("error", e => report.errors.push(`watch: ${e.message}`));
  watch.on("message", (data, binary) => {
    if (binary) return;
    const f = JSON.parse(data.toString());
    if (f.type !== "timing") return;
    watchMessages++;
    watchStatus = f;
    for (const zone of f.zones ?? []) trackFlags.add(zone.flag);
    if (includeSafetyCar && (f.safetyCar || scTransitions.length && scTransitions.at(-1)?.phase)) {
      const sc = f.safetyCar;
      const entry = { flag: f.flag, phase: sc?.phase ?? null, route: sc?.route ?? null,
        lights: sc?.lights ?? null, at: f.serverTime, s: sc?.pose?.s, releaseAt: sc?.releaseAt,
        driverCleared: sc?.drivers?.find(row => row.id === "ai_1")?.cleared === true };
      const last = scTransitions.at(-1);
      if (!last || ["flag", "phase", "route", "lights", "driverCleared"].some(k => last[k] !== entry[k])) scTransitions.push(entry);
    }
  });
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
    "--ignore-gpu-blocklist", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const c = await browser.newContext({ viewport: { width: 1240, height: 780 } });
  await c.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-CN" },
      hud: { preset: "blade", virtualMirror: "always" } }));
  });
  admin = await c.newPage();
  admin.on("pageerror", e => report.errors.push(`control: ${e.message}`));
  await admin.goto(stewardOrigin);
  await admin.getByLabel("赛事类型").selectOption("solo");
  assert(await admin.getByLabel("由裁判台管理").isChecked());
  await admin.getByLabel("赛道布局").selectOption(trackId);
  await admin.locator("#aiStart").selectOption(direct ? "direct" : "warmup");
  await admin.locator("#aiSkill").fill("10");
  await admin.getByLabel("AI 对手数量").fill(String(opponents));
  await admin.locator("#laps").fill(String(laps));
  await admin.locator("#pitStops").fill(String(pitStops));
  await admin.locator("#damage").selectOption("off");
  await admin.locator("#name").fill("自己驾驶 · 完整正赛验收");
  await admin.getByRole("button", { name: "发布给车手", exact: true }).click();
  const link = admin.getByRole("link", { name: "打开 AI 测试赛驾驶窗口", exact: true });
  await link.waitFor();
  const href = new URL(await link.getAttribute("href"));
  assert.equal(href.origin, origin, "isolated test only");
  href.searchParams.set("proof", "1");
  href.searchParams.set("pitQa", "1");
  const published = await read();
  assert(published.event.preset.managedSolo && published.event.preset.race.pitStops === pitStops);
  monitor(published.watchCode);
  runner = await c.newPage();
  runner.on("pageerror", e => report.errors.push(`driver: ${e.message}`));
  await installManagedPilotGuide(runner, layout, { mode: "disable" });
  await runner.goto(href.href, { waitUntil: "domcontentloaded" });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000 });
  await runner.keyboard.press("Enter");
  await runner.getByRole("button", { name: "启用驾驶窗口", exact: true }).click();
  await until(async () => (await live())?.drivers?.length === count && (await live()).drivers.every(d => d.ready), "native driver lobby ready");
  await milestone("候场与独立观赛连接", { drivers: count, watch: watchMessages > 0 });
  await admin.locator("#live-start").click();
  await runner.bringToFront();
  const staging = await until(async () => { const a = await live(); return a?.raceId && own(a)?.grid && a.phase === "grid" ? a : false; }, "grid assignment");
  const grid = own(staging).grid;
  const go = { grid, maxSpeed: 54, paceScale: .73 };
  assert.equal(staging.pilotId, "ai_1");
  if (!direct) {
    await until(async () => (await live())?.warmup?.stage === "lap", "warmup green");
    await setManagedPilotGuide(runner, "warmup", { grid });
    const linedUp = await until(async () => { const a = await live(); return a?.warmup?.canStart && a; }, "all real cars returned to grid", 340_000, true);
    assert.equal(linedUp.elapsedMs, 0, "warmup is unscored");
    await milestone("完整暖胎圈与发车格就位", { grid, ready: linedUp.warmup.drivers.filter(d => d.gridReady).length });
    await setManagedPilotGuide(runner, "disable");
    await admin.locator("#live-warmup-lights").click();
  }
  assert.equal(await runner.locator(".race-pylon,.ai-drill-straps,.broadcast-cockpit:not(.pitwall-driver-halo)").count(), 0,
    "spectator overlays stay off the driver's screen");
  assert.equal(await runner.locator(".broadcast-cockpit").count(), 1);
  assert(await runner.locator("[data-pitwall-halo-tcam] .pitwall-driver-halo").isVisible(), "T-Cam retains the driver's own Halo");
  const held = await until(async () => { const f = await raw(); return f?.drillRoom?.phase === "grid" && f.drill?.lights > 0 && f; }, "real start lights");
  // Default bindings use the upshift paddle as the launch clutch.
  await runner.keyboard.down("e");
  await runner.keyboard.down("ArrowUp");
  try {
    const green = await until(async () => { const f = await raw(); return f?.drillRoom?.phase === "racing" && f.drill?.phase === "racing" && f; }, "all lights extinguish");
    assert(Math.hypot(ownPose(green).pos[0] - ownPose(held).pos[0], ownPose(green).pos[2] - ownPose(held).pos[2]) < 3, "no motion through the red lights");
    await runner.keyboard.up("e");
    const launch = await until(async () => { const f = await raw(); return ownPose(f)?.speed > 24 && f; }, "pilot drives on clutch release");
    assert.equal(ownPose(launch).grid, grid);
    await milestone("红灯与手动离合起步", { grid, speedKmh: ownPose(launch).speed });
  } finally { await runner.keyboard.up("e"); await runner.keyboard.up("ArrowUp"); }
  await setManagedPilotGuide(runner, "track", go);

  // Give the SC a chance to merge on the first approach. A yellow SC banner
  // appears during deployment, before the recall button becomes operable.
  if (includeSafetyCar) {
    await admin.locator("#live-sc-deploy").click();
    await until(async () => (await live())?.flag === "sc", "real SC deployed");
    await setManagedPilotGuide(runner, "sc-follow", go);
    await runner.locator('[data-pilot-native-flag="caution"]').filter({ hasText: /^安全车/ }).waitFor();
    const recall = await until(async () => {
      const a = await live(), sc = a?.safetyCar;
      return sc?.canCallIn && sc.route === "track" && sc;
    }, "SC physically merges and becomes eligible for recall", 250_000, true);
    assert.equal(recall.lights, "amber");
    await milestone("实体安全车从维修区并入主赛道", { route: recall.route, lights: recall.lights, queued: recall.queued, total: recall.total });
    await admin.locator("#live-sc-in").click();
    const recalled = await until(() => scTransitions.find(f => f.phase === "in-this-lap" && f.route === "track"), "Watch observes Race Control recall");
    assert.equal(recalled.lights, "off");
    await milestone("实体安全车出动并收到召回指令", { callInOnRoad: true, queuedAtCallIn: recall.queued });
    const entered = await until(() => scTransitions.find(f => f.route === "enter" && f.flag === "sc"), "Watch sees actual SC pit-branch entry", 360_000, true);
    await milestone("安全车实际驶进维修区入口", { watchAt: entered.at, lights: entered.lights });
    const released = await until(() => scTransitions.find(f => f.flag === "green" && f.phase === "restart"), "SC green after pit entrance and restart timing line", 100_000, true);
    assert(scTransitions.indexOf(entered) < scTransitions.indexOf(released));
    assert(Number.isFinite(released.releaseAt));
    await milestone("领跑车过控制线后恢复全场绿旗", { releaseAt: released.releaseAt });
    await until(async () => { const a = await live(); return a?.flag === "green" && !a.safetyCar; }, "SC fully cleared after the field crosses the control line", scClearTimeout, true);
    await setManagedPilotGuide(runner, "track", go);
    await milestone("安全车恢复绿旗及全车阵通过控制线", { releaseAt: released.releaseAt });
  }

  // The route helper walks the real car off the marked asphalt and stops it; the room, not the test, chooses the signal.
  if (!scOnly) {
  if (!finishOnly) {
  await until(async () => Number(ownPose(await raw())?.s) > 150, "pilot driving on the scored lap", 45_000, true);
  await setManagedPilotGuide(runner, "offrun", go);
  const incident = await until(async () => {
    const [a, f] = await Promise.all([live(), raw()]);
    const sector = miniEdges.findIndex(edge => edge > ownPose(f)?.s);
    const z = a?.zones?.find(z => z.minisector === sector && z.flag === "yellow");
    return z && { a, z };
  },
    "native local yellow after leaving the track", 75_000, true);
  const { a: authority, z: sector } = incident;
  await until(() => watchStatus?.zones?.some(z => z.flag === sector.flag && z.minisector === sector.minisector), "same local yellow on Watch");
  assert(authority.panelSignals?.some(signal => signal.flag === sector.flag));
  await runner.locator('[data-pilot-native-flag="caution"]').filter({ hasText: /单黄旗/ }).waitFor({ timeout: 6000 });
  await shot("local-yellow");
  await milestone("驾驶 HUD、观赛及灯板指令收到同一区段单黄", { minisector: sector.minisector, localFlag: sector.flag, lampPixelsChecked: false });
  await setManagedPilotGuide(runner, "track", go);
  await until(async () => { const a = await live(); return !a?.zones?.length && ownPose(await raw())?.speed > 35; }, "incident clears on real return", 60_000, true);

  await admin.locator("#live-vsc").click();
  await setManagedPilotGuide(runner, "neutral", { grid, maxSpeed: 29 });
  await until(async () => { const a = await live(); return a?.flag === "vsc" && Number.isFinite(own(a)?.vscDeltaS); }, "VSC and driver measured Delta");
  await runner.locator('[data-pilot-native-flag="caution"]').filter({ hasText: /虚拟安全车/ }).waitFor();
  await admin.locator("#live-green").click();
  await until(async () => (await live())?.flag === "green", "VSC returns to green");
  await milestone("VSC 实时 Delta 与绿旗恢复");

  await setManagedPilotGuide(runner, "pit", go);
  const stopped = await until(async () => { const a = await raw(), p = ownPose(a); return p?.pitWork && p.speed < 4 && p; }, "car stops and the native pit crew services the assigned box", 330_000, true);
  await shot("native-pit-service");
  const credited = await until(async () => { const a = await live(); return own(a)?.completedPitStops === 1 && a; }, "server credits the physically completed mandatory stop", 60_000, true);
  await milestone("进站限速、车位作业、强制进站记账", { serviceSpeed: stopped.speed, completedPitStops: own(credited).completedPitStops });
  await until(() => (watchStatus?.drivers ?? []).find(d => d.id === "ai_1" && d.pitTiming?.finishedAt && d.pitTiming?.laneMs > 0),
    "Watch measures actual limiter entry-to-exit", 90_000, true);
  await setManagedPilotGuide(runner, "track", go);
  await milestone("自然出站及观众计时");
  }

  const done = await until(async () => { const a = await live(); return a?.phase === "finished" && a.results && a; },
    "real checkered crossing and automatic classification", 360_000, true);
  const result = done.results.rows?.find(r => r.peer === "ai_1" || r.id === "ai_1");
  assert(result && !result.dnf && !result.dq && result.laps === laps && Number.isFinite(result.timeS), "native pilot completes actual laps and is classified");
  assert((own(done)?.completedPitStops ?? 0) >= pitStops);
  assert.deepEqual(report.errors, []);
  await shot("finish-classification");
  assert.equal(result.completedPitStops ?? 0, pitStops);
  assert.equal(result.pitStopPenaltyS ?? 0, 0);
  const archive = JSON.parse(await readFile(state + ".solo.json", "utf8"));
  assert.deepEqual(archive.results.rows.find(r => r.peer === "ai_1"), result);
  await milestone("格子旗、自动结算、独立赛果归档", { position: result.position, timeS: result.timeS, laps: result.laps, archive: true });
  Object.assign(report, { ok: true, finish: result, watchMessages, nativeTrackFlags: [...trackFlags], maxPilotSpeed });
  } else Object.assign(report, { ok: true, trackFlags: [...trackFlags], watchMessages, scope: "safety-car only" });
} catch (error) {
  report.failure = String(error.stack ?? error);
  if (runner) {
    try { const f = await raw(); report.lastDriver = { phase: f?.phase, own: ownPose(f), guide: await readManagedPilotGuide(runner) }; } catch {}
    try { await shot("failure-scene"); } catch {}
  }
  if (admin) {
    try { const a = await live(); report.lastRace = { phase: a?.phase, flag: a?.flag, own: own(a), warmup: a?.warmup, safetyCar: a?.safetyCar, zones: a?.zones, results: a?.results }; } catch {}
  }
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (traceSc) await writeFile(join(output, "sc-gate-trace.json"), JSON.stringify(gateTrace, null, 2) + "\n");
  await proof();
  watch?.terminate();
  await browser?.close();
  game.closeAllConnections(); steward.closeAllConnections();
  await Promise.all([close(game), close(steward)]);
  if (report.ok) {
    const validated = await realpath(stateDir), parent = await realpath(tmpdir());
    assert.equal(dirname(validated), parent);
    assert(basename(validated).startsWith("pitwall-managed-pilot-race-"));
    await rm(validated, { recursive: true });
  }
  else console.log(JSON.stringify({ isolatedFixture: stateDir, result: path }));
}
