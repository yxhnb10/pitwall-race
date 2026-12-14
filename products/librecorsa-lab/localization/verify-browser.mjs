import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createPreview, mount } from "../preview.mjs";

const [upstream, release, output] = process.argv.slice(2, 5).map(value => path.resolve(value));
const platforms = process.argv.includes("--mobile-only") ? [true] : [false, true];
const { chromium } = createRequire(path.join(upstream, "package.json"))("playwright-core");
await mkdir(output, { recursive: true });
const server = createPreview(path.join(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const address = origin + mount + "index.html?proof=1";
const record = { desktop: {}, mobile: {}, errors: [] };
const chinesePrompt = page => page.locator("span:visible").filter({ hasText: /^(点击屏幕继续|按任意键继续)$/ }).first();
const storedLanguage = page => page.evaluate(() => JSON.parse(localStorage.getItem("bugesera.settings.v1")).ui?.language);
const setStoredLanguage = (page, language) => page.evaluate(language => {
  const key = "bugesera.settings.v1";
  const settings = JSON.parse(localStorage.getItem(key));
  localStorage.setItem(key, JSON.stringify({ ...settings, ui: { ...settings.ui, language } }));
}, language);
const waitForAssets = page => page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady,
  null, { timeout: 110_000, polling: 200 });
let browser, activePage;
try {
  browser = await chromium.launch({ channel: "chrome", args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  for (const mobile of platforms) {
    const target = mobile ? record.mobile : record.desktop;
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1400, height: 900 };
    const context = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, deviceScaleFactor: 1, locale: "en-US" });
    await context.addInitScript(mobile => {
      if (!localStorage.getItem("bugesera.settings.v1")) localStorage.setItem("bugesera.settings.v1", JSON.stringify({
        graphics: { quality: "low" }, ...(mobile && { ui: { language: "auto" } }),
      }));
      localStorage.setItem("bugesera.onboarded", "1");
    }, mobile);
    await context.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
    const page = activePage = await context.newPage();
    page.setDefaultTimeout(45_000);
    page.on("pageerror", error => record.errors.push(error.message));
    const screenshot = name => page.screenshot({ path: path.join(output, `${mobile ? "phone" : "desktop"}-${name}.png`), animations: "disabled" });
    await page.goto(address, { waitUntil: "domcontentloaded" });
    await waitForAssets(page);
    const prompt = chinesePrompt(page);
    await prompt.waitFor({ state: "visible" });
    if (mobile) await prompt.tap();
    else await page.keyboard.press("Enter");
    await page.locator("[data-title-menu]").waitFor();
    assert.match(await page.locator("html").getAttribute("lang"), /^zh-(?:Hans|CN)$/);
    await page.getByRole("button", { name: "设置", exact: true }).first().click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.waitFor();
    await settings.getByRole("tab", { name: "控制", exact: true }).click();
    await settings.getByRole("tab", { name: "键盘", exact: true }).click();
    await settings.getByText("按键绑定", { exact: true }).waitFor();
    await settings.getByText("Esc 键固定用于开启暂停菜单。", { exact: true }).waitFor();
    target.officialControlsAndStatus = true;
    const w = settings.getByRole("button", { name: /^油门：W。变更$/ });
    await w.waitFor();
    assert(await settings.getByRole("button", { name: /^油门：上键。变更$/ }).isVisible());
    assert(await settings.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await screenshot("keyboard");
    target.defaultLanguage = true;
    if (!mobile) {
      await w.click();
      await settings.getByRole("button", { name: "请按下要指派给「油门」的按键", exact: true }).waitFor();
      await page.keyboard.press("KeyU");
      await settings.getByRole("button", { name: /^油门：U。变更$/ }).waitFor();
      assert(await page.evaluate(() => JSON.parse(localStorage.getItem("bugesera.settings.v1")).keys.throttle.includes("KeyU")));
      target.reboundThrottle = true;
      await settings.locator("header").first().getByRole("button", { name: /关闭/ }).click();
      await page.locator("[data-title-menu]").getByText("开始驾驶", { exact: true }).first().click();
      await page.waitForFunction(() => window.__labDrivingState?.()?.phase === "driving");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /继续驾驶/ }).first().waitFor();
      await page.getByRole("tab", { name: "多人连接", exact: true }).waitFor();
      await page.getByText("赛道制作", { exact: false }).first().waitFor();
      await screenshot("pause");
      target.pauseTranslated = true;
    } else {
      for (const tab of ["控制器", "方向盘", "触控"]) {
        await settings.getByRole("tab", { name: tab, exact: true }).click();
        await settings.getByRole("tabpanel", { name: `控制：${tab}`, exact: true }).waitFor();
      }
      target.controlsTranslated = true;
      await setStoredLanguage(page, "en");
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForAssets(page);
      await page.locator("span:visible").filter({ hasText: /^(tap to continue|press any key to continue)$/i }).first().waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), "en");
      target.explicitEnglishPreserved = true;

      const alias = new URL(address);
      alias.searchParams.set("lang", "zh-CN");
      await page.goto(alias.href, { waitUntil: "domcontentloaded" });
      await waitForAssets(page);
      await chinesePrompt(page).waitFor();
      assert.match(await page.locator("html").getAttribute("lang"), /^zh-(?:Hans|CN)$/);
      assert.equal(await storedLanguage(page), "en", "the language link does not overwrite the saved selection");
      target.cnLinkAlias = true;

      await setStoredLanguage(page, "zh-Hans");
      await page.goto(address, { waitUntil: "domcontentloaded" });
      await waitForAssets(page);
      await chinesePrompt(page).tap();
      await page.locator("[data-title-menu]").waitFor();
      await page.getByRole("button", { name: "设置", exact: true }).first().click();
      await page.getByRole("dialog", { name: "设置", exact: true }).getByRole("tab", { name: "控制", exact: true }).waitFor();
      assert.equal(await storedLanguage(page), "zh-Hans");
      target.savedSimplifiedChinesePreserved = true;
    }
    await context.close();
  }
  assert.deepEqual(record.errors, []);
  record.ok = true;
} catch (error) {
  record.error = String(error.stack || error.message);
  record.lastView = await activePage?.evaluate(() => ({
    lang: document.documentElement.lang,
    assetsReady: window.__labDrivingState?.()?.assetsReady ?? false,
    body: document.body.innerText.slice(0, 600),
  })).catch(() => null);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, "result.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
