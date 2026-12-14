import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { timingRows } from "./racewall/broadcast-feed.mjs";
import { compareTimedDrivers, miniTimingFor, recordMiniTiming } from "./racewall/live-timing.mjs";
import { inPit, loadSafetyLayouts, redPaceFields, redPaceSample } from "./racewall/race-safety.mjs";

const base = path.resolve(process.argv[2]);
const layouts = loadSafetyLayouts(path.join(base, "web"));
const wire = createRequire(import.meta.url)(path.join(base, "race-runtime.cjs"));
const reports = [];
for (const [id, layout] of Object.entries(layouts)) {
  const { length } = layout;
  const wrap = s => ((s % length) + length) % length;
  function center(s) {
    const i = Math.max(1, layout.samples.findIndex(p => p.s >= s));
    const a = layout.samples[i - 1], b = layout.samples[i], f = (s - a.s) / (b.s - a.s);
    return a.p.map((v, k) => v + (b.p[k] - v) * f);
  }
  assert.equal(layout.grid.length, 24);
  assert(layout.pitCapacity >= 22);
  for (const [i,g] of layout.grid.entries()) {
    if (i > 0) assert(layout.grid[i - 1].s - g.s >= 7.9);
    assert.equal(inPit(layout,[g.x,g.y,g.z],g.s), null, "grid box is on the main straight outside the pit corridor");
    const p = center(g.s);
    assert(Math.hypot(g.x - p[0], g.z - p[2]) < 3.2 && Math.abs(g.y - p[1]) < .15);
  }

  const make = (id, extra = {}) => ({ id, identity: { name: id, code: id.slice(0,3) }, ...extra });
  const a = make("Alpha"), b = make("Bravo"), untimed = make("Not set"), dsq = make("DSQ", { dq: true });
  const room = { layout, redAt: null, flag: "green", start: { laps: 50, grid: [a.id,b.id,untimed.id,dsq.id] },
    event: { preset: { sessionType: "qualifying", segment: "Q2", durationMinutes: 2, race: { trackLimits: "auto" } } },
    drivers: new Map([a,b,untimed,dsq].map(d => [d.id,d])) };
  const drive = (d, distance, t, opts = {}) => {
    const s = wrap(distance), p = center(s);
    if (opts.off) p[0] += 24;
    d.motion = { s, t, pos: p, speed: 270, pit: opts.pit ?? null };
    d.progress = { distM: distance };
    recordMiniTiming(room,d,t,t);
  };
  function tour(driver, from, until, time, speed = 60, invalidAt = Infinity) {
    let dist = from;
    for (; dist < until; dist += 20, time += 20_000 / speed) drive(driver, dist, time, { off: Math.abs(dist - invalidAt) < 12 });
    drive(driver, dist, time);
    return time;
  }
  tour(a,-10,30,40_000);
  assert.equal(miniTimingFor(room,a).bestLapMs, null, "crossing to start a timed lap is not a time on its own");
  const end = tour(a,50,length+20,41_000,61);
  assert(Number.isFinite(a.miniTiming.bestLapMs) && a.miniTiming.lastLapValid && a.miniTiming.validLaps === 1);
  assert(a.miniTiming.bestLapAt > 120_000 && a.miniTiming.lastLapStart < 120_000, "finishing an already-started timed lap after zero still counts");
  assert.equal(a.miniTiming.lapStart, null, "a fresh lap at or after zero is never eligible");
  const best = a.miniTiming.bestLapMs;
  tour(a,length+60,length*2+20,end+400,95);
  assert.equal(a.miniTiming.bestLapMs,best);
  assert.equal(a.miniTiming.validLaps,1);

  tour(b, -10, length+20, 1000, 75, 2090);
  assert.equal(b.miniTiming.bestLapMs, null, "a faster lap leaving the road is not ranked");
  assert.equal(b.miniTiming.lastLapValid,false);
  assert.equal(b.miniTiming.validLaps,0);
  assert.equal(timingRows(room,130_000)[0].id,a.id);
  assert.equal(timingRows(room,130_000)[1].position,null);
  const equal = make("Tie", { miniTiming: { ...a.miniTiming, bestLapAt: a.miniTiming.bestLapAt + 50 } });
  assert(compareTimedDrivers(a,equal) < 0);
  equal.miniTiming.bestLapMs = best - 50;
  assert(compareTimedDrivers(a,equal) > 0);

  const red = { layout, flag: "red", redAt: 10_000, restart: { stage: "return" } };
  const slow = {}, fast = {};
  const slowerCorner = layout.samples.find(p => p.s >= 600 && p.v < 140);
  assert(slowerCorner);
  const motion = (d,s,t,speed,pit = null) => {
    s = wrap(s);
    d.motion = { s, t, speed, pit, pos: center(s) };
    redPaceSample(red,d,wire);
  };
  for (let i=0;i<12;i++) {
    motion(slow,slowerCorner.s+i,10_100+350*i,11);
    motion(fast,length-140+i*24,10_100+350*i,250);
  }
  const sd = redPaceFields(red,slow,14_000), fd = redPaceFields(red,fast,14_000);
  assert(sd.redDeltaS > 1.2 && fd.redDeltaS < 0 && sd.redTargetKmh < fd.redTargetKmh);
  motion(fast,length+180,14_200,60,12);
  assert.deepEqual(redPaceFields(red,fast,14_250),{ redDeltaS:null,redTargetKmh:null,redPit:true });
  assert.equal(redPaceFields(red,slow,20_000).redDeltaS,null);
  red.restart.stage = "formation";
  assert.equal(redPaceFields(red,fast,14_250).redPit,false);
  reports.push({ id, grid: layout.grid.length, lap: best, invalidOffTrack: true, checkered: true,
    redDelta: [sd.redDeltaS,fd.redDeltaS], redTarget: [sd.redTargetKmh,fd.redTargetKmh] });
}
console.log(JSON.stringify(reports));
