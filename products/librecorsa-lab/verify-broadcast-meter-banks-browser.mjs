import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";

const stock = path.resolve(process.argv[2]);
const output = process.argv[3] && path.resolve(process.argv[3]);
const require = createRequire(path.join(stock, "package.json"));
const { chromium } = require("playwright-core");
const { build } = require("esbuild");
const component = path.resolve(import.meta.dirname, "racewall/broadcast-cockpit.tsx").replaceAll("\\", "/");
const css = await readFile(path.join(import.meta.dirname, "racewall/broadcast-cockpit.css"), "utf8");
const compiled = await build({ stdin: { loader: "tsx", resolveDir: stock, contents: `
  import React from 'react'; import {createRoot} from 'react-dom/client';
  import {BroadcastCockpit} from ${JSON.stringify(component)};
  const root = createRoot(document.getElementById('fixture'));
  window.renderMeters = (powerKw, brake, throttle) => root.render(<BroadcastCockpit
    telemetry={{ speedKmh: 216, gear: 4, rpm: 9250, brake, throttle }}
    hybrid={{powerKw, batteryPercent: 42, boost: false, overtake: 'off'}} />);
` }, bundle: true, write: false, platform: "browser", nodePaths: [path.join(stock, "node_modules")], logLevel: "silent" });

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  if (output) await mkdir(output, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 850 }, reducedMotion: "reduce" });
  await page.setContent(`<style>${css}
    :root {--font-chakra:system-ui;--font-geist:system-ui}
    #fixture {width:var(--fixture-width,860px);background:linear-gradient(120deg,#5b6262 37%,#777d7e 38%,#62696b 68%,#8fa351 69%);}
  </style><div id="fixture"></div>`);
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const fixture = page.locator("#fixture");
  const render = async (power, brake, throttle) => {
    await page.evaluate(args => window.renderMeters(...args), [power, brake, throttle]);
    await page.locator(`[data-halo-piece=deploy][data-power-kw="${power}"]`).waitFor();
  };
  await render(-350, 1, 0);

  // In the original HUD each pair sits on a shared slanted bank, with a narrow unpainted seam.
  // Check paint-space geometry in SVG user units, independent of viewport zoom and pixel density.
  const alignment = await fixture.evaluate(el => ["left", "right"].map(side => {
    const left = side === "left", sign = left ? -1 : 1;
    const bank = el.querySelector(`[data-halo-seam=${side}]`);
    const energy = bank?.querySelector(".broadcast-halo-energy-track");
    const pedal = bank?.querySelector(".broadcast-halo-pedal-track");
    if (!energy || !pedal) return { side, missingAlignedTracks: true };
    const point = (t, offset) => new DOMPoint(638 + sign * (112 + 104 * t * (1 - t) + offset), 110 + 132 * t + .16 * offset);
    const errors = [];
    for (const t of [.02, .1, .25, .5, .75, .9, .98]) {
      if (!energy.isPointInFill(point(t, 43.5))) errors.push(["energy boundary", t]);
      if (!pedal.isPointInFill(point(t, 50.5))) errors.push(["pedal boundary", t]);
      for (const offset of [44.5, 47, 49.5]) {
        if (energy.isPointInFill(point(t, offset)) || pedal.isPointInFill(point(t, offset))) errors.push(["gutter", t, offset]);
      }
    }
    for (const [track, offset] of [[energy, 22], [pedal, 75]]) {
      if (!(track.isPointInFill(point(.012, offset)) && track.isPointInFill(point(.988, offset)))) errors.push(["short cap", offset]);
      if (track.isPointInFill(point(-.012, offset)) || track.isPointInFill(point(1.012, offset))) errors.push(["long cap", offset]);
    }
    return { side, errors };
  }));
  assert(alignment.every(item => item.errors?.length === 0), JSON.stringify(alignment));

  const clips = async (side, percent) => fixture.evaluate((el, { side, percent }) => {
    const left = side === "left", sign = left ? -1 : 1;
    const bank = el.querySelector(`[data-halo-seam=${side}]`);
    const energyTrack = bank.querySelector(".broadcast-halo-energy-track");
    const pedalTrack = bank.querySelector(".broadcast-halo-pedal-track");
    const energyPiece = bank.querySelector(`[data-halo-piece=${left ? "recharge" : "deploy"}]`);
    const energyFill = energyPiece.querySelector(".broadcast-halo-energy-fill");
    const segments = [...bank.querySelectorAll(".broadcast-halo-pedal-segment")];
    const trackOfClip = shape => {
      const nearest = shape?.closest("[clip-path]");
      const source = /^url\(#(.+)\)$/.exec(nearest?.getAttribute("clip-path") ?? "")?.[1];
      return (source ? document.getElementById(source) : null)?.querySelector("path")?.getAttribute("d");
    };
    const mid = t => new DOMPoint(638 + sign * (134 + 104 * t * (1 - t)), 110 + 132 * t + .16 * 22);
    return {
      side, percent, meterPercent: Number(energyPiece.dataset.energyPercent),
      fullWidthClip: !!energyFill && trackOfClip(energyFill) === energyTrack.getAttribute("d"),
      clippedPedalSegments: segments.length === 10 && segments.every(segment => trackOfClip(segment) === pedalTrack.getAttribute("d")),
      paintNearTop: energyFill?.isPointInFill(mid(.09)), middleEmpty: !energyFill?.isPointInFill(mid(.35)),
      middlePainted: energyFill?.isPointInFill(mid(.65)), paintNearBottom: energyFill?.isPointInFill(mid(.91)),
    };
  }, { side, percent });

  const displays = [];
  for (const width of [860, 560, 330]) {
    await fixture.evaluate((el, n) => el.style.setProperty("--fixture-width", `${n}px`), width);
    for (const [side, power] of [["left", -350], ["right", 350]]) {
      await render(power, power < 0 ? 1 : 0, power > 0 ? 1 : 0);
      const full = await clips(side, 100);
      assert(full.meterPercent === 100 && full.fullWidthClip && full.clippedPedalSegments && full.paintNearTop && full.paintNearBottom,
        JSON.stringify({ width, full }));
      const idle = await fixture.locator(`[data-halo-piece=${power < 0 ? "deploy" : "recharge"}] .broadcast-halo-energy-fill`).count();
      assert.equal(idle, 0);
      if (output) await fixture.screenshot({ path: path.join(output, `halo-meters-${side}-${width}.png`) });
      await render(power / 2, .62, .58);
      const partial = await clips(side, 50);
      assert(partial.meterPercent === 50 && partial.fullWidthClip && partial.clippedPedalSegments && partial.middleEmpty && partial.middlePainted,
        JSON.stringify({ width, partial }));
    }
    displays.push(width);
  }
  console.log(JSON.stringify({ ok: true, alignment, displays, sharedSlantedCaps: true, fillClips: true, signedPowerOnly: true }));
} finally {
  await browser.close();
}
