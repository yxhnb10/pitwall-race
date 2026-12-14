import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createPreview } from "./preview.mjs";

const [upstream, release, destination] = process.argv.slice(2, 5).map(value => path.resolve(value));
const only = process.argv[5];
assert(!only || ["hardware", "software", "undisclosed"].includes(only), "unknown graphics status test case");
const { chromium } = createRequire(path.join(upstream, "package.json"))("playwright-core");
await mkdir(destination, { recursive: true });
const server = createPreview(path.join(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const report = { browsers: {}, errors: [], externalRequests: [] };

async function inspect(backend, mask = false) {
  const software = backend === "software";
  const name = mask ? "undisclosed" : backend;
  const browser = await chromium.launch({
    channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--ignore-gpu-blocklist",
      software ? "--use-angle=swiftshader" : "--use-angle=d3d11",
      ...(software ? ["--enable-unsafe-swiftshader"] : ["--disable-software-rasterizer"])],
  });
  let page;
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: "zh-CN" });
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url.startsWith(origin + "/")) return route.continue();
      if (url.startsWith("https:") || url.startsWith("http:")) report.externalRequests.push(new URL(url).origin);
      return route.abort();
    });
    await context.addInitScript(mask => {
      localStorage.setItem("bugesera.onboarded", "1");
      localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-Hans" } }));
      const counted = new WeakSet();
      window.__gpuProofCanvasCount = 0;
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type, ...options) {
        const context = Reflect.apply(getContext, this, [type, ...options]);
        if (context && /^webgl2?$/.test(type) && !counted.has(this)) {
          counted.add(this);
          window.__gpuProofCanvasCount++;
        }
        return context;
      };
      if (mask) {
        for (const constructor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
          if (!constructor) continue;
          const extension = constructor.prototype.getExtension;
          constructor.prototype.getExtension = function(key) {
            return key === "WEBGL_debug_renderer_info" ? null : Reflect.apply(extension, this, [key]);
          };
        }
      }
    }, mask);
    page = await context.newPage();
    page.setDefaultTimeout(75_000);
    page.on("pageerror", error => report.errors.push(error.message));
    await page.goto(origin + "/drive/?proof=1", { waitUntil: "domcontentloaded" });
    const prompt = page.locator("span:visible").filter({ hasText: /^(点击屏幕继续|按任意键继续)$/ }).first();
    await prompt.waitFor({ state: "visible" });
    await page.keyboard.press("Enter");
    const settingsButton = page.getByRole("button", { name: "设置", exact: true }).first();
    await settingsButton.waitFor();
    const startCount = await page.evaluate(() => window.__gpuProofCanvasCount);
    assert(startCount > 0, "the game created the underlying graphics context");
    await settingsButton.click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("tab", { name: "显示", exact: true }).click();
    await settings.getByRole("tab", { name: "画面", exact: true }).click();
    const state = mask ? "unknown" : backend;
    const status = settings.locator(`[data-gpu-status="${state}"]`);
    await status.waitFor();
    const renderer = state === "unknown" ? null : await status.locator("[data-gpu-renderer]").textContent();
    if (software) {
      assert.match(renderer, /swiftshader|software/i);
      assert.match(await status.textContent(), /软件渲染.*在浏览器设置中开启图形加速/s);
    } else if (mask) {
      assert.equal(await status.locator("[data-gpu-renderer]").count(), 0);
      assert.match(await status.textContent(), /无法确认.*浏览器未公开/s);
    } else {
      assert.match(renderer, /nvidia|geforce|radeon|intel|amd/i);
      assert.match(await status.textContent(), /显卡加速/);
    }
    assert.match(await status.textContent(), /车辆物理由 CPU 计算/);
    assert.equal(await page.evaluate(() => window.__gpuProofCanvasCount), startCount, "opening diagnostics does not create a GL context");
    assert(await settings.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "settings content fits");
    if (mask) {
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await status.isVisible());
      assert(await settings.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "diagnostics reflow at phone width");
    }
    await page.screenshot({ path: path.join(destination, name + ".png"), animations: "disabled" });
    report.browsers[name] = { state, renderer, webglContextsBefore: startCount, webglContextsAfter: startCount, ...(mask && { phoneWidthChecked: 390 }) };
    await context.close();
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(destination, name + "-failure.png"), timeout: 4000 }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}

try {
  if (!only || only === "hardware") await inspect("hardware");
  if (!only || only === "software") await inspect("software");
  if (!only || only === "undisclosed") await inspect("hardware", true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.externalRequests, []);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack || error.message);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(destination, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  await new Promise(resolve => server.close(resolve));
}
