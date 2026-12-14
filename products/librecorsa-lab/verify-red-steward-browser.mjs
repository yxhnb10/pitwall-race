import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { defaults } from "./racewall/control.mjs";

const [upstream, releaseArg] = process.argv.slice(2);
if (!upstream || !releaseArg) throw Error("Usage: node verify-red-steward-browser.mjs <upstream> <release>");
const release = path.resolve(releaseArg);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const server = createPreview(path.join(release, "web"), { controlOnly: true });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const report = { ok: false, localOnly: true, compiledControl: true, simulatedAuthenticatedSnapshots: true, cases: [] };
let browser;

const service = (state, compound, repair = false) => ({ state, compound, repair });
const rowDefs = [
  { name: "换胎与维修车手 · 长昵称用于窄屏检查", service: service("active", "hard", true) },
  { name: "单独换胎车手", service: service("active", "medium") },
  { name: "单独维修车手", service: service("active", null, true) },
  { name: "已完成的车手", service: service("done", "soft", true) },
  { name: "已取消的车手", service: service("cancelled", "wet") },
  { name: "停稳未上报车手" },
  { name: "中途离线的车手", service: service("active", "hard", true), connected: false },
  { name: "还在找停车点的车手", pit: 412, parked: false },
  { name: "还没进站的车手", pit: null, target: null, parked: false },
  { name: "维修结束后断线的车手", service: service("done", "intermediate"), connected: false },
];

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--disable-gpu", "--disable-software-rasterizer", "--no-proxy-server"] });
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: width < 500 ? 844 : 900 }, hasTouch: width < 500, isMobile: width < 500 });
    page.setDefaultTimeout(7500);
    const errors = [], requests = [];
    let stage = "return", canRelease = false, jobsVersion = 1, inflight = 0, maxInflight = 0, failNext = false;
    const wireRows = () => rowDefs.map(({ name, connected }, i) => ({
      id: `fixture_${i}`, name, code: `F${i}`, grid: i + 1, speed: 0, connected: connected !== false,
      ready: true, lap: 2, penaltyS: 0, dq: false, retired: false, redPit: false,
    }));
    const queueRows = () => rowDefs.map(({ service, pit = 520, parked = true, target = 520 }, i) => ({
      id: `fixture_${i}`, order: target === null ? null : i + 1, pit, target, parked,
      service: i === 0 && jobsVersion > 1 ? { state: "done", compound: "hard", repair: true } : service ?? null,
    }));
    const snapshot = () => ({ web: true, name: "测试裁判", csrf: "isolated-test", defaults, watchCode: null,
      driverOrigin: origin, event: { code: "loopback-fixture", active: true, revision: 1, updatedAt: Date.now(),
        preset: { ...defaults, name: "红旗车阵服务状态" } }, sessionArchives: {},
      live: { raceId: "local-race", phase: "racing", mode: "multiplayer", flag: stage === "formation" ? "formation" : "red",
        revision: 2, sessionType: "race", redAt: 10000, resumeAt: stage === "countdown" ? 20000 : null,
        drivers: wireRows(), log: [], zones: [], results: null,
        restart: { stage, method: "rolling", canRelease, canGreen: false, armed: false, drivers: queueRows() } },
    });
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/racecontrol", async route => {
      assert.equal(route.request().method(), "GET", "render-only test does not submit a race command");
      const entry = { at: performance.now(), stage };
      requests.push(entry);
      maxInflight = Math.max(maxInflight, ++inflight);
      try {
        // A request longer than the fast cadence must finish before the next GET starts.
        if (requests.length === 2) await sleep(1350);
        if (failNext) {
          failNext = false;
          await route.fulfill({ status: 503, json: { error: "isolated temporary failure" } });
        } else await route.fulfill({ status: 200, json: snapshot() });
      } finally { entry.finishedAt = performance.now(); inflight--; }
    });
    await page.goto(origin);
    const roster = page.locator("#live-roster");
    const car = name => roster.locator("li").filter({ hasText: name });
    const counter = page.locator("#live-red-service-count");
    const expectCounter = text => page.waitForFunction(value => document.querySelector("#live-red-service-count")?.textContent === value, text);
    await expectCounter("3 台服务中");
    assert.equal(await page.locator("ul#live-roster").count(), 1);
    assert.equal(await roster.locator("li").count(), rowDefs.length);
    assert(await page.locator("#live-restart").isDisabled(), "existing queue readiness still controls release eligibility");
    for (const [index, text] of [[0, "换胎＋维修中（硬胎）"], [1, "换胎中（中性胎）"], [2, "维修中"],
      [3, "已完成 · 换上软胎＋维修"], [4, "已取消 · 换胎（全雨胎）"], [5, "暂无服务上报"],
      [6, "服务状态未知"], [7, "前往第 8 停车点 · 108 米"], [8, "返回维修区"], [9, "已完成 · 换上半雨胎"]]) {
      await car(rowDefs[index].name).getByText(text, { exact: true }).waitFor();
    }
    await car(rowDefs[5].name).getByText("已停稳 · 第 6 位", { exact: true }).waitFor();
    for (const i of [6, 9]) await car(rowDefs[i].name).getByText("离线", { exact: true }).waitFor();
    assert.equal(await car(rowDefs[6].name).locator("[data-service-state=active]").count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "compiled UI stays within the viewport");
    await page.locator("#race-live").screenshot({ path: path.join(release, `red-steward-${width}.png`), animations: "disabled" });

    const scroll = await roster.evaluate(element => { element.scrollTop = 65; return element.scrollTop; });
    assert(scroll > 0, "the existing roster is internally scrollable at this density");
    failNext = true;
    await expectCounter("上次上报 3 台服务中 · 状态待更新");
    assert.equal(await roster.locator("li").count(), rowDefs.length, "poll failure preserves the last reported rows");
    assert(await counter.getAttribute("data-stale") !== null);
    await expectCounter("3 台服务中");
    assert.equal(await counter.getAttribute("data-stale"), null, "auto-recovery clears the stale marker");
    canRelease = true;
    await page.waitForFunction(() => !document.querySelector("#live-restart")?.disabled);
    assert.equal(await counter.textContent(), "3 台服务中", "active service does not impose a new release lock");
    jobsVersion = 2;
    stage = "countdown";
    await car(rowDefs[0].name).getByText("已完成 · 换上硬胎＋维修", { exact: true }).waitFor();
    assert.equal(await counter.textContent(), "2 台服务中", "countdown retains service states and count");
    assert.equal(await roster.evaluate(element => element.scrollTop), scroll, "same roster retains its scroll through polls");
    stage = "formation";
    await counter.waitFor({ state: "hidden" });
    assert.equal(await roster.locator("[data-service-state]").count(), 0, "after release the status stays out of formation rows");
    const redPolls = requests.filter(r => r.stage === "return" || r.stage === "countdown");
    assert(redPolls.length >= 3);
    assert.equal(maxInflight, 1, "slow authenticated responses never overlap");
    assert(redPolls[1].at - redPolls[0].at < 1750, "authenticated red queue refreshes faster than the old normal interval");
    assert.deepEqual(errors, []);
    report.cases.push({ width, activeShown: 3, offlineExcluded: true, distinctOperations: true, completedInCountdown: true,
      noReleaseInterlock: true, visibleReturnOnly: true, staleKeepsRowsAndRecovers: true, retainedScrollPx: scroll, maxConcurrentRequests: maxInflight });
    await page.close();
  }
  report.ok = true;
} catch (error) {
  report.error = String(error.stack || error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(release, "red-steward-browser-result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
