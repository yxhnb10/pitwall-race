import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { resolveMarshalPanels } from "./race-safety.mjs";

const { layouts } = JSON.parse(readFileSync(new URL("./guardrail-panel-sites.json", import.meta.url), "utf8"));
const zone = (id, flag = "yellow") => ({ id, flag });
const toMap = signals => new Map(signals.map(({ station, flag }) => [station, flag]));

test("each surveyed circuit gives caution at minisector entrance and green on exit", () => {
  for (const [track, { stations }] of Object.entries(layouts)) {
    const count = stations.length, end = stations.at(-1)[0];
    for (const id of [1, 2, count - 1, count]) {
      const signals = resolveMarshalPanels(count, { flag: "green", zones: [zone(id)] });
      const warning = signals.find(signal => signal.flag === "yellow"), clear = signals.find(signal => signal.flag === "green");
      assert.equal(signals.length, 2, track);
      assert.equal(stations[warning.station - 1][0] % end, id === 1 ? 0 : stations[id - 2][0], track);
      assert.equal(stations[clear.station - 1][0], stations[id - 1][0], track);
    }
  }
});

test("the boundary between contiguous hazards keeps caution, including start-line wrap", () => {
  const count = 25;
  const ordinary = toMap(resolveMarshalPanels(count, { flag: "green", zones: [zone(2), zone(3, "double")] }));
  assert.deepEqual(ordinary, new Map([[1, "yellow"], [2, "double"], [3, "green"]]));
  const wrapped = toMap(resolveMarshalPanels(count, { flag: "green", zones: [zone(count), zone(1, "double")] }));
  assert.deepEqual(wrapped, new Map([[1, "green"], [count - 1, "yellow"], [count, "double"]]));
});

test("global flags retain priority and independently numbered blue flags are not shifted", () => {
  const count = 25, zones = [zone(1, "double")];
  for (const flag of ["red", "ss", "rs", "vsc", "sc"]) {
    const signals = resolveMarshalPanels(count, { flag, zones, allGreen: true });
    assert.equal(signals.length, count);
    assert(signals.every(signal => signal.flag === flag));
  }
  const coast = toMap(resolveMarshalPanels(count, { flag: "sc", zones, allGreen: true, scEntered: true }));
  assert.equal(coast.get(count), "double");
  assert.equal(coast.get(1), "green");
  const separated = resolveMarshalPanels(count, { flag: "green", zones,
    blue: [{ station: 10, carNumber: "003", driver: "example" }] });
  assert.deepEqual(separated.find(signal => signal.flag === "blue"),
    { station: 10, carNumber: "003", driver: "example", flag: "blue" });
});
