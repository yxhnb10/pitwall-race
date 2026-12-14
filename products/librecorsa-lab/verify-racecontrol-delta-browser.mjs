import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const [upstream, release] = process.argv.slice(2).map(v => path.resolve(v));
const { chromium } = createRequire(path.join(upstream, "package.json"))("playwright-core");
const web = path.join(release, "web");
const registry = createRaceControl();
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const relay = registry.attachRelay(wire, loadSafetyLayouts(web));
const server = createPreview(web, { registry, controlOnly: true });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const api = url + "/api/racecontrol";
let browser;
try {
  const { csrf } = await fetch(api).then(r => r.json());
  const publish = await fetch(api, { method: "POST", headers: { origin: url, "x-race-control-token": csrf, "content-type": "application/json" },
    body: JSON.stringify({ revision: 0, action: "publish", preset: { ...defaults, name: "Delta fixture", mode: "drill",
      race: { ...defaults.race, opponents: 12, pitStops: 1 } } }) });
  const body = await publish.json();
  assert.equal(publish.status, 200, body.error);
  const { live, watchCode } = body;
  const raceId = "delta-fixture", t0 = Date.now();
  const drivers = live.drivers.map((d, i) => ({ ...d, grid: i + 1, connected: true, ready: true, redDeltaS: .11, redTargetKmh: 165 }));
  const room = { ...live, raceId, phase: "racing", flag: "red", serverTime: t0, drivers,
    restart: { stage: "return", method: null, drivers: [] }, redAt: t0, runnerOnline: true };
  const errors = [];
  let sockets = 0, polls = 0, socket;
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  const page = await browser.newPage({ viewport: { width: 900, height: 780 } });
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/api/racecontrol", route => { polls++; return route.fulfill({ json: { ...body, live: room } }); });
  const ui = await readFile(new URL("./racewall/control-ui/control-ui.mjs", import.meta.url), "utf8");
  await page.route("**/control-ui.mjs", route => route.fulfill({ contentType: "text/javascript", body: ui }));
  await page.routeWebSocket("**/api/race-broadcast?*", ws => {
    const params = new URL(ws.url()).searchParams;
    assert.deepEqual([...params.entries()], [["code", watchCode], ["timing", "1"], ["compact", "1"]]);
    sockets++;
    socket = ws;
  });
  await page.goto(url);
  const roster = page.locator("#live-roster"), first = roster.locator(".stewards-delta").first();
  const waitFor = async (expected, deadlineMs = 1200) => {
    await page.waitForFunction(text => document.querySelector("#live-roster .stewards-delta")?.textContent === text,
      expected, { timeout: deadlineMs });
  };
  await waitFor("返站 Delta +0.11 秒 · 参考 165 km/h");
  assert.equal(sockets, 1, "Delta subscribes with the timing table folded");
  assert.equal(await page.locator("#live-timing-detail").evaluate(el => el.open), false);
  const firstNode = await first.elementHandle();
  await roster.evaluate(el => { el.scrollTop = 126; el.focus(); });
  const scrolled = await roster.evaluate(el => el.scrollTop);
  assert(scrolled > 0);

  let t = t0;
  const submit = (flag, stage, update = {}, more = {}) => socket.send(JSON.stringify({ type: "timing", phase: "racing", raceId,
    flag, restartStage: stage, serverTime: t += 40, drivers: drivers.map(d => ({ ...d, ...update })), ...more }));
  for (let i = 1; i <= 5; i++) {
    submit("formation", "formation", { redDeltaS: -.2 * i, redTargetKmh: 120 + i });
    await waitFor(`编队 Delta ${(-.2 * i).toFixed(2)} 秒 · 参考 ${120 + i} km/h`);
    await delay(40);
  }
  assert.equal(await first.getAttribute("data-vsc-state"), "negative");
  assert.equal(polls, 1, "several distinct screen updates precede the next HTTP poll");
  assert(await first.evaluate((el, initial) => el === initial, firstNode));
  assert.equal(await roster.evaluate(el => el.scrollTop), scrolled);
  assert(await roster.evaluate(el => el === document.activeElement));
  submit("formation", "formation", { redPit: true });
  await waitFor("维修区 · 编队 Delta 暂停");
  submit("formation", "lights");
  await waitFor("");
  assert(await first.isHidden());
  submit("vsc", null, { vscDeltaS: .42 });
  await waitFor("Delta +0.42 秒");
  submit("sc", null, {}, { safetyCar: { phase: "collecting", drivers: [{ id: drivers[0].id, state: "catch-up", gapM: 33, deltaS: -.6, targetKmh: 159 }] } });
  await waitFor("距前车 33 米 · Delta -0.60 秒 · 参考 159 km/h");
  submit("formation", "formation", { redDeltaS: -.37 });
  await waitFor("编队 Delta -0.37 秒 · 参考 165 km/h");
  await page.locator("#live-timing-detail summary").click();
  assert.equal(sockets, 1, "opening the table reuses the roster socket");
  // A different race on the same transport cannot populate this roster.
  submit("formation", "formation", { redDeltaS: -9.9 }, { raceId: "old-round" });
  await waitFor("编队 Delta -0.37 秒 · 参考 165 km/h");
  await waitFor("返站 Delta 待同步", 2400);
  submit("vsc", null, { vscDeltaS: .71 });
  await waitFor("Delta +0.71 秒");
  socket.close({ code: 1011 });
  await waitFor("返站 Delta 待同步");
  assert.deepEqual(errors, []);
  console.log("Race Control Delta browser: one socket, folded-table updates, frame-rate render, stable rows/scroll/focus, all pace phases, stale/race cleanup passed.");
} finally {
  await browser?.close();
  relay.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
