import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPreview } from "./preview.mjs";
import { createRaceControl, defaults } from "./racewall/control.mjs";

const [upstream, release, evidence = release] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const dist = path.resolve(release, "web");
const output = path.resolve(evidence);
await mkdir(output, { recursive: true });
const file = path.join(await mkdtemp(path.join(os.tmpdir(), "pitwall-lobby-help-")), "event.json");
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));
const slot = createServer(), port = await listen(slot);
await close(slot);
const origin = "http://127.0.0.1:" + port;
const registry = createRaceControl({ file, publicOrigin: origin, now: () => Date.now() });
const game = createPreview(dist, { registry });
const steward = createPreview(dist, { registry, controlOnly: true });
await listen(game, port);
const admin = "http://127.0.0.1:" + await listen(steward);
const api = admin + "/api/racecontrol";
const relay = registry.attachRelay();
const record = { errors: [], fixtures: [] };
let browser;
const openPages = [];
const mediaLoads = new WeakMap();

async function command(action, args = {}) {
  const state = await fetch(api).then(r => r.json());
  const result = await fetch(api, { method: "POST", headers: { Origin: admin, "Content-Type": "application/json",
    "X-Race-Control-Token": state.csrf }, body: JSON.stringify({
    action, revision: state.event?.revision ?? 0, liveRevision: state.live?.revision, raceId: state.live?.raceId ?? null, ...args,
  }) });
  const body = await result.json();
  assert.equal(result.status, 200, action + ": " + (body.error ?? ""));
  return body;
}
const button = (where, name) => where.getByRole("button", { name, exact: !(name instanceof RegExp) });
const tab = (where, name) => where.getByRole("tab", { name, exact: !(name instanceof RegExp) });
const title = page => page.locator("[data-title-menu][data-pitwall-race-lobby]");
const lobby = page => title(page).locator(".league-lobby--preflight");
const preflight = page => lobby(page).locator("[data-race-preflight]");
const deviceGuide = page => preflight(page).getByRole("combobox", { name: /^(操作设备|查看设备操作)$/ });
const audioPanel = page => lobby(page).locator(".race-lobby-audio");
const audio = page => audioPanel(page).locator("audio[loop]");
const state = page => page.evaluate(() => window.__labDrivingState?.());
const shot = (page, name) => page.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
const ready = name => relay.inspect()?.drivers.some(d => d.name === name && d.ready && d.connected);

