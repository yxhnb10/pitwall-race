import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { issueSafetyCar, safetyCarStatus, tickSafetyCar } from "./racewall/safety-car.mjs";
import { loadSafetyLayouts } from "./racewall/race-safety.mjs";

const root = path.join(path.resolve(process.argv[2]), "web");
const layouts = loadSafetyLayouts(root);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const cases = {};

// Deterministic 24-car longitudinal check against both shipped track geometries.
// Each car follows time-varying speed advice using bounded throttle/brake response.
// This deliberately avoids pinning driver positions to the moving SC target.
for (const [trackId, layout] of Object.entries(layouts)) {
  const { length, samples } = layout;
  const wrap = v => ((v % length) + length) % length;
  const road = d => {
    const s = wrap(d), j = Math.min(samples.length - 1, Math.floor(s / 5));
    const a = samples[j], b = samples[(j + 1) % samples.length];
    const f = clamp(wrap(s - a.s) / wrap(b.s - a.s, length), 0, 1);
    return { s, pos: a.p.map((x, i) => x + (b.p[i] - x) * f), referenceKmh: clamp((a.v + (b.v - a.v) * f) * .65, 64.8, 216) };
  };
  const ids = Array.from({ length: 24 }, (_, i) => `ai_${i + 1}`);
  const cars = ids.map((id, i) => ({ id, posM: length + layout.exitS - 620 - 39 * i, speedMs: 52, motion: null, progress: null }));
  const room = { timed: false, drill: true, runner: { ws: { readyState: 1 } }, layout, length, flag: "green", outAt: 0,
    sc: null, start: { grid: ids, laps: 20 }, book: { final: false, reports: {}, firstFinishMs: null },
    drivers: new Map(cars.map(d => [d.id, d])) };
  const dt = .2, initial = 100_000;
  let t = initial, collectedAt = null, heldFor = 0, largestQueue = 0, mergedAt = null, lastStatus;
  let maxFirstCollectKmh = 0, maxStableQueuedKmh = 0;
  function sample() {
    for (const d of cars) {
      const { s, pos, referenceKmh } = road(d.posM);
      d.motion = { t, s, pos, speed: d.speedMs * 3.6, pit: null };
      d.progress = { laps: Math.floor(d.posM / length), distM: d.posM };
      d.scPace = { stamp: initial, at: t, targetKmh: referenceKmh, deltaS: 0 };
    }
  }
  sample();
  issueSafetyCar(room, "deploy", t);
  // The first 12 seconds after pickup can be wholly inside a slower sector.
  // Keep the pack in the test until the same stable window reaches faster road.
  for (let tick = 0; tick < 1900 && (heldFor < 12 || maxStableQueuedKmh <= 100); tick++) {
    tickSafetyCar(room, t);
    const status = lastStatus = safetyCarStatus(room, t);
    if (status.route === "track") mergedAt ??= t;
    if (collectedAt === null && status.phase === "collecting") maxFirstCollectKmh = Math.max(maxFirstCollectKmh, status.pose.speed);
    largestQueue = Math.max(largestQueue, status.queuedFresh);
    if (status.phase === "queued" && status.queuedFresh === 24) {
      collectedAt ??= t;
      heldFor += dt;
      maxStableQueuedKmh = Math.max(maxStableQueuedKmh, status.pose.speed);
    } else {
      heldFor = 0;
      maxStableQueuedKmh = 0;
    }
    const targetById = new Map(status.drivers.map(d => [d.id, d.targetKmh]));
    for (const d of cars) {
      const target = (targetById.get(d.id) ?? d.scPace.targetKmh) / 3.6;
      const previous = d.speedMs;
      d.speedMs += clamp((target - previous) * 2, -7.2, 2.9) * dt;
      d.posM += (previous + d.speedMs) * .5 * dt;
    }
    t += dt * 1000;
    sample();
  }
  assert.equal(largestQueue, 24, `${trackId} assembled ${largestQueue}, ${JSON.stringify(lastStatus?.drivers.slice(0, 4))}`);
  assert(heldFor >= 12, `${trackId} kept 24 freshly attached for 12 s`);
  assert(maxFirstCollectKmh <= 94.01, `${trackId} collection pace rose to ${maxFirstCollectKmh}`);
  assert(maxStableQueuedKmh > 100 && maxStableQueuedKmh <= 115.01, `${trackId} confirmed queue pace ${maxStableQueuedKmh}`);
  cases[trackId] = { mergedAfterS: (mergedAt - initial) / 1000, queuedAfterS: (collectedAt - initial) / 1000,
    confirmedCars: largestQueue, stableS: Number(heldFor.toFixed(1)), maxFirstCollectKmh, maxStableQueuedKmh };
}
const proof = { ok: true, fieldSize: 24, boundedLongitudinalModel: true, cases };
if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof));
