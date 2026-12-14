import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [upstream, output] = process.argv.slice(2);
assert(upstream && output, "Pass the upstream working copy and report path");
const require = createRequire(path.resolve(upstream, "package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const root = import.meta.dirname, relay = "wss://collector.pitwallf1.tech/api/pitwall-race-relay", code = "relayFixtureCode";
const standins = {
  "@/components/LibreCorsaSimulator": "export const LibreCorsaSimulator = () => null",
  "@/lib/sim/multiplayer-sync": "export const getMultiplayerManager = () => ({ ingestPacket() {} })",
  "@/lib/track-registry": "export const activateTrack = async id => ({ id })",
  "@/lib/net/wire": "export class StateInfoMemory {} export const decodeState = () => ({ ok: false })",
  "@/lib/cars/car-registry": "export const carById = () => null; export const carForVehicle = () => null",
};
const built = await build({ stdin: { resolveDir: root, loader: "tsx", contents: `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { RaceBroadcast } from "./racewall/broadcast.tsx";
  createRoot(document.getElementById("root")).render(<RaceBroadcast />);
` }, bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm", nodePaths: [path.resolve(upstream, "node_modules")],
  define: { "process.env.NODE_ENV": '"production"' }, plugins: [{ name: "no-scene", setup: builder => {
    builder.onResolve({ filter: /^@\// }, args => Object.hasOwn(standins, args.path) ? { path: args.path, namespace: "no-scene" } : null);
    builder.onLoad({ filter: /.*/, namespace: "no-scene" }, args => ({ contents: standins[args.path] }));
  } }] });
const server = createServer((req, res) => {
  if (req.url === "/watch.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(built.outputFiles[0].contents);
  return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html lang="zh"><meta charset="utf-8"><div id="root"></div><script type="module" src="/watch.js"></script>`);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const site = `http://127.0.0.1:${server.address().port}`;
const open = () => ({ type: "timing", phase: "racing", flag: "green", serverTime: Date.now(), elapsedMs: 162000, drivers: [], lapCount: 15 });
const outputRows = {};
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  for (const scenario of ["steady", "liveReconnect", "reconnectFallback", "immediateFallback", "timeoutFallback", "silentAfterLive", "forceClose", "foreignMetadata", "directLegacy"]) {
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 390, height: 800 } });
    const errors = [], entries = [], deadline = (condition, timeout = 6500) => page.waitForFunction(condition, null, { timeout });
    const awaitEntry = async (count, timeout = 6500) => {
      const begin = performance.now();
      while (entries.length < count && performance.now() - begin < timeout) await delay(15);
      assert(entries.length >= count, `${scenario} socket count`);
      return entries[count - 1];
    };
    page.on("pageerror", error => errors.push(error.message));
    await page.route(`**/api/race-broadcast?code=${code}`, route => route.fulfill({ json: {
      name: "Watch wire test", mode: "drill", trackId: "rwanda_official_short", vehicle: "lc26", race: { laps: 15 },
      ...(scenario === "foreignMetadata" ? { relayWebSocket: "wss://foreign.invalid/api/pitwall-race-relay" }
        : scenario !== "directLegacy" && { relayWebSocket: relay }),
    } }));
    await page.routeWebSocket(/.*/, socket => {
      const url = new URL(socket.url());
      entries.push({ origin: url.origin, path: url.pathname, params: Object.fromEntries(url.searchParams), time: performance.now(), socket });
      if (url.hostname === "collector.pitwallf1.tech") {
        if (scenario === "immediateFallback" || (scenario === "reconnectFallback" && entries.length === 2)) { socket.close({ code: 1012 }); return; }
        if (scenario === "timeoutFallback") return;
      }
      socket.send(JSON.stringify(open()));
    });
    await page.goto(`${site}/watch/?code=${code}`, { waitUntil: "domcontentloaded" });
    const first = await awaitEntry(1);
    const legacy = scenario === "foreignMetadata" || scenario === "directLegacy";
    assert.equal(first.path, legacy ? "/api/race-broadcast" : "/api/pitwall-race-relay");
    assert.equal(first.origin, legacy ? site.replace(/^http/, "ws") : "wss://collector.pitwallf1.tech");
    const compactInvite = { code, compact: "1" };
    assert.deepEqual(first.params, compactInvite);
    const stats = {};
    if (scenario === "steady" || legacy) await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
    if (["immediateFallback", "timeoutFallback"].includes(scenario)) {
      const additional = await awaitEntry(2);
      assert.equal(additional.path, "/api/race-broadcast");
      assert.deepEqual(additional.params, compactInvite);
      const elapsed = Math.round(additional.time - first.time);
      if (scenario === "timeoutFallback") assert(elapsed >= 3950 && elapsed <= 5400, `4-second fallback took ${elapsed} ms`);
      else assert(elapsed <= 1200, `Immediate fallback took ${elapsed} ms`);
      stats.directFallbackMs = elapsed;
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
    }
    if (["liveReconnect", "reconnectFallback"].includes(scenario)) {
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
      const at = performance.now();
      first.socket.close({ code: 1012 });
      const resumed = await awaitEntry(2);
      stats.retryMs = Math.round(resumed.time - at);
      assert(stats.retryMs >= 800 && stats.retryMs <= 1900, "established connection uses normal reconnect backoff");
      assert.equal(resumed.path, "/api/pitwall-race-relay");
      assert.deepEqual(resumed.params, compactInvite);
      if (scenario === "reconnectFallback") {
        const fallback = await awaitEntry(3);
        assert.equal(fallback.path, "/api/race-broadcast");
        assert.deepEqual(fallback.params, compactInvite);
        stats.directFallbackMs = Math.round(fallback.time - resumed.time);
      }
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
    }
    if (scenario === "forceClose") {
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
      first.socket.close({ code: 4009 });
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("强制关闭"));
      await delay(1050);
      assert.equal(entries.length, 1);
    }
    if (scenario === "silentAfterLive") {
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
      await delay(1900);
      first.socket.send(JSON.stringify({ ...open(), serverTime: 1, flag: "red" }));
      first.socket.send(JSON.stringify({ ...open(), trackId: "wrong-track", flag: "red" }));
      const origin = await awaitEntry(2);
      stats.stallFallbackMs = Math.round(origin.time - first.time);
      assert(stats.stallFallbackMs >= 4350 && stats.stallFallbackMs <= 5700);
      assert.equal(origin.path,"/api/race-broadcast");
      await deadline(() => document.querySelector(".broadcast-note")?.textContent?.includes("点击计时塔"));
    }
    assert.deepEqual(errors, []);
    outputRows[scenario] = { ...stats, endpoints: entries.map(x => x.path), errors };
    await page.close();
  }
  const report = { ok: true, environment: "Headless Chromium 390 CSS px; real source Watch component and timing decoder, mocked sockets and no simulator scene", fallbackTimeoutMs: 4000, scenarios: outputRows };
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  server.close();
}
