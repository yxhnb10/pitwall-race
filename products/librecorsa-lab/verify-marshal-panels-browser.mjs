import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTimingDecoder } from "./racewall/ui/live-timing.mjs";

const [deps, releaseArg, tapesArg = releaseArg, mode] = process.argv.slice(2);
assert(deps && releaseArg, "usage: node verify-marshal-panels-browser.mjs <Playwright root> <candidate> [authoritative tape directory] [--short-local-yellow]");
const focus = mode === "--short-local-yellow";
const release = path.resolve(releaseArg), tapes = path.resolve(tapesArg);
const archive = path.join(release, "PITWALL-Race-local-preview.zip");
const { chromium } = createRequire(path.resolve(deps, "package.json"))("playwright-core");
const gp = "sepang_practice", short = "spa_francorchamps_practice";
async function readTape(file) {
  const bytes = await readFile(path.join(tapes, file));
  const tape = JSON.parse(bytes);
  assert(tape.source.includes("actual") && tape.frames?.length);
  return { ...tape, sha256: createHash("sha256").update(bytes).digest("hex") };
}
const [incidentTape, scTape, blueTape] = focus ? [] : await Promise.all([
  readTape("marshal-panel-authoritative-replay.json"), readTape("sc-marshal-panel-authoritative-replay.json"),
  readTape("blue-panel-authoritative-replay.json"),
]);
function frame(tape, marker, trackId) {
  const value = tape.frames[tape.labels.indexOf(marker)];
  assert.equal(value?.trackId, trackId, marker);
  return value;
}
const blueCaptured = blueTape?.frames.find(x => x.bluePanels?.some(p => p.carNumber === "003"));
const numbered = blueCaptured?.bluePanels.find(p => p.carNumber === "003");
if (!focus) assert(numbered && blueCaptured.trackId === gp);
const shortYellow = focus ? await readTape("short-local-yellow-authoritative-tape.json") : null;
const layouts = focus ? [
  { id: short, expectedPlacements: 21, samples: [["yellow", frame(shortYellow, "short-runoff-yellow", short)]],
    clear: frame(shortYellow, "short-runoff-cleared", short) },
] : [
  { id: gp, expectedPlacements: 19, samples: [
    ["double", frame(incidentTape, "local-double", gp)],
    ["yellow", frame(incidentTape, "local-yellow", gp)],
    ["blue", { ...blueCaptured, panelSignals: [{ ...numbered, flag: "blue" }] }], ["red", frame(incidentTape, "red-return", gp)],
    ["rs", frame(incidentTape, "rs-formation", gp)], ["ss", frame(incidentTape, "ss-during-lights", gp)],
  ], clear: frame(incidentTape, "ss-cleared-at-lights-out", gp) },
  { id: short, expectedPlacements: 21, samples: [
    ["sc", frame(scTape, "sc-before-physical-entry", short)], ["vsc", frame(scTape, "vsc-deployed", short)],
    ["green", frame(scTape, "sc-physical-entry-all-green", short)],
  ], clear: frame(scTape, "sc-green-expired-without-leader-crossing", short) },
];
const dir = await mkdtemp(path.join(tmpdir(), "pitwall-marshal-browser-"));
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const close = server => server && new Promise(resolve => server.close(resolve));
let app, control, browser;
const digest = createHash("sha256");
for await (const chunk of createReadStream(archive)) digest.update(chunk);
const report = { ok: false, release, archiveSha256: digest.digest("hex"),
  fixture: "native packaged Drive and Watch, actual loopback relay, authoritative tapes replayed into presentation fields",
  tapes: focus ? { shortRunoff: shortYellow.sha256 }
    : { incidents: incidentTape.sha256, safetyCar: scTape.sha256, blue: blueTape.sha256 }, cases: [] };
