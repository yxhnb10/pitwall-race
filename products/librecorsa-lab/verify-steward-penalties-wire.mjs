import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const release = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3] ?? path.join(release, "steward-penalties-wire-result.json"));
const backend = path.resolve(process.argv[4] ?? fileURLToPath(new URL("./racewall/", import.meta.url)));
const fromBackend = name => import(pathToFileURL(path.join(backend, name)));
const [{ createRaceControl, defaults }, { managedContactVersion }, { loadSafetyLayouts, inPit }, { createTimingDecoder }] = await Promise.all([
  fromBackend("control.mjs"), fromBackend("contact-sync.mjs"), fromBackend("race-safety.mjs"),
  import(pathToFileURL(path.join(release, "web", "engineer", "live-timing.mjs"))),
]);
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));
const track = layouts[process.env.PITWALL_VERIFY_TRACK_ID ?? "rwanda_official"];
const pitLimitsOnly = process.env.PITWALL_VERIFY_WHITE_LINE_PIT === "1";
const blueFlagOnly = process.env.PITWALL_VERIFY_BLUE_FLAG === "1";
const trackNoticeOnly = process.env.PITWALL_VERIFY_TRACK_LIMIT_NOTICE === "1";
const focusedOnly = pitLimitsOnly || blueFlagOnly || trackNoticeOnly;
const browserModule = process.env.PITWALL_STEWARD_BROWSER_MODULE;
const browserReport = browserModule ? report.replace(/\.json$/, "") + "-screens" : null;
const wrap = s => ((s % track.length) + track.length) % track.length;
const linear = (a, b, f) => a.map((v, i) => (1 - f) * v + f * b[i]);
const road = (dist, speed = 100) => {
  const s = wrap(dist), rows = track.samples;
  let i = rows.findIndex(q => q.s > s);
  if (i < 0) i = rows.length;
  const before = rows[Math.max(0, i - 1)], next = rows[i] ?? { ...rows[0], s: track.length };
  return { dist, s, pos: linear(before.p, next.p, (s - before.s) / Math.max(1, next.s - before.s)), speed, work: false };
};
const moving = (dist, speed) => {
  const pose = road(dist, speed), forward = road(dist + 1).pos, back = road(dist - 1).pos;
  const yaw = Math.atan2(forward[0] - back[0], forward[2] - back[2]), mps = speed / 3.6;
  return { ...pose, quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], velocity: [Math.sin(yaw) * mps, 0, Math.cos(yaw) * mps] };
};
const grid = ({ x, y, z, s, yawRad }) => ({ dist: s - track.length, s, pos: [x, y, z], speed: 0,
  quat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)], work: false });
const pit = (lap, m, speed = 58) => {
  const part = track.lane.find(q => q.at + q.length >= m) ?? track.lane.at(-1), f = (m - part.at) / part.length;
  const dist = lap * track.length + track.entryS + m;
  const yaw = Math.atan2(part.dx, part.dz), mps = speed / 3.6;
  return { dist, s: wrap(dist), pos: [part.a + f * part.dx, part.y + f * part.dy, part.b + f * part.dz], speed, work: false,
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], velocity: [Math.sin(yaw) * mps, 0, Math.cos(yaw) * mps] };
};

