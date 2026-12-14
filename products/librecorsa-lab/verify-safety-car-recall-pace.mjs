import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { issueSafetyCar, observeSafetyCar, safetyCarStatus, tickSafetyCar } from "./racewall/safety-car.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const release = path.resolve(process.argv[2]);
const layouts = loadSafetyLayouts(path.join(release, "web"));
const exactPit80 = process.argv.includes("--pit-80");
const reportFile = process.argv.slice(3).find(arg => !arg.startsWith("--"));
const bounded = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const rounded = x => Number(x.toFixed(2));
const cases = {};

for (const [trackId, layout] of Object.entries(layouts)) {
  const { length, samples, entryS, pitKmh } = layout;
  if (exactPit80) {
    assert.equal(pitKmh, 80, `${trackId}: the published pit lane sets 80 km/h`);
    assert(layout.whiteLines, `${trackId}: the update preserves official white-line calibration`);
  }
  const wrap = s => ((s % length) + length) % length;
  const road = m => {
    const s = wrap(m);
    let lo = 0, hi = samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (samples[mid].s <= s) lo = mid + 1; else hi = mid;
    }
    const a = samples[Math.max(0, lo - 1)], b = samples[lo % samples.length];
    const x = wrap(s - a.s) / wrap(b.s - a.s);
    return { s, pos: a.p.map((p, i) => p + (b.p[i] - p) * x), kmh: a.v + (b.v - a.v) * x };
  };
  // Begin just after pit entry so the exercise contains a representative in-lap.
  const startFrom = length + entryS + 78, enterAt = 2 * length + entryS;
  const dt = .1, collectSpeedMs = 90 / 3.6;
  let beforeS = startFrom, beforeSpeed = collectSpeedMs, beforeTicks = 0;
  for (; beforeS < enterAt && beforeTicks < 6000; beforeTicks++) {
    const curve = Math.min(road(beforeS).kmh, road(beforeS + beforeSpeed * 1.6).kmh);
    const paceMs = bounded(curve * .52, 65, 130) / 3.6;
    const target = Math.min(paceMs, Math.sqrt((pitKmh / 3.6) ** 2 + 2 * 5.4 * (enterAt - beforeS)));
    beforeSpeed += bounded(target - beforeSpeed, -5.4 * dt, 2.8 * dt);
    beforeS += beforeSpeed * dt;
  }

  const ids = Array.from({ length: 24 }, (_, i) => `ai_${i + 1}`);
  const cars = ids.map((id, i) => ({ id, m: startFrom - 22 - i * 22, speedMs: collectSpeedMs }));
  const room = { layout, length, drill: true, runner: { ws: { readyState: 1 } }, flag: "green", outAt: 0,
    book: { final: false, reports: {}, firstFinishMs: null }, start: { grid: ids, laps: 12 },
    drivers: new Map(cars.map(car => [car.id, car])) };
  const start = 100_000;
  let t = start, firstEntryAt, firstGreenAt, peak = 0, minimumBeforeEntry = Infinity, pitPeak = 0, highSpeedGuidance = false, maxBrake = 0;
  const publish = () => {
    for (const car of cars) {
      const { s, pos } = road(car.m);
      car.motion = { s, pos, pit: null, speed: car.speedMs * 3.6, t };
      car.progress = { laps: Math.floor(car.m / length), distM: car.m };
      observeSafetyCar(room, car);
    }
  };
  publish();
  issueSafetyCar(room, "deploy", t);
  // The preserved catch test exercises merge and collection separately.
  Object.assign(room.sc, { phase: "queued", route: "track", roadM: startFrom, speed: collectSpeedMs, order: ids });
  issueSafetyCar(room, "in-this-lap", t);
  assert.equal(room.sc.pitAt, enterAt);
  let speedWas = collectSpeedMs;
  for (let i = 0; i < 5600 && room.sc; i++) {
    const state = room.sc;
    const status = safetyCarStatus(room, t);
    const targets = new Map(status.drivers.map(row => [row.id, row]));
    if (state.route === "track") {
      peak = Math.max(peak, state.speed * 3.6);
      for (const car of cars) minimumBeforeEntry = Math.min(minimumBeforeEntry, state.roadM - car.m);
      highSpeedGuidance ||= [...targets.values()].slice(1).some(row => row.state === "hold" && row.targetKmh > 180);
      maxBrake = Math.max(maxBrake, (speedWas - state.speed) / dt);
      assert.equal(room.flag, "sc");
      assert(status.drivers.every(row => !row.cleared), "the on-track safety car never releases anyone");
    } else {
      firstEntryAt ??= t;
      pitPeak = Math.max(pitPeak, state.speed * 3.6);
      if (state.pitM < layout.start) assert.equal(room.flag, "sc", "phase stays protected until the existing pit threshold");
    }
    if (room.flag === "green") {
      firstGreenAt ??= t;
      assert(state.pitM >= layout.start && cars[0].m >= 3 * length, "green follows both physical events");
    }
    speedWas = state.speed;
    for (const car of cars) {
      const targetsKmh = targets.get(car.id)?.targetKmh ?? road(car.m).kmh;
      const before = car.speedMs;
      car.speedMs += bounded((targetsKmh / 3.6 - before) * 2, -7.2, 3.8) * dt;
      car.m += (before + car.speedMs) * .5 * dt;
    }
    t += dt * 1000;
    publish();
    tickSafetyCar(room, t);
  }
  const beforeTime = beforeTicks * dt, afterTime = (firstEntryAt - start) / 1000;
  assert(firstGreenAt > firstEntryAt && room.sc === null && room.flag === "green", `${trackId} completes the restart`);
  assert(peak > 210 && peak < 285, `${trackId} race pace: ${peak}`);
  assert(afterTime < beforeTime * .80, `${trackId} old ${beforeTime}s, new ${afterTime}s`);
  assert(highSpeedGuidance, `${trackId} the train keeps useful guidance past the old 160 km/h ceiling`);
  assert(minimumBeforeEntry > 0, `${trackId} smallest physical gap ${minimumBeforeEntry}`);
  assert(pitPeak <= pitKmh + .01, `${trackId} exceeded the ${pitKmh} km/h pit limit: ${pitPeak}`);
  if (exactPit80) assert(pitPeak >= 79.9, `${trackId} must exercise the new cap: ${pitPeak}`);
  assert(maxBrake <= 5.400001, `${trackId} exceeded the physical braking envelope: ${maxBrake}`);
  cases[trackId] = { fieldSize: cars.length, previousSeconds: rounded(beforeTime), recallSeconds: rounded(afterTime),
    maximumTrackKmh: rounded(peak), maximumPitKmh: rounded(pitPeak), pitLimitKmh: pitKmh,
    whiteLineProfileVerified: Boolean(layout.whiteLines), minimumGapM: rounded(minimumBeforeEntry),
    highSpeedGuidance, firstGreenAfterEntryS: rounded((firstGreenAt - firstEntryAt) / 1000) };
}
const proof = { ok: true, cases };
if (reportFile) await writeFile(reportFile, JSON.stringify(proof, null, 2) + "\n");
console.log(JSON.stringify(proof));
