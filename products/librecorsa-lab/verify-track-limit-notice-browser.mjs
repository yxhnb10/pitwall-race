import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [upstreamArg, exactArg, evidenceArg, outputArg] = process.argv.slice(2);
assert(upstreamArg && exactArg && evidenceArg && outputArg,
  "Usage: node verify-track-limit-notice-browser.mjs <upstream> <exact-extract> <managed-notice-wire-json> <output-dir>");
const [upstream, exact, evidence, output] = [upstreamArg, exactArg, evidenceArg, outputArg].map(p => resolve(p));
const archiveSha256 = (await readFile(join(exact, ".exact-extracted-sha256"), "utf8")).trim();
assert.match(archiveSha256, /^[a-f0-9]{64}$/);
const capture = JSON.parse(await readFile(evidence, "utf8"));
const cases = capture.cases?.find(c => c.sessionType === "race");
assert(capture.ok && cases?.driver === "ai_1");
assert.deepEqual(cases.events.map(e => e.state.notice.kind), ["strike", "strike", "warning", "strike", "penalty"]);
assert.deepEqual(cases.events.map(e => e.penaltyS), [0, 0, 0, 0, 5]);
const candidate = name => import(pathToFileURL(join(exact, name)).href);
const [{ createPreview }, { createRaceControl }] = await Promise.all([candidate("preview.mjs"), candidate("racewall/control.mjs")]);
const web = join(exact, "web"), trackId = "rwanda_official_short", opponents = 2;
await mkdir(output, { recursive: true });
const state = join(await mkdtemp(join(tmpdir(), "pitwall-track-limit-hud-")), "race.json");
const listen = (server, port = 0) => new Promise(done => server.listen(port, "127.0.0.1", () => done(server.address().port)));
const close = server => new Promise(done => server.close(done));
const reserve = createServer(), port = await listen(reserve);
await close(reserve);
const origin = `http://127.0.0.1:${port}`, wsOrigin = origin.replace("http:", "ws:");
const registry = createRaceControl({ file: state, publicOrigin: origin });
const app = createPreview(web, { registry }), steward = createPreview(web, { registry, controlOnly: true });
await listen(app, port);
const adminOrigin = `http://127.0.0.1:${await listen(steward)}`;
const { chromium } = createRequire(join(upstream, "package.json"))("playwright-core");
const report = { ok: false, archiveSha256, trackId, source: "actual managed-solo wire notice rows replayed into a real packaged Chrome cockpit via loopback WebSocket; no browser trajectory is represented as a fresh infringement",
  cases: [], errors: [] };
let browser, admin, runner, child, newest, replay;
const reportPath = join(output, "track-limit-notice-browser-result.json");
const persist = () => writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
const read = () => runner.evaluate(() => window.__labDrivingState?.());
const until = async (fn, label, duration = 25_000) => {
  const expires = Date.now() + duration;
  do {
    const value = await fn();
    if (value) return value;
    await pause(100);
  } while (Date.now() < expires);
  throw new Error(`Timed out: ${label}`);
};
const stock = () => runner.locator("span[aria-label]:visible").filter({ hasText: /(?:边界|LIMITS)\s*\d+\s*\/\s*\d+/i });
const card = () => runner.locator("[data-driver-track-limits]");

function sendPlayback(packet) {
  if (!child) return;
  if (!replay) return child.send(JSON.stringify(packet));
  child.send(JSON.stringify({ ...packet, room: { ...packet.room, serverTime: Date.now(),
    drivers: packet.room.drivers.map(row => row.id === packet.room.pilotId
      ? { ...row, trackLimits: replay.state, penaltyS: replay.penaltyS } : row) } }));
}