const until = async (fn, what) => {
  for (let n = 0; n < 150; n++) {
    const value = fn();
    if (value) return value;
    await sleep(4);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

async function hub(fn) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "pitwall-steward-wire-")), file = path.join(tmp, "race.json");
  let clock = 1_825_000_000_000, raceId = null, seq = 0, event = null;
  const ctl = createRaceControl({ file, now: () => clock }), relay = ctl.attachRelay(wire, layouts);
  const wsList = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await ctl.manage(req, res, url) || ctl.public(req, res, url)) return;
    if (browserModule && req.method === "GET" && /^\/control\/(?:[a-z\d-]+\.(?:html|mjs|css|svg))?$/i.test(url.pathname)) {
      const asset = url.pathname.split("/").at(-1) || "index.html";
      const types = { ".html": "text/html", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
      try {
        const body = await readFile(path.join(release, "web", "control", asset));
        res.writeHead(200, { "Content-Type": types[path.extname(asset)] }).end(body);
      }
      catch { res.writeHead(404).end(); }
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`, endpoint = origin + "/api/racecontrol";
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  try {
    const { csrf } = await fetch(endpoint).then(res => res.json());
    const state = () => relay.inspect();
    async function post(action, extra = {}, opts = {}) {
      const live = state();
      const response = await fetch(endpoint, { method: "POST", headers: { origin, "content-type": "application/json",
        ...(!opts.noToken && { "x-race-control-token": csrf }) }, body: JSON.stringify({ action,
          revision: event?.revision ?? 0, liveRevision: live?.revision, raceId: live?.raceId ?? null, ...extra }) });
      const payload = await response.json();
      assert.equal(response.status, opts.status ?? 200, `${action} ${extra.kind ?? extra.flag ?? ""}: ${JSON.stringify(payload)}`);
      if (response.ok) event = payload.event;
      return payload;
    }
    async function join(peerId, name) {
      const url = new URL("/api/race-session", origin.replace("http", "ws"));
      url.search = new URLSearchParams({ event: event.code, peer: peerId, token: randomBytes(18).toString("hex"),
        v: String(wire.PROTOCOL_VERSION), pv: managedContactVersion });
      const ws = new wire.WebSocket(url, { origin }), memory = new wire.StateInfoMemory();
      const peer = { id: peerId, ws, last: null, snapshot: null, sequence: new Map(), incoming: [],
        send(ctl) { ws.send(JSON.stringify({ from: peerId, ctl })); },
        pose(input) {
          peer.last = input;
          const { dist, s, pos, speed, quat = [0, 0, 0, 1], work, velocity = [0, 0, speed / 3.6] } = input;
          const pkt = { peerId, name, driverCode: name.slice(0, 3), teamColorHex: "#CFFF24", vehicle: "lc26",
            trackId: track.id, timestampMs: clock, seq, pos, quat, linVel: velocity, angVel: [0, 0, 0],
            steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0, trackS: s, speedKmh: speed,
            race: { id: raceId, dist, fin: null, best: null, ...(typeof work === "boolean" && { pitWork: work }) } };
          ws.send(wire.encodeState(pkt, wire.stateInfoJson(pkt)));
        },
      };
      wsList.push(ws);
      ws.on("error", () => {});
      ws.on("message", (data, binary) => {
        if (!binary) {
          const message = JSON.parse(data);
          if (message.t === "pitwall") peer.snapshot = message.room;
          peer.incoming.push(message);
          if (peer.incoming.length > 120) peer.incoming.shift();
          return;
        }
        const frame = wire.decodeState(data, memory);
        if (frame.ok) {
          if (frame.info) memory.set(frame.packet.peerId, frame.info);
          peer.sequence.set(frame.packet.peerId, frame.packet.seq);
          if (Object.hasOwn(frame.packet.race ?? {}, "pitWork")) peer.sawWorkField = true;
        }
      });
      await until(() => peer.incoming.some(m => m.t === "welcome"), "driver welcome");
      peer.send({ type: "hello", name, code: name.slice(0, 3), color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
      await until(() => state().drivers.some(row => row.id === peerId && row.connected), "identified driver");
      return peer;
    }
    async function setup(laps = 8) {
      await post("publish", { preset: { ...defaults, name: "Official steward proof", trackId: track.id,
        race: { ...defaults.race, laps, pitStops: 0 } } });
      const a = await join("peer_stewardAlpha", "Alpha"), b = await join("peer_stewardBravo", "Bravo");
      async function send(ms, ap = a.last, bp = b.last) {
        clock += ms;
        seq++;
        a.pose(ap); b.pose(bp);
        await until(() => a.sequence.get(b.id) === seq && b.sequence.get(a.id) === seq,
          `forwarded official positions at ${ap.dist.toFixed(1)}m / ${bp.dist.toFixed(1)}m (frame ${seq})`);
      }
      const sendOne = (peer, ms, pose) => peer === a ? send(ms, pose, b.last) : send(ms, a.last, pose);
      a.send({ type: "ready", ready: true }); b.send({ type: "ready", ready: true });
      await until(() => state().drivers.length === 2 && state().drivers.every(d => d.ready), "both drivers ready");
      await post("live-start");
      raceId = state().raceId;
      const ga = track.grid[0], gb = track.grid[1];
      await send(state().warmup.releaseAt - clock, grid(ga), grid(gb));
      for (let n = 38; n < track.length - 22; n += 38) await send(1400, { ...road(ga.s + n), dist: n }, { ...road(gb.s + n), dist: n });
      await send(1400, grid(ga), grid(gb));
      await until(() => state().warmup.canStart, "warmup physically completed");
      await post("live-warmup-lights");
      while (state().phase !== "racing") await send(1000, { ...grid(ga), dist: 0 }, { ...grid(gb), dist: 0 });
      let transit;
      async function enter(peer, lap, enteredFromRoad = false) {
        const box = track.serviceBoxes[peer === a ? 0 : 1];
        for (let m = track.start - 17; m < box.m; m += 3) {
          await sendOne(peer, m === track.start - 17 && !enteredFromRoad ? 62000 : 200, pit(lap, m));
        }
        const basis = pit(lap, box.m, 26), from = basis.pos, to = [box.x, box.y, box.z];
        await sendOne(peer, 200, basis);
        for (let j = 1; j <= 5; j++) await sendOne(peer, 200, { ...basis, pos: linear(from, to, j / 5) });
        transit = { ...basis, from, to, peer, lap, box };
      }
      async function dwell(ms, work) {
        const stop = { ...transit, pos: transit.to, speed: 0, work };
        for (let rem = ms; rem > 0; rem -= 200) await sendOne(transit.peer, Math.min(rem, 200), stop);
      }
      async function leave() {
        const { peer, lap, box, from, to, ...basis } = transit;
        for (let j = 1; j <= 5; j++) await sendOne(peer, 200, { ...basis, pos: linear(to, from, j / 5) });
        for (let m = box.m + 3; m <= track.merge; m += 3) await sendOne(peer, 200, pit(lap, m));
      }
      async function driveThrough(peer, lap) {
        for (let m = track.start - 17; m <= track.merge; m += 3) {
          await sendOne(peer, m === track.start - 17 ? 62000 : 200, pit(lap, m));
        }
      }
      const rowsFor = peer => state().penalties.filter(row => row.driver === peer.id);
      const penalize = (peer, kind, opts) => post("live-penalty", { driver: peer.id, kind, reason: "proof-only steward action" }, opts);
      return { a, b, send, sendOne, penalize, rowsFor, enter, dwell, leave, driveThrough };
    }
    return await fn({ setup, post, state, origin, clock: () => clock, raceId: () => raceId, file, wsList });
  } finally {
    for (const ws of wsList) ws.terminate();
    relay.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true });
  }
}

async function verifyEvidenceBrowser(origin, state, evidence) {
  const { chromium } = createRequire(path.resolve(browserModule))("playwright-core");
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
  try {
    await mkdir(browserReport, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/control/");
    await page.locator("#steward-cases summary").click();
    await page.locator("#steward-case-select").selectOption(evidence.id);
    const card = page.locator("#steward-case-evidence");
    assert.match(await card.innerText(), /Alpha 疑似超过 Bravo。Alpha 原本落后 .*，确认时领先/);
    assert.match(await card.innerText(), /151\.0 km\/h/);
    assert.match(await card.innerText(), /61\.0 km\/h/);
    assert.equal(await card.locator("svg polyline").count(), 2);
    assert.equal(await card.locator("table tbody tr").count(), 4);
    await card.screenshot({ path: path.join(browserReport, "steward-evidence-wide.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth), "sample table and chart fit the mobile evidence card");
    await card.screenshot({ path: path.join(browserReport, "steward-evidence-narrow.png") });
    assert.match(await page.locator("#steward-bulletin-status").innerText(), /5 秒/);
    await page.locator("#steward-bulletin-publish").click();
    await page.locator("#stewards-confirm").waitFor();
    assert.equal(state().bulletin, null, "the initial click only opens confirmation");
    await page.locator("#stewards-confirm-commit").click();
    await page.getByText("公开显示中", { exact: false }).waitFor();
    assert(state().bulletin?.text.includes("Alpha / Bravo"));
    assert(await page.locator("#steward-bulletin-publish").isDisabled());
    await page.locator("#steward-bulletin-clear").click();
    await page.locator("#stewards-confirm-commit").click();
    await page.locator("#steward-bulletin-clear").waitFor({ state: "hidden" });
    assert.equal(state().bulletin, null);
    assert.deepEqual(errors, []);
    return { wide: 1360, narrow: 390, trajectory: true, operatorConfirmation: true, publicClear: true };
  } finally { await browser.close(); }
}

const main = focusedOnly ? {} : await hub(async ({ setup, post, state, origin, clock, raceId, file, wsList }) => {
  const { a, b, send, rowsFor, penalize, enter, dwell, leave, driveThrough } = await setup(8);
  await penalize(a, "plus5", { noToken: true, status: 403 });
  assert.deepEqual(rowsFor(a), [], "unapproved command makes no decision");
  await send(10000, road(396), road(404));
  await post("live-flag", { flag: "vsc" });
  for (let i = 0; i <= 15; i++) await send(100, road(400 + 4.2 * i, 151), road(409 + 1.7 * i, 61));
  const evidence = state().cases.find(e => e.kind === "vsc-pass");
  assert(evidence, "a sampled pass under VSC reaches the steward evidence feed");
  assert.deepEqual([evidence.detail.overtakerId, evidence.detail.passedId], [a.id, b.id]);
  assert(evidence.drivers.every(d => d.position.length === 3 && Number.isFinite(d.speedKmh) && Number.isFinite(d.sampleAt)));
  assert.equal(evidence.flag, "vsc");
  assert.equal(Object.hasOwn(evidence, "culprit"), false);
  assert.deepEqual(state().penalties, [], "evidence alone never decides guilt or penalty");
  assert(evidence.trace.drivers.every(d => d.samples.length > 1 && d.samples.length <= 12));
  assert.equal(state().bulletin, null, "a detector's clue stays private until a steward elects to publish");
  const browserEvidence = browserModule ? await verifyEvidenceBrowser(origin, state, evidence) : null;
  const watchCode = (await fetch(origin + "/api/racecontrol").then(res => res.json())).watchCode;
  const watch = new URL("/api/race-broadcast", origin.replace("http", "ws"));
  watch.search = new URLSearchParams({ code: watchCode, compact: "1" });
  const spectator = new wire.WebSocket(watch, { origin }), decode = createTimingDecoder(), spectatorFeed = [];
  wsList.push(spectator);
  spectator.on("error", () => {});
  spectator.on("message", (data, binary) => {
    if (binary) return;
    const frame = JSON.parse(data), timing = decode(frame);
    if (timing) spectatorFeed.push({ frame, timing });
  });
  await until(() => spectatorFeed.length, "compact spectator bootstrap");
  assert.equal(spectatorFeed.at(-1).timing.bulletin, null);
  await post("live-bulletin", { caseId: evidence.id }, { noToken: true, status: 403 });
  await post("live-bulletin", { caseId: evidence.id, liveRevision: state().revision - 1 }, { status: 409 });
  await post("live-bulletin", { caseId: "unknown-case" }, { status: 400 });
  await post("live-bulletin", { caseId: evidence.id, text: "arbitrary text must be ignored" });
  const bulletin = state().bulletin;
  assert.equal(state().activeBulletinCaseId, evidence.id);
  assert.notEqual(bulletin.id, evidence.id);
  assert.match(bulletin.text, /^调查中 · VSC（全场） · Alpha \/ Bravo$/);
  assert.equal(bulletin.expiresAt - bulletin.startedAt, 5_000);
  assert.deepEqual(Object.keys(bulletin).sort(), ["expiresAt", "id", "kind", "startedAt", "text"]);
  await until(() => spectatorFeed.at(-1)?.timing.bulletin?.id === bulletin.id, "public bulletin on compact watch feed");
  await until(() => a.snapshot?.bulletin?.id === bulletin.id, "bulletin reaches the driving view");
  assert.equal(Object.hasOwn(a.snapshot, "activeBulletinCaseId"), false);
  assert(spectatorFeed.every(({ timing }) => ["cases", "penalties", "activeBulletinCaseId"].every(key => !Object.hasOwn(timing, key))));
  await post("live-bulletin", { caseId: evidence.id }, { status: 409 });
  assert.equal(state().bulletin.expiresAt, bulletin.expiresAt, "duplicate command does not extend the notice");
  await post("live-bulletin-clear");
  const detached = await until(() => spectatorFeed.at(-1)?.frame.changes?.bulletin === null, "bulletin clear as compact delta");
  assert.equal(detached, true);
  assert.equal(state().bulletin, null);
  await post("live-bulletin", { caseId: evidence.id });
  const reissued = state().bulletin;
  assert.notEqual(reissued.id, bulletin.id, "a steward's new publication has a new notice window");
  await send(4_999);
  assert.equal(state().bulletin?.id, reissued.id, "the bulletin is formally active just before its deadline");
  await send(1);
  await until(() => spectatorFeed.at(-1)?.timing.bulletin === null, "expired bulletin removed on watch feed");
  assert.equal(state().bulletin, null);
  await send(7_001);
  assert.deepEqual(state().penalties, [], "making an investigation public does not adjudicate the case");
  await post("live-flag", { flag: "green" });
  await send(18000, moving(600, 44), moving(590, 77));
  await until(() => state().flag === "green", "VSC release timer");
  for (let i = 1; i <= 17; i++) await send(65, moving(600 + i * .065 * 44 / 3.6, 44), moving(590 + i * .065 * 77 / 3.6, 77));
  const collision = state().cases.find(c => c.kind === "collision");
  assert(collision && collision.detail.closingMs > 0, "real contact solver publishes collision evidence, not just a positioning correction");
  assert.deepEqual(collision.drivers.map(d => d.id).sort(), [a.id, b.id].sort());
  assert(collision.drivers.every(d => d.position.length === 3 && Number.isFinite(d.trackS) && Number.isFinite(d.sampleAt)));
  assert.equal(Object.hasOwn(collision, "culprit"), false);
  assert.deepEqual(state().penalties, [], "contact evidence never assigns guilt automatically");
  const desk = await fetch(origin + "/api/racecontrol").then(res => res.json());
  assert(desk.live.cases.some(c => c.id === collision.id), "collision is available in the race steward feed");
  await penalize(a, "plus5");
  await until(() => a.snapshot?.pitPenalty?.kind === "plus5", "recipient pit-crew directive");
  assert.equal(b.snapshot?.pitPenalty, null);
  assert.equal(a.snapshot?.pitPenalty?.crewBlocked, true);
  assert.equal(Object.hasOwn(a.snapshot, "cases"), false);
  assert.equal(Object.hasOwn(a.snapshot, "penalties"), false);
  await enter(a, 0);
  await dwell(6400, true);
  assert.equal(rowsFor(a)[0].status, "serving");
  assert.equal(state().drivers.find(d => d.id === a.id).penaltyS, 5, "ongoing work prevents service credit even after 5s");
  await leave();
  assert.equal(rowsFor(a)[0].issue, "crew-work");

  await enter(a, 1);
  await dwell(800, undefined);
  await dwell(5000, false);
  assert.equal(rowsFor(a)[0].status, "serving", "only 4.8 observed seconds count from the first valid held snapshot");
  await dwell(200, false);
  assert.equal(rowsFor(a)[0].status, "served");
  assert.equal(state().drivers.find(d => d.id === a.id).penaltyS, 0);
  await until(() => a.snapshot?.pitPenalty === null, "crew released after verified time penalty");
  await penalize(a, "drive-through");
  assert.equal(rowsFor(a)[1].status, "pending", "an early drive-through must be served in the lane");
  assert.equal(a.snapshot.pitPenalty, null, "new decision does not freeze a completed pit visit");
  await leave();
  await driveThrough(a, 2);
  assert.equal(rowsFor(a)[1].status, "served");
  await penalize(b, "stop-go");
  assert.equal(rowsFor(b)[0].status, "pending");
  await enter(b, 0);
  await dwell(10200, false);
  assert.equal(rowsFor(b)[0].status, "serving", "the stop-go needs its true exit even after the 10s hold");
  await leave();
  assert.equal(rowsFor(b)[0].status, "served");

  await send(260000, road(track.length * 6 + 600), road(track.length * 6 + 590));
  await penalize(b, "drive-through"); await penalize(b, "stop-go");
  assert.deepEqual(rowsFor(b).map(r => [r.kind, r.status, r.seconds]), [
    ["stop-go", "served", 0], ["drive-through", "post-race", 20], ["stop-go", "post-race", 30],
  ]);
  const w = new URL("/api/race-broadcast", origin.replace("http", "ws"));
  const accessCode = (await fetch(origin + "/api/racecontrol").then(res => res.json())).watchCode;
  w.search = new URLSearchParams({ code: accessCode, timing: "1" });
  const view = new wire.WebSocket(w, { origin }), views = [];
  wsList.push(view);
  view.on("error", () => {});
  view.on("message", (data, binary) => { if (!binary) views.push(JSON.parse(data)); });
  await until(() => views.find(m => m.type === "timing"), "timing-only watcher");
  assert(views.every(m => !Object.hasOwn(m, "cases") && !Object.hasOwn(m, "penalties")));
  await send(160000, road(track.length * 8), road(track.length * 8));
  const elapsed = state().elapsedMs / 1000;
  a.send({ type: "finish", id: raceId(), laps: 8, timeS: elapsed - 1, penaltyS: 0, bestLapMs: 76000 });
  await until(() => state().results?.rows.find(row => row.peer === a.id && row.timeS !== null), "first classified finish");
  b.send({ type: "finish", id: raceId(), laps: 8, timeS: elapsed, penaltyS: 0, bestLapMs: 76500 });
  await until(() => state().phase === "finished", "final archived classification");
  const archive = JSON.parse(await readFile(file + ".series.json", "utf8"));
  assert.deepEqual(archive.results.rows.map(r => [r.peer, r.penaltyS, r.timeS]), [[a.id, 0, elapsed - 1], [b.id, 50, elapsed + 50]]);
  assert(archive.cases.some(c => c.id === evidence.id));
  assert(archive.cases.some(c => c.id === collision.id));
  assert(archive.penalties.some(p => p.kind === "plus5" && p.status === "served" && p.seconds === 0));
  assert.equal(archive.log.filter(e => e.action === "penalty-served").length, 3);
  assert.equal(archive.log.filter(e => e.action === "investigation-bulletin").length, browserEvidence ? 3 : 2);
  assert.equal(archive.log.filter(e => e.action === "investigation-bulletin-clear").length, browserEvidence ? 2 : 1);
  assert.equal(Object.hasOwn(archive, "bulletin"), false, "a saved log never stores active public state");
  await post("live-bulletin", { caseId: collision.id });
  assert(state().bulletin, "the steward can publish an investigation after the chequered flag");
  await post("live-reset");
  assert.equal(state().phase, "lobby");
  assert.equal(state().bulletin, null, "a new room must not inherit the previous race's active notice");
  return { noTokenRejected: true, crewWorkRefused: true, wirePitWorkObserved: b.sawWorkField === true,
    vscCase: evidence, collisionCase: collision, privateFromDriverAndTimingViewer: true, servedWithoutDoubleCounting: archive.results.rows[0].penaltyS === 0,
    bulletin: { operatorOnly: true, neutralPublicCopy: true, compactWatch: true, duplicateRejected: true, manualClear: true, expired: true, resetWithRoom: true },
    browserEvidence,
    lateConversionS: archive.results.rows[1].penaltyS, subsequentPenaltyAfterExit: true,
    completedAt: clock(), statuses: archive.penalties.map(({ kind, status, seconds }) => ({ kind, status, seconds })) };
});

const held = focusedOnly ? {} : await hub(async ({ setup, post, state }) => {
  const { a, penalize, enter, dwell, rowsFor } = await setup(8);
  await penalize(a, "plus5");
  await enter(a, 0);
  await dwell(2400, false);
  assert.equal(rowsFor(a)[0].status, "serving");
  await post("live-flag", { flag: "red" });
  const paused = state().elapsedMs;
  await dwell(6400, false);
  assert.equal(state().flag, "red");
  assert.equal(state().elapsedMs, paused);
  assert.equal(rowsFor(a)[0].status, "pending");
  assert.equal(state().drivers.find(d => d.id === a.id).penaltyS, 5);
  return { redNeverCreditsWorkHold: true, clockFrozen: true, eligibilityResets: true };
});

const pitLimits = pitLimitsOnly ? await hub(async ({ setup, state }) => {
  const { judgeWhiteLine } = await fromBackend("white-line-judge.mjs");
  const spec = wire.raceTyreSpec("lc26", "soft");
  const { a, sendOne, enter, leave } = await setup(8);
  const driver = () => state().drivers.find(row => row.id === a.id);
  const incidents = () => state().log.filter(row => row.action === "track-limits" && row.driver === a.id);
  const strikes = () => driver().trackLimits?.strikes ?? incidents().length;
  assert.equal(state().managedTrackLimits, true, "authoritative white-line ledger is active");
  assert.equal(strikes(), 0);
  const approach = moving(track.entryS - 27, 63), laneOrigin = pit(0, 0, 63);
  await sendOne(a, 60_000, approach);
  for (let i = 1; i <= 9; i++) {
    const f = i / 9, dist = approach.dist + (laneOrigin.dist - approach.dist) * f;
    await sendOne(a, 190, { ...laneOrigin, dist, s: wrap(dist), pos: linear(approach.pos, laneOrigin.pos, f) });
  }
  for (let m = 3; m < track.start - 17; m += 3) await sendOne(a, 190, pit(0, m));
  assert.equal(strikes(), 0, `authored entry before the speed limiter is protected ${JSON.stringify(incidents())}`);
  await enter(a, 0, true); // 26 km/h samples from actual lane centre to assigned stall
  assert.equal(strikes(), 0, `moving through the garage throat does not issue a track-limits strike ${JSON.stringify(incidents())}`);
  await leave();
  // Follow the actual route to its published merge, then a continuous steering
  // arc back towards the main road. In the long layout the merge is also the
  // last centreline vertex; its wheels are still geometrically beyond white.
  const routeEnd = Math.min(track.merge, track.laneLength), end = pit(0, routeEnd);
  const raw = row => judgeWhiteLine(track, { pos: row.pos, trackS: row.s, quat: row.quat }, spec);
  const path = [], offset = Math.min(35, (track.laneLength - routeEnd) + 18);
  const destination = moving(end.dist + offset, 58), heading = Math.atan2(destination.pos[0] - end.pos[0], destination.pos[2] - end.pos[2]);
  const quat = [0, Math.sin(heading / 2), 0, Math.cos(heading / 2)];
  for (let i = 0; i <= 12; i++) {
    const f = i / 12, dist = end.dist + offset * f;
    const pose = { dist, s: wrap(dist), pos: linear(end.pos, destination.pos, f), speed: 58, quat };
    path.push({ stationM: pose.s, laneM: inPit(track, pose.pos, pose.s, true), outside: raw(pose)?.outside, state: driver().trackLimits });
    await sendOne(a, 180, pose);
    assert.equal(strikes(), 0, `authored pit exit and continuous merge at sample ${i} ${JSON.stringify(path.at(-1))}`);
    assert.equal(a.snapshot?.drivers?.find(row => row.id === a.id)?.trackLimits?.last, undefined, "no false in-car deletion popup");
  }
  assert(path.some(row => row.outside), "raw geometry genuinely reports beyond white during the permitted exit");
  const afterTipOutside = path.filter(row => row.outside && row.laneM === null).length;
  if (track.id === "rwanda_official") assert(afterTipOutside >= 3,
    "full GP proof follows multiple physical post-tip frames outside both the corridor and white paint");
  assert.equal(incidents().length, 0);

  // A second maneuver on ordinary circuit verifies that the absence of a pit
  // verdict isn't a disabled rule. This is deliberately away from the merge.
  const liveStart = end.dist + offset + 7;
  for (let i = 0; i <= 46; i++) {
    const row = moving(liveStart + i * 4, 75), { quat } = row;
    const yaw = 2 * Math.atan2(quat[1], quat[3]), lateral = Math.min(20, Math.max(0, (i - 3) * 1.3));
    row.pos = [row.pos[0] - Math.cos(yaw) * lateral, row.pos[1], row.pos[2] + Math.sin(yaw) * lateral];
    await sendOne(a, 190, row);
  }
  assert.equal(strikes(), 1, "ordinary all-four departure still incurs exactly one strike");
  await until(() => a.snapshot?.drivers?.find(row => row.id === a.id)?.trackLimits?.last?.includes("第 1 次"), "ordinary track-limits message delivered to driver");
  return { pitLimits: { layout: track.id, physicalEntryBeforeLimiterProtected: true, movingGarageProtected: true,
    noExitPopup: true, afterTipOutside, ordinaryViolationStillEnforced: true, path } };
}) : {};

const trackNotice = trackNoticeOnly ? await hub(async ({ setup, state }) => {
  const { judgeWhiteLine } = await fromBackend("white-line-judge.mjs");
  const spec = wire.raceTyreSpec("lc26", "soft");
  const { a, b, sendOne } = await setup();
  const show = (peer, driver = peer) => peer.snapshot?.drivers?.find(row => row.id === driver.id)?.trackLimits;
  const sample = (station, lateral = 0) => {
    const row = moving(station, 60), yaw = 2 * Math.atan2(row.quat[1], row.quat[3]);
    row.pos = [row.pos[0] - Math.cos(yaw) * lateral, row.pos[1], row.pos[2] + Math.sin(yaw) * lateral];
    return row;
  };
  for (let s = 30; s < 1010; s += 30) await sendOne(a, 500, moving(s, 130));
  await sendOne(a, 220, sample(1010));
  const events = [];
  for (const [index, kind] of ["strike", "strike", "warning", "strike", "penalty"].entries()) {
    const station = 1010 + index * 12, inside = sample(station), outside = sample(station + 3, 13);
    assert.equal(judgeWhiteLine(track, { ...inside, trackS: inside.s }, spec)?.outside, false);
    assert.equal(judgeWhiteLine(track, { ...outside, trackS: outside.s }, spec)?.outside, true);
    await sendOne(a, 230, inside);
    await sendOne(a, 230, inside);
    await sendOne(a, 230, outside);
    assert.equal(state().drivers.find(d => d.id === a.id).trackLimits.strikes, index, "the first off-track frame is provisional");
    for (let tick = 0; tick < 20; tick++) await sendOne(a, 300, outside);
    const count = index + 1;
    await until(() => show(a)?.notice?.kind === kind && show(a)?.strikes === count, `driver receives ${kind} notice at strike ${count}`);
    assert.equal(show(b)?.strikes, 0);
    assert.equal(show(b)?.notice, undefined);
    const recorded = state().drivers.find(d => d.id === a.id).penaltyS;
    assert.equal(recorded, kind === "penalty" ? 5 : 0);
    if (kind === "warning" || kind === "penalty") assert.equal(show(a).notice.seconds, 5);
    if (kind === "penalty") assert.match(show(a).last, /第 5 次四轮越过白线，加罚 5 秒/);
    events.push({ status: structuredClone(show(a)), penaltyS: recorded });
  }
  await sendOne(a, 7200, sample(1080));
  await until(() => !show(a)?.notice, "official cockpit receives an expiry even during sustained green");
  assert.equal(show(a).flag, "black-white");
  return { trackNotice: { layout: track.id, events, driverWithoutStrikeUnaffected: true, noticeExpired: true } };
}) : {};

const blueFlag = blueFlagOnly ? await hub(async ({ setup, state }) => {
  const { trackMiniLayout } = await fromBackend("live-timing.mjs");
  const { a, b, send, rowsFor } = await setup(8);
  const prompt = peer => peer.snapshot?.drivers?.find(row => row.id === peer.id)?.blueFlag;
  assert.equal(prompt(a), undefined);
  assert.equal(prompt(b), undefined);
  const L = track.length, following = 55, firstStation = 2500;
  const startA = track.grid[0].s - L, startB = track.grid[1].s - L;
  for (let i = 1; i <= 120; i++) {
    const t = i / 120;
    await send(950, moving(startA + (L + firstStation - following - startA) * t, 267),
      moving(startB + (firstStation - startB) * t, 80));
  }
  const steady = (s, dt = 145, gap = following) => send(dt, moving(L + s - gap, 216), moving(s, 216));
  await steady(firstStation + 4);
  await until(() => prompt(a)?.role === "lapping" && prompt(b)?.role === "lapped", "both drivers receive their blue flag");
  assert.equal(prompt(a).peer, b.id);
  assert.equal(prompt(b).peer, a.id);
  assert(Math.abs(prompt(b).gapS - following / 60) < .1);
  assert.equal(prompt(b).passedGates, 0);
  assert.equal(rowsFor(b).length, 0);

  let position = firstStation + 4;
  const gates = trackMiniLayout(track).edgesM.filter(s => s > position).slice(0, 6), stages = [];
  assert.equal(gates.length, 6);
  for (const [index, gate] of gates.entries()) {
    for (let at = position + 30; at < gate - 6; at += 30) await steady(at, 540);
    await steady(gate - 6, 540);
    // The fixture clock advances much faster than wall time. Allow the real
    // 120ms relay cadence to capture the pre-gate sample before crossing it.
    await sleep(150);
    position = gate + 6;
    await steady(position, 190);
    const n = Math.min(index + 1, 5);
    await until(() => prompt(a)?.passedGates === n && prompt(b)?.passedGates === n, `blue flag count ${n}`);
    assert.equal(rowsFor(a).length, 0, "the lapping car is not penalized");
    assert.equal(rowsFor(b).length, index >= 4 ? 1 : 0);
    stages.push({ edgeM: gate, gates: n, penalties: rowsFor(b).length });
  }
  const penalty = rowsFor(b)[0];
  assert(servicesPlusFive(penalty) && penalty.reason.includes("蓝旗"));
  const lastBlue = { lapping: prompt(a), lapped: prompt(b) };
  // A genuine clear pass with a one-lane lateral separation, using adjacent
  // accepted poses. The lapping driver progresses faster on the same lap path.
  for (let i = 1; i <= 13; i++) {
    const s = position + i * 8, gap = following - i * 5;
    const ahead = moving(L + s - gap, 245), tail = moving(s, 216);
    const yaw = 2 * Math.atan2(ahead.quat[1], ahead.quat[3]), lateral = Math.min(2.7, i * .4);
    ahead.pos[0] += Math.cos(yaw) * lateral;
    ahead.pos[2] -= Math.sin(yaw) * lateral;
    await send(190, ahead, tail);
  }
  await until(() => !prompt(a) && !prompt(b), "valid overtake clears both blue prompts");
  assert.equal(rowsFor(b).length, 1);
  assert.equal(state().drivers.find(row => row.id === b.id).penaltyS, 5);
  return { blueFlag: { layout: track.id, initialGapS: following / 60, bothDriverSnapshots: true,
    lastBlue, stages, penaltySeconds: 5, duplicateAfterSixth: false, clearedAfterPass: true } };
}) : {};

function servicesPlusFive(row) { return row.kind === "plus5" && row.seconds === 5 && row.status === "pending"; }

await access(backend);
const proof = { ok: true, release, backend, transport: "real localhost HTTP and WebSockets against authored RISE geometry",
  ...main, ...held, ...pitLimits, ...trackNotice, ...blueFlag };
await writeFile(report, JSON.stringify(proof, null, 2) + "\n");
console.log(JSON.stringify(proof));
