import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview, mount } from "./preview.mjs";

const [upstream, release, remote] = process.argv.slice(2);
if (remote && remote !== "https://race.pitwallf1.tech") throw Error("Unexpected live target");
const output = path.join(release, remote ? "racewall-online" : "racewall-local");
await mkdir(output, { recursive: true });
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const server = remote ? null : createPreview(path.join(release, "web"));
if (server) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = remote || "http://127.0.0.1:" + server.address().port;
const record = { origin, errors: [], outside: [], sizes: [] };
let browser, driver, desk;
async function openTitle(page) {
  await page.locator("span:visible").filter({ hasText: /^press any key to continue$/i }).first()
    .waitFor({ state: "visible", timeout: 105000 });
  // Enter also activates the focused Drive button on an already loaded title.
  await page.keyboard.press("Period");
  await page.locator("[data-title-menu]").waitFor();
}
const guard = async context => {
  await context.route("**/*", route => {
    const url = route.request().url();
    if (url.startsWith(origin + "/")) return route.continue();
    if (url.startsWith("https:") || url.startsWith("http:")) record.outside.push(new URL(url).origin);
    return route.abort();
  });
};
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  const racing = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const engineering = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await guard(racing); await guard(engineering);
  await racing.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({
      graphics: { quality: "low" }, ui: { language: "en" },
      race: { opponents: 5, grid: "middle", startMode: "standing", launch: "assisted", qualifying: 0 },
    }));
  });
  driver = await racing.newPage();
  desk = await engineering.newPage();
  for (const page of [driver, desk]) {
    page.setDefaultTimeout(32000);
    page.on("pageerror", e => record.errors.push(e.message));
    page.on("response", r => { if (r.status() >= 400) record.errors.push(r.status() + " " + new URL(r.url()).pathname); });
  }
  await driver.goto(origin + (remote ? "/" : mount + "index.html"), { waitUntil: "domcontentloaded" });
  await openTitle(driver);
  await driver.getByRole("button", { name: "车队工程台" }).click();
  await driver.getByLabel("车手名").fill("车队联调 · 长昵称测试一二三四五六七八九");
  await driver.getByRole("button", { name: "开启车手席位" }).click();
  await driver.waitForFunction(() => document.querySelector("#racewall-invite")?.value?.includes("/engineer/#"));
  const invite = await driver.getByLabel("工程师邀请").inputValue();
  await driver.getByRole("button", { name: "关闭车队设置" }).click();
  await desk.goto(invite, { waitUntil: "domcontentloaded" });
  await desk.getByText("等待车手上赛道", { exact: true }).waitFor();
  assert(!desk.url().includes("#"));
  assert.equal(await desk.locator('[data-call="box"]').isDisabled(), true, "waiting for driver must disable radio");
  await driver.bringToFront();
  await driver.getByRole("button", { name: /^drive\b/i }).first().click();
  await driver.waitForFunction(() => window.__lcRaceWallCapture?.().frame?.phase === "driving");
  await driver.keyboard.down("ArrowUp");
  try {
    await desk.waitForFunction(() => document.querySelector("#link-state")?.dataset.state === "live" && Number(document.querySelector("#car-speed")?.textContent) > 25);
    record.receivedActualSpeed = Number(await desk.locator("#car-speed").textContent());
    assert(await desk.locator("#track-line").getAttribute("d"));
    assert(await desk.locator("#pit-line").getAttribute("d"));
    assert.equal(await desk.locator("#player-dot").isVisible(), true);
    assert.match(await desk.locator("#temp-0").textContent(), /^\d+$/);
    assert.match(await desk.locator("#pressure-0").textContent(), /^\d+\.\d$/);
    assert.equal(await desk.locator("#gap-ahead").textContent(), "—");
    assert.equal(await desk.locator("#gap-behind").textContent(), "—");
    assert.match(await desk.locator("#pit-details").textContent(), /限速 \d+ km\/h/);
    await desk.locator('[data-call="box"]').click();
    await driver.getByRole("button", { name: "确认收到" }).waitFor();
    await desk.getByText("车手已收到", { exact: true }).waitFor();
  } finally {
    await driver.keyboard.up("ArrowUp");
  }
  await driver.screenshot({ path: path.join(output, "driver-box-call.png"), animations: "disabled" });
  await driver.getByRole("button", { name: "确认收到" }).click();
  await desk.getByText("车手已确认", { exact: true }).waitFor();
  await desk.screenshot({ path: path.join(output, "engineer-desktop.png"), animations: "disabled" });
  for (const [width, height] of [[1366, 768], [1280, 720], [768, 844], [680, 768], [430, 844], [390, 844], [320, 844]]) {
    await desk.setViewportSize({ width, height });
    const bounds = await desk.evaluate(() => ({
      screen: innerWidth,
      page: document.documentElement.scrollWidth,
      tooWide: [...document.querySelectorAll(".car-strip dd,.sectors span,.join-entry,.gap-strip dd,.rubber")].filter(e => e.scrollWidth > e.clientWidth + 1).length,
      callHeight: document.querySelector("[data-call=box]").getBoundingClientRect().height,
      visible: ["#gap-behind", "#car-speed", "#pressure-3", "#brake-val", "[data-call=push]", "#laps-body"].filter(selector => {
        return document.querySelector(selector).getBoundingClientRect().bottom <= innerHeight;
      }).length,
    }));
    assert.equal(bounds.page, bounds.screen);
    assert.equal(bounds.tooWide, 0);
    assert(bounds.callHeight >= 44);
    if (width >= 1280) assert.equal(bounds.visible, 6, "desktop key instruments must fit on a single screen");
    if (width === 680) assert(bounds.visible >= 5, "split-screen must keep radio and car data in view");
    record.sizes.push({ width, height, ...bounds });
    if (width === 1280) await desk.screenshot({ path: path.join(output, "engineer-one-screen.png"), animations: "disabled" });
    if (width === 680) await desk.screenshot({ path: path.join(output, "engineer-split-screen.png"), animations: "disabled" });
    if (width === 390) await desk.screenshot({ path: path.join(output, "engineer-phone.png"), fullPage: true, animations: "disabled" });
  }
  await driver.bringToFront();
  await driver.keyboard.press("Escape");
  await desk.getByText("驾驶已暂停", { exact: true }).waitFor();
  assert.equal(await desk.locator('[data-call="box"]').isDisabled(), true, "pause must disable radio");
  await driver.close();
  await desk.getByText("车手已结束", { exact: true }).or(desk.getByText("遥测已中断", { exact: true })).waitFor({ timeout: 15000 });
  record.closeState = await desk.locator("#link-label").textContent();

  driver = await racing.newPage();
  driver.setDefaultTimeout(35000);
  driver.on("pageerror", e => record.errors.push(e.message));
  driver.on("response", r => { if (r.status() >= 400) record.errors.push(r.status() + " " + new URL(r.url()).pathname); });
  await driver.goto(origin + (remote ? "/" : mount + "index.html"), { waitUntil: "domcontentloaded" });
  await openTitle(driver);
  await driver.getByRole("button", { name: "车队工程台" }).click();
  await driver.getByLabel("车手名").fill("PITWALL 全车阵联调");
  await driver.getByRole("button", { name: "开启车手席位" }).click();
  await driver.waitForFunction(() => document.querySelector("#racewall-invite")?.value?.includes("/engineer/#"));
  const raceInvite = await driver.getByLabel("工程师邀请").inputValue();
  await driver.getByRole("button", { name: "关闭车队设置" }).click();
  await desk.setViewportSize({ width: 1280, height: 720 });
  await desk.goto(raceInvite, { waitUntil: "domcontentloaded" });
  await driver.bringToFront();
  await driver.getByRole("button", { name: /^race ai/i }).first().click();
  await driver.getByRole("button", { name: /^start race$/i }).first().click();
  await desk.waitForFunction(() => document.querySelector("#field-dots").children.length === 5);
  await desk.waitForFunction(() => ["ahead", "behind"].every(side => document.querySelector("#gap-" + side).textContent.includes(" s")));
  record.fullField = {
    opponents: await desk.locator("#field-dots > g").count(),
    driverHighlight: await desk.locator("#player-dot").isVisible(),
    vehicles: await desk.locator("#field-count").textContent(),
    ahead: await desk.locator("#gap-ahead").textContent(),
    behind: await desk.locator("#gap-behind").textContent(),
  };
  assert.equal(record.fullField.vehicles, "6 辆车");
  assert.equal(record.fullField.driverHighlight, true);
  const marker = desk.locator("#field-dots > g").first();
  const previous = await marker.getAttribute("transform");
  await desk.waitForFunction(value => document.querySelector("#field-dots > g")?.getAttribute("transform") !== value, previous);
  await desk.screenshot({ path: path.join(output, "engineer-field.png"), animations: "disabled" });
  await driver.close();
  assert.deepEqual(record.errors, []);
  assert.deepEqual(record.outside, []);
  record.ok = true;
} catch (error) {
  record.error = String(error.stack || error.message).replace(/#[\w-]+\.[\w-]+/g, "#[private]");
  if (driver && !driver.isClosed()) await driver.screenshot({ path: path.join(output, "driver-failure.png") }).catch(() => {});
  if (desk && !desk.isClosed()) await desk.screenshot({ path: path.join(output, "engineer-failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, "result.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
