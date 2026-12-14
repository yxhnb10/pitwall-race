import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function proveBluePanel({ victim, attacker, view, relay, wire, track, trackMiniLayout, until,
  release, victimNumber, attackerNumber, clock, advance, privateIds }) {
  const control = (p, msg) => p.ws.send(JSON.stringify({ from: p.id, ctl: msg }));
  const room = p => p.state.findLast(s => s.t === "pitwall")?.room;
  await until(() => attacker.state.some(s => s.t === "welcome"), `authenticated #${attackerNumber} driver's welcome`);
  control(attacker, { type: "hello", name: "Untrusted Name", code: "TST", color: "#DDEEFF",
    proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION });
  await until(() => relay.inspect().drivers.some(d => d.carNumber === attackerNumber), `distinct #${attackerNumber} on official roster`);
  for (const p of [victim, attacker]) control(p, { type: "ready", ready: true });
  await until(() => relay.inspect().drivers.length === 2 && relay.inspect().drivers.every(d => d.ready), "both drivers ready");
  const command = action => {
    const { revision: liveRevision, raceId } = relay.inspect();
    return relay.command({ action, liveRevision, raceId }, "Loopback test steward");
  };
  command("live-start");
  const raceId = relay.inspect().raceId, length = track.length;
  const wrap = s => ((s % length) + length) % length, samples = track.samples;
  const grid = await until(() => victim.state.findLast(s => s.ctl?.type === "lobby" && s.ctl.lobby?.race?.id === raceId)?.ctl.lobby.race.grid,
    "official physical grid");
  let seq = 0;
  const proofFrames = [];
  function road(distance, speed, side = 0) {
    const s = wrap(distance), i = samples.findIndex(p => p.s > s);
    const a = i < 0 ? samples.at(-1) : samples[Math.max(i - 1, 0)], b = i < 0 ? { ...samples[0], s: length } : samples[i];
    const f = (s - a.s) / Math.max(1, b.s - a.s), pos = a.p.map((v, j) => v + (b.p[j] - v) * f);
    const yaw = Math.atan2(b.p[0] - a.p[0], b.p[2] - a.p[2]);
    pos[0] += side * Math.cos(yaw);
    pos[2] -= side * Math.sin(yaw);
    return { distance, s, speed, yaw, pos };
  }
  const parked = p => {
    const { s, x, y, z, yawRad } = track.grid[grid.indexOf(p.id)];
    return { distance: s - length, s, speed: 0, yaw: yawRad, pos: [x, y, z] };
  };
  const startVictim = parked(victim), startAttacker = parked(attacker);
  async function sample(dt, slow, quick) {
    // This fixture advances host time much faster than elapsed wall time.
    // Keep the actual spectator heartbeat live while crossing those clock steps.
    if (view.ws.readyState === 1) view.ws.pong();
    advance(dt);
    const marker = ++seq;
    for (const [p, { pos, yaw, s, distance, speed }] of [[victim, slow], [attacker, quick]]) {
      const mps = speed / 3.6, quat = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
      const packet = { peerId: p.id, name: "Untrusted", driverCode: "BAD", carNumber: "999", teamColorHex: "#CCCCCC",
        vehicle: "lc26", trackId: track.id, seq: marker, timestampMs: clock(), pos, quat, speedKmh: speed, trackS: s,
        linVel: [Math.sin(yaw) * mps, 0, Math.cos(yaw) * mps], angVel: [0, 0, 0], steerAngle: 0,
        wheelRPMs: [0, 0, 0, 0], throttle: .6, brake: 0, race: { id: raceId, dist: distance, fin: null, best: null } };
      p.ws.send(wire.encodeState(packet, wire.stateInfoJson(packet)));
      control(p, { type: "ping", t0: marker });
    }
    await until(() => [victim, attacker].every(p => p.state.some(s => s.ctl?.type === "pong" && s.ctl.t0 === marker)),
      `accepted telemetry frame ${marker}`, 3);
  }
  await sample(relay.inspect().warmup.releaseAt - clock(), startVictim, startAttacker);
  for (let n = 38; n < length - 22; n += 38) {
    await sample(1400, { ...road(startVictim.s + n, 100), distance: n }, { ...road(startAttacker.s + n, 100), distance: n });
  }
  await sample(1400, startVictim, startAttacker);
  await until(() => relay.inspect().warmup.canStart, "both numbered cars complete formation lap");
  command("live-warmup-lights");
  while (relay.inspect().phase !== "racing") await sample(1000, startVictim, startAttacker);

  const flag = p => room(p)?.drivers.find(row => row.id === p.id)?.blueFlag;
  const timing = () => view.state.findLast(frame => frame.type === "timing");
  function capture(frame) {
    assert.equal(frame.trackId, track.id);
    assert.equal(frame.phase, "racing");
    assert(Number.isFinite(frame.serverTime));
    assert(Array.isArray(frame.bluePanels));
    const bluePanels = frame.bluePanels.map(({ station, carNumber, driver }) => ({ station, carNumber, driver }));
    proofFrames.push({ type: "timing", trackId: frame.trackId, phase: frame.phase, flag: frame.flag, serverTime: frame.serverTime, bluePanels });
  }
  const empty = await until(() => timing()?.phase === "racing" && timing()?.bluePanels?.length === 0 && timing(), "clear racing timing baseline")
    .catch(error => { throw Error(`${error.message}, spectator state=${view.ws.readyState}, last phase=${timing()?.phase}`); });
  capture(empty);

  // The fast car actually travels one more lap. Both cars stay above the
  // slow-car yellow threshold and use the real authored centreline.
  const tail = 2500, gap = 55;
  for (let i = 1; i <= 120; i++) {
    const f = i / 120;
    await sample(950, road(startVictim.distance + (tail - startVictim.distance) * f, 80),
      road(startAttacker.distance + (length + tail - gap - startAttacker.distance) * f, 267));
  }
  const pair = (s, dt = 145, gapM = gap, side = 0) => sample(dt, road(s, 216), road(length + s - gapM, 216, side));
  await pair(tail + 4);
  await until(() => flag(attacker)?.role === "lapping" && flag(victim)?.role === "lapped", "both registered drivers get blue flags");
  assert.equal(flag(attacker).peer, victim.id);
  assert.equal(flag(victim).peer, attacker.id);
  assert.equal(flag(attacker).lappedCarNumber, victimNumber);
  assert.equal(flag(victim).lappedCarNumber, victimNumber);
  const active = await until(() => timing()?.bluePanels?.some(p => p.driver === victim.id) && timing(), "live numbered blue panel");
  const panel = active.bluePanels.find(p => p.driver === victim.id);
  assert(Number.isSafeInteger(panel.station) && panel.station > 0);
  assert.equal(panel.carNumber, victimNumber);
  assert.equal(active.drivers.find(d => d.id === victim.id).blueFlag.lappedCarNumber, victimNumber);
  assert.equal(active.drivers.find(d => d.id === attacker.id).blueFlag.lappedCarNumber, victimNumber);
  assert(privateIds.every(id => !JSON.stringify(active).includes(id)));
  capture(active);

  let s = tail + 4;
  const edges = trackMiniLayout(track).edgesM.filter(edge => edge > s).slice(0, 6);
  assert.equal(edges.length, 6);
  const sums = [];
  for (const [i, edge] of edges.entries()) {
    for (let m = s + 30; m < edge - 6; m += 30) await pair(m, 540);
    await pair(edge - 6, 540);
    await delay(150);
    s = edge + 6;
    await pair(s, 190);
    const count = Math.min(i + 1, 5);
    await until(() => flag(attacker)?.passedGates === count && flag(victim)?.passedGates === count,
      `registered victim gate ${count}`);
    assert.equal(flag(victim).lappedCarNumber, victimNumber);
    assert.equal(relay.inspect().drivers.find(d => d.id === victim.id).penaltyS, i >= 4 ? 5 : 0);
    sums.push(relay.inspect().penalties.filter(p => p.driver === victim.id).length);
  }
  assert.deepEqual(sums, [0, 0, 0, 0, 1, 1]);
  for (let i = 1; i <= 13; i++) await pair(s + i * 8, 190, gap - i * 5, Math.min(2.7, i * .4));
  await until(() => !flag(victim) && !flag(attacker), "numbered blue prompts clear after physical pass");
  const clear = await until(() => timing()?.serverTime > active.serverTime && timing()?.bluePanels?.length === 0 && timing(),
    "numbered panel clears from actual spectator feed");
  capture(clear);
  assert.equal(relay.inspect().penalties.filter(p => p.driver === victim.id && p.kind === "plus5").length, 1);
  const replayFile = path.join(release, "blue-panel-authoritative-replay.json");
  writeFileSync(replayFile, JSON.stringify({ schemaVersion: 1, source: "actual authenticated localhost WebSocket timing feed", frames: proofFrames }, null, 2) + "\n");
  return { lappedCarNumber: victimNumber, bothDriverRoles: true, broadcastSameNumber: true, station: panel.station,
    clearedAfterPass: true, penaltyTriggeredOnceOnFifthGate: true, replayFile };
}
