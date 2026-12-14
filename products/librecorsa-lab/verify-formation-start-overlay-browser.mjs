import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { installManagedPilotGuide, readManagedPilotGuide, setManagedPilotGuide } from "./verify-managed-pilot-guide.mjs";

const [upstream, exactArg, outputArg, ...options] = process.argv.slice(2);
assert(upstream && exactArg && outputArg,
  "Usage: node verify-formation-start-overlay-browser.mjs <upstream> <exact-extract> <output> [--green-only]");
const exact = resolve(exactArg), output = resolve(outputArg), trackId = "rwanda_official_short", opponents = 2;
const greenOnly = options.includes("--green-only");
const candidate = name => import(pathToFileURL(join(exact, name)).href);
const [{ createPreview }, { createRaceControl }, { loadSafetyLayouts }] = await Promise.all([
  candidate("preview.mjs"), candidate("racewall/control.mjs"), candidate("racewall/race-safety.mjs"),
]);
const archiveSha256 = (await readFile(join(exact, ".exact-extracted-sha256"), "utf8")).trim();
assert.match(archiveSha256, /^[a-f0-9]{64}$/);
const web = join(exact, "web"), layout = loadSafetyLayouts(web)[trackId];
assert(layout && layout.length > 5_000);
await mkdir(output, { recursive: true });
const state = join(await mkdtemp(join(tmpdir(), "pitwall-formation-hud-")), "race.json");
const listen = (server, port = 0) => new Promise(done => server.listen(port, "127.0.0.1", () => done(server.address().port)));
const close = server => new Promise(done => server.close(done));
const reserve = createServer(), port = await listen(reserve);
await close(reserve);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: state, publicOrigin: origin });
const app = createPreview(web, { registry }), steward = createPreview(web, { registry, controlOnly: true });
await listen(app, port);
const adminOrigin = `http://127.0.0.1:${await listen(steward)}`;
const { chromium } = createRequire(resolve(upstream, "package.json"))("playwright-core");
const report = { ok: false, archiveSha256, trackId, scope: greenOnly ? "warmup green only" : "native managed solo", errors: [], checkpoints: [] };
const reportPath = join(output, "formation-start-overlay-browser-result.json");
const persist = () => writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
let browser, admin, runner;
const live = async () => {
  const res = await admin.request.get(`${adminOrigin}/api/racecontrol`, { timeout: 5000 });
  try { return (await res.json()).live; } finally { await res.dispose(); }
};
const read = () => runner.evaluate(() => window.__labDrivingState?.());
const own = frame => frame?.drill?.cars.find(car => car.id === "ai_1");
const until = async (fn, label, duration = 35_000) => {
  const expires = Date.now() + duration;
  do {
    const value = await fn();
    if (value) return value;
    await wait(120);
  } while (Date.now() < expires);
  throw new Error(`Timed out: ${label}`);
};
const green = () => runner.getByRole("img", { name: "暖胎圈绿灯", exact: true });
const red = () => runner.getByRole("img", { name: /起跑灯|发车灯|start(?:ing)? lights/i });
const instruction = () => runner.getByText(/按住油门等待灯灭起跑|Hold throttle for lights out/i).and(runner.locator(":visible"));
const shot = name => runner.screenshot({ path: join(output, `${name}.png`), animations: "disabled", timeout: 10_000 });

async function checkpoint(stage, { showGreen, showRed, save = true, check = true } = {}) {
  const snap = { stage, viewport: runner.viewportSize(), green: await green().count(), red: await red().count(),
    waitForLightsOut: await instruction().count() };
  if (snap.red === 1) snap.lampColumns = await red().evaluate(lamps => {
    const icons = lamps.querySelectorAll("i[data-lit]").length;
    const painted = [...lamps.querySelectorAll("span[style]")].filter(node => node.style.backgroundColor).length;
    return icons || painted / 2;
  });
  report.checkpoints.push(snap);
  await persist();
  if (save) await shot(stage);
  console.log(JSON.stringify(snap));
  if (check) checkOverlay(snap, { showGreen, showRed });
  return snap;
}

