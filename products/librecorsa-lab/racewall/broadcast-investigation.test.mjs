import assert from "node:assert/strict";
import test from "node:test";
import { createInvestigationTicker } from "./broadcast-investigation.mjs";

const epoch = 1_800_000_000_000;
const frame = (id = "first", delay = 0, receivedAt = 100, issued = 0, lifespan = 12_000) => ({
  bulletin: { id, kind: "investigation", text: "调查中 · MS01 区段 · A01 / A02", startedAt: epoch + issued, expiresAt: epoch + issued + lifespan },
  serverTime: epoch + issued + delay, receivedAt,
});

test("legacy 12-second clock and duplicate frames can never extend the five-second window", () => {
  const read = createInvestigationTicker();
  assert.equal(read(frame(), 100).endsAt, 5_100);
  assert.equal(read(frame("first", 0, 4_900), 4_900).endsAt, 5_100);
  assert.equal(read(frame(), 5_099).id, "first");
  assert.equal(read(frame(), 5_100), null);
  assert.equal(read(frame("first", 20, 8_000), 8_000), null);
});

test("late join sees only the remaining time and can never start an expired bulletin", () => {
  const read = createInvestigationTicker();
  assert.equal(read(frame("first", 4_700), 100).endsAt, 400);
  assert.equal(read(frame("first", 4_700), 400), null);
  assert.equal(createInvestigationTicker()(frame("first", 5_000), 100), null);
});

test("withdrawal and reconnect cannot replay the same publication, while a fresh publication can show", () => {
  const read = createInvestigationTicker();
  assert.equal(read(frame(), 100).id, "first");
  assert.equal(read(null, 200), null);
  assert.equal(read(frame("first", 250, 350), 350), null);
  assert.equal(read(frame("second", 0, 1_000, 900), 1_000).endsAt, 6_000);
  assert.equal(read(frame("first", 0, 1_001), 1_001).id, "second");
  assert.equal(read(frame("second", 5_000, 6_000, 900), 6_000), null);
});

test("early authoritative expiry is honored and malformed messages are refused", () => {
  const read = createInvestigationTicker();
  assert.equal(read(frame("short", 0, 0, 0, 700), 0).endsAt, 700);
  assert.equal(read(frame("short", 0, 0, 0, 700), 700), null);
  assert.equal(read({ ...frame("fake", 0, 701, 701), serverTime: NaN }, 701), null);
  assert.equal(read(frame("next", 5, 710, 705, 5_000), 710).endsAt, 5_705);
});
