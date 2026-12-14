import assert from "node:assert/strict";
import test from "node:test";
import { createRaceLineLedger } from "./race-line-ledger.mjs";
import { restartRows } from "./race-safety.mjs";
import { tyreUseSample, tyreUseStatus } from "./tyre-use.mjs";
import { beginPracticeReturn, observePracticeReturn } from "./practice-finish.mjs";

const layout = { length: 1000, end: 350, sectors: [{ endS: 320 }, { endS: 700 }, { endS: 1000 }] };
const field = ["A", "B"];
function wire(ledger, id, distance, t, extras = {}) {
  return ledger.observe({ id, motion: { s: (distance % 1000 + 1000) % 1000, t, pit: null, ...extras },
    distance, clock: t, road: true, flag: "green", active: () => field });
}

test("freeze physical order at red and keep the exact penultimate race lap", () => {
  const book = createRaceLineLedger(layout, field, { sc1: 900, sc2: 120 });
  for (let m = 0; m <= 2100; m += 50) {
    wire(book, "A", m - 80, m * 20);
    wire(book, "B", m, m * 20 + 20);
  }
  const red = book.red(field, 42020);
  assert.deepEqual(red.order, ["B", "A"]);
  assert.equal(red.countback.redLap, 3);
  assert.equal(red.countback.lap, 1);
  assert.equal(red.countback.available, true);
  assert.equal(red.countback.result.rows[0].id, "B");
  assert.equal(red.countback.result.rows[0].dist, 1000);
  wire(book, "A", 2100, 42200, { pit: 100 });
  assert.equal(red.countback.result.rows[0].dist, 1000);
});

test("a missing driver and unbracketed crossings leave no automatic historical classification", () => {
  const book = createRaceLineLedger(layout, field);
  wire(book, "A", 958, 100);
  wire(book, "A", 1010, 700);
  wire(book, "A", 1978, 20700);
  wire(book, "A", 2010, 21300);
  const red = book.red(field, 21300);
  assert.equal(red.countback.lap, 1);
  assert.equal(red.countback.available, false);
  assert.deepEqual(red.order, field);
});

test("parking positions stay fixed when the grid applies a different restart order", () => {
  const room = { layout, restart: { stage: "return", order: ["A", "B"], lineup: ["B", "A"] } };
  const cars = [
    { id: "A", motion: { t: 1, s: 0, pit: 338, speed: 0 } },
    { id: "B", motion: { t: 1, s: 0, pit: 330, speed: 0 } },
  ];
  assert.deepEqual(restartRows(room, cars, 1).map(d => [d.order, d.target, d.parked]), [[1, 338, true], [2, 330, true]]);
  room.restart.stage = "formation";
  assert.deepEqual(restartRows(room, cars, 1).map(d => [d.order, d.target, d.parked]), [[2, 338, true], [1, 330, true]]);
});

test("only tyres seen rolling on track count, and rain qualifies for the wet exception", () => {
  const driver = {}, rule = { mandatoryCompound: "medium" };
  const stint = (compound, t, road) => {
    for (let i = 0; i <= 4; i++) tyreUseSample(driver, compound, { t: t + 300 * i, pos: [i * 9, 0, 0] }, road);
  };
  stint("soft", 0, true);
  stint("medium", 1800, false);
  assert.deepEqual(tyreUseStatus(driver, rule, true).dry, ["soft"]);
  assert.equal(tyreUseStatus(driver, rule, true).status, "insufficient");
  stint("hard", 3500, true);
  assert.equal(tyreUseStatus(driver, rule, true).status, "insufficient");
  stint("medium", 5200, true);
  assert.equal(tyreUseStatus(driver, rule).status, "compliant");
  const wet = {};
  for (let i = 0; i <= 4; i++) tyreUseSample(wet, "intermediate", { t: 300 * i, pos: [i * 9, 0, 0] }, true);
  assert.equal(tyreUseStatus(wet, rule, true).status, "compliant");
  assert.equal(tyreUseStatus({}, rule, true).status, "unverified");
});

test("practice second crossing requires a genuine new lap and a road crossing", () => {
  const make = (s, t, pit = null) => ({ s, t, pit, pos: [s < 500 ? s : s - 1000, 0, 0] });
  const state = beginPracticeReturn(make(7, 10));
  observePracticeReturn(state, make(997, 500), 1000, true);
  assert.equal(observePracticeReturn(state, make(7, 1000), 1000, true), null);
  let t = 1000;
  for (let s = 32; s < 1000; s += 25) {
    t += 600;
    observePracticeReturn(state, make(s, t), 1000, true);
  }
  assert.equal(observePracticeReturn(state, make(6, t + 600, 200), 1000, false), null);
  observePracticeReturn(state, make(996, t + 1100), 1000, true);
  assert(Number.isFinite(observePracticeReturn(state, make(10, t + 1600), 1000, true)));
});
