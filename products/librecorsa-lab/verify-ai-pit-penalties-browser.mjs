import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [upstream, release, destination, extracted] = process.argv.slice(2);
const product = resolve(extracted ?? fileURLToPath(new URL(".", import.meta.url)));
const linked = id => import(pathToFileURL(join(product, id)));
const [{ createPreview }, { createRaceControl }, { loadSafetyLayouts, inPit }, { inServiceBox }] = await Promise.all([
  linked("preview.mjs"), linked("racewall/control.mjs"), linked("racewall/race-safety.mjs"), linked("racewall/steward-penalties.mjs"),
]);
const { chromium } = createRequire(resolve(upstream, "package.json"))("playwright-core");
const web = resolve(release, "web"), trackId = "rwanda_official_short", layout = loadSafetyLayouts(web)[trackId];
const evidence = resolve(destination ?? release);
const tmp = await mkdtemp(join(tmpdir(), "pitwall-ai-penalty-browser-"));
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const reserve = createServer(), port = await listen(reserve);
await close(reserve);
const origin = `http://127.0.0.1:${port}`, registry = createRaceControl({ file: join(tmp, "race.json"), publicOrigin: origin });
const game = createPreview(web, { registry }), control = createPreview(web, { registry, controlOnly: true });
await listen(game, port);
const controlOrigin = `http://127.0.0.1:${await listen(control)}`;
await mkdir(evidence, { recursive: true });
const report = { ok: false, trackId, practice: false, errors: [] };
let browser, driver, steward;
async function live() {
  const response = await steward.request.get(controlOrigin + "/api/racecontrol");
  try { assert(response.ok()); return (await response.json()).live; } finally { await response.dispose(); }
}
const native = () => driver.evaluate(() => window.__labDrivingState?.()?.drill ?? null);
async function until(test, label, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await test();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw Error(`Timed out: ${label}`);
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
    "--ignore-gpu-blocklist", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 880 } });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  steward = await context.newPage();
  steward.on("pageerror", e => report.errors.push(e.message));
  await steward.goto(controlOrigin);
  await steward.locator("#mode").selectOption("drill");
  await steward.locator("#aiStart").selectOption("direct");
  await steward.locator("#name").fill("AI · 维修区判罚验收");
  await steward.getByLabel("赛道布局").selectOption(trackId);
  await steward.locator("#opponents").fill("2");
  await steward.locator("#laps").fill("8");
  await steward.locator("#pitStops").fill("1");
  await steward.locator("#damage").selectOption("off");
  await steward.locator("#publish").click();
  const link = steward.getByRole("link", { name: /打开 AI 演练运行窗口/ });
  await link.waitFor();
  const drive = new URL(await link.getAttribute("href"));
  drive.searchParams.set("proof", "1");
  driver = await context.newPage();
  driver.on("pageerror", e => report.errors.push(e.message));
  await driver.bringToFront();
  await driver.goto(drive.href);
  await driver.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 95_000 });
  await driver.keyboard.press("Enter");
  await driver.getByRole("button", { name: "启用观赛窗口", exact: true }).click();
  await until(() => steward.locator("#live-start").isEnabled(), "ready AI test field");
  await steward.locator("#live-start").click();
  await until(async () => (await live())?.phase === "racing", "real green flag");
  const issue = async (driver, kind) => {
    const active = steward.locator("#penalty-kind").locator(`option[value="${kind}"]`);
    assert.equal(await active.isDisabled(), false, "Race Control can choose physical penalties in AI mode");
    await steward.locator("#penalty-driver").selectOption(driver);
    await steward.locator("#penalty-kind").selectOption(kind);
    await steward.locator("#penalty-reason").fill("程序及实车轨迹验收");
    await steward.locator("#live-penalty").click();
    await until(async () => (await live())?.penalties.some(x => x.driver === driver && x.kind === kind), "authority accepted the UI decision");
  };
  await issue("ai_1", "drive-through");
  await issue("ai_2", "stop-go");
  const motion = { dtNoStop: 0, slotDwell: 0, maxDriveKmh: 0, maxStopKmh: 0, minLaneSeparationM: null, nativeSamples: 0 };
  let displayDwell = null;
  await until(async () => {
    const official = await live(), actual = await native();
    if (!official || !actual) return false;
    const running = official.penalties;
    const [a, b] = actual.cars;
    assert.equal(a.id, "ai_1"); assert.equal(b.id, "ai_2");
    motion.nativeSamples++;
    const ma = inPit(layout, a.pos, a.s), mb = inPit(layout, b.pos, b.s);
    if (ma !== null && mb !== null) {
      const gap = Math.hypot(...a.pos.map((value, index) => value - b.pos[index]));
      motion.minLaneSeparationM = Math.min(motion.minLaneSeparationM ?? Infinity, gap);
    }
    const dt = running.find(p => p.driver === a.id), sg = running.find(p => p.driver === b.id);
    if (dt?.status === "serving" && ma !== null && ma >= layout.start && ma < layout.end - 5) {
      motion.maxDriveKmh = Math.max(motion.maxDriveKmh, a.speed);
      if (a.speed > 5) motion.dtNoStop++;
      assert.equal(a.pitWork, false);
    }
    if (sg?.status === "serving" && mb !== null && mb >= layout.start && mb < layout.end - 5) {
      motion.maxStopKmh = Math.max(motion.maxStopKmh, b.speed);
      assert.equal(b.pitWork, false);
    }
    if (sg?.status === "serving" && b.speed <= 1.2 && inServiceBox(layout.serviceBoxes[1], b.pos)) {
      displayDwell ??= actual.elapsed;
      motion.slotDwell = Math.max(motion.slotDwell, actual.elapsed - displayDwell);
    }
    return dt?.status === "served" && sg?.status === "served";
  }, "both actual cars complete their distinct physical penalties", 420_000);
  assert(motion.nativeSamples > 25 && motion.dtNoStop > 5);
  assert(motion.slotDwell >= 9.5, "browser must observe independent native dwell as well as the exact authority timer");
  assert(motion.maxDriveKmh <= 80 && motion.maxStopKmh <= 80);
  assert(motion.minLaneSeparationM === null || motion.minLaneSeparationM >= 1.9);
  const official = await live();
  assert(official.drivers.every(row => row.completedPitStops === 0));
  await until(async () => (await steward.locator("#served-penalty-list li").filter({ hasText: "已执行" }).count()) === 2,
    "both served decisions appear in Race Control");
  await steward.screenshot({ path: join(evidence, "ai-pit-penalties-control.png"), fullPage: true });
  assert.deepEqual(report.errors, []);
  Object.assign(report, { ok: true, cars: 2, motion, stoppedForAtLeastTenSeconds: true, separateRequiredStops: true, decisions: official.penalties });
} catch (error) {
  report.error = String(error.stack ?? error.message).replace(/([?&](?:event|token)=)[\w-]+/g, "$1[fixture]");
  if (steward) report.lastAuthority = await live().catch(() => null);
  if (driver) report.lastNative = await native().catch(() => null);
  process.exitCode = 1;
} finally {
  await writeFile(join(evidence, "ai-pit-penalties-browser-result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ ...report, lastAuthority: undefined, lastNative: undefined }));
  await browser?.close();
  await Promise.all([close(game), close(control)]);
}
