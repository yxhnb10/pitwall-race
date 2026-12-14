import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { inServiceBox } from "./racewall/steward-penalties.mjs";

const [upstream, release, reportDestination, adapterPath] = process.argv.slice(2);
const reportDir = resolve(reportDestination ?? release);
const { chromium } = createRequire(resolve(upstream, "package.json"))("playwright-core");
const web = resolve(release, "web"), trackId = "rwanda_official_short", layout = loadSafetyLayouts(web)[trackId];
const fixture = join(await mkdtemp(join(tmpdir(), "pitwall-ai-timed-")), "race.json");
const open = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const reserve = createServer(), port = await open(reserve);
await close(reserve);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: fixture, publicOrigin: origin });
const game = createPreview(web, { registry }), control = createPreview(web, { registry, controlOnly: true });
await open(game, port);
const stewardOrigin = `http://127.0.0.1:${await open(control)}`;
await mkdir(reportDir, { recursive: true });
const report = { ok: false, cars: 24, browserErrors: [] };
let browser, admin, runner;
const state = () => runner.evaluate(() => window.__labDrivingState?.());
const take = () => admin.request.get(stewardOrigin + "/api/racecontrol").then(async response => {
  try { assert(response.ok()); return (await response.json()).live; } finally { await response.dispose(); }
});
function rowSummary(live) {
  return live?.drivers?.reduce((counts, d) => {
    const key = d.timedPit?.state ?? "running"; counts[key] = (counts[key] ?? 0) + 1; return counts;
  }, {});
}
async function until(check, label, timeout = 40_000, progress = false) {
  const deadline = Date.now() + timeout;
  let logAt = Date.now();
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    if (progress && Date.now() > logAt + 15_000) {
      console.log(JSON.stringify({ phase: label, cars: rowSummary(await take()) }));
      logAt = Date.now();
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw Error(`Timed out: ${label}`);
}
const verifyParked = async mode => {
  const startedAt = performance.now();
  const motion = { samples: 0, maximumStack: 1, minSeparationM: null, stacked: null,
    nativeClockStartS: null, nativeElapsedS: null, authority: null };
  report[mode] = motion;
  const room = await until(async () => {
    const live = await take();
    const native = (await state())?.drill;
    if (native) {
      motion.samples++;
      motion.nativeClockStartS ??= native.elapsed;
      motion.nativeElapsedS = native.elapsed;
      const onLane = native.cars.filter(car => live?.drivers.find(driver => driver.grid === car.grid)?.timedPit?.state === "in-pit");
      for (const [i, car] of onLane.entries()) {
        const collocated = [car.grid];
        for (const peer of onLane.slice(i + 1)) {
          const distance = Math.hypot(...car.pos.map((v, axis) => v - peer.pos[axis]));
          motion.minSeparationM = Math.min(motion.minSeparationM ?? Infinity, distance);
          if (distance < 1.9) collocated.push(peer.grid);
        }
        if (collocated.length > motion.maximumStack) {
          motion.maximumStack = collocated.length;
          motion.stacked = collocated;
          if (adapterPath) {
            motion.trace = await runner.evaluate(() => window.__qaTimedPitTrace?.());
            throw Error(`${mode}: diagnostic captured physical queue overlap of ${collocated.join(", ")}`);
          }
        }
      }
    }
    motion.authority = rowSummary(live);
    return live?.drivers?.length === 24 && live.drivers.every(d => d.timedPit?.state === "parked" &&
      d.timedPit.box === d.grid && !!d.returnedToPit === (mode === "final")) && live;
  }, `${mode}: physical parking of the complete field`, 330_000, true);
  const native = (await state()).drill.cars;
  assert.equal(native.length, 24);
  assert(native.every(car => car.speed <= 2.5 && inServiceBox(layout.serviceBoxes[car.grid - 1], car.pos)));
  assert.equal(new Set(native.map(car => `${car.pos[0]}:${car.pos[2]}`)).size, 24);
  assert.equal(motion.maximumStack, 1, `${mode}: physically overlapping pit queue ${motion.stacked?.join(", ")}`);
  await admin.getByText("已停入 24 号车位", { exact: true }).waitFor();
  return { ...motion, wallSeconds: Math.round((performance.now() - startedAt) / 100) / 10,
    parked: room.drivers.length, maxKmh: Math.max(...native.map(c => c.speed)), clock: room.remainingMs };
};
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
    "--ignore-gpu-blocklist", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 880 } });
  if (adapterPath) await (await import(pathToFileURL(resolve(adapterPath)))).observeNativeTimedPit(context, origin);
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  admin = await context.newPage();
  admin.on("pageerror", error => report.browserErrors.push(error.message));
  await admin.goto(stewardOrigin);
  await admin.locator("#mode").selectOption("drill");
  await admin.locator("#session-race").focus();
  await admin.keyboard.press("ArrowRight");
  assert.equal(await admin.locator("#session-practice").isChecked(), true);
  await admin.locator("#segment").selectOption("FP1");
  await admin.locator("#durationMinutes").fill("15");
  await admin.locator("#name").fill("24 AI · 计时回站验证");
  await admin.getByLabel("赛道布局").selectOption(trackId);
  await admin.getByLabel("AI 车手数量").fill("24");
  await admin.locator("#damage").selectOption("off");
  await admin.locator("#publish").click();
  const link = admin.getByRole("link", { name: /打开 AI 演练运行窗口/ });
  await link.waitFor();
  const url = new URL(await link.getAttribute("href"));
  url.searchParams.set("proof", "1");
  runner = await context.newPage();
  runner.on("pageerror", error => report.browserErrors.push(error.message));
  await runner.bringToFront();
  await runner.goto(url.href);
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 90_000 });
  await runner.keyboard.press("Enter");
  await runner.getByRole("button", { name: "启用观赛窗口", exact: true }).click();
  await until(() => admin.locator("#live-start").isEnabled(), "drill runner ready to open the timed track");
  await admin.getByRole("button", { name: "开放赛道 · 绿旗", exact: true }).click();
  await until(async () => {
    const sample = await state();
    return sample?.drill?.phase === "racing" && sample.drill.cars.some(car => car.s > 4280 && car.s < 4650 && car.speed > 30);
  }, "native field reached the first pit approach", 180_000);
  const prior = (await state()).drill.cars;
  await admin.getByRole("button", { name: "出示红旗", exact: true }).click();
  const red = await until(async () => { const live = await take(); return live.flag === "red" && live; }, "official red applied");
  assert.equal(red.drivers.filter(d => d.timedPit?.box === d.grid).length, 24);
  assert((await state()).drill.cars.some((car, i) => Math.hypot(car.pos[0] - prior[i].pos[0], car.pos[2] - prior[i].pos[2]) > .2));
  await runner.waitForFunction(() => window.__labDrivingState?.()?.drillRoom?.flag === "red");
  report.red = await verifyParked("red");
  assert.equal(report.red.clock, red.remainingMs);
  assert.equal(report.red.nativeClockStartS, report.red.nativeElapsedS);
  await admin.screenshot({ path: join(reportDir, "timed-drill-red-bays.png"), fullPage: true });
  await admin.locator("#live-green").click();
  report.green = await until(async () => {
    const live = await take(), field = (await state()).drill?.cars;
    return live.flag === "green" && live.drivers.every(d => !d.timedPit) && field?.some(car => car.s > layout.exitS + 25 && car.s < 2500 && car.speed > 25) &&
      { firstCarDeparted: true, fieldRemains: field.length };
  }, "resume sent the native cars back out", 90_000, true);
  // Keep the run isolated. The final archive must remain unchanged while the physical cars complete their return.
  await admin.locator("#live-finish").click();
  await admin.getByRole("button", { name: "确认执行", exact: true }).click();
  const final = await until(async () => { const live = await take(); return live.phase === "finished" && live.results?.final && live; }, "timed classification saved");
  report.final = await verifyParked("final");
  assert.deepEqual((await take()).results, final.results);
  assert.deepEqual(report.browserErrors, []);
  await admin.screenshot({ path: join(reportDir, "timed-drill-final-bays.png"), fullPage: true });
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error.message).replace(/([?&](?:event|token)=)[\w-]+/g, "$1[fixture]");
  if (runner) report.diagnostic = (await state().catch(() => null))?.drill;
  if (runner && adapterPath) report.trace = await runner.evaluate(() => window.__qaTimedPitTrace?.()).catch(() => null);
  if (admin) {
    const live = await take().catch(() => null);
    report.room = live && { phase: live.phase, flag: live.flag, counts: rowSummary(live), drivers: live.drivers };
  }
  process.exitCode = 1;
} finally {
  await writeFile(join(reportDir, "ai-timed-pit-browser-result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, diagnostic: undefined, room: report.room && { ...report.room, drivers: undefined } }));
  await browser?.close();
  await Promise.all([close(game), close(control)]);
}