async function verifyBounds(page, name) {
  const layout = await title(page).evaluate(root => {
    const card = root.querySelector(".league-lobby--preflight"), rect = card.getBoundingClientRect(), box = root.getBoundingClientRect();
    const style = getComputedStyle(root), cardStyle = getComputedStyle(card);
    return { panel: [rect.left, rect.top, rect.right, rect.bottom], title: [box.left, box.top, box.right, box.bottom],
      inner: [innerWidth, innerHeight], doc: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight,
      cardScroll: [card.scrollWidth, card.clientWidth], containerScroll: [root.scrollWidth, root.clientWidth],
      verticalScroll: root.scrollHeight > root.clientHeight + 1, overflowY: style.overflowY,
      cardOverflow: cardStyle.overflowY, cardPosition: cardStyle.position,
      hostPadding: [style.paddingLeft, style.paddingTop, style.paddingRight, style.paddingBottom].map(parseFloat) };
  });
  const [l, , r] = layout.panel, [w, h] = layout.inner, [tl, tt, tr, tb] = layout.title;
  assert(tl >= -1 && tt >= -1 && tr <= w + 1 && tb <= h + 1, name + ": native title viewport fits");
  assert(l >= -1 && r <= w + 1 && layout.doc <= w + 1 && layout.cardScroll[0] <= layout.cardScroll[1] + 1 &&
    layout.containerScroll[0] <= layout.containerScroll[1] + 1, name + ": no horizontal overflow");
  assert.equal(layout.cardPosition, "static", name + ": lobby is in normal document flow");
  assert.equal(layout.cardOverflow, "visible", name + ": lobby has no second nested scrolling area");
  assert(layout.documentHeight <= h + 1, name + ": document body stays fixed behind the native scrolling title");
  if (layout.verticalScroll) assert(/auto|scroll/.test(layout.overflowY), name + ": tall help remains scrollable");
  return { width: w, height: h, panel: layout.panel, nativeTitle: layout.title, verticalScroll: layout.verticalScroll, hostPadding: layout.hostPadding };
}
function openGuide(page, name) {
  return preflight(page).locator("details").filter({ has: page.locator("summary").filter({ hasText: name }) });
}
async function details(page, name, wanted) {
  const box = openGuide(page, name);
  const current = await box.evaluate(el => el.open);
  if (wanted !== current) await box.locator("summary").click();
  assert.equal(await box.evaluate(el => el.open), wanted, name + (wanted ? " expands" : " collapses"));
  return box;
}
async function settings(page, source, expectedTab) {
  const from = button(preflight(page), source);
  await from.click();
  const dialog = page.locator('html[data-settings-open] [role="dialog"][aria-modal]');
  await dialog.waitFor();
  await dialog.getByRole("heading", { name: /^(设定|设置)$/ }).waitFor();
  if (expectedTab) assert.equal(await tab(dialog, expectedTab).getAttribute("aria-selected"), "true", source + " opens the chosen native pane");
  return dialog;
}
async function dismissSettings(page, dialog) {
  await button(dialog.locator("header").first(), /关闭/).click();
  await dialog.waitFor({ state: "hidden" });
  await preflight(page).waitFor();
}
async function awaitTitle(page) {
  await page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000, polling: 200 });
  if (!await page.locator("[data-title-menu]").isVisible()) await page.keyboard.press("Enter");
  await preflight(page).waitFor();
}
async function openDriver(context, url, description) {
  const page = await context.newPage();
  openPages.push(page);
  page.setDefaultTimeout(35_000);
  page.on("pageerror", e => record.errors.push(e.message));
  const responses = [];
  mediaLoads.set(page, responses);
  page.on("response", response => {
    if (new URL(response.url()).pathname.endsWith("/media/lobby-audio-check.m4a")) {
      responses.push({ status: response.status(), type: response.headers()["content-type"] });
    }
  });
  await page.addInitScript(() => {
    // Count calls only; Chrome's normal playback/activation policy remains active.
    const original = HTMLMediaElement.prototype.play;
    window.__qaLobbyAudioPlayAttempts = 0;
    HTMLMediaElement.prototype.play = function (...args) {
      if (this.getAttribute("src")?.endsWith("/media/lobby-audio-check.m4a")) window.__qaLobbyAudioPlayAttempts++;
      return original.apply(this, args);
    };
    localStorage.setItem("bugesera.onboarded", "1");
    if (!localStorage.getItem("bugesera.settings.v1")) localStorage.setItem("bugesera.settings.v1", JSON.stringify({
      graphics: { quality: "low" }, race: { laps: 11 }, conditions: { weather: "heavy_rain" },
      wheel: { steer:{ padId:"QA Wheel", axis:0, center:0, invert:true }, rotationDeg:360,
        throttle:{ padId:"QA Pedals", axis:0, idle:1, full:-1 }, brake:{ padId:"QA Pedals", axis:1, idle:-1, full:1 } },
    }));
  });
  await page.bringToFront();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await awaitTitle(page);
  const locale = await page.evaluate(() => document.documentElement.lang);
  assert.match(locale, /^(zh-cn|zh-hans)(?:-|$)/i,
    description + ": app locale is Simplified Chinese");
  record.locales ??= {};
  record.locales[description] = locale;
  assert.equal((await state(page)).phase, "title");
  assert.equal(await deviceGuide(page).count(), 1);
  assert(await lobby(page).getByText("车手联机验证", { exact: true }).isVisible());
  assert.equal(await page.locator(".league-lobby--preflight").count(), 1);
  assert.equal(await page.getByRole("button", { name: /^正赛候场/ }).count(), 0, "native body replaces the legacy waiting CTA");
  console.log(description + " entered the Chinese preflight panel");
  return page;
}

