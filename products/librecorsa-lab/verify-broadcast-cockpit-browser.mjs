import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const stock = path.resolve(process.argv[2]);
const require = createRequire(path.join(stock, "package.json"));
const { chromium } = require("playwright-core");
const { build } = require("esbuild");
const component = path.resolve(import.meta.dirname, "racewall/broadcast-cockpit.tsx").replaceAll("\\", "/");
const css = await readFile(path.join(import.meta.dirname, "racewall/broadcast-cockpit.css"), "utf8");
const compiled = await build({ stdin: { loader: "tsx", resolveDir: stock,
  contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
  import {BroadcastCockpit, readCockpitTelemetry} from ${JSON.stringify(component)};
  const root = createRoot(document.getElementById('wrap'));
  window.renderCockpit = raw => root.render(<BroadcastCockpit telemetry={readCockpitTelemetry(raw)} />);` },
  bundle: true, write: false, platform: "browser", nodePaths: [path.join(stock, "node_modules")], logLevel: "silent" });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<style>${css}</style><div id="wrap"></div>`);
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  await page.evaluate(() => window.renderCockpit({ speedKmh: 249, gear: 7, rpm: 11082, throttle: .75, brake: 0 }));
  const panel = page.getByRole("region", { name: "车载仪表" });
  await panel.waitFor();
  const widths = [];
  for (const available of [380, 300, 230, 182]) {
    await page.locator("#wrap").evaluate((el, width) => { el.style.width = width + "px"; }, available);
    const measurement = await panel.evaluate(el => {
      const bb = el.getBoundingClientRect();
      // The screen-reader description is intentionally clipped to 1px. Measure the visible instrument.
      const svg = el.querySelector(".broadcast-halo").getBoundingClientRect();
      return { width: bb.width, height: bb.height, overflow: svg.left < bb.left - 1 || svg.right > bb.right + 1 };
    });
    assert(!measurement.overflow && measurement.width <= available, JSON.stringify({ available, ...measurement }));
    widths.push(measurement);
  }
  const initial = await panel.innerText();
  assert(initial.includes("249 km/h") && initial.includes("75%") && initial.includes("0%"));
  assert(initial.includes("挡 7") && initial.includes("11,082 rpm"));
  const part = key => panel.locator(`[data-halo-piece="${key}"]`);
  await page.evaluate(() => window.renderCockpit({ speedKmh: 286, gear: 8, rpm: 12630, throttle: 1, brake: 0,
    halo: [-175, 54, 2 | (1 << 2) | (2 << 4), 12, -1] }));
  await part("recharge").locator("[clip-path]").waitFor();
  assert.equal(await part("recharge").getAttribute("data-energy-percent"), "50");
  assert.equal(await part("deploy").getAttribute("data-energy-percent"), "0");
  assert.equal(await part("throttle").getAttribute("data-percent"), "100");
  assert.equal(await part("battery").getAttribute("data-battery-percent"), "54");
  assert.equal(await part("overtake").getAttribute("data-mode"), "available");
  assert.equal(await part("aero").locator(".broadcast-halo-aero-mark").getAttribute("d"), "M14 49L46 49M14 61L46 61");
  assert.equal(await part("turn").getAttribute("data-turn-direction"), "-1");
  await page.evaluate(() => window.renderCockpit({ speedKmh: 181, gear: 4, rpm: 10423, throttle: .85, brake: .15,
    halo: [280, 48, 1 | (2 << 2) | (3 << 4), 0, 0] }));
  await part("deploy").locator("[clip-path]").waitFor();
  assert.equal(await part("deploy").getAttribute("data-energy-percent"), "80");
  assert.equal(await part("recharge").getAttribute("data-energy-percent"), "0");
  assert.equal(await part("boost").getAttribute("data-active"), "true");
  assert.equal(await part("overtake").getAttribute("data-mode"), "active");
  assert.equal(await part("turn").locator("[data-halo-value=turn]").count(), 0);
  assert.equal(await part("aero").locator(".broadcast-halo-aero-mark").getAttribute("d"), "M16 69L27 43M33 72L44 45");
  await page.evaluate(() => window.renderCockpit({ speedKmh: 0, throttle: 0 }));
  await panel.getByText("0 km/h", { exact: true }).waitFor();
  assert(!(await panel.innerText()).includes("rpm"));
  assert.equal(await panel.locator('[data-pedal="brake"] dd').textContent(), "—");
  assert.equal(await panel.locator('[data-pedal="throttle"] dd').textContent(), "0%");
  await page.evaluate(() => window.renderCockpit(null));
  await panel.waitFor({ state: "detached" });
  console.log(JSON.stringify({ ok: true, widths, validatesRealZero: true, unknownEngineAbsent: true, unavailableIsHidden: true,
    rechargeIndependentFromPedals: true, gradedPower: true, overtakeAvailability: true, aeroAndTurnShapes: true }));
} finally {
  await browser.close();
}
