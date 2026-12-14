import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const stock = path.resolve(process.argv[2]);
const output = process.argv[3] && path.resolve(process.argv[3]);
const useInstalledF1 = process.env.PITWALL_MOTION_USE_F1 === "1";
const require = createRequire(path.join(stock, "package.json"));
const { chromium } = require("playwright-core");
const { build } = require("esbuild");
const component = path.resolve(import.meta.dirname, "racewall/broadcast-cockpit.tsx").replaceAll("\\", "/");
const css = await readFile(path.join(import.meta.dirname, "racewall/broadcast-cockpit.css"), "utf8");
const compiled = await build({ stdin: { loader: "tsx", resolveDir: stock,
  contents: `import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { BroadcastCockpit } from ${JSON.stringify(component)};
  const root = createRoot(document.getElementById("fixture"));
  window.renderHaloMotionFrame = ({ driver, hybrid, ...telemetry }) => flushSync(() => root.render(
    <BroadcastCockpit telemetry={telemetry} hybrid={hybrid} focused={driver} />));` },
  bundle: true, write: false, platform: "browser", nodePaths: [path.join(stock, "node_modules")], logLevel: "silent" });

const initial = { speedKmh: 171, gear: 4, rpm: 6300, throttle: .12, brake: .22,
  driver: { name: "DRIVER A", position: 4, color: "#39aefa" },
  hybrid: { powerKw: 56, batteryPercent: 24, boost: false, overtake: "available", aeroOpen: false } };
const rising = { speedKmh: 243, gear: 5, rpm: 13200, throttle: .91, brake: .45,
  driver: { ...initial.driver, position: 3 },
  hybrid: { powerKw: 301, batteryPercent: 81, boost: true, overtake: "active", aeroOpen: true,
    turn: 6, turnDirection: 1, turnShape: 90 } };
const latest = { speedKmh: 0, gear: 0, rpm: 3150, throttle: 0, brake: .03,
  driver: rising.driver,
  hybrid: { powerKw: -280, batteryPercent: 43, boost: false, overtake: "off", aeroOpen: false } };

