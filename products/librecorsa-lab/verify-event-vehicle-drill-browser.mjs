import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";
import { checkBroadcastHeading } from "./racewall/verify-broadcast-browser-motion.mjs";

const [upstream, release, output, vehicle = "bmw-m4-gt3"] = process.argv.slice(2);
const out = path.resolve(output ?? release), dist = path.resolve(release, "web");
const vehicles = {
  "bmw-m4-gt3": { physics: "amg-gt3", body: "/cars/bmw-m4-gt3/model/bmw-m4-gt3.glb", title: /BMW/ },
  "amg-gt3": { physics: "amg-gt3", body: "/cars/amg-gt3-evo/model/amg-gt3-evo.glb", title: /AMG/ },
  lc25: { physics: "lc25", body: "/cars/lc25/model/lc25.glb", title: /LC25/ },
};
assert(Object.hasOwn(vehicles, vehicle));
const { physics, body, title } = vehicles[vehicle];
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const wire = createRequire(import.meta.url)(path.resolve(release, "race-runtime.cjs"));
const data = path.join(await mkdtemp(path.join(tmpdir(), "pitwall-fleet-drill-")), "race.json");
const open = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const slot = createServer(), port = await open(slot);
await close(slot);
const origin = "http://127.0.0.1:" + port;
const registry = createRaceControl({ file: data, publicOrigin: origin });
const game = createPreview(dist, { registry }), control = createPreview(dist, { registry, controlOnly: true });
await open(game, port);
const adminOrigin = "http://127.0.0.1:" + await open(control);
await mkdir(out, { recursive: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const result = { vehicle, physics, body, errors: [], runner: {}, spectator: {} };
let browser, runner, spectator;

const monitor = (page, target) => {
  target.models = {};
  target.audioManifests = {};
  page.setDefaultTimeout(40000);
  page.on("pageerror", error => result.errors.push(error.message));
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin !== origin) return;
    const model = url.pathname.match(/(\/cars\/.*\.glb)$/)?.[1];
    if (model && !target.models[model]) target.models[model] = response.status();
    const manifest = url.pathname.match(/(\/[^/]+\/audio\/manifest\.json)$/)?.[1];
    if (manifest && !target.audioManifests[manifest]) target.audioManifests[manifest] = response.status();
  });
};
const read = page => page.evaluate(() => window.__labDrivingState?.());
const settings = () => {
  localStorage.setItem("bugesera.onboarded", "1");
  localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
};
const proofUrl = async (page, name) => {
  const link = page.getByRole("link", { name });
  await link.waitFor();
  const url = new URL(await link.getAttribute("href"));
  url.searchParams.set("proof", "1");
  return url.href;
};
const expectOriginal = (state, role) => {
  assert.equal(state.carId, vehicle, role + " presentation vehicle");
  assert.equal(state.vehicleModel, physics, role + " simulation profile");
  assert.equal(state.assetStatus?.originalCar, true, role + " original body rather than a proxy");
};
const isCrossModel = url => vehicle === "bmw-m4-gt3" ? url.startsWith("/cars/amg-gt3-evo/") :
  url.startsWith("/cars/bmw-m4-gt3/");

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 780 } });
  await context.addInitScript(settings);
  const admin = await context.newPage();
  admin.on("pageerror", error => result.errors.push(error.message));
  await admin.goto(adminOrigin);
  await admin.getByLabel("赛事类型").selectOption("drill");
  if (await admin.locator("#aiStart").count()) await admin.getByLabel("演练发车程序").selectOption("direct");
  await admin.getByLabel("赛车", { exact: true }).selectOption(vehicle);
  await admin.getByLabel("赛事名称").fill("GT3 车型联机演练");
  await admin.getByLabel("赛道布局").selectOption("rwanda_official_short");
  await admin.getByLabel("AI 车手数量").fill("2");
  await admin.getByLabel("正赛圈数").fill("2");
  await button(admin, "发布给车手").click();
  await admin.locator("#active-detail").filter({ hasText: title }).waitFor();
  runner = await context.newPage();
  monitor(runner, result.runner);
  await runner.bringToFront();
  await runner.goto(await proofUrl(admin, /打开 AI 演练运行窗口/), { waitUntil: "domcontentloaded" });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 200 });
  expectOriginal(await read(runner), "runner");
  assert.equal(result.runner.models[body], 200);
  await runner.keyboard.press("Enter");
  await button(runner, "启用观赛窗口").click();
  await admin.getByText("2 辆 AI 赛车已准备", { exact: false }).waitFor();
  await button(admin, "同步发车").click();
  await runner.waitForFunction(() => {
    const d = window.__labDrivingState?.()?.drill;
    return d?.cars.length === 2 && d.cars.every(c => c.speed > 12) && d?.elapsed > 0;
  });
  const runnerState = await read(runner);
  expectOriginal(runnerState, "moving runner");
  result.runner.motion = runnerState.drill.cars.map(c => ({ grid: c.grid, speed: c.speed, progress: c.dist }));

  spectator = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  await spectator.addInitScript(settings);
  monitor(spectator, result.spectator);
  const seenPoses = new Map(), memory = new wire.StateInfoMemory();
  spectator.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/api/race-broadcast") return;
    socket.on("framereceived", ({ payload }) => {
      if (!Buffer.isBuffer(payload)) return;
      for (let offset = 0; offset + 2 < payload.length;) {
        const size = payload.readUInt16LE(offset);
        offset += 2;
        if (!size || offset + size > payload.length) break;
        const decoded = wire.decodeState(payload.subarray(offset, offset + size), memory);
        offset += size;
        if (!decoded.ok) continue;
        const { packet } = decoded;
        if (decoded.info) memory.set(packet.peerId, decoded.info);
        seenPoses.set(packet.peerId, { peer: packet.peerId, vehicle: packet.vehicle, speed: packet.speedKmh });
      }
    });
  });
  await spectator.goto(await proofUrl(admin, /打开比赛转播/), { waitUntil: "domcontentloaded" });
  await spectator.waitForFunction(() => window.__labDrivingState?.()?.broadcast?.rendered, null, { timeout: 105000, polling: 200 });
  expectOriginal(await read(spectator), "spectator");
  assert.equal(result.spectator.models[body], 200);
  await spectator.locator(".broadcast-kicker").filter({ hasText: title }).waitFor();
  const follow = button(spectator, "跟拍 AI 02");
  await follow.waitFor({ state: "visible" });
  await follow.press("Enter");
  await spectator.waitForFunction(() => window.__labDrivingState?.()?.broadcast.rendered === "ai_2");
  result.spectator.motion = await checkBroadcastHeading(spectator, "tv_side", "ai_2");
  assert.equal(seenPoses.size, 2);
  assert([...seenPoses.values()].every(p => p.vehicle === physics && p.speed > 0));
  result.spectator.relayedPoses = [...seenPoses.values()];
  assert(!Object.keys(result.spectator.models).some(isCrossModel), "spectator never fetched the other GT3 body");
  await spectator.screenshot({ path: path.join(out, vehicle + "-drill-spectator.png"), animations: "disabled" });
  assert.deepEqual(result.errors, []);
  result.ok = true;
} catch (error) {
  result.error = String(error.stack ?? error);
  for (const [role, page] of [["runner", runner], ["spectator", spectator]]) {
    if (!page) continue;
    result[role].lastState = await read(page).then(s => s && ({ carId: s.carId, vehicleModel: s.vehicleModel,
      assetsReady: s.assetsReady, assetStatus: s.assetStatus, phase: s.phase, rendered: s.broadcast?.rendered })).catch(() => null);
    await page.screenshot({ path: path.join(out, vehicle + "-" + role + "-error.png"), timeout: 5000 }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([close(game), close(control)]);
  await writeFile(path.join(out, `${vehicle}-drill-browser-result.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
}
