import assert from "node:assert/strict";
import { test } from "node:test";
import { broadcastPoseTimestamp, encodeView } from "./broadcast-feed.mjs";
import { SpectatorPlayout, spectatorRoadContact } from "./spectator-motion.ts";

test("spectator pose packets preserve sender spacing through uneven server arrival", () => {
  const driver = {};
  const captured = [];
  const wire = { stateInfoJson: () => "", encodeState: packet => (captured.push(packet), Uint8Array.of(1)) };
  const room = { drivers: new Map([["car", driver]]) };
  for (const [source, arrival] of [[121, 10_000], [181, 10_083], [241, 10_102], [301, 10_197]]) {
    driver.viewPacket = { timestampMs: source, sendDelayMs: 12 };
    driver.viewAt = arrival;
    assert.equal(encodeView(wire, room, arrival).length, 3);
  }
  assert.deepEqual(captured.map(p => p.timestampMs), [10_000, 10_060, 10_120, 10_180]);
  assert(captured.every(p => p.sendDelayMs === 0));
  assert.equal(driver.viewPacket.timestampMs, 301, "the pose source is untouched");
  assert.equal(driver.viewAt, 10_197, "authoritative server receipt is untouched");
  room.viewKeyframe = true;
  encodeView(wire, room, 10_217);
  assert.equal(captured.at(-1).timestampMs, 10_180, "repeating a keyframe must not advance the car clock");
});

test("spectator pose clock rebases sender resets and implausible clock steps", () => {
  const d = { viewPacket: { timestampMs: 1000 }, viewAt: 5000 };
  assert.equal(broadcastPoseTimestamp(d), 5000);
  d.viewPacket.timestampMs = 40; d.viewAt = 5090;
  assert.equal(broadcastPoseTimestamp(d), 5090);
  d.viewPacket.timestampMs = 3e7; d.viewAt = 5150;
  assert.equal(broadcastPoseTimestamp(d), 5150);
  d.viewPacket.timestampMs += 60; d.viewAt = 5220;
  assert.equal(broadcastPoseTimestamp(d), 5210);
});

test("jitter adaptation keeps playout monotonic and near real time without extrapolating", () => {
  const p = new SpectatorPlayout();
  assert.equal(p.read(1000, 600, 950, 65), 770);
  let then = 770;
  for (let i = 1; i < 40; i++) {
    const now = 1000 + i * 16, stamp = p.read(now, now - 400, now - 50, i < 15 ? 170 : 65);
    assert(stamp - then >= 16 * .92 - 1e-8 && stamp - then <= 16 * 1.08 + 1e-8);
    then = stamp;
  }
  assert.equal(p.read(2000, 1300, 1630, 65), 1630);
  assert.equal(p.read(2300, 1300, 1630, 65), 1630, "no motion without a known newer pose");
  assert.equal(p.read(4000, 3920, 4000, 65), 3920, "a replenished buffer starts at a known frame");
});

test("ground seating only accepts an upright pose near the native road plane", () => {
  assert(spectatorRoadContact(-.2, .96, .1));
  assert(spectatorRoadContact(.035, .85, -.8));
  assert(!spectatorRoadContact(.21, .99, .1));
  assert(!spectatorRoadContact(.04, .99, 3.5));
  assert(!spectatorRoadContact(.02, .35, .1));
  assert(!spectatorRoadContact(-.7, .99, .1));
  assert(!spectatorRoadContact(NaN, 1, 0));
});
