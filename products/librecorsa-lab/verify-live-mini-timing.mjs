import assert from "node:assert/strict";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";
import { miniTimingFor, miniTimingGap, recordMiniTiming, trackMiniLayout } from "./racewall/live-timing.mjs";

const layouts = loadSafetyLayouts(process.argv[2]);
const results = [];
for (const [id, layout] of Object.entries(layouts)) {
  const profile = trackMiniLayout(layout);
  const length = layout.length;
  const room = { layout, start: { laps: 3 }, redAt: null, flag: "green" };
  const alpha = {}, beta = {}, late = {};
  let t = 0;
  function sample(driver, meters, time, pit = null) {
    const s = ((meters % length) + length) % length;
    const p = layout.samples.find(point => point.s >= s).p;
    driver.motion = { s, pos: p, t: time, pit };
    driver.progress = { distM: meters };
    recordMiniTiming(room, driver, time, time);
  }
  assert.equal(profile.groups.length, 3);
  assert(profile.groups.every(group => group.count >= 2));
  assert.deepEqual(profile.groups.map((_, i) => profile.edgesM[profile.groups.slice(0, i + 1).reduce((n, row) => n + row.count, 0)]),
    layout.sectors.map(sector => sector.endS));
  sample(alpha, -10, ++t);
  sample(beta, -20, t);
  assert.equal(miniTimingFor(room, alpha), null);
  for (let meters = 10; meters < profile.edgesM[1]; meters += 20) {
    t += 400;
    sample(alpha, meters, t);
    sample(beta, meters - 20, t);
    assert(!miniTimingFor(room, alpha).cells.some(Boolean));
  }
  let last = 0;
  for (let meters = Math.floor(profile.edgesM[1]) + 20; meters < profile.edgesM[3]; meters += 20) {
    t += 400;
    sample(alpha, meters, t);
    sample(beta, meters - 20, t);
    last = meters;
  }
  const first = miniTimingFor(room, alpha);
  assert(first.cells[0]?.[0] > 0 && first.cells[1]?.[0] > 0 && first.cells[2] === null);
  assert(Math.abs(miniTimingGap(alpha, beta) - .4) < .02);
  sample(late, profile.edgesM[2] - 5, t);
  sample(late, profile.edgesM[2] + 5, t + 400); // Partial first interval, its opening gate was absent.
  assert(miniTimingFor(room, late).cells.every(cell => cell === null));
  sample(late, profile.edgesM[3] + 5, t + 6000); // Never turn a disconnected section into a split.
  assert(miniTimingFor(room, late).cells.every(cell => cell === null));
  room.flag = "vsc";
  for (let meters = last + 20; meters < length + 40; meters += 20) {
    t += 400;
    sample(alpha, meters, t);
  }
  const next = miniTimingFor(room, alpha);
  assert.equal(next.lap, 2);
  assert(next.cells.every(cell => cell === null));
  assert(next.lastLapMs > 0);
  assert.equal(next.bestLapMs, null, "VSC lap has timing, but does not establish a green lap best");
  results.push({ id, miniSectors: profile.groups.map(g => g.count), lapMs: next.lastLapMs });
}
console.log(JSON.stringify(results));