async function checkpoint(entry, shape, index) {
  replay = entry;
  sendPlayback(newest);
  const kind = entry.copy.kind, shown = runner.locator(`[data-driver-track-limits="${kind}"]`);
  await shown.waitFor({ state: "visible" });
  const title = await shown.locator("strong").innerText(), text = await shown.innerText();
  assert.equal(title, entry.copy.title);
  assert(text.includes(entry.copy.message));
  assert.equal(await card().count(), 1, "only one authoritative notice in the cockpit");
  assert.equal(await stock().count(), 0, "native Blade boundary counter would disagree with the official replay");
  assert.equal(await runner.getByText(/赛道边界.*驶离赛道|TRACK LIMITS.*OFF TRACK/i).filter({ visible: true }).count(), 0);
  // role=status is already mounted before the verdict, and the visible sibling is hidden from duplicate AT reading.
  const live = runner.locator(".ai-drill-pilot-hud [role=status].sr-only");
  assert((await live.innerText()).includes(title));
  assert.equal(await shown.getAttribute("aria-hidden"), "true");
  const dimensions = await shown.evaluate(el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
      viewW: innerWidth, viewH: innerHeight, passive: getComputedStyle(el).pointerEvents === "none" };
  });
  assert(dimensions.x >= 0 && dimensions.y >= 0 && dimensions.right <= dimensions.viewW + 1 &&
    dimensions.bottom <= dimensions.viewH + 1 && dimensions.scrollWidth <= dimensions.clientWidth + 1 && dimensions.passive,
  `notice stays inside the ${shape} viewport and never intercepts steering input`);
  const screenshot = `${shape}-${index + 1}-${kind}.png`;
  await runner.screenshot({ path: join(output, screenshot), animations: "disabled", timeout: 14_000 });
  report.cases.push({ shape, strike: entry.state.strikes, kind, title, text, dimensions, reportedPenaltyS: entry.penaltyS,
    noDuplicateStockCounter: true, screenshot });
  await persist();
  console.log(JSON.stringify({ shape, strike: entry.state.strikes, kind, screenshot }));
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11",
    "--ignore-gpu-blocklist", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext({ viewport: { width: 1240, height: 780 }, locale: "zh-CN" });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "zh-Hans" },
      hud: { preset: "blade", virtualMirror: "always" } }));
  });
  admin = await context.newPage();
  admin.on("pageerror", e => report.errors.push(`Race Control: ${e.message}`));
  await admin.goto(adminOrigin);
  await admin.getByLabel("赛事类型").selectOption("solo");
  assert(await admin.getByLabel("由裁判台管理").isChecked());
  await admin.getByLabel("赛道布局").selectOption(trackId);
  await admin.locator("#aiStart").selectOption("direct");
  await admin.locator("#aiSkill").fill("10");
  await admin.getByLabel("AI 对手数量").fill(String(opponents));
  await admin.locator("#laps").fill("3");
  await admin.locator("#pitStops").fill("0");
  await admin.locator("#damage").selectOption("off");
  await admin.locator("#name").fill("自己驾驶 · Track limit HUD QA");
  await admin.getByRole("button", { name: "发布给车手", exact: true }).click();
  const link = admin.getByRole("link", { name: "打开 AI 测试赛驾驶窗口", exact: true });
  await link.waitFor();
  const href = new URL(await link.getAttribute("href"));
  assert.equal(href.origin, origin);
  href.searchParams.set("proof", "1");
  runner = await context.newPage();
  runner.on("pageerror", e => report.errors.push(`Drive: ${e.message}`));
  await runner.routeWebSocket(url => url.origin === wsOrigin && url.pathname === "/api/race-session", socket => {
    const server = socket.connectToServer();
    child = socket;
    socket.onMessage(body => server.send(body));
    server.onMessage(body => {
      if (typeof body === "string") {
        const msg = JSON.parse(body);
        if (msg.t === "drill" && msg.room?.phase === "racing" && msg.room?.pilotId === "ai_1") {
          newest = msg;
          if (replay) { sendPlayback(msg); return; }
        }
      }
      socket.send(body);
    });
  });
  await runner.goto(href.href, { waitUntil: "domcontentloaded" });
  await runner.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105_000 });
  await runner.keyboard.press("Enter");
  await runner.getByRole("button", { name: "启用驾驶窗口", exact: true }).click();
  await until(async () => (await read())?.drillRoom?.drivers?.filter(d => d.ready).length === opponents + 1, "real native managed lobby becomes ready");
  await admin.locator("#live-start").click();
  await runner.bringToFront();
  await until(async () => {
    const frame = await read();
    return newest && frame?.drillRoom?.pilotId === "ai_1" && frame.drillRoom.phase === "racing" && frame.drill?.phase === "racing";
  }, "real packaged browser enters the managed racing phase");
  assert.equal(newest.room.managedTrackLimits, true);
  assert.equal(await card().count(), 0, "no infringement means no warning");
  assert.equal(await stock().count(), 0, "stock counter is suppressed in the official mode even before a strike");
  for (const [shape, width, height] of [["desktop", 1240, 780], ["landscape", 844, 390]]) {
    await runner.setViewportSize({ width, height });
    for (const [index, entry] of cases.events.entries()) await checkpoint(entry, shape, index);
  }
  replay = { state: { strikes: 5, flag: "black-white" }, penaltyS: 5 };
  sendPlayback(newest);
  await runner.locator('[data-driver-track-limits="warning"]').waitFor();
  assert.equal(await runner.locator('[data-driver-track-limits="penalty"]').count(), 0, "actual penalty popup expires, next-offence warning remains true");
  assert.deepEqual(report.errors, []);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error).replace(/([?&](?:event|token|code)=)[\w-]+/g, "$1[test]");
  if (runner) await runner.screenshot({ path: join(output, "failure.png"), timeout: 8000 }).catch(() => null);
  process.exitCode = 1;
} finally {
  await persist();
  if (report.error) console.error(report.error);
  console.log(JSON.stringify({ ok: report.ok, archiveSha256, cases: report.cases.length, proof: reportPath }));
  await browser?.close();
  app.closeAllConnections(); steward.closeAllConnections();
  await Promise.all([close(app), close(steward)]);
}
