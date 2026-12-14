import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "./preview.mjs";
import { exchange } from "./racewall/ui/protocol.mjs";

const [upstream, release, extensionPath] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const server = createPreview(path.resolve(release, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const record = { errors: [] };
let context;
try {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extensionPath, "--load-extension=" + extensionPath, "--no-proxy-server"],
  });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/worker.js")) ||
    await context.waitForEvent("serviceworker", { predicate: w => w.url().endsWith("/worker.js"), timeout: 8000 });
  const options = await worker.evaluate(async () => ({
    manifest: chrome.runtime.getManifest().manifest_version,
    behavior: await chrome.sidePanel.getPanelBehavior(),
    settings: await chrome.sidePanel.getOptions({}),
  }));
  assert.equal(options.manifest, 3);
  assert.equal(options.behavior.openPanelOnActionClick, true);
  assert.equal(options.settings.path, "index.html");
  const circuit = { id: "rwanda_official", lengthM: 5895, line: Array.from({ length: 20 }, (_, i) => [Math.sin(i / 3) * 200, Math.cos(i / 3) * 280]) };
  const response = await fetch(origin + "/api/racewall/open", {
    method: "POST", headers: { "Origin": origin, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "侧边栏测试", circuit }),
  });
  assert.equal(response.status, 201);
  const seat = await response.json();
  await exchange(origin, "/frame", { id: seat.id, key: seat.driverKey, data: {
    phase: "driving", circuit: circuit.id, mode: "practice", manual: true, epoch: "test:1", speed: 103,
    seq: 1, lap: 3, gear: 4, location: [0, 0], s: 10, sector: 1,
  } });
  const page = await context.newPage();
  page.on("pageerror", error => record.errors.push(error.message));
  await page.setViewportSize({ width: 354, height: 780 });
  await page.goto(worker.url().replace(/worker\.js$/, "index.html"));
  await page.getByLabel("工程台邀请").fill(origin + "/engineer/#" + seat.id + "." + seat.engineerKey);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("heading", { name: "侧边栏测试", exact: true }).waitFor({ timeout: 3500 });
  await page.waitForFunction(() => document.getElementById("car-speed").textContent === "103", null, { timeout: 3500 });
  // Refresh the real relay before testing the extension's write permission.
  await exchange(origin, "/frame", { id: seat.id, key: seat.driverKey, data: {
    phase: "driving", circuit: circuit.id, mode: "practice", manual: true, epoch: "test:1", speed: 105, seq: 2,
  } });
  await page.locator('[data-call="stay"]').click({ timeout: 3500 });
  await page.getByText("等车手接收", { exact: true }).last().waitFor({ timeout: 3500 });
  assert.deepEqual(record.errors, []);
  record.ok = true; record.manifest = options; record.realExtensionOrigin = true; record.width = 354;
} catch (error) {
  record.error = String(error.stack || error.message).replace(/#[\w-]+\.[\w-]+/g, "#[private]");
  process.exitCode = 1;
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.resolve(release, "racewall-extension-test.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record));
}
