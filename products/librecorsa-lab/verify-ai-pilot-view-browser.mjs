import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { waitForNoObserverWheel, waitForObserverWheel } from "./racewall/verify-broadcast-browser-motion.mjs";

const [upstream, release, reportDir, mode = "pilot", exact] = process.argv.slice(2);
assert(["pilot", "pilot-hud", "warmup", "cockpit"].includes(mode));
const stage = resolve(exact || new URL(".", import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
const { createPreview } = await import(pathToFileURL(join(stage, "preview.mjs")).href);
const { createRaceControl } = await import(pathToFileURL(join(stage, "racewall/control.mjs")).href);
const { chromium } = createRequire(resolve(upstream, "package.json"))("playwright-core");
const stateDir = await mkdtemp(join(tmpdir(), "pitwall-ai-pilot-view-"));
const evidence = resolve(reportDir);
await mkdir(evidence, { recursive: true });
const listen = (server, port = 0) => new Promise(done => server.listen(port, "127.0.0.1", () => done(server.address().port)));
const close = server => new Promise(done => server.close(done));
const reservation = createServer(), port = await listen(reservation);
await close(reservation);
const origin = `http://127.0.0.1:${port}`;
const registry = createRaceControl({ file: join(stateDir, "race.json"), publicOrigin: origin });
const app = createPreview(join(resolve(release), "web"), { registry });
const steward = createPreview(join(resolve(release), "web"), { registry, controlOnly: true });
await listen(app, port);
const adminOrigin = `http://127.0.0.1:${await listen(steward)}`;
const report = { ok: false, mode, errors: [] };
let browser, runner, admin;
const until = async (fn, title, timeout = 35000) => {
  const end = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await wait(180); } while (Date.now() < end);
  throw Error(`Timed out: ${title}`);
};
const read = () => runner.evaluate(() => window.__labDrivingState?.());
const take = () => admin.request.get(adminOrigin + "/api/racecontrol").then(r => r.json()).then(q => q.live);
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1240, height: 780 } });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" },
      hud: { preset: "blade", virtualMirror: "always" } }));
  });
  admin = await context.newPage();
  admin.on("pageerror", error => report.errors.push(error.message));
  await admin.goto(adminOrigin);
  const pilotHud = mode === "pilot-hud";
  const pilot = mode === "pilot" || pilotHud;
  const cockpitOnly = mode === "cockpit";
  const count = pilot || cockpitOnly ? 3 : 15;
  await admin.getByLabel("赛事类型").selectOption(pilot ? "solo" : "drill");
  if (pilot) {
    assert(await admin.getByLabel("由裁判台管理").isChecked());
    if (pilotHud) await admin.getByLabel("演练发车程序").selectOption("direct");
    else {
      await admin.locator('label[for="session-practice"]').click();
      await admin.locator("#durationMinutes").fill("15");
    }
    await admin.getByLabel("AI 对手数量").fill("2");
  } else {
    await admin.getByLabel("AI 车手数量").fill(String(count));
    await admin.getByLabel("演练发车程序").selectOption(cockpitOnly ? "direct" : "warmup");
  }
  await admin.getByLabel("赛道布局").selectOption("sepang_practice");
  await admin.locator("#name").fill(pilot ? "自己驾驶验收" : cockpitOnly ? "真实车载遥测验收" : "15 车暖胎与视角验收");
  await admin.getByRole("button", { name: "发布给车手", exact: true }).click();
  const link = admin.getByRole("link", { name: pilot ? "打开 AI 测试赛驾驶窗口" : /打开 AI 演练运行窗口/ });
  await link.waitFor();
  const invite = new URL(await link.getAttribute("href"));
  invite.searchParams.set("proof", "1");
  if (pilotHud) invite.searchParams.set("pitQa", "1");
  runner = await context.newPage();
  runner.on("pageerror", error => report.errors.push(error.message));
  await runner.goto(invite.href, { waitUntil: "domcontentloaded" });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000 });
  await runner.keyboard.press("Enter");
  await runner.getByRole("button", { name: pilot ? "启用驾驶窗口" : "启用观赛窗口", exact: true }).click();
  await until(async () => (await take())?.drivers.filter(d => d.ready).length === count, "complete field ready");
  await admin.getByRole("button", { name: pilotHud || cockpitOnly ? "同步发车" : pilot ? "开放赛道 · 绿旗" : "放行暖胎圈", exact: true }).click();
  await runner.bringToFront();
  if (pilotHud) {
    const badge = runner.locator('[data-pilot-native-flag="caution"]');
    const mirror = runner.locator('[data-pilot-virtual-mirror]');
    const broadcast = runner.locator('.race-pylon,.race-picture-aux,.ai-drill-straps,.broadcast-cockpit,.broadcast-pit-card');
    const notices = runner.locator('.ai-drill-pilot-hud > .league-flag,.ai-drill-red-queue > .league-flag');
    await until(async () => {
      const frame = await read();
      return frame?.drillRoom?.pilotId === 'ai_1' && frame.drillRoom.phase === 'racing' && frame.drill?.phase === 'racing';
    }, 'managed pilot gets a real running race');
    await mirror.waitFor();
    assert.equal(await broadcast.count(), 0, 'no broadcaster graphics in green flag');
    assert.equal(await notices.count(), 0, 'no duplicates in green flag');
    await admin.locator('#live-vsc').click();
    await badge.filter({ hasText: '虚拟安全车' }).waitFor();
    assert.equal(await notices.count(), 0, 'VSC lives in the native badge, not over the mirror');
    await admin.getByRole('button', { name: '结束虚拟安全车', exact: true }).click();
    await until(async () => (await take())?.flag === 'green', 'VSC cleared before deploying real SC');
    await admin.locator('#live-sc-deploy').click();
    await badge.filter({ hasText: /^安全车/ }).waitFor();
    assert.equal(await notices.count(), 0, 'SC lives in the native badge, not over the mirror');
    assert.equal(await broadcast.count(), 0, 'no broadcaster graphics under SC');
    await runner.screenshot({ path: join(evidence, 'pilot-native-sc-desktop.png'), animations: 'disabled' });
    await runner.setViewportSize({ width: 844, height: 390 });
    await badge.filter({ hasText: /^安全车/ }).waitFor();
    assert.equal(await notices.count(), 0, 'phone safety-car badge stays in the native timing box');
    assert.equal(await broadcast.count(), 0, 'no broadcast overlays in the phone layout');
    await runner.screenshot({ path: join(evidence, 'pilot-native-sc-844.png'), animations: 'disabled' });
    await runner.setViewportSize({ width: 1240, height: 780 });
    await mirror.waitFor();
    await admin.locator('#live-red').click();
    await notices.filter({ hasText: /红旗/ }).waitFor();
    await runner.locator('[data-pilot-native-flag="red"]').waitFor();
    const mirrorBounds = await mirror.boundingBox(), noticeBounds = await notices.boundingBox();
    assert(mirrorBounds && noticeBounds && noticeBounds.y >= mirrorBounds.y + mirrorBounds.height,
      'required red procedure notice must not overlap the native mirror');
    await runner.screenshot({ path: join(evidence, 'pilot-procedure-no-mirror-overlap-desktop.png'), animations: 'disabled' });
    await runner.setViewportSize({ width: 844, height: 390 });
    await runner.locator('[data-pilot-native-flag="red"]').waitFor();
    assert.equal(await broadcast.count(), 0, 'red does not resurrect broadcast graphics on phone');
    const queue = runner.locator(".ai-drill-red-queue"), service = queue.locator(".league-red-service");
    const row = async () => (await take())?.restart?.drivers.find(driver => driver.id === "ai_1");
    const place = async laneM => {
      assert(await runner.evaluate(m => window.__labPitPlace?.({ kind: "redQueue", laneM: m }), laneM));
    };
    assert.equal(await service.count(), 0, "returning pilot cannot access the fast-lane service on track");
    await place();
    const target = await until(async () => (await row())?.target, "steward's fast-lane position after entry");
    await place(target - 14);
    await until(async () => {
      const r = await row();
      return r?.pit != null && !r.parked && r.target - r.pit >= 10;
    }, "real pilot approaches the queue without parking");
    await queue.getByText(/前方 \d+ 米/).waitFor();
    assert.equal(await service.count(), 0, "service still unavailable when outside the slot");
    for (const size of [{ width: 844, height: 390 }, { width: 1240, height: 780 }]) {
      await runner.setViewportSize(size);
      const result = await until(async () => {
        const glass = await mirror.count() ? await mirror.boundingBox({ timeout: 750 }) : null;
        const [top, line] = await Promise.all([
          notices.boundingBox(), queue.locator(".league-red-delta").boundingBox(),
        ]);
        return top && line && (size.width < 1000 || glass) && (!glass || top.y >= glass.y + glass.height) &&
          line.y > top.y + top.height && { top, line, glass };
      }, `clear red return stack at ${size.width}×${size.height}`);
      assert.equal(await runner.getByText(/车位 0|Box 0/).count(), 0, 'ordinary pit stall does not cover the red-flag guidance');
      report[("redBounds" + size.width)] = result;
    }
    await place(target);
    await until(async () => (await row())?.parked, "server confirms the native pilot stopped in its slot");
    await service.getByRole("button", { name: "红旗服务", exact: true }).waitFor();
    assert(await runner.evaluate(() => window.__labRedDamage?.() === true));
    const pit = () => runner.evaluate(() => window.__labPitState?.());
    const before = await pit();
    assert(before.damage > .03);
    await service.getByRole("button", { name: "红旗服务", exact: true }).click();
    const select = service.getByLabel("轮胎", { exact: true });
    const compound = await select.locator("option").evaluateAll((entries, current) => entries.find(entry => entry.value && entry.value !== current)?.value, before.compound);
    assert(compound);
    await select.selectOption(compound);
    await service.getByRole("checkbox", { name: "维修车损", exact: true }).check();
    await runner.screenshot({ path: join(evidence, "pilot-red-service-desktop.png"), animations: "disabled" });
    await runner.setViewportSize({ width: 844, height: 390 });
    const form = service.locator("form");
    assert((await form.boundingBox()).y >= (await queue.locator(".league-red-delta").boundingBox()).y + (await queue.locator(".league-red-delta").boundingBox()).height);
    await runner.screenshot({ path: join(evidence, "pilot-red-service-844.png"), animations: "disabled" });
    await service.getByRole("button", { name: "确认服务", exact: true }).click();
    await until(async () => (await row())?.service?.state === "active", "steward sees native pilot service in progress");
    await service.getByText("红旗服务已完成", { exact: true }).waitFor({ timeout: 20000 });
    await until(async () => (await row())?.service?.state === "done", "steward sees native pilot service completed");
    const after = await pit();
    assert.equal(after.compound, compound);
    assert.equal(after.damage, 0);
    assert.equal(after.pit?.stopsMade ?? 0, before.pit?.stopsMade ?? 0);
    report.pilot = { nativeVsc: true, nativeSc: true, noSpectatorUi: true, noDuplicateGreenScVsc: true,
      landscape: { width: 844, height: 390, nativeSc: true, nativeRed: true }, mirror: mirrorBounds, redNotice: noticeBounds,
      redService: { compound, beforeDamage: before.damage, afterDamage: after.damage, fastLaneTarget: target, creditedStop: false } };
  } else if (pilot) {
    const own = await until(async () => {
      const frame = await read();
      if (frame?.drillRoom?.pilotId !== "ai_1" || frame.drill?.phase !== "racing") return false;
      const car = frame.drill.cars.find(c => c.id === "ai_1");
      return car && frame.drill.cars.some(c => c.id !== "ai_1" && c.speed > 25) && car;
    }, "AI opponents move while the local pilot is waiting");
    assert(own.speed < 3, "local player has no AI throttle");
    await runner.keyboard.down("ArrowUp");
    try {
      const moved = await until(async () => {
        const frame = await read(), car = frame?.drill?.cars.find(c => c.id === "ai_1");
        return car?.speed > 18 && Math.hypot(car.pos[0] - own.pos[0], car.pos[2] - own.pos[2]) > 6 && car;
      }, "real simulated pilot moves after physical keyboard input");
      report.pilot = { stableId: moved.id, stationaryBeforeInputKmh: own.speed, respondedKmh: moved.speed, sameSeat: own.grid === moved.grid };
    } finally { await runner.keyboard.up("ArrowUp"); }
    assert.equal(await runner.getByRole("group", { name: "转播镜头" }).count(), 0, "spectator panel never takes over the pilot cockpit");
    assert.equal(await runner.locator(".race-pylon,.race-picture-aux,.broadcast-cockpit,.broadcast-pit-card").count(), 0,
      "the live player cockpit has no spectator timing tower or broadcast graphics");
    assert.equal(await runner.getByText("AI 测试赛进行中", { exact: true }).count(), 0,
      "the live player cockpit does not carry the spectator race headline");
    report.pilot.noSpectatorUi = true;
  } else if (cockpitOnly) {
    const telemetry = runner.getByRole("region", { name: "车载仪表" });
    await runner.locator(".race-pylon").waitFor();
    await runner.screenshot({ path: join(evidence, "native-runner-track.png"), animations: "disabled" });
    await runner.getByRole("button", { name: /^跟拍 AI 03(?: · #\d+)?$/ }).click();
    assert.equal(await telemetry.count(), 0);
    const cameras = runner.getByRole("group", { name: "转播镜头" });
    assert.deepEqual(await cameras.getByRole("button").allTextContents(), ["赛道镜头", "车载", "座舱", "追车", "空中"]);
    await cameras.getByRole("button", { name: "车载", exact: true }).click();
    const reading = await until(() => runner.evaluate(() => {
      const proof = window.__labDrivingState?.();
      const dash = document.querySelector(".broadcast-cockpit");
      const body = proof?.drill?.cars.find(car => car.id === "ai_3");
      const speed = Number(dash?.querySelector(".broadcast-cockpit-speed strong")?.textContent);
      const accelerator = dash?.querySelector('[data-pedal="throttle"] dd')?.textContent;
      const brake = dash?.querySelector('[data-pedal="brake"] dd')?.textContent;
      const engine = dash?.querySelector(".broadcast-cockpit-engine")?.textContent;
      return proof?.drillView?.driver === "ai_3" && proof.drillView.camera === "tv_pod" && body?.speed > 20 &&
        Math.abs(speed - body.speed) < 10 && accelerator?.endsWith("%") && brake?.endsWith("%") && engine?.includes("rpm") &&
        { driver: "ai_3", measuredKmh: body.speed, shownKmh: speed, accelerator, brake, engine };
    }), "real selected car's speed, pedals, and engine data appear in the native TV pod");
    await waitForNoObserverWheel(runner);
    await runner.screenshot({ path: join(evidence, "native-runner-tv-pod.png"), animations: "disabled" });
    await cameras.getByRole("button", { name: "座舱", exact: true }).click();
    await until(async () => {
      const view = (await read())?.drillView;
      return view?.driver === "ai_3" && view.camera === "cockpit";
    }, "native first-person cockpit still follows the selected car");
    await telemetry.waitFor({ state: "detached" });
    const firstPersonWheel = await waitForObserverWheel(runner, "ai_3");
    await runner.screenshot({ path: join(evidence, "native-runner-first-person.png"), animations: "disabled" });
    await cameras.getByRole("button", { name: "车载", exact: true }).click();
    await telemetry.waitFor();
    await waitForNoObserverWheel(runner);
    await cameras.getByRole("button", { name: "座舱", exact: true }).click();
    await telemetry.waitFor({ state: "detached" });
    await waitForObserverWheel(runner, "ai_3");
    await cameras.getByRole("button", { name: "追车", exact: true }).click();
    await telemetry.waitFor({ state: "detached" });
    await waitForNoObserverWheel(runner);
    report.view = { ...reading, tvPodOnly: true, hidesInFirstPerson: true, hidesOnChase: true, firstPersonWheel,
      wheelHidesOnTvPod: true, wheelHidesOnChase: true, noPublicWatchConnection: true };
  } else {
    await runner.getByRole("button", { name: /^跟拍 AI 15(?: · #\d+)?$/ }).click();
    const cameras = runner.getByRole("group", { name: "转播镜头" });
    await cameras.getByRole("button", { name: "座舱", exact: true }).click();
    const view = await until(async () => {
      const frame = await read();
      return frame?.drillView?.driver === "ai_15" && frame.drillView.camera === "cockpit" && frame.drillView;
    }, "selected native vehicle and cockpit view");
    await cameras.getByRole("button", { name: "追车", exact: true }).click();
    await until(async () => (await read())?.drillView?.camera === "chase", "chase camera");
    const ready = await until(async () => {
      const live = await take();
      return live?.warmup?.canStart && live.warmup.drivers.every(row => row.gridReady) && live;
    }, "all 15 native cars complete one warmup and park", 270000);
    assert.equal(ready.warmup.drivers.length, 15);
    assert(ready.drivers.every(row => row.countedLaps === 0));
    await admin.getByRole("button", { name: "启动正式发车灯", exact: true }).click();
    await until(async () => {
      const frame = await read();
      return frame?.drillRoom?.phase === "racing" && frame.drill.cars.every(c => c.speed > 9);
    }, "all 15 physically start after lamps out", 35000);
    report.warmup = { parked: 15, zeroScoredLaps: true, allDroveOnLightsOut: true };
    report.view = { ...view, persistedAcrossStart: (await read()).drillView.driver === "ai_15" };
    assert(report.view.persistedAcrossStart);
  }
  assert.deepEqual(report.errors, []);
  await runner.screenshot({ path: join(evidence, `${mode}-browser.png`), animations: "disabled" });
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error).replace(/([?&](?:event|token|code)=)[\w-]+/g, "$1[test]");
  if (admin) report.control = await take().catch(() => null);
  if (runner) report.native = await read().catch(() => null);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await Promise.all([close(app), close(steward)]);
  await writeFile(join(evidence, `ai-${mode}-browser-result.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, mode, pilot: report.pilot, warmup: report.warmup, view: report.view, error: report.error }));
}
