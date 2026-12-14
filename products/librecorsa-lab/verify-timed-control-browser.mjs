import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "./preview.mjs";

const [upstream, release, output, ...options] = process.argv.slice(2);
const out = path.resolve(output), dist = path.resolve(release, "web");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const watchCode = "watchFixtureCode";
const eventCode = "eventFixtureCode";
const defaults = {
  name: "", mode: "multiplayer", trackId: "rwanda_official", aiSkill: 95,
  race: { laps: 5, opponents: 5, grid: "middle", startMode: "standing", qualifying: 0, pitStops: 0, damage: "reduced", trackLimits: "auto", rulePreset: "open_wheel" },
  conditions: { weather: "clear", timeOfDay: "afternoon" },
};
const roster = Array.from({ length: 24 }, (_, i) => ({
  id: `driver${i + 1}`, name: `Driver ${i + 1} · 富有辨识度的长名字`, code: `D${i + 1}`, color: "#87beac", grid: i + 1,
  position: i < 2 ? i + 1 : null, connected: true, ready: true, speed: 140, lap: 1, tyre: "medium", hasPose: true, gap: null,
  redDeltaS: i === 0 ? -2.41 : 0.4, redPit: i === 1, redTargetKmh: 99,
  mini: { bestLapMs: i < 2 ? 98_234 + i * 620 : null, lap: 1, cells: [], sectorMs: [] },
}));
const classification = {
  final: true, rows: [
    { id: "driver1", bestLapMs: 98_234, timeS: 98.234, position: 1, name: roster[0].name, laps: 3 },
    { id: "driver24", position: null, name: roster[23].name, laps: 0, dq: true },
  ],
};
const event = { active: true, revision: 0, code: eventCode, updatedAt: Date.now(), preset: { ...defaults } };
const reports = [];
const controlServer = createPreview(dist, { controlOnly: true });
const gameServer = createPreview(dist);
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + server.address().port)));
const [controlOrigin, gameOrigin] = await Promise.all([listen(controlServer), listen(gameServer)]);
const live = (preset, overrides = {}) => ({
  revision: 1, raceId: "test-session-race", mode: preset.mode, vehicle: preset.vehicle, maxDrivers: 24, sessionType: preset.sessionType,
  segment: preset.segment, durationMinutes: preset.durationMinutes,
  phase: "lobby", timedPhase: "waiting", remainingMs: preset.durationMinutes * 60_000, flag: "green", zones: [],
  log: [], drivers: roster, ...overrides,
});
const assertWidth = async page => {
  const sizing = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, viewport: innerWidth,
    body: document.querySelector(".race-broadcast")?.scrollWidth || document.documentElement.scrollWidth }));
  assert(Math.max(sizing.body, sizing.wide) <= sizing.viewport + 1, JSON.stringify(sizing));
};
await mkdir(out, { recursive: true });
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    page.on("pageerror", error => reports.push(error.message));
    const state = { web: false, csrf: "fixture", defaults, driverOrigin: gameOrigin, event: null, live: null, sessionArchives: {} };
    const commands = [];
    await page.route("**/api/racecontrol", async route => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        commands.push(body);
        if (body.action === "publish") {
          state.event = { ...event, revision: (state.event?.revision ?? 0) + 1, preset: body.preset };
          state.live = live(body.preset);
        } else if (body.action === "live-start") {
          state.live = live(state.event.preset, { phase: "racing", timedPhase: "open", remainingMs: 80_000 });
        } else if (body.action === "live-flag") {
          const ending = body.flag === "red" && state.live.timedPhase === "chequered";
          const final = ending || state.live.phase === "finished";
          state.live = { ...state.live, flag: body.flag, remainingMs: final ? 0 : 67_000,
            ...(final ? { phase: "finished", timedPhase: "finished", results: classification } : {}) };
          if (ending) state.sessionArchives[`multiplayer-${state.live.segment}-${state.live.vehicle}`] = { segment: state.live.segment,
            vehicle: state.live.vehicle, sessionType: state.live.sessionType, at: Date.now(), raceId: state.live.raceId, results: classification };
        }
      }
      await route.fulfill({ json: state });
    });
    await page.goto(controlOrigin, { waitUntil: "domcontentloaded" });
    await page.locator("#owner-content").waitFor();
    assert.equal(await page.getByLabel("赛车", { exact: true }).inputValue(), "lc26", "legacy setup defaults to LC26");
    assert.deepEqual(await page.locator("#vehicle option").evaluateAll(options => options.map(o => o.value)),
      ["lc26", "lc25", "amg-gt3", "bmw-m4-gt3"]);
    await page.locator("#session-race").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator("#session-practice").isChecked(), true);
    assert.equal(await page.locator("#laps").isHidden(), true);
    await page.locator("#segment").selectOption("FP3");
    await page.locator("#durationMinutes").fill("11");
    await page.locator("#vehicle").selectOption("lc25");
    await page.locator("#name").fill("限时测试 · RISE Motordrome");
    await page.screenshot({ path: path.join(out, `practice-config-${width}.png`), fullPage: true });
    await page.locator("#publish").click();
    await page.locator("#active-detail").filter({ hasText: /FP3/ }).waitFor();
    assert.equal(commands[0].preset.sessionType, "practice");
    assert.equal(commands[0].preset.segment, "FP3");
    assert.equal(commands[0].preset.durationMinutes, 11);
    assert.equal(commands[0].preset.vehicle, "lc25");
    assert.match(await page.locator("#active-detail").textContent(), /LC25/);
    assert.equal(await page.locator("#live-vsc").isHidden(), true);
    assert.equal(await page.locator("#live-warmup-lights").isHidden(), true);
    assert.equal(await page.locator("#live-roster > li").count(), 24);
    assert.equal(await page.locator("#live-roster").evaluate(n => n.scrollHeight > n.clientHeight), true);
    await page.locator("#live-start").click();
    await page.locator("#live-phase").filter({ hasText: /^绿旗$/ }).waitFor();
    await page.locator("#live-red").click();
    await page.locator("#live-clock-label").filter({ hasText: /^计时暂停$/ }).waitFor();
    await page.locator("#live-roster").getByText(/返站 Delta -2.41/).waitFor();
    await assertWidth(page);
    const pause = await page.locator("#live-time").textContent();
    await page.waitForTimeout(1200);
    assert.equal(await page.locator("#live-time").textContent(), pause);
    await page.screenshot({ path: path.join(out, `practice-red-${width}.png`), fullPage: true });
    await page.locator("#live-green").click();
    await page.locator("#live-clock-label").filter({ hasText: /^剩余$/ }).waitFor();
    state.live = { ...state.live, timedPhase: "chequered", remainingMs: 0 };
    await page.locator("#live-phase").filter({ hasText: /^方格旗$/ }).waitFor();
    await page.locator("#live-red").click();
    await page.locator("#live-phase").filter({ hasText: /成绩已锁定/ }).waitFor();
    await page.locator("#live-results").getByText("1:38.234").waitFor();
    assert.equal(await page.locator("#live-result-penalty").isHidden(), true);
    await page.locator("#session-archives > summary").click();
    await page.locator("#session-archive-rows").getByText("1:38.234").waitFor();
    await page.locator("#live-green").click();
    await page.locator("#live-phase").filter({ hasText: /^已结算$/ }).waitFor();
    await page.locator("label[for=session-qualifying]").click();
    await page.locator("#segment").selectOption("Q2");
    await page.locator("#vehicle").selectOption("bmw-m4-gt3");
    assert.equal(await page.locator("#rulePreset").inputValue(), "auto", "GT3 defaults to its native rule preset");
    assert.equal(await page.locator("#durationMinutes").inputValue(), "15");
    await page.locator("#publish").click();
    await page.locator("#active-detail").filter({ hasText: /Q2/ }).waitFor();
    assert.equal(commands.at(-1).preset.sessionType, "qualifying");
    assert.equal(commands.at(-1).preset.segment, "Q2");
    assert.equal(commands.at(-1).preset.vehicle, "bmw-m4-gt3");
    assert.match(await page.locator("#active-detail").textContent(), /BMW M4 GT3 Evo/);
    assert.equal(await page.locator("#session-archive-round").inputValue(), "multiplayer-FP3-lc25");
    assert.match(await page.locator("#session-archive-info").textContent(), /LC25/);
    await assertWidth(page);
    if (!options.includes("--control-only")) {
      const watch = await browser.newPage({ viewport: { width, height: 850 } });
      watch.on("pageerror", error => reports.push(error.message));
      watch.setDefaultTimeout(60_000);
      await watch.route(`**/api/race-broadcast?code=${watchCode}`, route => route.fulfill({
        json: state.event.preset,
      }));
      await watch.route("**/tracks/rwanda_official/track_data.json", route => route.abort());
      await watch.routeWebSocket(/\/api\/race-broadcast\?/, socket => {
        socket.send(JSON.stringify({ ...state.live, type: "timing", phase: "racing", timedPhase: "open", remainingMs: 65_100,
          serverTime: Date.now(), elapsedMs: 9_000, drivers: roster, lapCount: 0 }));
      });
      await watch.goto(`${gameOrigin}/watch/?code=${watchCode}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      try {
        await watch.locator(".broadcast-kicker").filter({ hasText: /排位赛 · Q2/ }).waitFor();
      } catch (error) {
        const detail = await watch.locator(".race-broadcast").textContent({ timeout: 5000 }).catch(() => "page not mounted");
        error.message += "\nSpectator UI: " + detail.slice(0, 500) + "\nPage errors: " + reports.join("; ");
        throw error;
      }
      await watch.getByRole("timer").filter({ hasText: /^1:06$/ }).waitFor();
      await watch.getByRole("columnheader", { name: "最快圈" }).waitFor();
      assert.equal(await watch.locator(".broadcast-board tbody tr").count(), 24);
      await watch.locator(".broadcast-board tbody").getByText("1:38.234").waitFor();
      await assertWidth(watch);
      await watch.screenshot({ path: path.join(out, `qualifying-watch-${width}.png`), animations: "disabled" });
      await watch.close();
    }
    await page.close();
  }
  assert.deepEqual(reports, []);
  const report = { ok: true, widths: [320, 390, 1440], capacity: 24, controlOnly: options.includes("--control-only"),
    keyboardSelection: true, redClockPaused: true, redInChequered: true, archivedAcrossSessions: true, vehicleSelectionAndArchives: true,
    scenario: "Browser mounted real stage UI with deterministic local API and WebSocket fixtures; server/3D behavior covered separately" };
  await writeFile(path.join(out, "timed-control-browser-result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([controlServer, gameServer].map(s => new Promise(resolve => s.close(resolve))));
}
