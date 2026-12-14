import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { writeFile } from "node:fs/promises";

const directory = resolve(process.argv[2]);
const backend = name => import(pathToFileURL(resolve(process.argv[4] ?? fileURLToPath(new URL("./racewall", import.meta.url)), name)));
const [{ defaults }, { createRaceRelay }, { loadSafetyLayouts }, { watchCode }] = await Promise.all([
  backend("control.mjs"), backend("multiplayer.mjs"), backend("race-safety.mjs"), backend("broadcast-feed.mjs"),
]);
const layouts = loadSafetyLayouts(resolve(directory, "web"));
const wire = createRequire(import.meta.url)(resolve(directory, "race-runtime.cjs"));
const samples = [];

async function until(test, label) {
  for (let i = 0; i < 160; i++) {
    const value = test();
    if (value) return value;
    await wait(5);
  }
  throw Error(`Timed out: ${label}`);
}

for (const trackId of ["sepang_practice"]) {
  const layout = layouts[trackId], length = layout.length;
  const wrap = s => ((s % length) + length) % length;
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId, mode: "drill", sessionType: "race",
    race: { ...defaults.race, opponents: 3, laps: 8, pitStops: 1, aiStart: "direct" },
  } };
  let t = 1_800_000_000_000, signedArchive;
  const relay = createRaceRelay(wire, { event: () => event, layouts, now: () => t, persist(row) { signedArchive = structuredClone(row); } });
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const connect = (path, params) => new wire.WebSocket(origin.replace("http:", "ws:") + path + "?" + new URLSearchParams(params), { origin });
  const runner = connect("/api/race-session", { event: event.code, peer: "peer_ai_runner", token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: "2" });
  const viewer = connect("/api/race-broadcast", { code: watchCode(event), timing: "1" });
  let room, pong, viewerBulletin;
  for (const ws of [runner, viewer]) ws.on("error", () => {});
  viewer.on("message", (body, binary) => {
    if (!binary) {
      const message = JSON.parse(body);
      assert(!Object.hasOwn(message, "pitPenalties"));
      assert(!Object.hasOwn(message, "penalties"));
      assert(!Object.hasOwn(message, "cases"));
      if (message.type === "timing") viewerBulletin = message.bulletin;
    }
  });
  runner.on("message", (body, binary) => {
    if (binary) return;
    const message = JSON.parse(body);
    if (message.t === "drill") room = message.room;
    if (message.t === "drill-pong") pong = message.at;
  });
  const live = () => relay.inspect();
  function command(action, fields = {}) {
    const state = live();
    relay.command({ action, raceId: state.raceId, liveRevision: state.revision, ...fields }, "AI QA");
  }
  const sanction = (grid, kind) => command("live-penalty", { driver: `ai_${grid}`, kind, reason: "练习服务流程验收" });
  const decisions = grid => live().penalties.filter(row => row.driver === `ai_${grid}`);
  const car = (grid, pose) => ({ grid, retired: false, hazard: false, cmp: "soft", ...pose });
  function road(dist, speed = 90) {
    const s = wrap(dist), p = layout.samples[Math.floor(s / 5)].p;
    return { dist, s, speed, pos: p, pitWork: false };
  }
  function pit(lap, m, speed = 58) {
    const part = layout.lane.find(q => q.at + q.length >= m) ?? layout.lane.at(-1);
    const f = (m - part.at) / part.length, s = wrap(layout.entryS + m);
    return { dist: lap * length + layout.entryS + m, s, pos: [part.a + f * part.dx, part.y + f * part.dy, part.b + f * part.dz],
      forward: [part.dx / part.length, part.dz / part.length], speed, pitWork: false };
  }
  const field = [road(0), road(0), road(0)];
  async function frame(grid, pose, advance = 150) {
    field[grid - 1] = pose;
    t += advance;
    runner.pong(); viewer.pong();
    runner.send(JSON.stringify({ t: "drill-frame", id: live().raceId, cars: field.map((entry, i) => car(i + 1, entry)) }));
    runner.send(JSON.stringify({ t: "drill-ping", at: t }));
    await until(() => pong === t, "accepted frame");
  }
  const route = async (grid, from, to) => {
    for (let m = from; m < to; m += 2) await frame(grid, pit(0, m));
    await frame(grid, pit(0, to));
  };
  function preciseRoad(dist, speed) {
    const s = wrap(dist), i = layout.samples.findIndex(sample => sample.s > s);
    const after = layout.samples[i], before = layout.samples[i - 1];
    return { dist, s, pos: mix(before.p, after.p, (s - before.s) / (after.s - before.s)), speed, pitWork: false };
  }
  const begin = layout.start - 17;
  const exit = Math.max(layout.end - 2, layout.merge - 9) + 4;
  const nearBox = layout.serviceBoxes[1];
  const boxMiddle = pit(0, nearBox.m, 19);
  const bay = [nearBox.x, nearBox.y, nearBox.z];
  const mix = (a, b, ratio) => a.map((x, i) => x + (b[i] - x) * ratio);
  async function intoBox() {
    await route(2, begin, nearBox.m);
    for (let i = 1; i <= 6; i++) await frame(2, { ...boxMiddle, pos: mix(boxMiddle.pos, bay, i / 6) });
  }
  async function holdBox(work, seconds) {
    for (let i = 0; i < seconds * 5; i++) await frame(2, { ...boxMiddle, speed: 0, pitWork: work, pos: bay }, 200);
  }
  async function exitBox() {
    for (let i = 1; i <= 6; i++) await frame(2, { ...boxMiddle, pos: mix(bay, boxMiddle.pos, i / 6) });
    await route(2, nearBox.m + 2, exit);
  }

  try {
    await until(() => room?.mode === "drill", "native runner admission");
    runner.send(JSON.stringify({ t: "drill-ready", count: 3 }));
    await until(() => live().drivers.every(d => d.ready), "ready field");
    command("live-start");
    t = live().startsAt + 700;
    await frame(1, road(35));
    assert(live().canServePenalties);
    sanction(1, "plus5");
    sanction(1, "drive-through");
    sanction(2, "stop-go");
    await until(() => room.pitPenalties?.length === 2, "runner-only pit orders");
    assert.deepEqual(room.pitPenalties.map(({ driver, kind, serving, holdMs }) => [driver, kind, serving, holdMs]),
      [["ai_1", "drive-through", false, 0], ["ai_2", "stop-go", false, 10_000]]);
    assert.equal(live().drivers[0].penaltyS, 5, "existing immediate time penalties remain additive");

    command("live-flag", { flag: "vsc" });
    // Match an explicit drawing of an overtake from drill telemetry on both actual layouts.
    for (let i = 0; i <= 15; i++) {
      field[1] = preciseRoad(409 + 1.7 * i, 61);
      field[2] = preciseRoad(235, 60);
      await frame(1, preciseRoad(400 + 4.2 * i, 151), 100);
    }
    const clue = live().cases.find(row => row.kind === "vsc-pass" && row.detail.overtakerId === "ai_1");
    assert(clue && clue.detail.passedId === "ai_2" && clue.trace.drivers.every(d => d.samples.length > 1));
    assert.equal(room.bulletin, null, "the drill detector stays steward-only");
    command("live-bulletin", { caseId: clue.id });
    await until(() => room?.bulletin?.id && viewerBulletin?.id === room.bulletin.id, "same public notice in the runner and viewer");
    assert.equal(Object.hasOwn(room, "cases"), false);
    assert.equal(Object.hasOwn(room, "activeBulletinCaseId"), false);
    assert.match(room.bulletin.text, /^调查中 · VSC（全场） · AI 01 \/ AI 02$/);
    command("live-bulletin-clear");
    await until(() => room.bulletin === null && viewerBulletin === null, "withdrawal reaches the runner and viewer");
    await route(1, begin, exit);
    assert.equal(decisions(1)[0].status, "pending", "neutral start of a visit cannot serve a penalty");
    command("live-flag", { flag: "green" });
    await frame(3, road(210), 16000);
    await until(() => !live().vsc, "green after VSC");

    await route(1, begin, layout.start + 7);
    assert.equal(decisions(1)[0].status, "serving");
    for (let i = 0; i < 5; i++) await frame(1, pit(0, layout.start + 7, 0), 180);
    await route(1, layout.start + 9, exit);
    assert.equal(decisions(1)[0].issue, "stopped-drive-through");
    await route(1, begin, exit);
    assert.equal(decisions(1)[0].status, "served");
    assert.equal(live().drivers[0].completedPitStops, 0);
    assert.equal(live().drivers[0].penaltyS, 5);

    await intoBox();
    await holdBox(true, 11);
    await exitBox();
    assert.equal(decisions(2)[0].issue, "crew-work");
    assert.equal(decisions(2)[0].status, "pending");
    assert.equal(live().drivers[1].completedPitStops, 0);
    await intoBox();
    await holdBox(undefined, 12);
    assert.notEqual(room.pitPenalties.find(row => row.driver === "ai_2").holdMs, 0, "missing crew telemetry cannot release the box");
    await holdBox(false, 9);
    assert.equal(decisions(2)[0].status, "serving");
    assert.notEqual(room.pitPenalties.find(row => row.driver === "ai_2").holdMs, 0);
    await holdBox(false, 2);
    await until(() => room.pitPenalties.find(row => row.driver === "ai_2")?.holdMs === 0, "continuous quiet ten-second hold");
    assert.equal(decisions(2)[0].status, "serving", "remaining stationary is not proof of exit");
    await exitBox();
    assert.equal(decisions(2)[0].status, "served");
    assert.equal(live().drivers[1].completedPitStops, 0);

    sanction(1, "drive-through");
    await frame(3, road(6 * length + 600), 260_000);
    sanction(3, "drive-through");
    sanction(3, "stop-go");
    assert.deepEqual(decisions(3).map(r => [r.status, r.seconds]), [["post-race", 20], ["post-race", 30]]);
    assert.equal(live().drivers[2].penaltyS, 50);
    await route(1, begin, layout.start + 7);
    command("live-flag", { flag: "red" });
    await frame(1, pit(0, layout.start + 10));
    assert.equal(decisions(1)[1].status, "pending", "red cancels an in-progress physical visit");
    command("live-finish");
    assert.deepEqual(signedArchive.penalties.filter(r => r.driver === "ai_3").map(r => r.seconds), [20, 30]);
    samples.push({ trackId, driveThrough: true, stopGo: true, greenEntryOnly: true, redCancellation: true,
      lastThreeLapConversion: true, noMandatoryStopCredit: true, separateFiveSeconds: true });
  } finally {
    runner.terminate(); viewer.terminate(); relay.close();
    await new Promise(resolve => server.close(resolve));
  }
}
const proof = { ok: true, samples };
if (process.argv[3]) await writeFile(resolve(process.argv[3]), JSON.stringify(proof, null, 2) + "\n");
console.log(JSON.stringify(proof));
