import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createPreview, driveMount } from "./preview.mjs";
import { createRaceControl } from "./racewall/control.mjs";

const [upstreamArg, releaseArg, trackArg = "spa_francorchamps_practice"] = process.argv.slice(2);
const raceControlEnabled = process.argv.includes("--race-control-enabled");
assert(upstreamArg && releaseArg, "Usage: node verify-spa-practice-browser.mjs <pinned upstream> <candidate release> [practice id]");
const upstream = path.resolve(upstreamArg);
const release = path.resolve(releaseArg);
const web = path.join(release, "web");
assert(/^[a-z0-9_]+$/.test(trackArg));
const catalog = JSON.parse(await readFile(path.join(web, "tracks", "index.json"), "utf8"));
const picked = catalog.find(row => row.id === trackArg);
assert(picked, `Practice layout ${trackArg} missing from the released catalogue`);
const out = path.join(release, "qa", trackArg === "spa_francorchamps_practice" ? "spa-practice" : trackArg);
await mkdir(out, { recursive: true });
const { chromium } = createRequire(path.join(upstream, "package.json"))("playwright-core");
const spaId = trackArg;
const gp = "rwanda_official";
const short = "rwanda_official_short";
const spaMesh = `/tracks/${spaId}/${spaId}.glb`;
const spaData = `/tracks/${spaId}/track_data.json`;
const registry = createRaceControl();
const gameServer = createPreview(web, { registry });
const controlServer = createPreview(web, { registry, controlOnly: true });
const listen = async server => {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return "http://127.0.0.1:" + server.address().port;
};
const model = path.join(web, "tracks", trackArg, trackArg + ".glb");
const record = { trackId: trackArg,
  modelSha256: createHash("sha256").update(await readFile(model)).digest("hex"),
  appSha256: createHash("sha256").update(await readFile(path.join(web, "assets", "app.js"))).digest("hex"),
  driver: {}, official: {}, browserErrors: [], httpErrors: [], offOrigin: [], spaMeshRequests: [], spaDataResponses: [] };
