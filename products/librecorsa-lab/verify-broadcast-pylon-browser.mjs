import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const stock = path.resolve(process.argv[2]);
const require = createRequire(path.join(stock, "package.json"));
const { chromium } = require("playwright-core");
const { build } = require("esbuild");
const component = path.resolve(import.meta.dirname, "racewall/broadcast-pylon.tsx").replaceAll("\\", "/");
const css = (await Promise.all(["broadcast.css", "broadcast-pylon.css"].map(file =>
  readFile(path.join(import.meta.dirname, "racewall", file), "utf8")))).join("\n");
const compiled = await build({ stdin: { loader: "tsx", resolveDir: stock, contents: `
  import React, { useState } from 'react'; import {createRoot} from 'react-dom/client';
  import {BroadcastPylon} from ${JSON.stringify(component)};
  const root = createRoot(document.getElementById('fixture'));
  const rows = Array.from({length:24}, (_, i) => ({id: String(i), position: i+1, label: 'A'+String(i+1).padStart(2,'0'), tyre:'medium', value:'+0.3'}));
  function Fixture({flag}) {
    const [gapMode,onGapChange] = useState('leader');
    return <BroadcastPylon rows={rows} flag={flag} gapMode={gapMode} onGapChange={onGapChange}
      optionalLabel="第 1 / 15 圈" className="broadcast-stage-pylon" onAuto={() => {}} onSelect={() => {}} />;
  }
  window.renderPylon = (tone, attrs) => root.render(<Fixture flag={{tone,label:tone,...attrs}} />);
` }, bundle: true, write: false, platform: "browser", nodePaths: [path.join(stock, "node_modules")], logLevel: "silent" });

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<style>${css}
    :root {--font-geist:system-ui;--font-chakra:system-ui} #fixture {height:500px}
    .broadcast-composition > .race-pylon {max-block-size:350px}
  </style><div id="fixture" class="broadcast-composition race-tv-frame"></div>`);
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const panel = page.getByRole("complementary", { name: "计时塔" });
  const switchGap = panel.getByRole("button", { name: "显示距前车" });
  const firstRow = panel.locator("tbody tr:first-child");
  const visual = panel.locator(".race-pylon-flag-visual");
  const vsc = panel.locator(".race-pylon-vsc");
  const measurements = [];
  const render = async (tone, attrs) => {
    await page.evaluate(({ tone, attrs }) => window.renderPylon(tone, attrs), { tone, attrs });
    await panel.locator(`.race-pylon-flag[data-tone="${tone}"]${attrs?.vscEnding ? "[data-vsc-ending=true]" : ":not([data-vsc-ending])"}`)
      .waitFor({ state: "attached" });
  };
  const joined = async tone => {
    const [before, first, header] = await Promise.all([
      panel.locator(tone === "green" ? ".race-pylon-session" : ".race-pylon-flag-visual").boundingBox(),
      firstRow.boundingBox(), panel.locator("thead").boundingBox(),
    ]);
    assert(before && first && header && header.height === 0 && Math.abs(first.y - (before.y + before.height)) < 1,
      JSON.stringify({ tone, before, first, header }));
    assert.deepEqual(await panel.getByRole("columnheader").allTextContents(), ["P", "车手", "距首", "胎"]);
    assert.equal(await panel.getByRole("columnheader", { name: "轮胎" }).count(), 1);
    return before;
  };
  for (const size of [{ width: 1440, height: 900 }, { width: 844, height: 390 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await render("green");
    await switchGap.focus();
    await switchGap.press("Enter");
    assert.equal(await switchGap.getAttribute("aria-pressed"), "true");
    await switchGap.press("Enter");
    assert.equal(await visual.count(), 0);
    await joined("green");
    await render("yellow", { caution: "hazard" });
    assert(await switchGap.evaluate(el => document.activeElement === el), "flag updates must not remount the focused control");
    const yellow = await joined("yellow");
    assert.equal(await visual.locator(".race-pylon-flag-head").textContent(), "YELLOW FLAG");
    assert.equal(await visual.locator(".race-pylon-flag-detail").textContent(), "TRACK HAZARD");
    await render("vsc");
    const normal = await joined("vsc");
    const icon = vsc.locator(".race-pylon-vsc-icon");
    const activeMark = await icon.boundingBox();
    const words = await vsc.locator("b").boundingBox();
    assert(activeMark && words && activeMark.x + activeMark.width < words.x && activeMark.width >= Math.min(normal.width * .27, 54),
      JSON.stringify({ size, activeMark, words, normal }));
    assert.deepEqual(await vsc.locator("b span").allTextContents(), ["VIRTUAL", "SAFETY", "CAR"]);
    await render("vsc", { vscEnding: true });
    const ending = await joined("vsc");
    const endingMark = await icon.boundingBox();
    assert(endingMark && endingMark.x === activeMark.x && endingMark.width === activeMark.width);
    assert.deepEqual(await vsc.locator("b span").allTextContents(), ["VSC", "ENDING"]);
    assert.equal(await vsc.locator("b").evaluate(el => getComputedStyle(el).textAlign), "start");
    assert(ending.height < normal.height);
    const overflow = await panel.evaluate(el => {
      const button = el.querySelector(".race-pylon-gap-mode").getBoundingClientRect();
      const label = el.querySelector(".race-pylon-session > span").getBoundingClientRect();
      const auto = el.querySelector(".race-pylon-auto").getBoundingClientRect();
      return button.right > label.left + 1 || label.right > auto.left + 1 || el.scrollWidth > el.clientWidth + 1;
    });
    assert(!overflow, JSON.stringify(size));
    await render("red");
    assert.equal(await visual.locator(".race-pylon-flag-head").textContent(), "RED FLAG");
    assert((await panel.locator("thead").boundingBox())?.height > 0, "unreferenced red flag retains its visible table header");
    measurements.push({ ...size, yellowHeight: yellow.height, vscHeight: normal.height, endingHeight: ending.height });
  }
  await render("green");
  const region = panel.getByRole("region", { name: "车手计时列表" });
  const snapshot = await region.ariaSnapshot();
  for (const headerName of ["名次", "车手", "距首", "轮胎"]) assert(snapshot.includes(`columnheader "${headerName}"`), snapshot);
  await region.press("End");
  await page.waitForFunction(() => {
    const scroller = document.querySelector(".race-pylon-scroll");
    return scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
  });
  const scroll = await region.evaluate(el => {
    const body = el.getBoundingClientRect(), head = el.querySelector("thead").getBoundingClientRect();
    const last = el.querySelector("tbody > tr:last-child").getBoundingClientRect();
    return { top: body.top, bottom: body.bottom, headerTop: head.top, lastBottom: last.bottom };
  });
  assert(Math.abs(scroll.headerTop - scroll.top) < 1 && scroll.lastBottom <= scroll.bottom + 1, JSON.stringify(scroll));
  console.log(JSON.stringify({ ok: true, measurements, nativeColumnHeaders: true, keepsGapFocus: true, keyboardLastRow: true,
    joined: ["green", "yellow", "vsc", "vsc-ending"] }));
} finally {
  await browser.close();
}