async function verifyAudio(page) {
  const target = audio(page);
  const source = await target.getAttribute("src");
  assert.match(source, /\/media\/lobby-audio-check\.m4a$/);
  await page.waitForFunction(() => window.__qaLobbyAudioPlayAttempts >= 1);
  const initial = await target.evaluate(node => ({ loop: node.loop, paused: node.paused, startedAt: node.currentTime }));
  assert.equal(initial.loop, true);
  const mediaUrl = new URL(source, page.url());
  if (initial.paused) await page.getByLabel("参赛车手名").click();
  await button(audioPanel(page), "暂停候场音频").waitFor();
  await page.waitForFunction(() => {
    const node = document.querySelector(".race-lobby-audio audio");
    return node && !node.paused && node.currentTime > .15;
  });
  const received = mediaLoads.get(page).some(item => [200, 206].includes(item.status) && /^audio\/mp4/i.test(item.type));
  assert(received, "native browser downloaded the media from the preview origin");
  const meta = await fetch(mediaUrl, { headers: { Range: "bytes=0-15" } });
  assert.equal(meta.status, 206);
  assert.match(meta.headers.get("content-type"), /^audio\/mp4/);
  assert.match(meta.headers.get("content-range"), /^bytes 0-15\/\d+$/);
  assert.equal(Buffer.from(await meta.arrayBuffer()).subarray(4, 8).toString(), "ftyp");

  // Seek near the end rather than waiting through the entire user clip.
  const duration = await target.evaluate(node => {
    if (Number.isFinite(node.duration) && node.duration > .6) node.currentTime = node.duration - .2;
    return node.duration;
  });
  if (Number.isFinite(duration) && duration > .6) await page.waitForFunction(() => {
    const node = document.querySelector(".race-lobby-audio audio");
    return node && !node.seeking && !node.paused && node.currentTime < .5;
  }, null, { timeout: 12000 });
  await button(audioPanel(page), "暂停候场音频").click();
  await button(audioPanel(page), "播放候场音频").waitFor();
  const paused = await target.evaluate(node => node.currentTime);
  await details(page, "操作速查", true);
  await page.getByLabel("参赛车手名").click();
  await delay(550);
  assert(await target.evaluate(node => node.paused));
  assert.equal(await target.evaluate(node => node.currentTime), paused);
  assert.equal(await page.evaluate(() => localStorage.getItem("pitwall.race.lobby-audio.paused")), "1");
  const slider = audioPanel(page).locator("#lobby-audio-volume");
  let volume;
  if (await slider.count()) {
    await slider.press("ArrowRight");
    volume = Number(await slider.inputValue()) / 100;
    assert.equal(Number(await page.evaluate(() => localStorage.getItem("pitwall.race.lobby-audio.volume"))), volume);
    assert.equal(await target.evaluate(node => node.volume), volume);
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  await awaitTitle(page);
  await details(page, "操作速查", true);
  await delay(220);
  assert(await target.evaluate(node => node.paused), "pause survives reload and ordinary controls");
  assert.equal(await page.evaluate(() => window.__qaLobbyAudioPlayAttempts), 0);
  if (volume !== undefined) assert.equal(await target.evaluate(node => node.volume), volume);
  await button(audioPanel(page), "播放候场音频").click();
  await button(audioPanel(page), "暂停候场音频").waitFor();
  record.audio = { loop: true, wrappedNearEnd: Number.isFinite(duration) && duration > .6, duration,
    browserLoadedMedia: received,
    rangeServed: true, pauseHeldAfterOtherClicks: true, pauseRestored: true, volumeRestored: volume };
}
async function join(page, name) {
  await page.getByLabel("参赛车手名").fill(name);
  await button(lobby(page), "进入候场").click();
  await page.waitForFunction(() => window.__labDrivingState?.()?.roomOnline);
  await button(lobby(page), "准备发车").click();
  await button(lobby(page), "取消准备").waitFor();
  assert(ready(name), "race server acknowledges " + name + " ready");
}

try {
  const preset = { ...defaults, name: "车手联机验证", mode: "multiplayer", trackId: "rwanda_official_short",
    race: { ...defaults.race, laps: 2 }, conditions: { weather: "clear", timeOfDay: "afternoon" } };
  const published = await command("publish", { preset });
  const url = origin + "/drive/?event=" + published.event.code + "&proof=1";
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 760 }, locale: "en-US" });
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" });
  const a = await openDriver(desktop, url, "Desktop");
  await verifyAudio(a);
  const device = deviceGuide(a);
  await device.selectOption("keyboard");
  await details(a, "操作速查", true);
  await details(a, "比赛流程与旗号", true);
  assert(await preflight(a).getByText(/油门/).count() > 0);
  assert(await preflight(a).getByText(/旗号|黄旗/).count() > 0);
  record.fixtures.push(await verifyBounds(a, "desktop pre-join expanded help"));
  await shot(a, "lobby-controls-desktop");
  await details(a, "比赛流程与旗号", false);
  const kbd = preflight(a).locator("[data-race-quick-bindings]");
  assert.match(await kbd.innerText(), /W/);
  const dialog = await settings(a, "调整键位", "键盘");
  await shot(a, "lobby-native-keyboard");
  const motionBefore = await state(a);
  const throttle = dialog.locator("[data-setting-row]").filter({ has: a.getByText("油门", { exact: true }) });
  await throttle.locator('button[title="W"]').click();
  await a.keyboard.press("7");
  await throttle.locator('button[title="7"]').waitFor();
  await a.keyboard.press("ArrowUp");
  const motionAfter = await state(a);
  assert.deepEqual(motionAfter.position, motionBefore.position, "settings key events do not start the car");
  assert.equal(motionAfter.phase, "title");
  await dismissSettings(a, dialog);
  await a.waitForFunction(() => document.querySelector("[data-race-quick-bindings]")?.textContent.includes("7"));
  assert.match(await openGuide(a, "操作速查").innerText(), /7/, "keyboard help follows custom bindings as well");
  const saved = await a.evaluate(() => JSON.parse(localStorage.getItem("bugesera.settings.v1")));
  assert(saved.keys?.throttle?.includes("Digit7"), "native binding is saved for later sessions");
  assert.equal(saved.race?.laps, 11);
  assert.equal(saved.conditions?.weather, "heavy_rain");
  record.practicePresetPreserved = true;
  record.customBindingReflected = true;
  const signals = async (page, values) => page.waitForFunction(v => {
    const meters = [...document.querySelectorAll("[data-device-signals] meter")];
    return meters.length === 5 && v.every((n,i) => n == null || n === meters[i].value);
  }, values, { timeout: 3000 });
  const check = "试一下转向和踏板";
  await details(a,check,true);
  await a.keyboard.down("7"); await signals(a,[0,0,100,0]);
  await a.keyboard.up("7"); await signals(a,[0,0,0,0]);
  await a.keyboard.down("e"); await signals(a,[0,0,0,0,100]);
  await a.keyboard.up("e"); await signals(a,[0,0,0,0,0]);
  record.defaultLaunchClutchChecked = true;
  await a.evaluate(() => {
    window.pads = [{id:"QA Pad",index:0,connected:true,mapping:"standard",axes:[-.65,0,0,0],
      buttons:Array.from({length:17},(_,i)=>({value:i===7?.8:0,pressed:i===7}))}];
    Object.defineProperty(navigator,"getGamepads",{configurable:true,value:()=>window.pads});
  });
  await device.selectOption("controller"); await signals(a,[65,0,80,0]);
  await a.evaluate(() => {window.pads=[];}); await signals(a,[0,0,0,0]);
  await device.selectOption("wheel");
  await a.evaluate(() => {window.pads=["QA Wheel","QA Pedals"].map((id,index) => ({
    id,index,connected:true,mapping:"",axes:index ? [0,1] : [-1],buttons:[] }));});
  // The native pedal reader removes 2% of resting travel.
  await signals(a,[0,100,49,100]);
  await shot(a,"lobby-wheel-signals");
  await a.evaluate(() => {window.pads.pop();}); await signals(a,[0,100,0,0]);
  await a.getByText("请检查转向和踏板的连接及校准。").waitFor({timeout:3000});
  await a.evaluate(() => {delete navigator.getGamepads;delete window.pads;});
  await device.selectOption("keyboard");
  await details(a,check,false);
  record.inputChecks={keyboard:true, simulatedPad:true, simulatedWheelWithSeparatePedals:true, disconnect:true};
  await join(a, "QA-A");
  const assists = await settings(a, "驾驶辅助", "驾驶辅助");
  await delay(650);
  assert(ready("QA-A"), "viewing settings cannot undo a server-ready seat");
  await dismissSettings(a, assists);
  await button(lobby(a), "取消准备").waitFor();
  for (const [value, action, expected] of [["controller", "设置手柄", /手柄|控制器/], ["wheel", "校准方向盘", "方向盘"]]) {
    await device.selectOption(value);
    const pane = await settings(a, action, expected);
    await dismissSettings(a, pane);
  }
  await device.selectOption("keyboard");
  assert(ready("QA-A"), "changing input device cannot restart the waiting session");
  assert.match(await kbd.innerText(), /7/);
  assert.equal((await state(a)).raceSetup?.laps, 2);
  assert.equal((await state(a)).conditions?.weather, "clear");

  const b = await openDriver(phone, url, "Mobile");
  const phoneDevice = deviceGuide(b);
  await phoneDevice.selectOption("touch");
  await details(b,check,true);
  await b.locator(".race-input-levels").scrollIntoViewIfNeeded();
  const points=await b.locator(".race-input-levels button").evaluateAll(nodes=>[0,2].map(id=>{
    const {left,top,width,height}=nodes[id].getBoundingClientRect();return {x:left+width/2,y:top+height/2,id:id+1};
  }));
  const screen=await phone.newCDPSession(b);
  await screen.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:points});
  await signals(b,[100,0,100,0]);
  await shot(b,"lobby-touch-signals");
  await screen.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await signals(b,[0,0,0,0]);
  await screen.detach();
  await details(b,check,false);
  record.inputChecks.multiTouch=true;
  await details(b, "操作速查", true);
  await details(b, "比赛流程与旗号", true);
  for (const viewport of [{ width: 320, height: 650 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await b.setViewportSize(viewport);
    await details(b, "操作速查", false);
    await details(b, "操作速查", true);
    record.fixtures.push(await verifyBounds(b, "mobile " + viewport.width));
    await shot(b, "lobby-controls-" + viewport.width);
  }
  await b.evaluate(() => {
    for (const [side, px] of Object.entries({ top: 37, right: 28, bottom: 33, left: 24 })) {
      document.documentElement.style.setProperty("--host-" + side, px + "px");
    }
  });
  const safe = await verifyBounds(b, "landscape with asymmetric host insets");
  const [safeL, , safeR] = safe.panel;
  assert(safe.hostPadding.every((padding, i) => padding >= [24, 37, 28, 33][i]));
  assert(safeL >= 24 && safe.width - safeR >= 28, "asymmetric host insets remain clear");
  record.asymmetricHostInsets = safe;
  await b.evaluate(() => {
    for (const side of ["top", "right", "bottom", "left"]) document.documentElement.style.removeProperty("--host-" + side);
  });
  await b.setViewportSize({ width: 390, height: 844 });
  await details(b, "比赛流程与旗号", false);
  const touch = await settings(b, "设置触屏", /触屏|触控/);
  await shot(b, "lobby-native-touch");
  await dismissSettings(b, touch);
  await join(b, "QA-B");
  assert.equal(relay.inspect().drivers.filter(d => d.ready).length, 2);
  const playingAudio = await audio(a).elementHandle();
  assert.equal(await playingAudio.evaluate(node => node.paused), false, "lobby audio still playing immediately before launch");
  const openOnStart = await settings(a, "驾驶辅助", "驾驶辅助");
  assert(ready("QA-A"), "driver remains ready with their settings open before release");
  const arm = await command("live-start");
  assert.equal(arm.live.warmup.stage, "hold");
  await openOnStart.waitFor({ state: "hidden" });
  await audio(a).waitFor({ state: "detached" });
  assert.deepEqual(await playingAudio.evaluate(node => [node.isConnected, node.paused]), [false, true]);
  record.audio.stoppedWhenWarmupArmed = true;
  for (const page of [a, b]) {
    await page.getByLabel("暖胎圈绿灯", { exact: true }).waitFor();
    assert.equal(await page.locator("[data-race-preflight]").count(), 0, "active driving HUD has no waiting-room help");
    assert.equal((await state(page)).room.elapsedMs, 0);
  }
  await a.bringToFront();
  await a.keyboard.down("7");
  await a.waitForFunction(() => window.__labDrivingState?.()?.speed > .6);
  await a.keyboard.up("7");
  assert.equal((await state(a)).room.warmup.stage, "lap");
  assert.equal((await state(a)).room.elapsedMs, 0);
  assert.deepEqual(record.errors, []);
  record.readySurvivesSettings = true;
  record.nativeInputUsesCustomBinding = true;
  record.warmupAndRaceHUD = { active: true, normalGreen: true, unscored: true, noPreflightOverlay: true };
  record.ok = true;
} catch (error) {
  record.error = String(error.stack || error.message).replace(/([?&](?:event|code)=)[\w-]+/g, "$1[testing]");
  await Promise.all(openPages.map(async (page, i) => {
    await shot(page, "lobby-controls-error-" + i).catch(() => {});
  }));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([close(game), close(steward)]);
  await writeFile(path.join(output, "lobby-controls-result.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
