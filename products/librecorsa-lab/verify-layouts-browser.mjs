import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview, mount } from "./preview.mjs";

const [upstreamArg, releaseArg] = process.argv.slice(2);
const mobileOnly = process.argv.includes("--mobile");
const upstream = path.resolve(upstreamArg), release = path.resolve(releaseArg);
const { chromium } = createRequire(path.join(upstream, "package.json"))("playwright-core");
const output = path.join(release, "qa");
await mkdir(output, { recursive: true });
const server = createPreview(path.join(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const target = `${origin}${mount}index.html?proof=1`;
const shortId = "rwanda_official_short", fullId = "rwanda_official";
const shortDataUrl = `${origin}${mount}tracks/${shortId}/track_data.json`;
const timeout = 36000;
const record = { desktop: {}, mobile: {}, errors: [], offOrigin: [] };
let browser, page;

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  for (const mobile of mobileOnly ? [true] : [false, true]) {
    const result = mobile ? record.mobile : record.desktop;
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, hasTouch: mobile, isMobile: mobile, locale: mobile ? "zh-TW" : "en-US" });
    const urls = new Set();
    await context.addInitScript(({ mobile }) => {
      if (!localStorage.getItem("bugesera.settings.v1")) localStorage.setItem("bugesera.settings.v1", JSON.stringify({
        graphics: { quality: "low" }, touch: { mode: mobile ? "on" : "auto", layout: "buttons" },
        ui: { language: mobile ? "zh-Hant" : "en" },
      }));
      localStorage.setItem("bugesera.onboarded", "1");
      if (mobile) window.toy = { isSupport: () => true,
        getContainerState: () => Promise.resolve({ safeArea: { top: 26, bottom: 24, left: 2, right: 2 } }),
        onContainerChange: () => () => {},
      };
    }, { mobile });
    page = await context.newPage();
    page.setDefaultTimeout(timeout);
    page.on("pageerror", error => record.errors.push(error.message));
    page.on("request", req => {
      if (req.url().startsWith(`${origin}/`)) urls.add(req.url());
      else if (/^https?:/.test(req.url())) record.offOrigin.push(req.url());
    });
    page.on("response", res => { if (res.status() >= 400 && !(res.status() === 503 && res.url() === shortDataUrl)) record.errors.push(`${res.status()} ${res.url()}`); });
    await context.route("**/*", route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
    const screenshot = name => page.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
    const pressStart = async () => {
      const prompt = page.locator("span:visible").filter({ hasText: mobile ? /^(tap to continue|點擊螢幕繼續)$/i : /^(press any key to continue|按任意鍵繼續)$/i }).first();
      await prompt.waitFor({ state: "visible" });
      if (mobile) await prompt.tap();
      else await page.keyboard.press("Enter");
    };
    const probe = () => page.evaluate(() => window.__labDrivingState?.());
    const loadTrack = async (id) => {
      await page.waitForFunction(trackId => document.querySelector("main[data-track-id]")?.dataset.trackId === trackId && window.__labDrivingState?.()?.trackId === trackId, id);
      const value = await probe();
      assert.equal(value.pitLane, true);
      assert(Number.isFinite(value.s));
    };
    const driveButton = () => page.getByRole("button", { name: /^(drive|開始駕駛)\b|^開始駕駛$/i }).first();
    const circuitButton = () => page.getByRole("button", { name: /^(circuit\b|賽道)/i }).first();
    const picker = async () => {
      await circuitButton().click();
      const choice = page.getByText(/^(Short layout|短布局)$/i).first();
      if (!await choice.isVisible()) {
        const venue = page.getByRole("button", { name: /RISE Motordrome/i }).first();
        await venue.click();
      }
      await choice.waitFor({ state: "visible" });
      assert(await page.getByText(/^(Grand Prix layout|大奖赛布局)$/i).first().isVisible());
    };
    const pick = async id => page.getByText(id === shortId ? /^(Short layout|短布局)$/i : /^(Grand Prix layout|大奖赛布局)$/i).first().click();
    const confirm = () => page.getByRole("button", { name: /load circuit|載入賽道/i }).first().click();
    const drive = async id => {
      await driveButton().click();
      await page.waitForFunction(() => window.__labDrivingState?.()?.phase === "driving");
      const start = await probe();
      let devtools;
      if (mobile) {
        const gas = page.getByRole("button", { name: /throttle|油門/i }).first();
        await gas.waitFor({ state: "visible" });
        const box = await gas.boundingBox();
        assert(box && box.width >= 44 && box.height >= 44 && box.y + box.height < viewport.height - 23);
        devtools = await context.newCDPSession(page);
        await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2, id: 0 }] });
      } else await page.keyboard.down("ArrowUp");
      try {
        await page.waitForFunction(() => window.__labDrivingState?.()?.speed > 8);
        const end = await probe();
        assert.equal(end.trackId, id);
        assert(end.position.some((value, i) => Math.abs(value - start.position[i]) > .5));
        result[id] = { startS: start.s, speedMs: end.speed, pitLanePresent: end.pitLane };
        await screenshot(`${mobile ? "phone" : "desktop"}-${id}-drive`);
      } finally {
        if (devtools) await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        else await page.keyboard.up("ArrowUp");
      }
    };

    await page.goto(target, { waitUntil: "domcontentloaded" });
    await pressStart();
    await loadTrack(fullId);
    if (!mobile) {
      await drive(fullId);
      await page.reload({ waitUntil: "domcontentloaded" });
      await pressStart();
    }
    await picker();
    await pick(shortId);
    await screenshot(`${mobile ? "phone" : "desktop"}-layout-picker`);
    if (!mobile) {
      await page.route(shortDataUrl, route => route.fulfill({ status: 503, body: "Temporarily unavailable" }));
      await confirm();
      await page.getByRole("alert").filter({ hasText: "已保留当前赛道" }).waitFor();
      await loadTrack(fullId);
      await page.unroute(shortDataUrl);
      result.keptActiveAfterFailedLoad = true;
    }
    await confirm();
    await loadTrack(shortId);
    assert(urls.has(shortDataUrl));
    assert(![...urls].some(url => url.endsWith("/rwanda_official_short.glb")));
    await page.reload({ waitUntil: "domcontentloaded" });
    await pressStart();
    await loadTrack(shortId);
    result.shortPersists = true;
    await drive(shortId);
    if (!mobile) {
      await page.reload({ waitUntil: "domcontentloaded" });
      await pressStart();
      await picker();
      await pick(fullId);
      await confirm();
      await loadTrack(fullId);
      result.switchedBackToGrandPrix = true;
    }
    console.log(JSON.stringify({ platform: mobile ? "mobile" : "desktop", ...result }));
    await context.close();
  }
  assert.deepEqual(record.errors, []);
  assert.deepEqual(record.offOrigin, []);
  await writeFile(path.join(output, mobileOnly ? "mobile-browser.json" : "browser.json"), JSON.stringify(record, null, 2) + "\n");
} catch (error) {
  if (page) {
    console.error("State", await page.evaluate(() => window.__labDrivingState?.()).catch(() => null));
    console.error("UI", (await page.locator("body").innerText().catch(() => "")).slice(0, 1800));
    await page.screenshot({ path: path.join(output, "debug.png"), timeout: 5000 }).catch(() => {});
  }
  console.error(record);
  throw error;
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
