import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPreview } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";

const [upstream, build, dest, quality = "medium", track = "rwanda_official"] = process.argv.slice(2);
const posterOnly = process.argv.includes("--poster-only");
assert(build && dest && ["low", "medium", "high"].includes(quality));
const release = resolve(build), output = resolve(dest);
await mkdir(output, { recursive: true });
const { chromium } = createRequire(resolve(upstream, "package.json"))("playwright-core");
const viewport = { width: 1280, height: 720 }, cloudSeed = 20261207;
const filePaths = { afternoon: "01-afternoon.png", golden_hour: "02-golden-hour.png" };
const posterLook = { sunElevationDeg: 23, sunAzimuthDeg: 269, cloud: .24, coolFillMultiplier: 1.7, exposureMultiplier: 1,
  camera: { position: [465.3, 44.8, -9.8], lookAt: [500, 44, -4.7], fov: 32 }, cleanImage: true };
const listen = (server, port = 0) => new Promise(done => server.listen(port, "127.0.0.1", () => done(server.address().port)));
const close = server => new Promise(done => server.close(done));
const errors = [], captures = [];

// Headless native WebGL, no playback or scene mutation. The private, frozen
// staging clock holds the 24 AI cars on their own grid slots for both captures.
const browser = await chromium.launch({ channel: "chrome", headless: true,
  args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"],
});
try {
  for (const timeOfDay of posterOnly ? ["afternoon"] : ["afternoon", "golden_hour"]) {
    const stateDir = await mkdtemp(join(tmpdir(), "pitwall-grid-lighting-"));
    const reservation = createServer(), port = await listen(reservation);
    await close(reservation);
    const origin = `http://127.0.0.1:${port}`;
    const frozenNow = Date.now(), now = () => frozenNow;
    const registry = createRaceControl({ file: join(stateDir, "race.json"), publicOrigin: origin, now });
    const game = createPreview(join(release, "web"), { registry, now });
    const control = createPreview(join(release, "web"), { registry, now, controlOnly: true });
    await listen(game, port);
    const desk = `http://127.0.0.1:${await listen(control)}`;
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    try {
      await context.addInitScript(({ quality: q, poster }) => {
        localStorage.setItem("bugesera.onboarded", "1");
        localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: q, autoQuality: false }, ui: { language: "en" },
          ...(poster && { racingLine: false, hud: { showPlayerNames: false } }) }));
      }, { quality, poster: posterOnly });
      let originalAppSha256 = null;
      if (posterOnly) {
        // An ephemeral Playwright response override for this exact V6 build.
        // Its weather/physics calculations still read the untouched wx + ci.
        const original = await readFile(join(release, "web/assets/app.js"), "utf8");
        originalAppSha256 = createHash("sha256").update(original).digest("hex");
        let patched = original;
        const replace = (before, after) => {
          assert.equal(patched.split(before).length, 2, `expected exact V6 marker ${before}`);
          patched = patched.replace(before, after);
        };
        const { sunElevationDeg, sunAzimuthDeg, cloud, coolFillMultiplier, exposureMultiplier, camera } = posterLook;
        replace("Vc.setConditions(ci);let St=$4(ci.elevationDeg);", `Vc.setConditions({...ci,elevationDeg:${sunElevationDeg},azimuthDeg:${sunAzimuthDeg},cloud:${cloud}});Vc.fillLight.intensity*=${coolFillMultiplier};Cn.toneMappingExposure*=${exposureMultiplier};let St=$4(ci.elevationDeg);`);
        replace("la.probe&&Rr.position.toArray(la.cameraPosition),Hs.updateEnvironment(N*.001)",
          `Rr.position.set(${camera.position}),Rr.up.set(0,1,0),Rr.lookAt(${camera.lookAt}),Rr.fov=${camera.fov},Rr.updateProjectionMatrix(),la.probe&&Rr.position.toArray(la.cameraPosition),Hs.updateEnvironment(N*.001)`);
        await context.route("**/assets/app.js", route => route.fulfill({ status: 200, contentType: "text/javascript", body: patched }));
      }
      const admin = await context.newPage();
      admin.on("pageerror", error => errors.push(error.message));
      await admin.goto(desk);
      await admin.getByLabel("赛事类型").selectOption("drill");
      await admin.getByLabel("赛道布局").selectOption(track);
      await admin.getByLabel("演练发车程序").selectOption("warmup");
      await admin.getByLabel("AI 车手数量").fill("24");
      await admin.locator("#name").fill("PITWALL · 发车格光照对照");
      await admin.locator("#weather").selectOption("clear");
      await admin.locator("#timeOfDay").selectOption(timeOfDay);
      await admin.getByRole("button", { name: "发布给车手", exact: true }).click();
      const invite = new URL(await admin.getByRole("link", { name: /打开 AI 演练运行窗口/ }).getAttribute("href"));
      invite.searchParams.set("proof", "1"); invite.searchParams.set("cloudseed", String(cloudSeed));
      const runner = await context.newPage();
      runner.on("pageerror", error => errors.push(error.message));
      await runner.bringToFront();
      await runner.goto(invite.href, { waitUntil: "domcontentloaded" });
      await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 200 });
      await runner.keyboard.press("Enter");
      await runner.getByRole("button", { name: "启用观赛窗口", exact: true }).click();
      await admin.getByRole("button", { name: "放行暖胎圈", exact: true }).click({ timeout: 45000 });
      await runner.bringToFront();
      await runner.waitForFunction(timeOfDay => {
        const frame = window.__labDrivingState?.();
        return frame?.conditions?.timeOfDay === timeOfDay && frame?.assetStatus?.originalTrack && frame?.assetStatus?.originalCar &&
          frame?.drillRoom?.warmup?.stage === "hold" && frame?.drill?.cars?.length === 24 &&
          frame.drill.cars.every(c => Math.abs(c.speed) < .1) && frame.drillView?.driver;
      }, timeOfDay, { timeout: 45000, polling: 160 });
      const canvas = runner.locator("canvas").filter({ visible: true }).first();
      await canvas.waitFor();
      const native = await runner.evaluate(() => {
        const frame = window.__labDrivingState();
        const canvas = [...document.querySelectorAll("canvas")].find(c => c.clientWidth === innerWidth && c.clientHeight === innerHeight);
        const gl = canvas?.getContext("webgl2");
        const debug = gl?.getExtension("WEBGL_debug_renderer_info");
        return { assetStatus: frame.assetStatus, view: frame.drillView, conditions: frame.conditions,
          stage: frame.drillRoom.warmup.stage, nativeGrid: frame.drill.cars.map(c => ({ grid: c.grid, pos: c.pos, speed: c.speed })),
          renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null };
      });
      assert.equal(new Set(native.nativeGrid.map(row => row.pos.join(","))).size, 24);
      // Hide only the HTML broadcast controls in the screenshot call. Game
      // cars, asphalt, weather, materials and shadows come from the native canvas.
      const file = posterOnly ? "03-poster-look.png" : filePaths[timeOfDay];
      await runner.screenshot({ path: join(output, file), animations: "disabled",
        style: ".ai-drill-hud, .nameplate-layer { visibility:hidden !important }" });
      captures.push({ file, timeOfDay, ...native, ...(posterOnly && { originalAppSha256, posterLook }) });
      console.log(`${timeOfDay}: captured ${native.nativeGrid.length} parked cars, ${native.view.camera}, ${native.renderer ?? "WebGL"}`);
    } finally {
      await context.close();
      await Promise.all([close(game), close(control)]);
    }
  }
  const base = posterOnly ? JSON.parse(await readFile(join(output, "grid-lighting-proof.json"), "utf8")).captures[0] : captures[1];
  assert.deepEqual(captures[0].nativeGrid, base.nativeGrid, "native grid must stay the same");
  assert.deepEqual(captures[0].view, base.view, "native camera selection must stay the same");
  assert.deepEqual(errors, []);
  await writeFile(join(output, posterOnly ? "poster-look-proof.json" : "grid-lighting-proof.json"), JSON.stringify({ ok: true, build: release, track, cloudSeed, quality, viewport, captures }, null, 2) + "\n");
} finally {
  await browser.close();
}