function checkOverlay(snap, { showGreen, showRed }) {
  if (showGreen !== undefined) assert.equal(snap.green, Number(showGreen), snap.stage + " warmup light");
  assert.equal(snap.red, Number(Boolean(showRed)), snap.stage + " exactly one official five-column overlay when armed");
  if (showRed) assert.equal(snap.lampColumns, 5, snap.stage + " physical lamp columns");
  else assert.equal(snap.waitForLightsOut, 0, snap.stage + " no misleading wait-for-lights-out prompt");
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1240, height: 780 }, locale: "zh-CN" });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-Hans" },
      hud: { preset: "blade", virtualMirror: "always" } }));
  });
  admin = await context.newPage();
  admin.on("pageerror", e => report.errors.push(`Race Control: ${e.message}`));
  await admin.goto(adminOrigin);
  await admin.getByLabel("赛事类型").selectOption("solo");
  assert.equal(await admin.getByLabel("由裁判台管理").isChecked(), true);
  await admin.getByLabel("赛道布局").selectOption(trackId);
  await admin.locator("#aiStart").selectOption("warmup");
  await admin.locator("#aiSkill").fill("10");
  await admin.getByLabel("AI 对手数量").fill(String(opponents));
  await admin.locator("#laps").fill("3");
  await admin.locator("#pitStops").fill("0");
  await admin.locator("#damage").selectOption("off");
  await admin.locator("#name").fill("自己驾驶 · 暖胎发车显示验收");
  await admin.getByRole("button", { name: "发布给车手", exact: true }).click();
  const link = admin.getByRole("link", { name: "打开 AI 测试赛驾驶窗口", exact: true });
  await link.waitFor();
  const href = new URL(await link.getAttribute("href"));
  assert.equal(href.origin, origin, "test uses only the temporary loopback event");
  href.searchParams.set("proof", "1");
  runner = await context.newPage();
  runner.on("pageerror", e => report.errors.push(`Drive: ${e.message}`));
  await installManagedPilotGuide(runner, layout, { mode: "disable" });
  await runner.goto(href.href, { waitUntil: "domcontentloaded" });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000 });
  await runner.keyboard.press("Enter");
  await runner.getByRole("button", { name: "启用驾驶窗口", exact: true }).click();
  await until(async () => { const a = await live(); return a?.drivers?.length === opponents + 1 && a.drivers.every(d => d.ready); }, "driver and two AI ready");
  await admin.locator("#live-start").click();
  await runner.bringToFront();

  await until(async () => (await read())?.drillRoom?.warmup?.stage === "hold", "server waiting to release the warmup", 8_000);
  const heldOverlay = await checkpoint("00-waiting-for-warmup-green", { save: false, check: false });
  const started = await until(async () => {
    const f = await read(); return f?.drillRoom?.pilotId === "ai_1" && f.drillRoom.warmup?.stage === "lap" && own(f)?.grid && f;
  }, "driver sees warmup start");
  const grid = own(started).grid;
  await green().waitFor();
  await checkpoint("01-warmup-green-desktop", { showGreen: true, showRed: false });
  await runner.setViewportSize({ width: 844, height: 390 });
  await green().waitFor();
  await checkpoint("02-warmup-green-landscape", { showGreen: true, showRed: false });
  checkOverlay(heldOverlay, { showGreen: false, showRed: false });

  if (!greenOnly) {
    await setManagedPilotGuide(runner, "warmup", { grid });
    const aligned = await until(async () => {
      const a = await live(); return a?.warmup?.stage === "lap" && a.warmup.canStart && a;
    }, "pilot physically returns to grid and waits for steward", 340_000);
    const driver = aligned.warmup.drivers.find(r => r.id === "ai_1");
    assert(driver?.gridReady && aligned.warmup.drivers.every(r => r.gridReady));
    assert.equal(aligned.elapsedMs, 0, "warmup does not start the scored clock");
    const guide = await readManagedPilotGuide(runner);
    report.parked = { grid, progressM: driver.progress, travelledM: guide.travelled, beforeMarshalArm: true };
    await checkpoint("03-back-on-grid-unarmed-landscape", { showRed: false });
    await runner.setViewportSize({ width: 1240, height: 780 });
    await checkpoint("04-back-on-grid-unarmed-desktop", { showRed: false });

    await setManagedPilotGuide(runner, "disable");
    await admin.locator("#live-warmup-lights").click();
    const arms = await until(async () => {
      const f = await read(); return f?.drillRoom?.warmup?.stage === "lights" && f.drill?.lights > 0 && f;
    }, "race control arms the official standing lights");
    // With no dedicated clutch binding, the original keyboard uses Gear Up (E) as the clutch at a held start.
    await runner.keyboard.down("e");
    await runner.keyboard.down("ArrowUp");
    try {
      await red().first().waitFor();
      await runner.getByRole("status", { name: /已踩住离合器|clutch held/i }).waitFor({ timeout: 2_000 });
      await checkpoint("05-official-start-lights", { showGreen: false, showRed: true, save: false });
      await shot("05-official-start-lights");
      const released = await until(async () => {
        const f = await read(); return f?.drillRoom?.phase === "racing" && f.drill?.phase === "racing" && f;
      }, "lights extinguish and official start is accepted");
      assert(Math.hypot(own(released).pos[0] - own(arms).pos[0], own(released).pos[2] - own(arms).pos[2]) < 3,
        "the driver held position through the red sequence");
      await checkpoint("06-lights-out", { showGreen: false, showRed: false, save: false });
      await runner.keyboard.up("e");
      const launch = await until(async () => { const f = await read(); return own(f)?.speed > 24 && own(f); }, "manual clutch release moves the actual driver");
      assert.equal(launch.grid, grid);
      report.launch = { grid, speedKmh: launch.speed };
      await shot("07-manual-launch");
    } finally {
      await runner.keyboard.up("e");
      await runner.keyboard.up("ArrowUp");
    }
  }
  assert.deepEqual(report.errors, []);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error).replace(/([?&](?:event|token|code)=)[\w-]+/g, "$1[test]");
  if (runner) {
    const frame = await read().catch(() => null);
    report.last = { phase: frame?.drillRoom?.phase, warmup: frame?.drillRoom?.warmup?.stage, pilotId: frame?.drillRoom?.pilotId,
      nativePhase: frame?.drill?.phase, lamps: frame?.drill?.lights, own: own(frame) && { grid: own(frame).grid, speed: own(frame).speed } };
    await shot("failure").catch(() => null);
  }
  process.exitCode = 1;
} finally {
  await persist();
  console.log(JSON.stringify(report));
  await browser?.close();
  app.closeAllConnections();
  steward.closeAllConnections();
  await Promise.all([close(app), close(steward)]);
}
