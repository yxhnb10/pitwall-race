import assert from "node:assert/strict";
import test from "node:test";
import { hasMarshalPanelPhase, marshalFeedMaxAgeMs, MarshalPanelInbox, readMarshalPanelFeed } from "./marshal-panel-feed.ts";

const trackId = "rwanda_official", raceId = "abCd01xyz", epoch = 1800000000000;
const blue = { station: 1, flag: "blue", carNumber: "003", driver: "peer_test_A" };
const data = (props = {}) => ({ trackId, raceId, serverTime: epoch, panelSignals: [blue], allGreenUntil: null, ...props });

test("plain flags, reserved formats, exact blue digits, and finite bounds", () => {
  const list = [blue, { station: 2, flag: "double", carNumber: "999", privateNote: "stripped" },
    { station: 3, flag: "ss" }, { station: 4, flag: "rs" }];
  const f = readMarshalPanelFeed(data({ panelSignals: list }), 100);
  assert.deepEqual(f, { ...data({ panelSignals: [blue, { station: 2, flag: "double" }, ...list.slice(2)] }), receivedAt: 100 });
  assert.equal(f.panelSignals[0].carNumber, "003");
  assert.equal(readMarshalPanelFeed(data({ panelSignals: [{ ...blue, carNumber: "03" }] }), 100).panelSignals[0].carNumber, "03");
  for (const invalid of [3, "", "001", "017", " 003", null, "0003"]) {
    assert.equal(readMarshalPanelFeed(data({ panelSignals: [{ ...blue, carNumber: invalid }] }), 100), null);
  }
  for (const bad of [
    { trackId: "/wrong" }, { raceId: null }, { serverTime: NaN }, { allGreenUntil: epoch + 30_001 },
    { panelSignals: [{ ...blue, station: 61 }] }, { panelSignals: [blue, { ...blue, flag: "red" }] },
    { panelSignals: [{ station: 1, flag: "unknown" }] }, { panelSignals: [{ ...blue, driver: "a b" }] },
  ]) assert.equal(readMarshalPanelFeed(data(bad), 100), null);
});

test("compact and full-frame ordering, track/race isolation, explicit empty, and reconnect discard", () => {
  const box = new MarshalPanelInbox();
  const a = readMarshalPanelFeed(data(), 100);
  assert(box.accept(a, trackId, raceId, epoch + 55));
  assert.equal(box.current(trackId, 300, raceId), a);
  assert.equal(box.current("rwanda_official_short", 300, raceId), null);
  assert.equal(box.current(trackId, 300, "nextRace"), null);
  assert.equal(box.accept(readMarshalPanelFeed(data({ raceId: "other" }), 125), trackId, raceId), false);
  assert.equal(box.accept(readMarshalPanelFeed(data({ serverTime: epoch - 1 }), 125), trackId, raceId), false);
  const dark = readMarshalPanelFeed(data({ serverTime: epoch + 200, panelSignals: [] }), 310);
  assert(box.accept(dark, trackId, raceId, epoch + 205));
  assert.deepEqual(box.current(trackId, 320, raceId).panelSignals, []);
  box.clear();
  assert.equal(box.current(trackId, 320, raceId), null);
  assert(box.accept(readMarshalPanelFeed(data({ raceId: "nextRace" }), 350), trackId, "nextRace"));
  assert.equal(box.current(trackId, 400, raceId), null);
});

test("a silent or delayed transport cannot leave an old warning light on", () => {
  const box = new MarshalPanelInbox();
  const base = data({ panelSignals: [{ station: 2, flag: "yellow" }] });
  const a = readMarshalPanelFeed(base, 400);
  assert.equal(box.accept(a, trackId, raceId, epoch - 451), false);
  assert.equal(box.accept(a, trackId, raceId, epoch + marshalFeedMaxAgeMs), false);
  assert(box.accept(a, trackId, raceId, epoch + 300));
  assert(box.accept(readMarshalPanelFeed(base, 1000), trackId, raceId, epoch + 900), "duplicate snapshots can arrive during the same host tick");
  assert(box.current(trackId, 400 + marshalFeedMaxAgeMs - 301, raceId));
  assert.equal(box.current(trackId, 400 + marshalFeedMaxAgeMs - 300, raceId), null,
    "neither delay nor duplicate reception can extend the real deadline");
});

test("global green expiry is independent of continued SC, and disables stale green without hiding genuine cautions", () => {
  const box = new MarshalPanelInbox(), mixed = [blue, { station: 2, flag: "green" }, { station: 3, flag: "double" }];
  const f = readMarshalPanelFeed(data({ allGreenUntil: epoch + 200, panelSignals: mixed }), 120);
  assert(box.accept(f, trackId, raceId, epoch + 35));
  assert.equal(box.current(trackId, 284, raceId), f);
  const after = box.current(trackId, 285, raceId);
  assert.deepEqual(after.panelSignals, [mixed[0], mixed[2]]);
  assert.equal(after.allGreenUntil, null);
  assert.equal(box.current(trackId, 300, raceId), after, "same sanitized result is reused each render frame");
  const restored = readMarshalPanelFeed(data({ serverTime: epoch + 300, panelSignals: mixed.slice(1) }), 410);
  assert(box.accept(restored, trackId, raceId));
  assert.deepEqual(box.current(trackId, 420, raceId).panelSignals, mixed.slice(1), "ongoing local greens come from the new authority");
});

test("grid and finished green are dark; active and paused finished red frames can light", () => {
  assert.equal(hasMarshalPanelPhase("grid", "red"), false);
  assert.equal(hasMarshalPanelPhase("grid", "green", "hold"), false);
  assert.equal(hasMarshalPanelPhase("grid", "green", "lap"), true);
  assert.equal(hasMarshalPanelPhase("grid", "green", "lights"), false);
  assert.equal(hasMarshalPanelPhase("grid", "red", "lap"), false);
  assert.equal(hasMarshalPanelPhase("lobby", "green"), false);
  assert.equal(hasMarshalPanelPhase("finished", "green"), false);
  assert.equal(hasMarshalPanelPhase("finished", "sc"), false);
  assert.equal(hasMarshalPanelPhase("finished", "red"), true);
  assert.equal(hasMarshalPanelPhase("racing", "red"), true);
  assert.equal(hasMarshalPanelPhase("racing", "green"), true);
});
