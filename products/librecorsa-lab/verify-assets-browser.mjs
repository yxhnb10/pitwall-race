import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "./preview.mjs";

const [upstream, release, mode, site, testcase] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const local = !site;
const server = local ? createPreview(path.resolve(release, "web")) : null;
if (server) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = site || "http://127.0.0.1:" + server.address().port;
if (!local && origin !== "https://race.pitwallf1.tech") throw Error("Unexpected asset test site");
const cases = [
  { name: "desktop-base", device: false, track: "rwanda_official" },
  { name: "mobile-short", device: true, track: "rwanda_official_short" },
  { name: "first-mesh-interrupted", device: false, track: "rwanda_official", transient: true },
].filter(item => !testcase || item.name === testcase);
assert(cases.length > 0);
const record = { origin, results: [] };
let browser;
const mesh = "/rwanda_official/rwanda_official.glb";
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server","--enable-gpu","--use-angle=d3d11","--ignore-gpu-blocklist"] });
  for (const item of cases) {
    const data = { name: item.name, warnings: [], failedRequests: [], models: [], fallback: false };
    record.results.push(data);
    const ctx = await browser.newContext({
      viewport: item.device ? { width:390, height:844 } : { width:1366, height:768 },
      hasTouch: item.device, isMobile: item.device, deviceScaleFactor: item.device ? 2 : 1, locale: "en-US",
    });
    try {
      await ctx.addInitScript(({ track, device }) => {
        localStorage.setItem("bugesera.onboarded", "1");
        localStorage.setItem("bugesera.track", track);
        localStorage.setItem("bugesera.settings.v1", JSON.stringify({ ui: { language: "en" }, ...(device && { touch: { mode: "on", layout: "buttons" } }) }));
        let seen = false;
        const observer = new MutationObserver(() => {
          if (seen) return;
          const node = document.querySelector("[data-loading-screen]");
          if (/Using fallback geometry/i.test(node?.textContent || "")) {
            seen = true;
            window.__fallbackSeen = true;
          }
        });
        observer.observe(document, { subtree: true, childList: true, characterData: true });
      }, item);
      const page = await ctx.newPage();
      page.on("pageerror", e => data.warnings.push(e.message));
      page.on("console", msg => {
        if (["warning","error"].includes(msg.type()) && !/ReadPixels|GL Driver Message|Do you trust/i.test(msg.text())) {
          data.warnings.push(msg.text().slice(0, 420));
        }
      });
      page.on("requestfailed", r => data.failedRequests.push({ path: new URL(r.url()).pathname.slice(0, 145), reason: r.failure()?.errorText }));
      page.on("response", r => {
        const url = new URL(r.url());
        if (/\.glb$/i.test(url.pathname)) data.models.push({ path: url.pathname, status: r.status() });
        else if (r.status() >= 400) data.failedRequests.push({ path: url.pathname, reason: r.status() });
      });
      let hits = 0;
      if (item.transient) await ctx.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && url.pathname.endsWith(mesh) && ++hits === 1) {
          return route.fulfill({ status: 503, contentType: "text/plain", body: "temporary test interruption" });
        }
        return route.continue();
      });
      const began = Date.now();
      await page.goto(origin + (local ? "/drive/?proof=1" : "/"), { waitUntil: "domcontentloaded", timeout: 35000 });
      const prompt = page.locator("span:visible").filter({ hasText: item.device ? /^tap to continue$/i : /^press any key to continue$/i }).first();
      try { await prompt.waitFor({ timeout: local ? 42000 : 180000 }); }
      catch (error) {
        data.loadState = await page.locator("[data-loading-screen]").innerText({ timeout: 1500 }).then(v => v.slice(0, 560)).catch(() => "");
        throw error;
      }
      data.readyMs = Date.now() - began;
      data.fallback = await page.evaluate(() => Boolean(window.__fallbackSeen));
      const assets = await page.evaluate(() => window.__labDrivingState?.()?.assetStatus || null);
      data.assets = assets;
      if (mode !== "observe") {
        assert.equal(data.fallback, false, item.name + ": app fell back after loading");
        if (local) {
          assert.equal(assets?.track, "done");
          assert.equal(assets?.car, "done");
          assert.equal(assets?.originalTrack, true);
          assert.equal(assets?.originalCar, true);
        }
        assert(data.models.some(r => r.path.endsWith(mesh) && r.status === 200), item.name + ": authored circuit was not loaded");
        assert(data.models.some(r => r.path.endsWith("/f12026.glb") && r.status === 200), item.name + ": original car was not loaded");
        if (item.transient) assert.equal(hits, 2, "interrupted track response should be retried once");
      }
    } catch (error) { data.error = String(error.message).slice(0, 850); process.exitCode = 1; }
    finally { await ctx.close(); }
    console.log(JSON.stringify(data));
  }
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(release, mode === "observe" ? "assets-before.json" : local ? "assets-local.json" : "assets-online.json"), JSON.stringify(record, null, 2));
}
