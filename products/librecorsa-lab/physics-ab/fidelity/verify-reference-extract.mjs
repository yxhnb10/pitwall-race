import assert from "node:assert/strict";
import test from "node:test";
import { prepareReference, selectWindows, quantiles } from "./reference-extract.mjs";

const base = Date.parse("2026-10-24T21:00:00Z");
const sample = ([t, speed, brake = 0, gear = 3, throttle = 100]) => ({
  date: new Date(base + t * 1000).toISOString(),
  session_key: 1, driver_number: 12, speed, brake, n_gear: gear, throttle,
});
const lap = { date_start: new Date(base).toISOString(), lap_duration: 20, lap_number: 1, driver_number: 12,
  is_pit_out_lap: false };

test("reference sorting, matching and conflicting timestamp defense", () => {
  const [first, second, last] = [[0, 100], [.2, 110], [.4, 120]].map(sample);
  assert.equal(prepareReference([last, second, first, first, { ...second, speed: 99 }, second], 12, 1).length, 2);
  assert.equal(prepareReference([{ ...first, speed: null }], 12, 1).length, 0);
  assert.throws(() => prepareReference([{ ...first, driver_number: 7 }], 12, 1), /driver/);
});

test("measured phase classification and interpolation", () => {
  const data = [
    [0, 309, 0, 8], [.25, 302, 100, 8, 0], [.5, 268, 100, 7, 0], [.75, 237, 100, 6, 0], [1, 220, 100, 5, 0],
    [1.25, 156, 100, 4, 0], [1.5, 108, 100, 3, 0], [1.75, 104], [2, 117], [2.25, 130], [2.5, 140],
  ].map(sample);
  const windows = selectWindows(prepareReference(data, 12, 1), lap);
  assert.deepEqual(windows.map(r => [r.type, r.deltaSpeedKmh, r.gear]), [
    ["brake", -71.8, 8], ["exit", 26, 3],
  ]);
  data[8].n_gear = 4;
  assert.deepEqual(selectWindows(prepareReference(data, 12, 1), lap).map(r => r.type), ["brake"]);
  data[2].date = data[4].date;
  data[3].date = data[4].date;
  assert.equal(selectWindows(prepareReference(data, 12, 1), lap).length, 0);
});

test("quantiles interpolate without weakening single-sample evidence", () => {
  assert.equal(quantiles([8, 4, 1]).median, 4);
  assert.equal(quantiles([7]).p90, 7);
});
