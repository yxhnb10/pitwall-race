import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "./preview.mjs";

// node verify-driver-radio-browser.mjs UPSTREAM RELEASE [BASELINE_RESULT_JSON] [--out DIRECTORY]
const args = process.argv.slice(2);
const outputArg = args.indexOf("--out");
const outputDir = outputArg < 0 ? undefined : args.splice(outputArg, 2)[1];
if (outputArg >= 0) assert(outputDir, "Pass a directory after --out");
const [upstream, release, prior] = args;
assert(upstream && release, "Pass the upstream and local release directories");
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const output = path.resolve(outputDir || path.join(release, "driver-radio-qa"));
await mkdir(output, { recursive: true });
const baseline = prior ? JSON.parse(await readFile(prior, "utf8")) : null;
if (baseline) assert(baseline.ok, "A completed baseline is required for comparison");
const server = createPreview(path.resolve(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const report = { mode: baseline ? "comparison" : "baseline", cases: [], errors: [] };
const mobileCases = [
  { name: "phone-390", width: 390, height: 844, safe: { top: 26, right: 4, bottom: 24, left: 4 } },
  { name: "phone-320", width: 320, height: 704, safe: { top: 26, right: 4, bottom: 24, left: 4 } },
  { name: "phone-landscape", width: 844, height: 390, safe: { top: 18, right: 18, bottom: 14, left: 42 } },
];
const desktopCases = [{ name: "desktop", width: 1440, height: 900, safe: { top: 0, right: 0, bottom: 0, left: 0 } }];
let browser, driver;
const watch = page => {
  page.setDefaultTimeout(37_000);
  page.on("pageerror", error => report.errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) report.errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
};
const guard = context => context.route("**/*", route =>
  route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());

const measure = driver => driver.locator(".racewall-cue").evaluate(cue => {
  const rect = el => {
    const { top, right, bottom, left, width, height } = el.getBoundingClientRect();
    return { top, right, bottom, left, width, height };
  };
  const button = cue.querySelector("button");
  const status = cue.querySelector('[role="status"]');
  const wrap = rect(cue);
  const tap = rect(button);
  const hit = document.elementFromPoint(tap.left + tap.width / 2, tap.top + tap.height / 2);
  const nearby = [...document.querySelectorAll("button[aria-label], [role=button][aria-label]")]
    .filter(el => /^(?:brake|throttle|steer left|steer right|pause|camera)$/i.test(el.getAttribute("aria-label")))
    .map(el => ({ ...rect(el), label: el.getAttribute("aria-label") }))
    .filter(el => el.width > 0 && el.height > 0);
  const overlaps = nearby.filter(el => el.left < wrap.right && el.right > wrap.left &&
    el.top < wrap.bottom && el.bottom > wrap.top).map(el => el.label);
  const speed = document.querySelector('div[class*="portrait:top-[124px]"] > div');
  const launch = [...document.querySelectorAll("span")]
    .find(el => /^hold throttle to launch$/i.test(el.textContent.trim()) && el.getClientRects().length);
  const instruments = [["speed-and-gear", speed], ["launch", launch?.parentElement]]
    .filter(([, el]) => el).map(([label, el]) => ({ label, ...rect(el) }));
  const instrumentOverlaps = instruments.filter(el => el.left < wrap.right && el.right > wrap.left &&
    el.top < wrap.bottom && el.bottom > wrap.top).map(el => el.label);
  const style = getComputedStyle(document.documentElement);
  const safe = Object.fromEntries(["top", "right", "bottom", "left"].map(edge =>
    [edge, parseFloat(style.getPropertyValue(`--host-${edge}`)) || 0]));
  return { cue: wrap, button: tap, buttonHittable: hit === button || button.contains(hit),
    status: status.textContent, statusFits: status.scrollWidth <= status.clientWidth + 1 && status.scrollHeight <= status.clientHeight + 1,
    screen: { width: innerWidth, height: innerHeight }, contentWidth: document.documentElement.scrollWidth,
    touch: matchMedia("(pointer: coarse)").matches, safe, overlaps, instrumentOverlaps, instruments, controls: nearby.map(el => el.label) };
});

function verify(entry) {
  const { cue, button, buttonHittable, status, statusFits, screen, contentWidth, safe, controls, overlaps, mobile } = entry;
  const tag = entry.name;
  assert.match(status, /管理轮胎/, `${tag}: text remains visible`);
  assert(statusFits && buttonHittable, `${tag}: the text fits and the confirm button receives a tap`);
  assert(button.height >= 44 && button.width >= 44, `${tag}: confirm must remain at least 44×44 CSS px`);
  assert(contentWidth <= screen.width + 1, `${tag}: page overflows sideways`);
  assert(cue.left >= safe.left - 1 && cue.right <= screen.width - safe.right + 1 &&
    cue.top >= safe.top - 1 && cue.bottom <= screen.height - safe.bottom + 1, `${tag}: cue fits the safe rectangle`);
  assert.deepEqual(overlaps, [], `${tag}: cue does not hide an active driving control`);
  if (mobile) {
    assert(entry.touch && controls.some(x => x === "Throttle") && controls.some(x => x === "Brake"), `${tag}: touch controls actually mounted`);
    assert(entry.instruments.some(el => el.label === "speed-and-gear"), `${tag}: phone speed pod is mounted`);
    assert.deepEqual(entry.instrumentOverlaps, [], `${tag}: cue leaves the speed pod and launch signal clear`);
  }
  const old = baseline.cases.find(row => row.name === tag)?.cue;
  assert(old, `Missing ${tag} baseline`);
  const oldArea = old.width * old.height;
  entry.reductionPct = Math.round(100 * (1 - cue.width * cue.height / oldArea));
  assert(cue.height < old.height && entry.reductionPct > 0, `${tag}: cue is more compact than before`);
  if (!mobile) assert(cue.width < old.width, `${tag}: desktop cue is also narrower`);
  if (mobile) assert(entry.reductionPct >= 15, `${tag}: cue should leave visibly more room on a phone`);
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist", "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  const engineer = await browser.newContext({ viewport: { width: 1280, height: 768 } });
  await guard(engineer);
  const desk = await engineer.newPage();
  watch(desk);
  for (const mobile of [false, true]) {
    const cases = mobile ? mobileCases : desktopCases;
    const context = await browser.newContext({ viewport: { width: cases[0].width, height: cases[0].height },
      deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile, locale: "en-US" });
    await guard(context);
    await context.addInitScript(({ mobile, safe }) => {
      localStorage.setItem("bugesera.onboarded", "1");
      localStorage.setItem("bugesera.track", "rwanda_official_short");
      localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" },
        ui: { language: "en" }, touch: { mode: mobile ? "on" : "auto", layout: "buttons" } }));
      if (mobile) window.toy = { isSupport: () => true, getContainerState: async () => ({ safeArea: safe }),
        onContainerChange(callback) { window.__setTestSafeArea = safeArea => callback({ safeArea }); return () => {}; } };
    }, { mobile, safe: cases[0].safe });
    driver = await context.newPage();
    watch(driver);
    await driver.goto(`${origin}/drive/`, { waitUntil: "domcontentloaded" });
    const prompt = driver.locator("span:visible").filter({ hasText: /^(tap|press any key) to continue$/i }).first();
    await prompt.waitFor({ timeout: 90_000 });
    if (mobile) await prompt.tap();
    else await driver.keyboard.press("Enter");
    await driver.getByRole("button", { name: "车队工程台" }).click();
    await driver.getByLabel("车手名").fill(mobile ? "手机车手" : "电脑车手");
    await driver.getByRole("button", { name: "开启车手席位" }).click();
    await driver.waitForFunction(() => document.querySelector("#racewall-invite")?.value.includes("/engineer/#"));
    const invite = await driver.getByLabel("工程师邀请").inputValue();
    await driver.getByRole("button", { name: "关闭车队设置" }).click();
    await desk.goto(invite, { waitUntil: "domcontentloaded" });
    await desk.getByText("等待车手上赛道", { exact: true }).waitFor();
    await driver.bringToFront();
    await driver.getByRole("button", { name: /^drive\b/i }).first().click();
    await driver.waitForFunction(() => window.__lcRaceWallCapture?.().frame?.phase === "driving");
    const command = desk.locator('[data-call="save"]');
    const latest = desk.locator("#radio-log li").first();
    const acknowledge = driver.getByRole("button", { name: "确认收到", exact: true });
    let sent = false;
    for (const sample of cases) {
      await driver.setViewportSize({ width: sample.width, height: sample.height });
      if (mobile) {
        await driver.evaluate(safe => window.__setTestSafeArea(safe), sample.safe);
        await driver.waitForFunction(w => innerWidth === w, sample.width);
        await driver.getByRole("button", { name: "Throttle", exact: true }).waitFor();
      }
      // The actual race wall limits successive instructions to one every 1.1 seconds.
      if (sent) await new Promise(resolve => setTimeout(resolve, 1150));
      await command.click();
      sent = true;
      await acknowledge.waitFor();
      await latest.getByText("车手已收到", { exact: true }).waitFor();
      const entry = { name: sample.name, mobile, ...await measure(driver) };
      assert.deepEqual(entry.safe, sample.safe, `${sample.name}: simulated host insets are set`);
      if (baseline) verify(entry);
      await driver.screenshot({ path: path.join(output, `${sample.name}.png`), animations: "disabled" });
      if (baseline && sample.name === "phone-320") {
        // The live command set is fixed. Stress a long localized label in the real element,
        // independently from the actual command/acknowledgement verified above.
        const title = driver.locator(".racewall-cue strong");
        const original = await title.textContent();
        await title.evaluate(el => { el.textContent = "本圈进站，注意维修区入口限速，车队已经准备好轮胎"; });
        try {
          const stress = await measure(driver);
          assert(stress.statusFits && stress.buttonHittable && stress.overlaps.length === 0 && stress.instrumentOverlaps.length === 0);
          assert(stress.cue.left >= sample.safe.left && stress.cue.right <= sample.width - sample.safe.right);
          entry.longLabel = { height: stress.cue.height, statusFits: stress.statusFits, buttonHittable: stress.buttonHittable };
        } finally {
          await title.evaluate((el, original) => { el.textContent = original; }, original);
        }
      }
      if (mobile) await acknowledge.tap();
      else await acknowledge.click();
      await acknowledge.waitFor({ state: "hidden" });
      await latest.getByText("车手已确认", { exact: true }).waitFor();
      entry.acknowledged = true;
      report.cases.push(entry);
      console.log(`${sample.name}: ${entry.cue.width}×${entry.cue.height}, acknowledgement delivered`);
    }
    await context.close();
    driver = null;
  }
  assert.deepEqual(report.errors, []);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack || error.message).replace(/#[\w-]+\.[\w-]+/g, "#[private]");
  if (driver && !driver.isClosed()) await driver.screenshot({ path: path.join(output, "failed.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, "result.json"), JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ ok: report.ok === true, errors: report.errors, error: report.error,
    result: path.join(output, "result.json") }));
  await browser?.close();
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
