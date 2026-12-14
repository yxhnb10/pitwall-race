import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";

const [upstream, release] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const dist = path.resolve(release, "web");
const statePath = path.join(await mkdtemp(path.join(os.tmpdir(), "pitwall-racecontrol-")), "test-event.json");
const listen = async server => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
};
let registry;
const gameServer = createPreview(dist, { registry: { public: (...args) => registry.public(...args) } });
const gameOrigin = await listen(gameServer);
registry = createRaceControl({ file: statePath, publicOrigin: gameOrigin });
const controlServer = createPreview(dist, { registry, controlOnly: true });
const controlOrigin = await listen(controlServer);
const record = { errors: [] };
let browser;
try {
  const publicApi = await fetch(gameOrigin + "/api/racecontrol");
  assert.equal(publicApi.status, 404);
  assert.equal((await fetch(gameOrigin + "/control/")).status, 404);
  assert.equal((await fetch(gameOrigin + "/CONTROL/index.html")).status, 404);
  assert.equal((await fetch(controlOrigin + "/api/racecontrol", {
    method: "POST", headers: { Origin: "https://unrelated.example", "Content-Type": "application/json" }, body: "{}",
  })).status, 403);

  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  const admin = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  admin.on("pageerror", e => record.errors.push(e.message));
  await admin.goto(controlOrigin);
  await admin.getByLabel("赛事类型").selectOption("solo");
  await admin.getByLabel("赛事名称").fill("测试赛事 · 短布局雨战");
  await admin.getByLabel("赛道布局").selectOption("rwanda_official_short");
  await admin.getByLabel("正赛圈数").fill("7");
  await admin.getByLabel("AI 对手数量").fill("3");
  await admin.getByLabel("AI 难度").fill("83");
  await admin.getByLabel("强制进站次数").fill("1");
  await admin.getByLabel("天气").selectOption("light_rain");
  await admin.getByLabel("赛场时间").selectOption("night");
  await admin.getByLabel("车辆损伤").selectOption("full");
  await admin.getByRole("button", { name: "发布给车手" }).click();
  await admin.getByText("赛事已发布。可以把车手链接发出去。").waitFor();
  const link = new URL(await admin.getByLabel("车手链接").inputValue());
  link.searchParams.set("proof", "1");
  const testCode = link.searchParams.get("event");
  const adminState = await fetch(controlOrigin + "/api/racecontrol").then(r => r.json());
  assert.equal(adminState.event.preset.race.laps, 7);
  assert.equal((await fetch(controlOrigin + "/api/racecontrol", {
    method: "POST", headers: { Origin: controlOrigin, "Content-Type": "application/json", "X-Race-Control-Token": adminState.csrf },
    body: JSON.stringify({ action: "close", revision: 0 }),
  })).status, 409);
  const restarted = createRaceControl({ file: statePath, publicOrigin: gameOrigin });
  assert.equal(typeof restarted.manage, "function");
  await admin.screenshot({ path: path.resolve(release, "race-control.png"), animations: "disabled" });
  const driver = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  driver.setDefaultTimeout(42000);
  driver.on("pageerror", e => record.errors.push(e.message));
  await driver.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" }, race: { laps: 5, opponents: 5 } }));
  });
  await driver.goto(link.href, { waitUntil: "domcontentloaded" });
  await driver.locator("span:visible").filter({ hasText: /^press any key to continue$/i }).first().waitFor();
  await driver.keyboard.press("Enter");
  await driver.getByText("测试赛事 · 短布局雨战", { exact: true }).waitFor();
  await driver.waitForFunction(() => window.__labDrivingState?.()?.raceSetup?.laps === 7);
  const actual = await driver.evaluate(() => {
    const v = window.__labDrivingState();
    return { laps: v.raceSetup.laps, opponents: v.raceSetup.opponents, pitStops: v.raceSetup.pitStops,
      damage: v.raceSetup.damage, weather: v.conditions.weather, timeOfDay: v.conditions.timeOfDay, trackId: v.trackId, aiSkill: v.aiSkill };
  });
  assert.deepEqual(actual, { laps: 7, opponents: 3, pitStops: 1, damage: "full", weather: "light_rain", timeOfDay: "night", trackId: "rwanda_official_short", aiSkill: 83 });
  await driver.getByRole("button", { name: /^race ai/i }).first().click();
  await driver.waitForFunction(() => window.__lcRaceWallCapture?.()?.frame?.field?.length === 3);
  assert.equal(await driver.evaluate(() => JSON.parse(localStorage.getItem("bugesera.settings.v1")).race.laps), 5);
  await admin.getByRole("button", { name: "关闭赛事" }).click();
  await admin.getByText("赛事已关闭。旧链接现在不能载入。").waitFor();
  assert.equal((await fetch(gameOrigin + "/api/race-event?code=" + testCode)).status, 404);
  assert.deepEqual(record.errors, []);
  record.presetInActualSim = actual;
  record.actualField = 4;
  record.publicAdminDisabled = true;
  record.closedLinkRejected = true;
  record.ok = true;
} catch (error) {
  record.error = String(error.stack || error.message).replace(/[?&]event=[\w-]+/g, "?event=[testing]");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([gameServer, controlServer].map(server => new Promise(resolve => server.close(resolve))));
  await writeFile(path.resolve(release, "race-control-test.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
