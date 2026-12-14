import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPreview } from "./preview.mjs";

const [upstream, stage, ...options] = process.argv.slice(2);
const selectedCars = options.filter(arg => !arg.startsWith("--"));
const unpaintedProbe = options.includes("--probe-without-thumbs");
if (!upstream || !stage) throw Error("Usage: node verify-original-fleet-browser.mjs <upstream> <stage> [car id] [--probe-without-thumbs]");
const formulaField = { bank: "/cars/pitwall-f1-field/audio/", recording: "formula", soundBasis: "Formula 1 race recordings, season and cars undisclosed" };
const cases = [
  { id: "lc25", physics: "lc25", model: "/cars/lc25/model/lc25.glb", modelSha: "577ebf2370a56f76632c3a184e83ad3c0caa58be6e6c1d09eaf6b6952b7e4f20",
    ...(unpaintedProbe ? { bank: "/cars/lc25/audio/", soundBasis: "Pinned LibreCorsa synthesized V6 hybrid sample bank" } : formulaField) },
  { id: "amg-gt3", physics: "amg-gt3", model: "/cars/amg-gt3-evo/model/amg-gt3-evo.glb", modelSha: "d9ebd1a88ac872d23c6f65410f85a56c31ad448ae4d0e06dcf3cacf8881e47ac",
    bank: "/gt3/audio/", recording: "amg", soundBasis: "Cleared real SLS AMG GT3 engine recordings adapted to the AMG GT3 Evo" },
  { id: "bmw-m4-gt3", physics: "amg-gt3", model: "/cars/bmw-m4-gt3/model/bmw-m4-gt3.glb", modelSha: "ff8eff4eb3650d4c6876557b9e66a7e347941db21da46a94a82eb34ceb847788", mobile: true },
  ...(!unpaintedProbe ? [{ id: "lc26", physics: "lc26", model: "/cars/f12026/model/f12026.glb", modelSha: "573d77d7f511e5c32bf55d82c1f8b98a2d1f197349c7f4f2fecce5b78328d553", ...formulaField }] : []),
].filter(car => !selectedCars.length || selectedCars.includes(car.id));
assert(cases.length && selectedCars.every(id => cases.some(car => car.id === id)), "unknown fleet test car");
const out = path.resolve(stage, "original-fleet-browser");
await mkdir(out, { recursive: true });
const { chromium } = createRequire(path.resolve(upstream, "package.json"))("playwright-core");
const server = createPreview(path.resolve(stage, "web"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const report = { ok: false, origin, thumbnailStrict: !unpaintedProbe, cases: [] };
let browser;

try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: [
    "--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
  ] });
  for (const car of cases) {
    const result = { id: car.id, errors: [], missing: [], failed: [], modelResponses: [], audioResponses: [] };
    report.cases.push(result);
    const context = await browser.newContext({
      viewport: car.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      locale: "en-US",
    });
    let page;
    try {
      await context.addInitScript(() => {
        localStorage.setItem("bugesera.onboarded", "1");
        localStorage.setItem("bugesera.track", "rwanda_official_short");
        localStorage.setItem("bugesera.settings.v1", JSON.stringify({
          graphics: { quality: "low" }, ui: { language: "en" },
        }));
        const trace = window.__fleetAudioTrace = { decoded: [], started: [] };
        const rawPaths = new WeakMap(), decodedPaths = new WeakMap();
        const outputs = new Map();
        const nativeConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (dest, ...args) {
          const connection = nativeConnect.call(this, dest, ...args);
          if (dest === this.context.destination && !outputs.has(this)) {
            const analyser = this.context.createAnalyser();
            analyser.fftSize = 1024;
            nativeConnect.call(this, analyser);
            outputs.set(this, analyser);
          }
          return connection;
        };
        window.__fleetAudioPeak = () => {
          let peak = 0;
          for (const analyser of outputs.values()) {
            if (analyser.context.state !== "running") continue;
            const values = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(values);
            for (const v of values) peak = Math.max(peak, Math.abs(v));
          }
          return peak;
        };
        const nativeBuffer = Response.prototype.arrayBuffer;
        Response.prototype.arrayBuffer = async function (...args) {
          const buffer = await nativeBuffer.apply(this, args);
          if (/\.(ogg|wav|mp3)(\?|$)/i.test(this.url)) {
            const source = new URL(this.url).pathname;
            const sha = /\/engine_/.test(source) ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))]
              .map(b => b.toString(16).padStart(2, "0")).join("") : null;
            rawPaths.set(buffer, { source, sha });
          }
          return buffer;
        };
        const nativeDecode = BaseAudioContext.prototype.decodeAudioData;
        BaseAudioContext.prototype.decodeAudioData = function (input, ...args) {
          const ref = rawPaths.get(input);
          const decoded = nativeDecode.call(this, input, ...args);
          return ref ? decoded.then(buffer => {
            decodedPaths.set(buffer, ref);
            trace.decoded.push({ ...ref, duration: buffer.duration, channels: buffer.numberOfChannels });
            return buffer;
          }) : decoded;
        };
        const nativeStart = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
          const value = nativeStart.apply(this, args);
          const ref = decodedPaths.get(this.buffer);
          if (ref && trace.started.length < 1024) trace.started.push({
            ...ref, looping: this.loop, state: this.context.state, at: performance.now(),
          });
          return value;
        };
        const observer = new MutationObserver(() => {
          const copy = document.querySelector("[data-loading-screen]")?.textContent ?? "";
          if (/using fallback geometry|some assets failed to load|使用备用几何|部分资源.*失败/i.test(copy)) window.__fleetFallback = copy.trim().slice(0, 260);
        });
        observer.observe(document, { subtree: true, childList: true, characterData: true });
      });
      page = await context.newPage();
      let originalModelResponse;
      page.setDefaultTimeout(40000);
      page.on("pageerror", error => result.errors.push(error.message));
      page.on("requestfailed", request => {
        if (request.failure()?.errorText !== "net::ERR_ABORTED") result.failed.push([new URL(request.url()).pathname, request.failure()?.errorText]);
      });
      page.on("response", response => {
        const url = new URL(response.url()), status = response.status();
        if (url.origin !== origin && /^https?:/.test(url.protocol)) result.errors.push("Unexpected outside response " + url.origin + url.pathname);
        if (status >= 400) result.missing.push([url.pathname, status]);
        if (/\.glb$/i.test(url.pathname)) result.modelResponses.push([url.pathname, status]);
        if (url.pathname.endsWith(car.model) && status === 200) originalModelResponse = response;
        if (/\/audio\/(?:.*\.(?:ogg|wav|mp3)|manifest\.json)$/i.test(url.pathname)) result.audioResponses.push([url.pathname, status]);
      });

      // Native car-choice.ts reads this exact route before creating the simulation.
      await page.goto(origin + "/drive/?proof=1&car=" + car.id, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForFunction(expect => {
        const driving = window.__labDrivingState?.();
        return driving?.assetsReady && driving?.carId === expect.id && driving?.vehicleModel === expect.physics &&
          driving?.assetStatus?.originalCar && driving?.assetStatus?.originalTrack;
      }, car, { timeout: 110000 });
      await page.locator("span:visible").filter({ hasText: /^press any key to continue$|按任意键继续/i }).first().waitFor();
      await page.keyboard.press("Enter");
      const carMenu = page.getByRole("button", { name: /^(?:Car\b|车辆|赛车|选车)/i }).first();
      await carMenu.click();
      const nativeCard = page.locator('[data-browser-item="' + car.id + '"]');
      await nativeCard.waitFor();
      assert.equal(await nativeCard.getAttribute("aria-pressed"), "true", car.id + " selected in native gallery");
      if (!unpaintedProbe) await page.waitForFunction(id => {
        const card = document.querySelector('[data-browser-item="' + id + '"]');
        return !![...(card?.querySelectorAll("img") ?? [])].find(img => img.complete && img.naturalWidth > 0);
      }, car.id);
      result.nativePicker = true;
      if (car.mobile) assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "No overflow on narrow car picker");
      await page.screenshot({ path: path.join(out, car.id + "-picker.png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      const drive = page.getByRole("button", { name: /^(?:Drive\b|自由练习|开始驾驶)/i }).first();
      await drive.click();
      await page.waitForFunction(() => window.__lcRaceWallCapture?.()?.frame?.phase === "driving");
      const start = await page.evaluate(() => window.__labDrivingState().position);
      await page.keyboard.down("ArrowUp");
      try {
        await page.waitForFunction(from => {
          const state = window.__labDrivingState?.(), frame = window.__lcRaceWallCapture?.()?.frame;
          return state?.speed >= 7 && frame?.throttle > 0.5 && Math.hypot(state.position[0] - from[0], state.position[2] - from[2]) > 3;
        }, start, { timeout: 45000 });
        const observed = await page.evaluate(() => {
          const s = window.__labDrivingState();
          const f = window.__lcRaceWallCapture().frame;
          return { id: s.carId, physics: s.vehicleModel, speedKmh: f.speed, position: s.position, gear: f.gear,
            assets: s.assetStatus, fallback: window.__fleetFallback ?? null };
        });
        result.observed = observed;
        assert.equal(observed.id, car.id);
        assert.equal(observed.physics, car.physics);
        assert.equal(observed.assets.car, "done");
        assert.equal(observed.fallback, null);
        assert(originalModelResponse, "Original GLB received by simulator " + car.id);
        result.modelSha256 = createHash("sha256").update(await originalModelResponse.body()).digest("hex");
        assert.equal(result.modelSha256, car.modelSha, "Browser received the verified original body " + car.id);
        if (car.bank) {
          await page.waitForFunction(prefix => window.__fleetAudioTrace?.started.some(s =>
            s.source.includes(prefix) && /\/engine_/.test(s.source) && s.looping && s.state === "running"), car.bank);
          assert(result.audioResponses.some(([p, n]) => p.endsWith(car.bank + "manifest.json") && n === 200), "Engine manifest fetched " + car.id);
          const audio = await page.evaluate(prefix => {
            const trace = window.__fleetAudioTrace;
            const limits = trace.decoded.filter(d => d.source.includes(prefix) && /\/engine_/.test(d.source));
            return { decoded: limits, started: trace.started.filter(d => d.source.includes(prefix) && /\/engine_/.test(d.source)) };
          }, car.bank);
          assert(audio.decoded.length >= 2 && audio.decoded.every(d => d.duration > .06 && d.channels > 0), "Native AudioContext decoded the engine clips " + car.id);
          if (car.recording) {
            const provenance = JSON.parse(await readFile(path.resolve(stage, "web", car.bank.slice(1), "PROVENANCE.json"), "utf8"));
            if (car.recording === "amg") {
              assert.equal(provenance.license, "CC0-1.0");
              assert.equal(provenance.sourceSha256, "48e347d37de126be15fefc188c2e62a281d186cafce6a15858abc3c1aa4fa49b");
            } else {
              assert.equal(provenance.license, "CC BY-NC 4.0");
              assert.equal(provenance.sources?.[752264]?.sha256, "b437fe1a621ff629e4b71a86476985a5ccd200d4cea1b55ba06627cfbc095eb6");
              assert.equal(provenance.sources?.[752118]?.sha256, "2f1c41d7c13eca9231f3d041d291df7ad781ad758d821cc788396581fcbc44b8");
            }
            const expected = new Map(provenance.files.map(f => [f.file, f.sha256]));
            for (const sample of [...audio.decoded, ...audio.started]) {
              const sha = expected.get(sample.source.split("/").at(-1));
              assert(sha, "Unexpected recorded engine clip " + sample.source);
              assert.equal(sample.sha, sha, "Native audio clip matches the recorded asset provenance");
            }
            audio.recordingChecksumsVerified = true;
          }
          result.audio = { soundBasis: car.soundBasis, manifest: car.bank + "manifest.json", ...audio };
        }
        await page.waitForFunction(() => window.__fleetAudioPeak?.() > 0.0005, null, { timeout: 10000 });
        result.audioSignalPeak = await page.evaluate(() => window.__fleetAudioPeak());
      } finally { await page.keyboard.up("ArrowUp"); }
      await page.screenshot({ path: path.join(out, car.id + "-driver.png"), animations: "disabled" });
      assert.deepEqual(result.errors, [], car.id + " page exceptions");
      const requiredMissing = unpaintedProbe ? result.missing.filter(([url]) => !/\/(?:thumb\.webp|thumbs\/[\w-]+\.webp)$/.test(url)) : result.missing;
      assert.deepEqual(requiredMissing, [], car.id + " HTTP missing assets");
      assert.deepEqual(result.failed, [], car.id + " failed network requests");
      result.ok = true;
    } catch (error) {
      result.error = String(error.stack || error).slice(0, 1100);
      if (page) {
        result.currentText = await page.locator("body").innerText({ timeout: 1500 }).then(t => t.slice(0, 1300)).catch(() => "");
        result.debug = await page.evaluate(() => ({ state: window.__labDrivingState?.()?.assetStatus, audio: window.__fleetAudioTrace })).catch(() => null);
        await page.screenshot({ path: path.join(out, car.id + "-failure.png"), timeout: 3000 }).catch(() => {});
      }
      process.exitCode = 1;
    } finally { await context.close(); }
    console.log(JSON.stringify({ car: car.id, passed: !!result.ok, speedKmh: result.observed?.speedKmh,
      startedEngineLoops: result.audio?.started.length ?? 0, audioSignalPeak: result.audioSignalPeak, missing: result.missing, error: result.error }));
  }
  report.ok = report.cases.every(result => result.ok);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(out, selectedCars.length ? "result-" + selectedCars.join("-") + ".json" : "result.json"), JSON.stringify(report, null, 2));
}