try {
  // Serve the shipped assets and local relay together from the exact hashed archive.
  execFileSync("python", ["-c", [
    "import sys, zipfile", "with zipfile.ZipFile(sys.argv[1]) as archive:",
    " for name in archive.namelist():",
    "  if name in ('preview.mjs', 'race-runtime.cjs') or name.startswith(('racewall/', 'web/')): archive.extract(name, sys.argv[2])",
  ].join("\n"), archive, dir]);
  const load = n => import(pathToFileURL(path.join(dir, n)).href);
  const [{ createPreview }, { createRaceControl, defaults }] = await Promise.all([load("preview.mjs"), load("racewall/control.mjs")]);
  const reservation = createServer(), port = await listen(reservation);
  await close(reservation);
  const origin = `http://127.0.0.1:${port}`, dist = path.join(dir, "web");
  const registry = createRaceControl({ publicOrigin: origin, file: path.join(dir, "event.json") });
  app = createPreview(dist, { registry });
  await listen(app, port);
  control = createPreview(dist, { registry, controlOnly: true });
  const adminOrigin = `http://127.0.0.1:${await listen(control)}`;
  const endpoint = adminOrigin + "/api/racecontrol";
  const raceCommand = async (action, fields = {}) => {
    const state = await fetch(endpoint).then(res => res.json());
    const response = await fetch(endpoint, { method: "POST",
      headers: { origin: adminOrigin, "content-type": "application/json", "x-race-control-token": state.csrf },
      body: JSON.stringify({ action, revision: state.event?.revision ?? 0, liveRevision: state.live?.revision,
        raceId: state.live?.raceId, ...fields }) });
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    return body;
  };
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] });

  for (const track of layouts) {
    const authoredTrack = JSON.parse(await readFile(path.join(dist, "tracks", track.id, "track_data.json"), "utf8"));
    const trackLength = authoredTrack.metadata.lengthMeters;
    assert(Number.isFinite(trackLength) && trackLength > 0);
    const event = await raceCommand("publish", { newLink: true, preset: { ...defaults, mode: "multiplayer", trackId: track.id,
      sessionType: "practice", segment: "FP1", durationMinutes: 10, name: "护栏灯板验收" } });
    assert.match(event.event.code, /^[\w-]{16}$/);
    assert.match(event.watchCode, /^[\w-]{16}$/);
    let raceId;
    for (const role of focus ? ["driver"] : ["driver", "watch"]) {
      const context = await browser.newContext({ viewport: role === "watch" ? { width: 1280, height: 800 } : { width: 390, height: 844 },
        isMobile: role === "driver", hasTouch: role === "driver" });
      const errors = [], screenshots = [], transitions = [], meshRequests = [];
      const record = { role, trackId: track.id, screenshots, transitions, errors, meshRequests, forwarded: 0, replays: 0, streams: { full: 0, compact: 0 } };
      report.cases.push(record);
      let repeat, page;
      try {
        await context.addInitScript(() => {
          localStorage.setItem("bugesera.onboarded", "1");
          localStorage.setItem("bugesera.settings.v1", JSON.stringify({ graphics: { quality: "low" } }));
        });
        page = await context.newPage();
        page.setDefaultTimeout(45000);
        page.on("pageerror", error => errors.push(error.message));
        page.on("requestfailed", request => {
          if (new URL(request.url()).pathname.endsWith(".glb"))
            meshRequests.push({ path: new URL(request.url()).pathname, failure: request.failure()?.errorText });
        });
        page.on("response", response => {
          if (new URL(response.url()).pathname.endsWith(".glb"))
            meshRequests.push({ path: new URL(response.url()).pathname, status: response.status() });
        });
        const suffix = role === "driver" ? "/api/race-session" : "/api/race-broadcast";
        let active = null, socket = null, lastFull = null, withheld = false;
        const sendDisplay = () => {
          if (!active || !socket || !lastFull || withheld || !raceId) return;
          const { tape, ttl, compact } = active;
          const serverTime = Date.now(), expiresIn = tape.allGreenUntil - tape.serverTime;
          const fields = { trackId: tape.trackId, raceId, serverTime, panelSignals: tape.panelSignals,
            allGreenUntil: expiresIn > 0 ? (active.deadline ??= serverTime + (ttl ?? expiresIn)) : null };
          if (role === "driver" && compact) {
            // Same perceived local race id. Compact packets may not rely on
            // panel fields from a preceding full frame.
            const room = { ...lastFull.room, trackId: track.id, raceId, serverTime };
            delete room.panelSignals; delete room.allGreenUntil;
            socket.send(JSON.stringify({ ...lastFull, room }));
            socket.send(JSON.stringify({ t: "pitwall-marshal", ...fields }));
            record.streams.compact++;
          } else {
            const next = role === "driver" ? { ...lastFull, room: { ...lastFull.room, ...fields } }
              : { ...lastFull, ...fields, phase: tape.phase, flag: tape.flag };
            socket.send(JSON.stringify(next));
            record.streams.full++;
          }
          record.replays++;
        };
        await context.routeWebSocket(url => url.origin === origin.replace("http:", "ws:") && url.pathname === suffix, child => {
          socket = child;
          const relay = child.connectToServer();
          const decodeTiming = createTimingDecoder();
          child.onClose((code, reason) => {
            if (socket === child) { socket = null; lastFull = null; }
            relay.close({ code, reason });
          });
          relay.onMessage(raw => {
            if (typeof raw !== "string") { child.send(raw); return; }
            let value;
            try { value = JSON.parse(raw); } catch { child.send(raw); return; }
            if (role === "driver" && !["pitwall", "pitwall-marshal"].includes(value.t) ||
                role === "watch" && !["timing", "timing-delta"].includes(value.type)) { child.send(raw); return; }
            if (role === "watch") {
              value = decodeTiming(value);
              if (!value) return;
            }
            const target = value.t === "pitwall" ? value.room : value;
            if (!target || !Number.isFinite(target.serverTime)) { child.send(raw); return; }
            record.forwarded++;
            if (withheld) return;
            if (value.t !== "pitwall-marshal") lastFull = value;
            if (!active) { child.send(role === "watch" ? JSON.stringify(value) : raw); return; }
            // Retain loopback authorization, the actual race, local seat and motion.
            // Replay display fields without issuing sporting decisions to the server.
            sendDisplay();
          });
        });
        repeat = setInterval(sendDisplay, 260).unref();
        const targetUrl = role === "driver" ? `/drive/?proof=1&event=${event.event.code}` : `/watch/?proof=1&code=${event.watchCode}`;
        await page.goto(origin + targetUrl, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => window.__labDrivingState?.()?.assetsReady, null, { timeout: 105000, polling: 250 });
        if (role === "driver") {
          const driverName = page.getByLabel("参赛车手名");
          if (!await driverName.isVisible()) {
            const splash = page.locator("span:visible").filter({ hasText: /^(tap to continue|press any key to continue|点击屏幕继续|按任意键继续)$/i }).first();
            await splash.or(driverName).first().waitFor();
            if (await splash.isVisible() && !await driverName.isVisible()) await splash.tap();
          }
          await driverName.fill("灯板测试车手");
          await page.getByRole("button", { name: "进入候场", exact: true }).tap();
          await page.getByText("候场车阵", { exact: true }).waitFor();
          await page.getByRole("button", { name: "准备出站", exact: true }).tap();
          await page.getByRole("button", { name: "取消准备", exact: true }).waitFor();
          const started = await raceCommand("live-start");
          raceId = started.live.raceId;
          assert.match(raceId, /^[\w-]{1,64}$/);
          await page.waitForFunction(expected => {
            const s = window.__labDrivingState?.();
            return s?.phase === "driving" && s?.room?.raceId === expected && s.room.timedPhase === "open";
          }, raceId);
        }

        // Check actual scene groups and their displayed states, not a second copy of wire data.
        await page.waitForFunction(expected => {
          const snapshot = window.__labDrivingState?.();
          return snapshot?.trackId === expected.id && snapshot?.marshalPanels?.displayed?.length === expected.count;
        }, { id: track.id, count: track.expectedPlacements });
        const proof = () => page.evaluate(() => window.__labDrivingState().marshalPanels);
        const hasSignal = async (station, flag, carNumber) => {
          const handle = await page.waitForFunction(({ station, flag, carNumber }) => {
            const snapshot = window.__labDrivingState?.()?.marshalPanels;
            const row = snapshot?.displayed?.find(panel => panel.station === station);
            return row?.flag === flag && (carNumber === undefined || row.carNumber === carNumber) ? snapshot : null;
          }, { station, flag, carNumber }, { timeout: 8000 });
          try { return await handle.jsonValue(); }
          finally { await handle.dispose(); }
        };
        const allOff = () => page.waitForFunction(expected => {
          const rows = window.__labDrivingState?.()?.marshalPanels?.displayed;
          return rows?.length === expected && rows.every(row => row.flag === "off");
        }, track.expectedPlacements, { timeout: 8000 });
        const picture = async (kind, station) => {
          assert.equal(await page.evaluate(station => window.__labFocusMarshalPanel?.(station, true), station), true, "scene camera can focus the installed rail");
          // Reduced-motion phase zero yields a legible, reproducible image even for flashing number/letter panels.
          await page.emulateMedia({ reducedMotion: "reduce" });
          try {
            await page.waitForFunction(() => {
              const proof = window.__labDrivingState?.()?.marshalPanels;
              return proof?.reducedMotion === true && proof.phase === 0;
            }, null, { timeout: 6000 });
            await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
            const file = `marshal-${focus ? "focus-" : ""}${role}-${track.id}-${kind}.png`;
            let bytes;
            const canvas = page.locator("canvas:visible").first();
            for (let attempt = 1; attempt <= 4; attempt++) {
              try {
                bytes = await canvas.screenshot({ path: path.join(release, file), animations: "disabled" });
                break;
              } catch (error) {
                if (attempt === 4 || !String(error).includes("Unable to capture screenshot")) throw error;
                await new Promise(resolve => setTimeout(resolve, 200));
              }
            }
            screenshots.push({ file, sha256: createHash("sha256").update(bytes).digest("hex") });
          } finally { await page.emulateMedia({ reducedMotion: "no-preference" }); }
        };
        const [firstFlag, firstTape] = track.samples[0];
        const first = firstTape.panelSignals.find(signal => signal.flag === firstFlag).station;
        // The optics camera leaves the practice car stationary and the live
        // relay may correctly flag that as slow. Use the captured deployment's
        // authentic all-clear frame as the reference state for the optics test.
        assert.equal(track.clear.panelSignals.length, 0);
        active = { tape: track.clear };
        await allOff();
        record.geometry = await proof();
        assert.equal(record.geometry.trackId, track.id);
        assert.equal(record.geometry.hardwareMeshBatches, 0, "use native GLB housings without duplicate hardware");
        assert.equal(record.geometry.ledInstances, track.expectedPlacements, "one live LED surface per native housing");
        assert(record.geometry.displayed.every((row, index) => row.station === index + 1 &&
          Number.isFinite(row.distance) && Number.isFinite(row.yaw) && row.position.length === 3 && row.position.every(Number.isFinite)));
        const distanceByStation = new Map(record.geometry.displayed.map(row => [row.station, row.distance]));
        const already = report.cases.find(entry => entry.trackId === track.id && entry.role !== role);
        if (already) assert.deepEqual(record.geometry.displayed, already.geometry.displayed, "driver and watch use identical surveyed positions");
        await picture("off", first);
        for (const [index, [kind, tape]] of track.samples.entries()) {
          const shown = tape.panelSignals.find(signal => signal.flag === kind);
          assert(shown, kind + " absent from tape");
          const local = kind === "yellow" || kind === "double";
          const zone = local ? tape.zones?.find(z => z.flag === kind) : null;
          let next = null;
          if (local) {
            assert.equal(tape.zones?.length, 1, "local replay supplies one authoritative hazard zone");
            assert(zone && Number.isFinite(zone.startS) && Number.isFinite(zone.endS));
            const sites = [...distanceByStation];
            const entry = sites.findLast(([,m]) => m <= zone.startS)?.[0] ?? sites.at(-1)[0];
            next = sites.find(([,m]) => m >= zone.endS)?.[0] ?? sites[0][0];
            assert.equal(shown.station, entry, "the lamp before the hazard warns drivers entering it");
            assert.deepEqual(tape.panelSignals.map(({ station, flag }) => [station, flag]),
              [[entry, kind], [next, "green"]].sort((a, b) => a[0] - b[0]));
            if (zone.id === 1) assert.equal(zone.startS, 0, "the first minisector starts at the control line");
            const arc = m => (m + trackLength) % trackLength;
            assert.equal(arc(zone.startS - distanceByStation.get(entry)), Math.min(...sites.map(([,m]) => arc(zone.startS-m))));
            assert.equal(arc(distanceByStation.get(next) - zone.endS), Math.min(...sites.map(([,m]) => arc(m-zone.endS))));
          }
          active = { tape, compact: role === "driver" && (focus || index > 0) };
          const snapshot = await hasSignal(shown.station, kind, shown.carNumber);
          if (tape.panelSignals.length === track.expectedPlacements) {
            assert.equal(snapshot.displayed.filter(row => row.flag === kind).length, track.expectedPlacements);
          }
          assert.equal(snapshot.ledInstances, snapshot.displayed.length, "each native panel has its live LED face");
          const replayCount = record.replays;
          const continuity = await page.evaluate(({ flag, station, count, fullField, carNumber, next }) => new Promise(done => {
              const started = performance.now();
              let frames = 0, dropped = 0;
              const phases = new Set();
              function sample() {
                frames++;
                const board = window.__labDrivingState?.()?.marshalPanels;
                const expected = board?.displayed?.find(row => row.station === station);
                if (board?.displayed?.length !== count || expected?.flag !== flag ||
                  (carNumber !== undefined && expected.carNumber !== carNumber) ||
                  (fullField && board.displayed.some(row => row.flag !== flag)) ||
                  (next !== null && board.displayed.some(row => row.flag !==
                    (row.station === station ? flag : row.station === next ? "green" : "off")))) dropped++;
                else phases.add(board.phase);
                if (performance.now() - started < 800) requestAnimationFrame(sample);
                else done({ frames, dropped, phases: [...phases].sort() });
              }
              requestAnimationFrame(sample);
            }), { flag: kind, station: shown.station, count: track.expectedPlacements,
              fullField: tape.panelSignals.length === track.expectedPlacements, carNumber: shown.carNumber, next });
          const heartbeats = record.replays - replayCount;
          assert(continuity.frames >= 2 && continuity.dropped === 0 && heartbeats >= 2,
            `${kind}: valid heartbeat must retain the scene signal through the deliberate optical off phase: ${JSON.stringify({ ...continuity, heartbeats })}`);
          assert.deepEqual(continuity.phases, [0, 1], `${kind}: both LED phases must play in the native scene`);
          transitions.push({ flashing: kind, phases: continuity.phases, frames: continuity.frames, heartbeats,
            dropped: continuity.dropped,
            ...(kind === "red" && { stableRedAcrossFrames: continuity.frames }) });
          if (kind === "green") {
            assert.equal(snapshot.fullGreen, true);
            transitions.push({ flashBothPhases: true });
          }
          await picture(kind, shown.station);
          transitions.push({ flag: kind, station: shown.station, ...(shown.carNumber && { carNumber: shown.carNumber }), active: snapshot.displayed.filter(row => row.flag !== "off").length });
          if (local) {
            await picture(focus ? "next-green" : `exit-green-${kind}`, next);
            transitions.push({ flag: "green", station: next, localSuccessor: true, minisector: zone.id,
              warningStation: shown.station, entryDistance: distanceByStation.get(shown.station), exitDistance: distanceByStation.get(next) });
          }
        }
        active = { tape: track.clear };
        await allOff();
        transitions.push({ clearAfterWireFrame: true });
        const heldGreen = track.samples.find(([kind]) => kind === "green")?.[1];
        if (heldGreen) {
          // Accelerated boundary for the renderer only; the source wire tape separately proves 30 seconds.
          active = { tape: heldGreen, ttl: 4000 };
          await hasSignal(heldGreen.panelSignals[0].station, "green");
          await allOff();
          transitions.push({ expiryClearsDespiteFreshFeed: true });
        }
        active = { tape: track.samples[0][1] };
        await hasSignal(first, track.samples[0][0]);
        withheld = true;
        await allOff();
        transitions.push({ staleClearsWhileTransportOpen: true });
        withheld = false;
        await hasSignal(first, track.samples[0][0]);
        active = null; socket.close({ code: 4001, reason: "local test ended" });
        await allOff();
        transitions.push({ disconnectClears: true });
        assert(record.forwarded > 0 && record.replays > 0);
        assert(record.streams.full > 0 && (role === "watch" || record.streams.compact > 0));
        assert.deepEqual(errors, []);
      } catch (error) {
        record.failure = String(error).slice(0, 1200);
        if (page) record.lastScene = await page.evaluate(() => {
          const snap = window.__labDrivingState?.();
          return snap && { phase: snap.phase, trackId: snap.trackId, assetsReady: snap.assetsReady,
            room: snap.room?.phase, roomOnline: snap.roomOnline, assetStatus: snap.assetStatus, marshalPanels: snap.marshalPanels };
        }).catch(() => null);
        throw error;
      } finally { clearInterval(repeat); await context.close(); }
    }
    await raceCommand("force-close");
  }
  report.ok = true;
  console.log(JSON.stringify({ ok: true, release, checks: report.cases.map(c => ({ role: c.role, trackId: c.trackId, screenshots: c.screenshots.length })) }));
} finally {
  await writeFile(path.join(release, focus ? "marshal-short-local-yellow-browser-result.json" : "marshal-panels-browser-result.json"),
    JSON.stringify(report, null, 2));
  await browser?.close();
  await Promise.all([close(app), close(control)]);
  await rm(dir, { recursive: true, force: true });
}