let page, browser;
try {
  const [game, control] = await Promise.all([listen(gameServer), listen(controlServer)]);
  const [controlHtml, firstState] = await Promise.all([
    fetch(control + "/").then(res => { assert.equal(res.status, 200); return res.text(); }),
    fetch(control + "/api/racecontrol").then(res => { assert.equal(res.status, 200); return res.json(); }),
  ]);
  const options = controlHtml.match(/<select\b[^>]*\bname="trackId"[^>]*>([\s\S]*?)<\/select>/i)?.[1];
  assert(options, "Missing official Race Control track selector");
  record.official.options = Array.from(options.matchAll(/\bvalue="([^"]+)"/g), match => match[1]);
  assert.deepEqual(record.official.options, raceControlEnabled
    ? [gp, short, "spa_francorchamps_practice", "sepang_practice"] : [gp, short]);
  assert.equal(firstState.event, null);
  assert.equal((await fetch(game + "/api/racecontrol")).status, 404);
  const publishLocal = (trackId, revision) => fetch(control + "/api/racecontrol", {
    method: "POST", headers: { Origin: control, "Content-Type": "application/json", "X-Race-Control-Token": firstState.csrf },
    body: JSON.stringify({ action: "publish", revision, preset: { ...firstState.defaults, name: "Local circuit check", trackId } }),
  });
  if (!raceControlEnabled) {
    const notOfficial = await publishLocal(spaId, 0);
    assert.equal(notOfficial.status, 400, "Race Control accepted the free-practice layout");
    record.official.spaRejected = notOfficial.status;
  }
  let revision = 0;
  record.official.valid = [];
  for (const id of record.official.options) {
    const accepted = await publishLocal(id, revision);
    assert.equal(accepted.status, 200, `Race Control rejected ${id}`);
    const { event } = await accepted.json();
    assert.equal(event.preset.trackId, id);
    revision = event.revision;
    record.official.valid.push(id);
  }

  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "en-US" });
  await context.addInitScript(() => {
    localStorage.setItem("bugesera.onboarded", "1");
    localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" }, ui: { language: "en" } }));
  });
  await context.route("**/*", route => {
    const url = route.request().url();
    if (url.startsWith(`${game}/`) || !/^https?:/.test(url)) return route.continue();
    record.offOrigin.push(url);
    return route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(65000);
  page.on("pageerror", error => record.browserErrors.push(error.message));
  page.on("request", req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.endsWith(spaMesh)) record.spaMeshRequests.push(req.method());
    else if (catalog.some(row => row.id !== trackArg && /_practice$/.test(row.id) &&
      pathname.endsWith(`/tracks/${row.id}/${row.id}.glb`))) record.offOrigin.push(`Unexpected background model: ${pathname}`);
  });
  let sawOwnModel = false;
  page.on("response", response => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.endsWith(spaMesh) && response.ok()) sawOwnModel = true;
    if (pathname.endsWith(spaData)) record.spaDataResponses.push(response.status());
    if (response.status() >= 400) record.httpErrors.push([pathname, response.status()]);
  });
  const state = () => page.evaluate(() => window.__labDrivingState?.());
  const loadTrack = id => page.waitForFunction(trackId => document.querySelector("main[data-track-id]")?.dataset.trackId === trackId &&
    window.__labDrivingState?.()?.trackId === trackId && window.__labDrivingState?.()?.assetStatus?.track === "done", id);
  const play = () => page.getByRole("button", { name: /^drive\b/i }).first();
  const pressStart = async () => {
    await page.locator("span:visible").filter({ hasText: /^press any key to continue$/i }).first().waitFor();
    await page.keyboard.press("Enter");
  };
  await page.goto(`${game}${driveMount}?proof=1`, { waitUntil: "domcontentloaded" });
  await pressStart();
  await loadTrack(gp);
  assert.equal((await state()).assetStatus.originalTrack, true);
  const engineer = () => page.getByRole("button", { name: "车队工程台", exact: true });
  const aiRace = () => page.getByRole("button", { name: /^(race ai|ai race)\b/i });
  await engineer().first().waitFor({ state: "visible" });
  await aiRace().first().waitFor({ state: "visible" });
  assert.deepEqual(record.spaMeshRequests, [], "Default RISE GP downloaded the optional Spa circuit model");
  record.driver.default = gp;
  await page.getByRole("button", { name: /^circuit\b/i }).first().click();
  await page.getByRole("button", { name: picked.name }).first().click();
  await page.getByRole("button", { name: /load circuit/i }).first().waitFor();
  assert.deepEqual(record.spaMeshRequests, [], "Circuit browser loaded the full Spa model before selection");
  record.driver.zeroSpaMeshRequestsBeforeSelection = true;
  await page.screenshot({ path: path.join(out, "circuit-picker.png"), animations: "disabled", timeout: 20000 });
  await page.getByRole("button", { name: /load circuit/i }).first().click();
  await loadTrack(spaId);
  assert(record.spaDataResponses.includes(200), "Spa geometry JSON was never fetched");
  assert(sawOwnModel && (await state()).assetStatus.originalTrack, "Spa used generated fallback instead of its licensed GLB");
  record.driver.ownModel = true;
  if (raceControlEnabled) {
    const lamps = Object.keys((await state()).venueLamps ?? {}).sort();
    assert.deepEqual(lamps, [
      "AC_SEMAPHORE_RED01", "AC_SEMAPHORE_RED02", "AC_SEMAPHORE_RED03",
      "AC_SEMAPHORE_RED04", "AC_SEMAPHORE_RED05", "PITWALL_PIT_EXIT_LAMP",
      ...Array.from({ length: 5 }, (_, i) => "PITWALL_START_REPEATER_RED0" + (i + 1)),
    ]);
    record.driver.venueLamps = lamps;
  }
  await pressStart();
  await play().waitFor({ state: "visible" });
  assert.equal(await engineer().count(), 0, "Spa showed an unsupported engineer link");
  assert.equal(await aiRace().count(), 0, "Spa exposed an uncalibrated AI event");
  record.driver.practiceOnlyActions = true;
  await play().click();
  await page.waitForFunction(() => window.__labDrivingState?.()?.phase === "driving");
  const start = await state();
  await page.keyboard.down("ArrowUp");
  try {
    await page.waitForFunction(() => window.__labDrivingState?.()?.speed > 8, null, { timeout: 28000 });
    const end = await state();
    const movedM = Math.hypot(...end.position.map((value, i) => value - start.position[i]));
    assert.equal(end.trackId, spaId);
    assert(movedM > 0.5, "The player did not move on the loaded Spa track");
    record.driver.movement = { startS: start.s, endS: end.s, movedM, speedMs: end.speed };
    await page.screenshot({ path: path.join(out, "drive.png"), timeout: 20000 });
  } finally { await page.keyboard.up("ArrowUp"); }
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(trackId => document.querySelector("main[data-track-id]")?.dataset.trackId === trackId, spaId);
  record.driver.reloaded = spaId;
  assert.deepEqual(record.offOrigin, []);
  assert.deepEqual(record.httpErrors, []);
  assert.deepEqual(record.browserErrors, []);
  record.ok = true;
} catch (error) {
  record.error = error.stack ?? String(error);
  if (page) {
    record.lastVisibleText = (await page.locator("body").innerText({ timeout: 2000 }).catch(() => "")).slice(0, 2400);
    await page.screenshot({ path: path.join(out, "failure.png"), timeout: 3000 }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await Promise.all([gameServer, controlServer].map(server => new Promise(resolve => server.close(resolve))));
  await writeFile(path.join(out, "proof.json"), JSON.stringify(record, null, 2) + "\n");
  console.log(JSON.stringify(record));
}
