import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";

const [upstream, release, evidence = release, track = "rwanda_official_short"] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const data = path.join(await mkdtemp(path.join(os.tmpdir(), "pitwall-ai-warmup-")), "race.json");
await mkdir(evidence, { recursive: true });
const open = (s, port = 0) => new Promise(resolve => s.listen(port, "127.0.0.1", () => resolve(s.address().port)));
const close = s => new Promise(resolve => s.close(resolve));
const reserving = createServer(), port = await open(reserving);
await close(reserving);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: data, publicOrigin: origin });
const game = createPreview(path.join(release, "web"), { registry });
const control = createPreview(path.join(release, "web"), { registry, controlOnly: true });
await open(game, port);
const adminOrigin = `http://127.0.0.1:${await open(control)}`;

const proof = { track, requestedGrid: 24, errors: [] };
const until = async (read, description, timeout = 40000) => {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 180));
  } while (Date.now() < end);
  throw Error(`Timed out waiting for ${description}`);
};
const latest = async () => fetch(adminOrigin + "/api/racecontrol", { signal: AbortSignal.timeout(5000) })
  .then(r => r.json()).then(s => s.live).catch(() => null);
const button = (page, name) => page.getByRole("button", { name, exact: true });
let browser, observer, monitor;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  const admin = await context.newPage();
  const onPageError = e => { proof.errors.push(e.message); console.error(e.message); };
  admin.on("pageerror", onPageError);
  await admin.goto(adminOrigin);
  await admin.getByLabel("赛事类型").selectOption("drill");
  assert.equal(await admin.getByLabel("演练发车程序").inputValue(), "warmup");
  await admin.getByLabel("赛事名称").fill("24 辆原生 AI 暖胎圈验收");
  await admin.getByLabel("赛道布局").selectOption(track);
  await admin.getByLabel("正赛圈数").fill("8");
  await button(admin, "发布给车手").click();
  const entry = admin.getByRole("link", { name: /打开 AI 演练运行窗口/ });
  await entry.waitFor();
  const url = new URL(await entry.getAttribute("href"));
  url.searchParams.set("proof", "1");
  observer = await context.newPage();
  observer.on("pageerror", onPageError);
  await observer.goto(url.href, { waitUntil: "domcontentloaded" });
  await observer.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 200 });
  await observer.keyboard.press("Enter");
  await button(observer, "启用观赛窗口").click();
  await admin.getByText("24 辆 AI 赛车已准备", { exact: false }).waitFor({ timeout: 90000 });
  await button(admin, "放行暖胎圈").click();
  const state = () => observer.evaluate(() => window.__labDrivingState?.());
  await observer.getByRole("img", { name: "暖胎圈绿灯", exact: true }).waitFor({ timeout: 30000 });
  assert(await button(admin, "启动正式发车灯").isDisabled());
  monitor = setInterval(() => void latest().then(s => {
    if (s?.warmup) console.log(JSON.stringify({ stage: s.warmup.stage, ready: s.warmup.drivers.filter(d => d.gridReady).length,
      count: s.warmup.drivers.length, tail: s.warmup.drivers.slice().sort((a, b) => a.progress - b.progress).slice(0, 3).map(d => [d.id, d.progress, d.gridStatus]) }));
  }), 12000);
  const launched = new Set();
  await until(async () => {
    const frame = await state();
    if (!frame?.drill) return false;
    assert.equal(frame.drill.elapsed, 0, "warmup does not advance the native race clock");
    for (const c of frame.drill.cars) if (c.speed > 9) launched.add(c.grid);
    return launched.size === 24;
  }, "every AI moves under the warmup green", 100000);
  proof.warmupCarsMoving = launched.size;
  const parked = await until(async () => {
    const s = await latest();
    if (!s?.warmup) return false;
    assert.equal(s.elapsedMs, 0);
    assert.equal(s.startsAt, null);
    return s.warmup.canStart && s;
  }, "all verified grid positions", 390000);
  assert(parked.drivers.every(c => c.lap === null && c.countedLaps === 0));
  const atGrid = await state();
  const measured = atGrid.drill.cars.map(c => {
    const target = parked.warmup.drivers.find(row => row.order === c.grid)?.gridTarget;
    assert(target);
    const errorM = Math.hypot(c.pos[0] - target.x, c.pos[2] - target.z);
    assert(errorM < 2.8 && c.speed < 3);
    return { grid: c.grid, errorM, position: c.pos, compound: c.cmp };
  });
  assert.equal(atGrid.drill.elapsed, 0);
  proof.parked = { count: measured.length, maxPositionErrorM: Math.max(...measured.map(r => r.errorM)), noRaceLaps: true };
  await admin.screenshot({ path: path.join(evidence, "24-ai-warmup-grid-ready.png") });
  await button(admin, "启动正式发车灯").click();
  const lamps = new Set();
  await until(async () => {
    const frame = await state();
    if (frame?.drillRoom?.warmup?.stage !== "lights") return false;
    lamps.add(frame.drill.lights);
    assert.equal(frame.drill.elapsed, 0);
    assert(frame.drill.cars.every(c => c.speed < 3));
    return lamps.has(5);
  }, "the fifth red light with every AI held");
  await observer.screenshot({ path: path.join(evidence, "24-ai-warmup-five-lights.png") });
  const racing = await until(async () => {
    const s = await latest(), frame = await state();
    return s?.phase === "racing" && s.elapsedMs > 0 && frame?.drill?.elapsed > 0 &&
      frame.drill.cars.filter(c => c.speed > 9).length === 24 && s;
  }, "authoritative lights out and all 24 cars launch", 60000);
  assert.equal(racing.warmup, null);
  assert(racing.drivers.every(c => c.countedLaps === 0));
  assert.deepEqual(racing.log.filter(x => x.action.startsWith("warmup-")).map(x => x.action), ["warmup-green", "warmup-lights", "warmup-start"]);
  proof.lightsObserved = [...lamps];
  proof.startedCars = racing.drivers.length;
  proof.ok = true;
} catch (e) {
  proof.failure = e.stack;
  proof.lastLive = await latest();
  console.error(e.message);
  process.exitCode = 1;
} finally {
  clearInterval(monitor);
  await writeFile(path.join(evidence, "ai-warmup-browser-report.json"), JSON.stringify(proof, null, 2));
  await browser?.close();
  await Promise.all([close(game), close(control)]);
}
