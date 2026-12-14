import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "../../preview.mjs";

const [upstream, release, output = "work/physics-ab/lc26-fidelity"] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const { physicsFidelity, localPhysicsOverride } = JSON.parse(await readFile(path.resolve(release, "build.json"), "utf8"));
assert(["aero", "power", "tyres", "combined"].includes(physicsFidelity));
const expected = Object.fromEntries(["aero", "power", "tyres"].map(key => [key, physicsFidelity === "combined" || key === physicsFidelity]));
const server = createPreview(path.resolve(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [];
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  for (const mode of ["main", "worker"]) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: "en-US" });
    try {
      await context.route("**/*", route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
      await context.addInitScript(() => {
        localStorage.setItem("bugesera.onboarded", "1");
        localStorage.setItem("bugesera.track", "rwanda_official_short");
        localStorage.setItem("bugesera.settings.v1", JSON.stringify({ ui: { language: "en" }, graphics: { quality: "low" } }));
      });
      const page = await context.newPage();
      page.setDefaultTimeout(45000);
      const errors = [], workers = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("worker", worker => workers.push(new URL(worker.url()).pathname));
      const engineRequest = localPhysicsOverride === false ? "classic" : "rigid";
      await page.goto(`${origin}/drive/?proof=1&lc26engine=${engineRequest}&sim=${mode}`, { waitUntil: "domcontentloaded" });
      await page.locator("span:visible").filter({ hasText: /^press any key to continue$/i }).first().waitFor();
      const loaded = await page.evaluate(() => window.__labDrivingState?.());
      assert(loaded?.assetStatus?.originalTrack && loaded?.assetStatus?.originalCar, "Original track and car must load");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: /^drive\b/i }).first().click();
      await page.waitForFunction(() => window.__labDrivingState?.()?.phase === "driving");
      if (mode === "main") assert.deepEqual((await page.evaluate(() => window.__labDrivingState?.())).physicsFidelity, expected);
      if (mode === "worker") assert(workers.some(p => p.includes("sim-worker")), "Simulation worker missing");
      await page.keyboard.down("ArrowUp");
      await page.waitForFunction(() => window.__labDrivingState?.()?.speed > 8);
      await page.keyboard.up("ArrowUp");
      const final = await page.evaluate(() => window.__labDrivingState?.());
      assert.deepEqual(errors, []);
      results.push({ mode, engineRequest, track: loaded.trackId, loadedOriginalAssets: true, workerStarted: workers.some(p => p.includes("sim-worker")),
        inspectedMainPhysics: mode === "main" ? final.physicsFidelity : null, speedMpsAfterKeyboardInput: final.speed });
    } finally {
      await context.close();
    }
  }
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, "browser.json"), JSON.stringify({ physicsFidelity, results }, null, 2) + "\n");
  console.log(JSON.stringify(results));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
