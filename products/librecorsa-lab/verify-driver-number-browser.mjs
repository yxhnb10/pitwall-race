import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [upstream, releaseArg] = process.argv.slice(2);
assert(upstream && releaseArg, "usage: node verify-driver-number-browser.mjs <playwright package root> <candidate release>");
const release = path.resolve(releaseArg);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const dir = await mkdtemp(path.join(tmpdir(), "pitwall-driver-number-"));
// Run the exact packaged relay and preview against this candidate's compiled client.
execFileSync("python", ["-c", [
  "import sys, zipfile", "with zipfile.ZipFile(sys.argv[1]) as archive:",
  " for name in archive.namelist():",
  "  if name == 'preview.mjs' or name.startswith('racewall/'): archive.extract(name, sys.argv[2])",
].join("\n"), path.join(release, "LibreCorsa-local-preview.zip"), dir]);
const load = name => import(pathToFileURL(path.join(dir, name)).href);
const [{ createPreview }, { createRaceControl, defaults }] = await Promise.all([
  load("preview.mjs"), load("racewall/control.mjs"),
]);
const listen = (app, port = 0) => new Promise(resolve => app.listen(port, "127.0.0.1", () => resolve(app.address().port)));
const close = app => new Promise(resolve => app.close(resolve));
const reservation = createServer(), port = await listen(reservation);
await close(reservation);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ publicOrigin: origin, file: path.join(dir, "event.json") });
const dist = path.join(release, "web");
const app = createPreview(dist, { registry }), steward = createPreview(dist, { registry, controlOnly: true });
await listen(app, port);
const control = `http://127.0.0.1:${await listen(steward)}`;
let browser;
try {
  const controlUrl = control + "/api/racecontrol";
  const { csrf } = await fetch(controlUrl).then(res => res.json());
  const published = await fetch(controlUrl, { method: "POST", headers: {
    origin: control, "content-type": "application/json", "x-race-control-token": csrf,
  }, body: JSON.stringify({ action: "publish", revision: 0, newLink: true,
    preset: { ...defaults, mode: "multiplayer", trackId: "rwanda_official_short", name: "车号登录测试" } }) });
  const eventBody = await published.json();
  assert.equal(published.status, 200, eventBody.error);
  const event = eventBody.event.code;
  assert.match(event, /^[\w-]{16}$/);
  const invite = origin + "/drive/?event=" + encodeURIComponent(event) + "&proof=1";
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  let state = "lookup-error", carNumber = null, started = 0;
  const takes = ["02", "3"], claims = [];
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" } }));
  });
  await context.route(origin + "/auth/pitwall/driver-start", async route => {
    const req = route.request();
    assert.equal(req.method(), "POST");
    assert.deepEqual([...new URLSearchParams(req.postData())], [["event", event]]);
    started++;
    state = "signed-in";
    await route.fulfill({ status: 303, headers: { location: invite } });
  });
  const profile = () => ({ authenticated: true, name: "PITWALL 车手", carNumber, taken: takes });
  await context.route(origin + "/api/race/driver-number", async route => {
    const req = route.request();
    if (req.method() === "GET") {
      if (state === "lookup-error") return route.fulfill({ status: 503, json: { error: "fixture failure" } });
      return route.fulfill({ status: 200, json: state === "signed-in" ? profile() : { authenticated: false } });
    }
    assert.equal(req.method(), "POST");
    const input = req.postDataJSON();
    assert.deepEqual(Object.keys(input), ["carNumber"]);
    assert.equal(typeof input.carNumber, "string");
    claims.push(input.carNumber);
    if (input.carNumber === "003") {
      takes.push("003");
      return route.fulfill({ status: 409, json: { ...profile(), error: "该车号刚被其他车手选用。" } });
    }
    assert.equal(input.carNumber, "03");
    carNumber = input.carNumber;
    return route.fulfill({ status: 200, json: profile() });
  });
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(45000);
  const button = name => page.getByRole("button", { name, exact: true });
  const lobby = page.locator(".league-lobby");
  const titleReady = async () => {
    await page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 200 });
    if (!await page.locator("[data-title-menu]").isVisible()) await page.keyboard.press("Enter");
    await lobby.waitFor();
  };
  const capture = file => page.screenshot({ path: path.join(release, `driver-number-${file}.png`), animations: "disabled" });
  await page.goto(invite, { waitUntil: "domcontentloaded" });
  await titleReady();
  await lobby.getByText("暂时无法确认车手登录状态。", { exact: true }).waitFor();
  assert.equal(await button("进入候场").count(), 0);
  state = "signed-out";
  await lobby.getByRole("button", { name: "重试", exact: true }).tap();
  await button("使用 PITWALL 通行令牌登录").waitFor();
  assert.equal(await button("进入候场").count(), 0);
  await capture("login");
  await button("使用 PITWALL 通行令牌登录").tap();
  await titleReady();
  assert.equal(started, 1);
  const input = page.getByLabel("选择你的车号");
  await input.waitFor();
  const hit = await button("确认车号").boundingBox();
  assert(hit && hit.height >= 44);
  assert.equal(await input.getAttribute("inputmode"), "numeric");
  for (const blocked of ["001", "017", "02"]) {
    await input.fill(blocked);
    await button("确认车号").tap();
    await lobby.locator("#league-car-number-error").filter({ hasText: /保留|已被使用/ }).waitFor();
  }
  assert.deepEqual(claims, []);
  await input.fill("003");
  await button("确认车号").tap();
  await lobby.getByText("#003 已被使用，请选另一个车号。", { exact: true }).waitFor();
  await capture("conflict");
  assert.equal(await input.inputValue(), "003");
  await input.fill("003");
  await button("确认车号").tap();
  await lobby.getByText("#003 已被使用，请选另一个车号。", { exact: true }).waitFor();
  assert.deepEqual(claims, ["003"]);
  await input.fill("03");
  await button("确认车号").tap();
  await lobby.getByText("#03", { exact: true }).waitFor();
  await capture("selected");
  assert.deepEqual(claims, ["003", "03"]);
  assert.equal(await page.getByLabel("参赛车手名").inputValue(), "PITWALL 车手");
  assert.equal(await page.getByLabel("参赛车手名").evaluate(el => document.activeElement === el), true);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.reload({ waitUntil: "domcontentloaded" });
  await titleReady();
  await lobby.getByText("#03", { exact: true }).waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(started, 1);
  await button("进入候场").tap();
  await lobby.getByText("候场车阵", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  const report = { ok: true, release, viewport: "390 × 844 touch", integration: "native Chrome room, real localhost event and race relay, simulated OAuth and driver number service",
    checks: ["login service failure blocks join and retry recovers", "native authorization form retains event only",
      "reserved and exact duplicate numbers rejected", "server conflict refreshes availability", "03 can be claimed with 003 and 3 already taken",
      "leading zeros remain and reload reuses driver number",
      "mobile controls reachable", "driver joins after selection"] };
  await writeFile(path.join(release, "driver-number-browser-result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([close(app), close(steward)]);
  await rm(dir, { recursive: true, force: true });
}