async function fixture(browser, reducedMotion) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 540 }, reducedMotion });
  await page.setContent(`<style>${css}
    :root { --font-chakra:system-ui; --font-geist:system-ui; }
    #fixture { width:768px; background:linear-gradient(120deg,#4b5159 38%,#79808c 39%,#3f4951 68%,#526547 69%); }
  </style><div id="fixture"></div>`);
  if (useInstalledF1) {
    await page.evaluate(async () => {
      const faces = await Promise.all([400, 700].map(weight =>
        document.fonts.load(`${weight} 16px "PITWALL Local Broadcast"`, "AB12")));
      if (faces.some(face => !face.length)) throw new Error("Installed Formula1 Display faces could not be loaded");
      document.documentElement.dataset.pitwallLocalBroadcastFont = "";
    });
  }
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  return page;
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  if (output) await mkdir(output, { recursive: true });
  const page = await fixture(browser, "no-preference");
  await page.evaluate(frame => window.renderHaloMotionFrame(frame), initial);
  await page.locator(".broadcast-halo").waitFor();
  // Finish the opening animation. The assertions below describe only motion in
  // the already visible HUD, so an entrance animation cannot satisfy them.
  await page.locator(".broadcast-halo").evaluate(async el => {
    await new Promise(requestAnimationFrame);
    await Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {})));
  });
  const frames = await page.evaluate(async ({ rising, latest }) => {
    const halo = document.querySelector(".broadcast-halo");
    const q = selector => halo.querySelector(selector);
    const num = value => Number.parseFloat(value) || 0;
    const paint = selector => {
      const el = q(selector);
      const style = el && getComputedStyle(el);
      return { el, style };
    };
    const measure = () => {
      const { style: rpm } = paint(".broadcast-halo-rpm-progress");
      const { el: battery, style: charge } = paint(".broadcast-halo-battery-fill");
      const pedal = part => [...q(`[data-halo-piece=${part}]`).querySelectorAll(".broadcast-halo-pedal-segment")]
        .reduce((sum, el) => sum + num(getComputedStyle(el).fillOpacity), 0);
      const energy = part => {
        const { el, style } = paint(`[data-halo-piece=${part}] .broadcast-halo-energy-motion`);
        return {
          height: el?.getBBox().height ?? 0,
          visible: !!el && style.visibility !== "hidden" && style.display !== "none" &&
            num(style.opacity) * num(style.fillOpacity) > .01 && el.getBBox().height > .05,
        };
      };
      const content = key => q(`[data-halo-value=${key}]`)?.textContent ?? null;
      const { style: turnCue } = paint(".broadcast-halo-turn-cue");
      return {
        rpm: num(rpm?.strokeDasharray) - num(rpm?.strokeDashoffset),
        battery: num(charge?.width) || battery?.getBoundingClientRect().width || 0,
        throttle: pedal("throttle"), brake: pedal("brake"),
        deploy: energy("deploy"), recharge: energy("recharge"),
        turnPaint: { opacity: num(turnCue?.opacity), visible: turnCue?.visibility === "visible" },
        fourthGearOpacity: num(getComputedStyle([...halo.querySelectorAll(".broadcast-halo-gear")].find(el => el.textContent === "4")).fillOpacity),
        fifthGearOpacity: num(getComputedStyle([...halo.querySelectorAll(".broadcast-halo-gear")].find(el => el.textContent === "5")).fillOpacity),
        aeroPath: paint(".broadcast-halo-aero-mark").style?.d ?? null,
        boostPaint: paint(".broadcast-halo-boost").style?.fill ?? null,
        overtakePaint: paint(".broadcast-halo-overtake").style?.fill ?? null,
        kmh: content("kmh"), mph: content("mph"), gear: content("gear"), turn: content("turn"),
        focusRank: content("position"),
        dataRpm: q("[data-halo-piece=rpm]").dataset.rpm,
        boost: q("[data-halo-piece=boost]").dataset.active,
        overtake: q("[data-halo-piece=overtake]").dataset.mode,
        aero: q("[data-halo-piece=aero]").dataset.active,
        animations: halo.getAnimations({ subtree: true })
          .filter(a => a.pending || a.playState === "running")
          .map(a => a.animationName ?? a.transitionProperty ?? "web-animation"),
      };
    };
    const raf = () => new Promise(requestAnimationFrame);
    const afterFrames = async (frames = 1) => { while (frames--) await raf(); };
    const transitions = () => halo.getAnimations({ subtree: true })
      .filter(a => a instanceof CSSTransition && a.playState !== "finished");
    const seekTransitions = fraction => {
      const live = transitions();
      for (const transition of live) {
        transition.pause();
        transition.currentTime = transition.effect.getComputedTiming().endTime * fraction;
      }
      return live;
    };
    const describe = live => live.map(a => ({ property: a.transitionProperty,
      selector: a.effect.target.getAttribute("class"), duration: a.effect.getComputedTiming().duration }));
    // Read the fully settled target values from Chrome instead of calculating
    // the same geometry in both the production code and the test.
    const atTarget = frame => {
      window.renderHaloMotionFrame(frame);
      measure();
      for (const a of transitions()) a.finish();
      return measure();
    };
    const before = measure();
    const events = [];
    for (const type of ["transitionrun", "animationstart"]) halo.addEventListener(type,
      event => events.push(event.animationName ?? event.propertyName));
    window.renderHaloMotionFrame(rising);
    const updated = measure();
    // Seek the browser's own CSSTransitions to fixed fractions; wall-clock frame
    // counts vary when native racing regressions are running on the same host.
    const atMid = seekTransitions(.35);
    const advancing = measure();
    window.renderHaloMotionFrame(rising);
    const repeatedMid = measure();
    const unchangedTransitions = atMid.every(a => transitions().includes(a));
    window.renderHaloMotionFrame(latest);
    const retarget = measure();
    const retargeted = seekTransitions(.55);
    const returning = measure();
    for (const a of retargeted) a.finish();
    await afterFrames(2);
    const final = measure();
    const eventCount = events.length;
    for (let i = 0; i < 5; i++) { window.renderHaloMotionFrame(latest); await afterFrames(1); }
    const afterRepeat = measure();
    const repeatedTransitions = events.slice(eventCount);
    const high = atTarget(rising);
    const boostOnly = atTarget({ ...rising, hybrid: { ...rising.hybrid, overtake: "available" } });
    const overtakeOnly = atTarget({ ...rising, hybrid: { ...rising.hybrid, boost: false } });
    return { before, updated, advancing, repeatedMid, unchangedTransitions, retarget, returning, final, afterRepeat, high,
      modeIndependence: { boostOnly, overtakeOnly },
      upwardTransitions: describe(atMid), returningTransitions: describe(retargeted), stateTransitions: events.slice(0, eventCount),
      repeatedTransitions };
  }, { rising, latest });
  assert.equal(frames.updated.kmh, "243");
  assert.equal(frames.updated.mph, "151");
  assert.equal(frames.updated.gear, "5");
  assert.equal(frames.updated.turn, "6");
  assert.equal(frames.updated.focusRank, "3");
  assert.equal(frames.updated.dataRpm, "13200");
  assert.equal(frames.updated.boost, "true");
  assert.equal(frames.updated.overtake, "active");
  assert.equal(frames.updated.aero, "true");
  assert.equal(frames.retarget.kmh, "0");
  assert.equal(frames.retarget.mph, "0");
  assert.equal(frames.retarget.gear, "N");
  assert.equal(frames.retarget.turn, null);
  assert.equal(frames.retarget.dataRpm, "3150");
  assert.equal(frames.retarget.boost, "false");
  assert.equal(frames.retarget.overtake, "off");
  assert.equal(frames.retarget.aero, "false");
  const between = (low, mid, high) => mid > low + .005 && mid < high - .005;
  for (const key of ["rpm", "battery", "throttle", "brake"]) {
    assert(between(frames.before[key], frames.advancing[key], frames.high[key]),
      `${key} interpolates a real intermediate frame: ${JSON.stringify([frames.before[key], frames.advancing[key], frames.high[key]])}`);
    assert(between(frames.final[key], frames.returning[key], frames.advancing[key]),
      `${key} changes course from its current paint toward the latest telemetry: ${JSON.stringify([frames.final[key], frames.returning[key], frames.advancing[key]])}`);
  }
  assert(between(frames.before.deploy.height, frames.advancing.deploy.height, frames.high.deploy.height),
    `positive power fill grows smoothly: ${JSON.stringify([frames.before.deploy, frames.advancing.deploy, frames.high.deploy])}`);
  assert.equal(frames.advancing.recharge.visible, false, "charge stays dark during deployment");
  assert.equal(frames.retarget.deploy.visible, false, "old direction goes dark immediately when power changes sign");
  assert(between(0, frames.returning.recharge.height, frames.final.recharge.height), "new charge rises from empty without an overlap");
  for (const key of ["aeroPath", "boostPaint", "overtakePaint"]) {
    assert.notEqual(frames.advancing[key], frames.before[key], `${key} changes during state motion`);
    assert.notEqual(frames.advancing[key], frames.high[key], `${key} is between settled end states`);
  }
  assert(between(frames.before.fifthGearOpacity, frames.advancing.fifthGearOpacity, frames.high.fifthGearOpacity),
    "the selected gear warms in without changing the fixed gear positions");
  assert(between(frames.high.fourthGearOpacity, frames.advancing.fourthGearOpacity, frames.before.fourthGearOpacity),
    "the previous gear cools while the next gear lights");
  assert(between(0, frames.advancing.turnPaint.opacity, 1) && frames.advancing.turnPaint.visible,
    "an actual bend cue fades into view");
  assert(frames.returning.turnPaint.visible && between(0, frames.returning.turnPaint.opacity, frames.advancing.turnPaint.opacity),
    "clearing the bend fades its paint without keeping its number current");
  assert.deepEqual(frames.final.turnPaint, { opacity: 0, visible: false });
  assert.equal(frames.modeIndependence.boostOnly.overtakePaint, frames.before.overtakePaint);
  assert.equal(frames.modeIndependence.overtakeOnly.boostPaint, frames.before.boostPaint);
  assert.equal(frames.modeIndependence.boostOnly.boostPaint, frames.high.boostPaint);
  assert.equal(frames.modeIndependence.overtakeOnly.overtakePaint, frames.high.overtakePaint);
  assert(frames.unchangedTransitions, "repeated samples preserve the in-progress browser transition objects");
  assert.deepEqual(frames.repeatedTransitions, [], "identical telemetry does not re-trigger transition or animation events");
  assert.deepEqual(frames.afterRepeat, frames.final, "identical telemetry leaves settled paint and DOM unchanged");
  assert(!frames.stateTransitions.includes("broadcast-halo-reveal"), "updating data does not replay the entrance");
  if (output) {
    const snap = async (frame, fraction, filename) => {
      await page.evaluate(({ frame, fraction }) => {
        window.renderHaloMotionFrame(frame);
        const halo = document.querySelector(".broadcast-halo");
        for (const el of halo.querySelectorAll("svg *")) getComputedStyle(el).opacity;
        for (const a of halo.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition)) {
          if (fraction === 1) a.finish();
          else { a.pause(); a.currentTime = a.effect.getComputedTiming().endTime * fraction; }
        }
      }, { frame, fraction });
      await page.locator("#fixture").screenshot({ path: path.join(output, filename), animations: "allow" });
    };
    await snap(initial, 1, "halo-motion-01-before.png");
    await snap(rising, .35, "halo-motion-02-in-flight.png");
    await snap(rising, 1, "halo-motion-03-settled.png");
  }
  await page.close();

  const reducedPage = await fixture(browser, "reduce");
  const reduced = await reducedPage.evaluate(({ initial, rising, latest }) => {
    window.renderHaloMotionFrame(initial);
    const halo = document.querySelector(".broadcast-halo");
    const read = () => {
      const selector = key => halo.querySelector(`[data-halo-piece=${key}]`);
      const rpm = getComputedStyle(halo.querySelector(".broadcast-halo-rpm-progress"));
      const battery = getComputedStyle(halo.querySelector(".broadcast-halo-battery-fill"));
      return { active: halo.getAnimations({ subtree: true }).length,
        rpm: parseFloat(rpm.strokeDasharray) - (parseFloat(rpm.strokeDashoffset) || 0),
        battery: parseFloat(battery.width),
        throttle: selector("throttle").dataset.percent, power: selector("deploy").dataset.powerKw,
        gear: halo.querySelector("[data-halo-value=gear]").textContent };
    };
    read();
    window.renderHaloMotionFrame(rising);
    const high = read();
    window.renderHaloMotionFrame(latest);
    return { high, low: read() };
  }, { initial, rising, latest });
  assert.equal(reduced.high.active, 0);
  assert.equal(reduced.low.active, 0);
  assert.equal(reduced.high.throttle, "91");
  assert.equal(reduced.low.throttle, "0");
  assert.equal(reduced.high.power, "301");
  assert.equal(reduced.low.power, "-280");
  assert.equal(reduced.low.gear, "N");
  for (const key of ["rpm", "battery"]) {
    assert(Math.abs(reduced.high[key] - frames.high[key]) < .05, `${key} immediately reaches the high target with reduced motion`);
    assert(Math.abs(reduced.low[key] - frames.final[key]) < .05, `${key} immediately reaches the low target with reduced motion`);
  }

  const result = { ok: true, installedF1: useInstalledF1, validatesExactNumbers: true, noMotionReplay: true, frames, reduced };
  if (output) await writeFile(path.join(output, "broadcast-cockpit-motion-result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ ok: result.ok, exactNumbers: result.validatesExactNumbers,
    noMotionReplay: result.noMotionReplay, unchangedTransitions: frames.unchangedTransitions,
    internalTransitions: [...new Set(frames.stateTransitions)], reduced,
    screenshots: output ? ["halo-motion-01-before.png", "halo-motion-02-in-flight.png", "halo-motion-03-settled.png"] : [] }));
} finally {
  await browser.close();
}
