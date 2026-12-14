import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "./racewall/control.mjs";
import { managedContactVersion } from "./racewall/contact-sync.mjs";
import { watchCode } from "./racewall/broadcast-feed.mjs";
import { trackMiniLayout } from "./racewall/live-timing.mjs";
import { createRaceRelay } from "./racewall/multiplayer.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const output = process.argv[3];
const wire = createRequire(import.meta.url)(path.join(release, "race-runtime.cjs"));
const layouts = loadSafetyLayouts(path.join(release, "web"));

async function until(fn, label) {
  const end = performance.now() + 6000;
  while (performance.now() < end) {
    const out = fn();
    if (out) return out;
    await delay(8);
  }
  throw Error(`Timed out: ${label}`);
}

async function scenario(trackId, layout, managedSolo) {
  const event = { active: true, revision: 1, code: randomBytes(12).toString("base64url"), preset: {
    ...defaults, trackId, mode: managedSolo ? "solo" : "multiplayer", managedSolo,
    race: { ...defaults.race, opponents: 2, laps: 3, pitStops: 0, aiStart: "warmup" },
  } };
  let clock = Date.now(), seq = 0;
  const relay = createRaceRelay(wire, { now: () => clock, event: () => event, layouts });
  const server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head, new URL(req.url, origin), origin)) socket.destroy();
  });
  const sockets = [], gridNames = ["Alpha", "Bravo", "Charlie"];
  function connect(route, fields) {
    const ws = new wire.WebSocket(origin.replace("http:", "ws:") + route + "?" + new URLSearchParams(fields), { origin });
    const messages = [], memory = new wire.StateInfoMemory(), incoming = [];
    ws.on("error", () => {});
    ws.on("message", (raw, binary) => {
      if (!binary) messages.push(JSON.parse(raw));
      else if (route === "/api/race-session") {
        const decoded = wire.decodeState(raw, memory);
        if (decoded.ok) {
          incoming.push(decoded.packet);
          if (decoded.info) memory.set(decoded.packet.peerId, decoded.info);
        }
      }
    });
    sockets.push(ws);
    return { ws, incoming, messages, send(value) { ws.send(JSON.stringify(value)); } };
  }
  const peer = id => connect("/api/race-session", { event: event.code, peer: id, token: randomBytes(18).toString("hex"),
    v: wire.PROTOCOL_VERSION, pv: managedSolo ? "2" : managedContactVersion });
  const viewer = connect("/api/race-broadcast", { code: watchCode(event), timing: "1" });
  const runner = managedSolo ? peer("peer_ai_runner") : null;
  const humans = managedSolo ? [] : gridNames.map((_, index) => ({ id: `peer_driver${index}`, seat: peer(`peer_driver${index}`) }));
  const drivers = runner ? [runner] : humans.map(d => d.seat);
  const fromRoom = packet => packet.t === (managedSolo ? "drill" : "pitwall");
  const command = action => {
    const live = relay.inspect();
    relay.command({ action, liveRevision: live.revision, raceId: live.raceId }, "Formation QA");
  };
  const wrap = s => (s % layout.length + layout.length) % layout.length;
  const { edgesM } = trackMiniLayout(layout), stations = edgesM.length - 1;
  const road = (offset, speed, lateral = 0, hazard = false) => {
    const s = wrap(offset), right = layout.samples.findIndex(point => point.s >= s);
    const { p, t } = layout.samples[Math.max(right, 0)];
    const a = layout.samples[right - 1], b = layout.samples[right];
    const mix = a && b ? (s - a.s) / (b.s - a.s) : 1;
    const pos = a && b ? a.p.map((x, i) => x + (p[i] - x) * mix) : [...p];
    pos[0] += lateral * t[2]; pos[2] -= lateral * t[0]; pos[1] += .287;
    return { s, speed, pos, forward: [t[0], t[2]], hazard, removed: false };
  };
  let id;
  async function emit(poses, step = 180) {
    clock += step;
    const n = ++seq;
    for (const ws of sockets) if (ws.readyState === 1) ws.pong();
    if (runner) {
      runner.send({ t: "drill-frame", id, nativeFrame: n, cars: poses.map((pose, i) => ({ grid: i + 1,
        id: `ai_${i + 1}`, dist: pose.s, cmp: "soft", ...pose })) });
      runner.send({ t: "drill-ping", at: n });
      await until(() => runner.messages.some(m => m.t === "drill-pong" && m.at === n), "native frame processed");
    } else {
      for (const [i, d] of humans.entries()) {
        const pose = poses[i], [x, z] = pose.forward, yaw = Math.atan2(x, z), ms = pose.speed / 3.6;
        const pkt = { peerId: d.id, name: gridNames[i], driverCode: gridNames[i].slice(0, 3).toUpperCase(), teamColorHex: "#CFFF24",
          vehicle: "lc26", trackId, timestampMs: clock, seq: n, pos: pose.pos,
          quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], linVel: [ms * x, 0, ms * z],
          angVel: [0, pose.hazard ? 1.55 : 0, 0], steerAngle: 0, wheelRPMs: [0, 0, 0, 0], throttle: 0, brake: 0,
          trackS: pose.s, speedKmh: pose.speed, hz: pose.hazard === true,
          race: { id, dist: pose.s, cmp: "soft", fin: null, best: null } };
        d.seat.ws.send(wire.encodeState(pkt, wire.stateInfoJson(pkt)));
      }
      await until(() => humans[0].seat.incoming.some(p => p.peerId === humans[2].id && p.seq === n) &&
        humans[2].seat.incoming.some(p => p.peerId === humans[0].id && p.seq === n), "human poses processed");
    }
  }
  async function expectPanels(s, flag) {
    const i = edgesM.findIndex(edge => edge > s);
    const expected = [{ station: i === 1 ? stations : i - 1, flag }, { station: i, flag: "green" }].sort((a, b) => a.station - b.station);
    assert.deepEqual(relay.inspect().panelSignals, expected);
    assert.equal(relay.inspect().zones[0]?.flag, flag);
    const same = f => JSON.stringify(f?.panelSignals) === JSON.stringify(expected);
    await until(() => viewer.messages.findLast(m => m.type === "timing" && m.phase === "grid" && m.warmupStage === "lap" && same(m)), "Watch warmup entrance and exit panels");
    for (const d of drivers) {
      const direct = await until(() => d.messages.findLast(m => m.t === "pitwall-marshal" && same(m)), "driver compact entrance and exit panels");
      if (managedSolo) assert.equal(direct.zones[0]?.flag, flag, "managed pilot gets local flag along with the panel feed");
      const room = await until(() => d.messages.findLast(m => fromRoom(m) && m.room.warmup?.stage === "lap" && same(m.room))?.room,
        "driver room shows same warmup caution");
      assert.equal(room.zones[0].flag, flag);
    }
    assert.equal(relay.inspect().elapsedMs, 0);
    assert(relay.inspect().drivers.every(d => d.countedLaps === 0 && d.penaltyS === 0 && (d.trackLimits?.strikes ?? 0) === 0));
  }
  async function expectClear(since) {
    assert.deepEqual(relay.inspect().zones, []);
    const isClear = f => f?.serverTime >= since && f?.panelSignals?.length === 0;
    await until(() => viewer.messages.findLast(m => m.type === "timing" && isClear(m)), "Watch clears both panels");
    for (const d of drivers) await until(() => d.messages.findLast(m => m.t === "pitwall-marshal" && isClear(m)), "driver clears both panels");
  }
  try {
    if (runner) {
      await until(() => runner.messages.find(fromRoom), "managed pilot room");
      runner.send({ t: "drill-ready", count: 3 });
    } else for (const [i, d] of humans.entries()) {
      await until(() => d.seat.messages.some(m => m.t === "welcome"), "driver joins");
      d.seat.send({ from: d.id, ctl: { type: "hello", name: gridNames[i], code: gridNames[i].slice(0, 3),
        color: "#CFFF24", proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION } });
      await until(() => d.seat.messages.some(fromRoom), "driver identity confirmed");
      d.seat.send({ from: d.id, ctl: { type: "ready", ready: true } });
    }
    await until(() => relay.inspect().drivers.length === 3 && relay.inspect().drivers.every(d => d.ready), "ready field");
    command("live-start");
    const starting = relay.inspect(); id = starting.raceId;
    const hold = starting.warmup.releaseAt;
    assert.equal(starting.warmup.stage, "hold");
    const grid = layout.grid.slice(0, 3).map(slot => ({ s: slot.s, speed: 0, pos: [slot.x, slot.y, slot.z],
      forward: [Math.sin(slot.yawRad), Math.cos(slot.yawRad)] }));
    const rest = [road(680, 95), road(570, 95)];
    await emit([road(839, 142), ...rest]);
    await emit([{ ...road(844, 20, 0, true), impactSeq: 1, impactMs: 9 }, ...rest]);
    assert.equal(relay.inspect().warmup.stage, "hold");
    assert.deepEqual(relay.inspect().zones, []);
    assert.deepEqual(relay.inspect().panelSignals, []);

    await emit(grid, hold - clock + 180);
    await until(() => relay.inspect().warmup.stage === "lap", "green opens warmup lap");
    for (let i = 0; i < 8; i++) await emit([road(839 + i, 8), ...rest]);
    assert.deepEqual(relay.inspect().zones, [], "a clean car below 20 stays clear on the formation lap");
    await emit([road(837, 140), ...rest]);
    await emit([road(841, 143), ...rest], 80);
    await emit([road(843, 22, 0, true), ...rest], 80);
    await expectPanels(843, "double");
    for (let i = 0; i < 4; i++) await emit([road(847 + 5 * i, 103), ...rest]);
    // Clearing may publish on the first clean sample after 350 ms, one step before the last sample.
    await expectClear(clock - 180);

    await emit([road(943, 140, 15), ...rest], 1000);
    await emit([road(947, 143, 15), ...rest], 80);
    await emit([road(950, 22, 15, true), ...rest], 80);
    await expectPanels(950, "yellow");
    for (let i = 0; i < 4; i++) await emit([road(955 + i * 5, 103, 15), ...rest]);
    await expectClear(clock - 180);

    await emit(grid, 1400);
    for (let travel = 38; travel < layout.length - 22; travel += 38)
      await emit(grid.map(p => road(p.s + travel, 98)), 1400);
    await emit(grid, 1400);
    assert.equal(relay.inspect().warmup.canStart, true);
    command("live-warmup-lights");
    const onLights = relay.inspect().warmup;
    assert.equal(onLights.stage, "lights");
    const stopped = [{ ...grid[0], hazard: true, impactSeq: 2, impactMs: 9 }, ...grid.slice(1)];
    for (let i = 0; i < 5; i++) await emit(stopped, 180);
    assert.equal(relay.inspect().warmup.stage, "lights");
    assert.deepEqual(relay.inspect().zones, []);
    assert.deepEqual(relay.inspect().panelSignals, []);
    assert(relay.inspect().drivers.every(d => d.countedLaps === 0 && d.penaltyS === 0 && (d.trackLimits?.strikes ?? 0) === 0));
    await until(() => viewer.messages.findLast(m => m.type === "timing" && m.warmupStage === "lights" && m.panelSignals?.length === 0), "Watch does not overlap grid lights and warmup caution");
    return { trackId, mode: managedSolo ? "managed-solo" : "multiplayer", holdStayedDark: true,
      doubleOnRoad: true, singleOffRoad: true, nextPanelGreen: true, clearedOnMovingRecovery: true,
      matchedDriverAndWatch: true, cleanWarmupBelow20StaysClear: true, lightsStayClean: true, noPenaltiesOrCountedLaps: true };
  } finally {
    for (const ws of sockets) ws.terminate();
    relay.close();
    await new Promise(done => server.close(done));
  }
}

const cases = await Promise.all(Object.entries(layouts).flatMap(([trackId, layout]) =>
  [false, true].map(mode => scenario(trackId, layout, mode))));
const result = { ok: true, source: "actual loopback WebSocket", cases };
if (output) await writeFile(output, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
