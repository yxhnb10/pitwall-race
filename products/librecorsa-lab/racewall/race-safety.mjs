import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { serviceBoxes } from "./mandatory-pit.mjs";
import { bodyOccupiesWhiteLine, judgeWhiteLine, whiteLineProfile } from "./white-line-judge.mjs";
import { trackMiniLayout } from "./live-timing.mjs";
import eventPanels from "./practice-panel-sites.json" with { type: "json" };

export const yellowKmh = 100;
export const freshMs = 1700;
export const allGreenDurationMs = 30_000;
export const eventCircuits = Object.freeze({
  sepang_practice: {name: "雪邦国际赛车场", layout: "大奖赛布局", length:5545.21, grid:24, raceLaps:56},
  spa_francorchamps_practice: {name: "斯帕-弗朗科尔尚", layout: "大奖赛布局", length:7003.01, grid:20, raceLaps:50},
});
export const eventCircuitIds=Object.keys(eventCircuits);
export const customEventCircuit=id => Object.hasOwn(eventCircuits,id);
export const supportsManagedAI = id => id === "sepang_practice";
export const neutralPaceRules = Object.freeze({
  graceMs: 4000, maxSampleGapMs: 550, windowS: .18, dwellS: 2,
  startOverKmh: 12, sustainOverKmh: 7, startDeltaS: -.7, sustainDeltaS: -.35,
});
const wrap = (s, length) => ((s % length) + length) % length;
const step = (s, prev, length) => wrap(s - prev + length / 2, length) - length / 2;

function sampleForward({ forward, quat }) {
  // LC26's native race packets use local +Z for the nose. A drill can send
  // that horizontal projection directly without needing broadcast traffic.
  let x, z;
  if (Array.isArray(forward) && forward.length === 2 && forward.every(Number.isFinite)) [x, z] = forward;
  else if (Array.isArray(quat) && quat.length === 4 && quat.every(Number.isFinite)) {
    const norm = Math.hypot(...quat);
    if (norm < .01) return null;
    const [qx, qy, qz, qw] = quat.map(v => v / norm);
    x = 2 * (qx * qz + qw * qy);
    z = 1 - 2 * (qx * qx + qy * qy);
  } else return null;
  const norm = Math.hypot(x, z);
  return norm >= .1 ? [x / norm, z / norm] : null;
}

function gridTarget(slot, progress = slot.progress) {
  const { s, x, z, yawRad } = slot;
  return { s, x, z, yawRad, progress };
}

function stoppedOnGrid(layout, slot, motion, t, wide = false) {
  if (!motion || t - motion.t > freshMs || motion.pit != null || motion.speed > 3 ||
      Math.abs(motion.pos[1] - slot.y) > (wide ? 4.2 : 3.4)) return false;
  const forward = motion.forward, sin = Math.sin(slot.yawRad), cos = Math.cos(slot.yawRad);
  if (forward && forward[0] * sin + forward[1] * cos < (wide ? .8 : .85)) return false;
  if (!wide) return Math.abs(step(motion.s, slot.s, layout.length)) <= 7 &&
    Math.hypot(motion.pos[0] - slot.x, motion.pos[2] - slot.z) <= 2.8;
  // A person braking for a 5 × 2.5 m box stops within a car length or two of it and sometimes
  // rolls a few metres past. Judge the slot by its own axes so a clean stop still counts.
  const dx = motion.pos[0] - slot.x, dz = motion.pos[2] - slot.z;
  return Math.abs(dx * sin + dz * cos) <= 16 && Math.abs(dx * cos - dz * sin) <= 3.2;
}

function warmupParking(layout, slot, motion, t) {
  if (!motion || t - motion.t > freshMs) return "telemetry";
  const [x, y, z] = motion.pos;
  const dx = x - slot.x, dz = z - slot.z;
  const sin = Math.sin(slot.yawRad), cos = Math.cos(slot.yawRad);
  // Align the parking window to the painted 5 × 2.5 m box, with a small
  // margin for the camera and the simulator's chassis reference point.
  if (motion.pit != null || Math.abs(step(motion.s, slot.s, layout.length)) > 7 || Math.abs(y - slot.y) > 3.4 ||
      Math.abs(dx * sin + dz * cos) > 3.3 || Math.abs(dx * cos - dz * sin) > 1.65) return "position";
  if (!motion.forward || motion.forward[0] * sin + motion.forward[1] * cos < .85) return "heading";
  return motion.speed > 3 ? "stop" : "ready";
}

export function loadSafetyLayouts(root, ids=eventCircuitIds) {
  return Object.fromEntries(ids.map(id => {
    const geometry = readFileSync(path.join(root, "tracks", id, "track_data.json"));
    const geometrySha256 = createHash("sha256").update(geometry).digest("hex");
    const { metadata, sectors, pitLane, samples, spawnGrid, boundaries } = JSON.parse(geometry.toString("utf8"));
    if (!Array.isArray(pitLane?.centerline) || pitLane.centerline.length<2) throw Error("Missing pit path on "+id);
    const points = pitLane.centerline;
    let at = 0;
    const lane = points.slice(1).map(([x, , z], i) => {
      const [a, , b] = points[i], dx = x - a, dz = z - b, length = Math.hypot(dx, dz);
      const entry = { a, b, dx, dz, y: points[i][1], dy: points[i + 1][1] - points[i][1], length, at };
      at += length;
      return entry;
    }).filter(segment => segment.length > .01);
    const length = metadata.lengthMeters;
    const grid = (Array.isArray(spawnGrid) ? spawnGrid : []).filter(slot => Number.isInteger(slot.slot) && slot.slot > 0 &&
      Array.isArray(slot.position) && slot.position.length === 3 && [...slot.position, slot.s, slot.yawRad].every(Number.isFinite))
      .sort((a, b) => a.slot - b.slot).map(({ position: [x, y, z], yawRad, s }) => ({
        s: wrap(s, length), x, y, z, yawRad, progress: length - pitLane.exitS + step(s, 0, length),
      }));
    const marshalStations=eventPanels[id]?.map(panel=>panel[0]);
    return [id, { id, geometrySha256, whiteLines: whiteLineProfile(id, length, geometrySha256), length, sectors, lane, samples, grid, boundaries, marshalStations,
      pitCapacity: Array.isArray(pitLane.boxes) ? pitLane.boxes.length : 0,
      serviceBoxes: serviceBoxes(lane, pitLane.boxes, pitLane.limitStartM, pitLane.limitEndM), end: pitLane.limitEndM,
      merge: pitLane.rejoinM, start: pitLane.limitStartM, entryS: pitLane.entryS, exitS: pitLane.exitS, laneLength: at,
      garageApron: pitLane.garageApron, halfWidth: pitLane.widthM / 2 + .8, pitKmh: pitLane.limitKmh }];
  }));
}

export function inPit(layout, pos, s, includeApproach = false) {
  if (!layout?.lane) return null;
  if (customEventCircuit(layout.id)) {
    const min=layout.entryS-105, max=layout.exitS+120;
    if (wrap(s-min,layout.length)>wrap(max-min,layout.length)) return null;
  } else if (s > layout.exitS + 120 && s < layout.length - 500) return null;
  const [x, , z] = pos;
  let min = layout.halfWidth ** 2, found = null;
  if (layout.garageApron) {
    const [ax, az, tx, tz, span, depth] = layout.garageApron;
    const u = (x-ax)*tx + (z-az)*tz, v = (x-ax)*tz - (z-az)*tx;
    // Cover the turn-in and pull-out at the end stalls, only on the garage side.
    if (u >= -24 && u <= span + 24 && v >= 0 && v <= depth) min = Infinity;
  }
  for (const { a, b, dx, dz, length, at } of layout.lane) {
    const f = Math.max(0, Math.min(1, ((x - a) * dx + (z - b) * dz) / (length * length)));
    const d = (x - a - f * dx) ** 2 + (z - b - f * dz) ** 2;
    const m = at + length * f;
    if ((includeApproach || (m >= layout.start - 1 && m <= layout.merge + 1)) && d < min) { min = d; found = m; }
  }
  return found;
}

// The Sepang access road turns through almost 180 degrees before the limiter.
// Measure the car against the local branch tangent, not the pit mouth.
export function forwardPitEntry(layout, motion, route, lastRoute, seen) {
  if (!motion.forward || route == null || route > layout.start || !layout.lane.length) return false;
  const lane = layout.lane;
  let lo = 0, hi = lane.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (lane[mid].at > route) hi = mid;
    else lo = mid;
  }
  const seg = lane[lo];
  const heading = (motion.forward[0]*seg.dx + motion.forward[1]*seg.dz) / seg.length;
  if (heading < .75) return false;
  if (route <= 13 || (seen && lastRoute != null && route >= lastRoute - 1.5)) return true;
  // After a late turn-in or a missed sample, reacquire only on the separated
  // approach itself. Passing the hairpin on the main track grants no exemption.
  if (layout.id !== "sepang_practice" || route < 42 || lastRoute == null ||
      route <= lastRoute || route - lastRoute > 24) return false;
  const f = (route - seg.at) / seg.length;
  const [x,y,z] = motion.pos;
  return Math.abs(y - seg.y - f*seg.dy) < 2 &&
    Math.hypot(x - seg.a - f*seg.dx, z - seg.b - f*seg.dz) <= layout.halfWidth - .8;
}

function sampleIndex(samples, s) {
  let lo = 0, hi = samples.length - 1;
  while (lo < hi) {
    const at = (lo + hi) >>> 1;
    if (samples[at].s < s) lo = at + 1;
    else hi = at;
  }
  return lo;
}

function sampleAtOrAfter(samples, s) {
  return samples[sampleIndex(samples, s)];
}

function vscTrackSample(layout, s) {
  const points = layout.samples, index = sampleIndex(points, s);
  const next = s > points[index].s ? 0 : index;
  const a = points[(next - 1 + points.length) % points.length], b = points[next];
  const span = wrap(b.s - a.s, layout.length);
  const f = span > 0 ? wrap(s - a.s, layout.length) / span : 1;
  const interpolate = (x, y) => x + (y - x) * f;
  return { kmh: interpolate(a.v, b.v), width: interpolate(a.w, b.w),
    pos: a.p.map((value, i) => interpolate(value, b.p[i])) };
}

// Continue the surveyed GP exit onto the road only for an observed forward pit visit.
export function gpWhiteLineExit(layout, motion, previous) {
  if (!previous || motion.s < layout.exitS - 14 ||
      motion.s > layout.exitS + 55 || motion.s < previous.s - 2) return false;
  const end = layout.lane.at(-1), dir = [end.dx / end.length, end.dz / end.length];
  const [x, y, z] = motion.pos, dx = x - end.a - end.dx, dz = z - end.b - end.dz;
  if (dx * dir[0] + dz * dir[1] < -3 || Math.hypot(dx, dz) > 60 ||
      motion.forward && motion.forward[0] * dir[0] + motion.forward[1] * dir[1] < .35) return false;
  const road = vscTrackSample(layout, motion.s).pos;
  const toRoad = (road[0] - end.a - end.dx) * dir[1] - (road[2] - end.b - end.dz) * dir[0];
  const lateral = (dx * dir[1] - dz * dir[0]) * Math.sign(toRoad);
  return Math.abs(y - road[1]) <= 3 && lateral >= -3 && lateral <= Math.abs(toRoad) + 3;
}

function onMainAsphalt(layout, motion) {
  if (!motion || !layout?.samples?.length) return false;
  const { width, pos } = vscTrackSample(layout, motion.s);
  return Math.abs(motion.pos[1] - pos[1]) < 3 &&
    Math.hypot(motion.pos[0] - pos[0], motion.pos[2] - pos[2]) <= (Number.isFinite(width) && width > 0 ? width / 2 : 6) + 1.5;
}

export function onContactSurface(layout, motion) {
  return motion != null && motion.pit == null && inPit(layout, motion.pos, motion.s, true) == null && onMainAsphalt(layout, motion);
}

export function practiceReturnSurface(layout, motion) {
  if (!motion || !layout) return { onRoad: false, pitLane: null };
  const lane = inPit(layout, motion.pos, motion.s, true);
  const main = onMainAsphalt(layout, motion);
  // The pit guidance centerline extends along racing asphalt beyond the
  // authored rejoin. Touching that overlap is neither pit entry nor exit.
  const pitLane = lane != null && lane <= layout.merge + 1 && !(customEventCircuit(layout.id) && main) ? lane : null;
  return { onRoad: pitLane == null && main, pitLane };
}

function loadAi60References() {
  const profiles = new Map();
  let source;
  try { source = JSON.parse(readFileSync(new URL("./delta-ai60-reference.json", import.meta.url), "utf8")); }
  catch { return profiles; }
  if (source?.version !== 1 || source.skill !== 60) return profiles;
  for (const [trackId, raw] of Object.entries(source.tracks ?? {})) {
    const { lengthM, geometrySha256, samples } = raw ?? {};
    if (!Number.isFinite(lengthM) || lengthM <= 0 || !/^[0-9a-f]{64}$/.test(geometrySha256 ?? "") ||
        !Number.isInteger(samples) || samples < 32 || samples > 2048) continue;
    const cars = new Map();
    for (const [vehicle, car] of Object.entries(raw.cars ?? {})) {
      const { evidence, lapS, elapsedS, kmh } = car ?? {};
      if (evidence !== "native-trace" || !Number.isFinite(lapS) || lapS <= 0 ||
          !Array.isArray(elapsedS) || elapsedS.length !== samples + 1 || elapsedS[0] !== 0 || Math.abs(elapsedS.at(-1) - lapS) > .001 ||
          !elapsedS.every((point, i) => Number.isFinite(point) && (i === 0 || point > elapsedS[i - 1])) ||
          !Array.isArray(kmh) || kmh.length !== samples || !kmh.every(point => Number.isFinite(point) && point >= 5 && point <= 440)) continue;
      cars.set(vehicle, Object.freeze({ lengthM, samples, lapS, elapsedS: Object.freeze(elapsedS), kmh: Object.freeze(kmh) }));
    }
    if (cars.size) profiles.set(trackId, { lengthM, geometrySha256, cars });
  }
  return profiles;
}

const ai60References = loadAi60References();

export function getAi60Reference(layout, vehicle) {
  const track = ai60References.get(layout?.id);
  return track && Math.abs(track.lengthM - layout.length) < .01 && track.geometrySha256 === layout.geometrySha256
    ? track.cars.get(vehicle) ?? null : null;
}

/** Point target from a same-car native flying lap. Portable between server and the drill runner. */
export function ai60PaceMs(profile, distanceM) {
  const { lengthM, samples, kmh } = profile;
  const lap = Math.floor(distanceM / lengthM);
  const x = (distanceM - lap * lengthM) / lengthM * samples;
  const i = Math.min(samples - 1, Math.floor(x));
  return (kmh[i] + (kmh[(i + 1) % samples] - kmh[i]) * (x - i)) / 3.6;
}

/** Elapsed reference seconds at an unwrapped distance, including across timing line. */
export function ai60ElapsedS(profile, distanceM) {
  const { lengthM, samples, lapS, elapsedS } = profile;
  const lap = Math.floor(distanceM / lengthM);
  const x = (distanceM - lap * lengthM) / lengthM * samples;
  const i = Math.min(samples - 1, Math.floor(x));
  return lap * lapS + elapsedS[i] + (elapsedS[i + 1] - elapsedS[i]) * (x - i);
}

/** Fitted fallback when this exact course/variant has no verified native AI60 flying lap. */
export function managedNeutralPaceMs(optimalKmh, mode = "vsc") {
  const optimal = Math.min(440, Math.max(0, Number.isFinite(optimalKmh) ? optimalKmh : 140));
  const fast = Math.min(1, Math.max(0, (optimal - 95) / 180));
  const red = mode === "red";
  const share = red ? .58 - .045 * fast : .76 - .025 * fast;
  const speed = Math.max(red ? 57 : 71, Math.min(red ? 170 : 230, optimal * share));
  return Math.min(speed, Math.max(30, optimal * .89)) / 3.6;
}

function clearDwell(run) {
  run.fastS = 0;
  run.evidence = null;
}

function observeExcess(run, motion, prev, startedAt, seconds, travel, chord, refMs) {
  if (run.paceVerdict) return;
  const rules = neutralPaceRules;
  if (prev.t < startedAt + rules.graceMs || motion.t - prev.t > rules.maxSampleGapMs ||
      motion.hazard || prev.hazard || travel <= 0 || chord <= 0) {
    clearDwell(run);
    return;
  }
  // An unlucky packet spacing is not proof of speeding. The accumulated
  // observed advance must agree with both the car's speed and the 3D trace.
  const w = run.evidence ??= { seconds: 0, distance: 0, reported: 0, reference: 0 };
  w.seconds += seconds;
  w.distance += Math.min(travel, chord);
  w.reported += (prev.speed + motion.speed) / 7.2 * seconds;
  w.reference += refMs * seconds;
  if (w.seconds < rules.windowS) return;
  run.evidence = null;
  const measured = w.distance / w.seconds, reported = w.reported / w.seconds, reference = w.reference / w.seconds;
  if (!Number.isFinite(measured) || !Number.isFinite(reported) ||
      Math.abs(measured - reported) > Math.max(5, reported * .22)) {
    clearDwell(run);
    return;
  }
  const over = (Math.min(measured, reported) - reference) * 3.6;
  const alreadyFast = (run.fastS ?? 0) > 0;
  if (over >= (alreadyFast ? rules.sustainOverKmh : rules.startOverKmh) &&
      run.deltaS <= (alreadyFast ? rules.sustainDeltaS : rules.startDeltaS)) {
    run.fastS = (run.fastS ?? 0) + w.seconds;
    if (run.fastS >= rules.dwellS) run.paceVerdict = "pending";
  } else {
    run.fastS = 0;
  }
}

function samplePace(layout, motion, run, startedAt, endAt, referenceMs, wire, discipline = false, profile = null) {
  const { s, pos, speed, t } = motion;
  const track = vscTrackSample(layout, s);
  const width = Number.isFinite(track.width) && track.width > 0 ? track.width : 12;
  const pit = motion.pit != null || (discipline && inPit(layout, pos, s, true) !== null);
  const onRoad = Number.isFinite(track.kmh) && Math.abs(pos[1] - track.pos[1]) <= 6 &&
    Math.hypot(pos[0] - track.pos[0], pos[2] - track.pos[2]) <= width / 2 + 1.5;
  run.at = t;
  run.pit = pit;
  if (pit || !onRoad) {
    run.targetKmh = null;
    run.anchor = null;
    if (discipline) clearDwell(run);
    return;
  }
  const targetMs = profile ? ai60PaceMs(profile, s) : referenceMs(track.kmh);
  run.targetKmh = targetMs * 3.6;
  const prev = run.anchor;
  const age = prev ? t - prev.t : Infinity;
  if (age < 32) return; // Coalesce short receive bursts without counting a zero-time displacement.
  run.anchor = motion;
  if (!prev || age > freshMs || t <= startedAt || t > endAt) {
    if (discipline) clearDwell(run);
    return;
  }
  const deltaM = step(s, prev.s, layout.length);
  const chord = Math.hypot(pos[0] - prev.pos[0], pos[2] - prev.pos[2]);
  const limitM = Math.min(126, Math.max(speed, prev.speed) / 3.6) * (age / 1000) + 4;
  if (Math.abs(deltaM) > limitM || chord > limitM || (discipline && Math.abs(pos[1] - prev.pos[1]) > 3 + 10 * age / 1000)) {
    run.targetKmh = null; // Rebase on the next good segment; skip the unobserved jump.
    if (discipline) clearDwell(run);
    return;
  }
  const activeStart = Math.max(prev.t, startedAt), activeEnd = t;
  const seconds = (activeEnd - activeStart) / 1000;
  const travel = Math.max(0, deltaM) * (activeEnd - activeStart) / age;
  const from = prev.s + Math.max(0, deltaM) * (activeStart - prev.t) / age;
  if (profile) {
    const expected = ai60ElapsedS(profile, from + travel) - ai60ElapsedS(profile, from);
    const reference = expected > 0 ? travel / expected : targetMs;
    run.deltaS = wire.advanceVscDelta(run.deltaS, seconds, travel / seconds, reference);
    if (discipline) observeExcess(run, motion, prev, startedAt, seconds, travel, chord, reference);
    return;
  }
  // Integrate the original controller over short physical track segments. This
  // shares its reference pace and its clamps instead of inventing a server VSC.
  const segments = Math.max(1, Math.ceil(travel / 5));
  let refInverse = 0;
  for (let i = 0; i < segments; i++) {
    const midpoint = wrap(from + travel * (i + .5) / segments, layout.length);
    const ref = referenceMs(vscTrackSample(layout, midpoint).kmh);
    run.deltaS = wire.advanceVscDelta(run.deltaS, seconds / segments, travel / seconds, ref);
    refInverse += 1 / ref;
  }
  if (discipline) observeExcess(run, motion, prev, startedAt, seconds, travel, chord, segments / refInverse);
}

const initialPaceRun = wire => ({ deltaS: wire.VSC_INITIAL_DELTA_S, anchor: null, at: null, targetKmh: null, pit: false });

export function vscSample(room, driver, wire) {
  const { layout, vsc } = room;
  if (!driver.motion || !vsc || !layout) return;
  const run = driver.vscRun ??= initialPaceRun(wire);
  samplePace(layout, driver.motion, run, vsc.startedAt, vsc.phase === "ending" ? vsc.greenAt : Infinity,
    managedNeutralPaceMs, wire, !room.timed, getAi60Reference(layout, room.vehicle));
  return run;
}

export function safetyCarPaceSample(room, driver, wire) {
  const state = room.sc;
  if (!state || !driver.motion || !room.layout) return;
  if (driver.scPace?.stamp !== state.startedAt) driver.scPace = { stamp: state.startedAt, ...initialPaceRun(wire) };
  samplePace(room.layout, driver.motion, driver.scPace, state.startedAt, Infinity, wire.vscReferenceSpeedMs, wire);
}

export const redReturn = room => room.flag === "red" && Number.isFinite(room.redAt) && (!room.restart || room.restart.stage === "return");

export function redPaceStartedAt(room) {
  if (redReturn(room)) return room.redAt;
  return room.flag === "formation" && room.restart?.stage === "formation" &&
    Number.isFinite(room.restart.formationAt) ? room.restart.formationAt : null;
}

export function redPaceSample(room, driver, wire) {
  const startedAt = redPaceStartedAt(room);
  if (!driver.motion || !room.layout || startedAt === null) return;
  if (driver.redPaceRun?.startedAt !== startedAt) driver.redPaceRun = { startedAt, ...initialPaceRun(wire) };
  // Each red-flag leg gets its own reference clock, with no pit-lane carryover.
  samplePace(room.layout, driver.motion, driver.redPaceRun, startedAt, Infinity,
    kmh => managedNeutralPaceMs(kmh, "red"), wire, !room.timed, getAi60Reference(room.layout, room.vehicle));
  return driver.redPaceRun;
}

const paceUnavailable = (run, driver, t) => run?.at == null || t - run.at > freshMs || driver.dq || driver.retired;
function paceFields(run, delta, speed, pit) {
  const hasTarget = run && run.targetKmh !== null;
  return { [delta]: hasTarget ? Math.round(run.deltaS * 100) / 100 : null,
    [speed]: hasTarget ? Math.round(run.targetKmh) : null, [pit]: run ? run.pit : false };
}

export function redPaceFields(room, driver, t) {
  const run = driver.redPaceRun;
  const startedAt = redPaceStartedAt(room);
  const unavailable = startedAt === null || run?.startedAt !== startedAt || paceUnavailable(run, driver, t);
  return paceFields(unavailable ? null : run, "redDeltaS", "redTargetKmh", "redPit");
}

export function vscDriverFields(room, driver, t) {
  const run = driver.vscRun;
  const unavailable = !room.vsc || paceUnavailable(run, driver, t) || room.book?.reports?.[driver.id];
  return paceFields(unavailable ? null : run, "vscDeltaS", "vscTargetKmh", "vscPit");
}

export function safetySample(room, driver, sample, t, tyres) {
  const layout = room.layout;
  if (!layout) return;
  const s = wrap(sample.trackS, room.length), prev = driver.motion;
  const speed = Math.max(0, sample.speedKmh);
  const candidate = inPit(layout, sample.pos, s);
  const sector = layout.sectors.find(zone => s >= zone.startS && s < zone.endS)?.id;
  const compatible = prev && t - prev.t <= freshMs;
  const delta = compatible ? step(s, prev.s, room.length) : 0;
  const adjacent = compatible && Math.hypot(sample.pos[0] - prev.pos[0], sample.pos[2] - prev.pos[2]) <= 25 + .125 * (t - prev.t);
  const pitLine = candidate != null && tyres ? judgeWhiteLine(layout, sample, tyres) : null;
  const continuedPit = adjacent && prev.pit != null &&
    candidate >= prev.pit - 4 && candidate <= prev.pit + 8 + .124 * (t - prev.t);
  const pit = pitLine?.outside === false && !continuedPit ? null : candidate;
  const line = sampleAtOrAfter(layout.samples, s).p;
  const lineDistance = Math.hypot(sample.pos[0] - line[0], sample.pos[2] - line[2]);
  const onArea = lineDistance < 48 && Math.abs(sample.pos[1] - line[1]) < 22;
  const nearCourse = lineDistance <= 28 && Math.abs(sample.pos[1] - line[1]) <= 6;
  const minis = room.miniTrack ??= trackMiniLayout(layout);
  const minisector = minis ? minis.edgesM.findIndex(edge => edge > s) : -1;
  const motion = driver.motion = { t, pos: sample.pos, s, speed, pit, pitLine, sector, minisector, hazard: sample.hz === true, forward: sampleForward(sample) };
  const warmupDriving = room.warmup?.stage === "lap" && room.flag === "green";
  const scoredDriving = room.outAt != null && t >= room.outAt && !room.warmup;
  const ongoing = (warmupDriving || scoredDriving) && !room.book?.final && room.flag !== "red" && room.flag !== "formation";
  if (ongoing && sector != null && minisector > 0 && sample.marshalFresh !== false) {
    const previous = room.zones.get(driver.id);
    const visit = pit != null || pitLine?.outside !== false && inPit(layout, sample.pos, s, true) != null;
    const removed = driver.marshalRemoved === true || driver.retired && driver.marshalObstructionPresent !== true;
    // A verified incident, unlike the scored-session low-speed warning,
    // may be double yellow and may apply during warmup.
    const impact = t - (driver.limitImpactAt ?? -Infinity) <= 450;
    const managedImpact = t - (driver.marshalImpactAt ?? -Infinity) <= 900;
    // Delta telemetry can arrive 25 times a second. Compare across the same
    // physical deceleration window, independently of snapshot spacing.
    const history = (driver.marshalSpeed ??= []);
    if (!adjacent || !onArea || visit) history.length = 0;
    else if (!history.length && t - prev.t <= 380 && prev.pit == null) history.push({ t: prev.t, speed: prev.speed });
    while (history.length && t - history[0].t > 380) history.shift();
    const rapidLoss = adjacent && history.some(sample => sample.speed - speed >= 48);
    if (onArea && !visit) {
      if (history.at(-1)?.t === t) history.pop();
      history.push({ t, speed });
    }
    // A car can slide to a stop on an adjacent runoff without hitting anything
    // or losing 48 km/h in one short sample window. Require continuous hazardous
    // low-motion telemetry near the course and a surveyed off-road footprint.
    let stranded = false;
    if (room.drill && adjacent && !removed && !visit && nearCourse &&
        sample.hz === true && speed <= 12) {
      let dwell = driver.marshalStranded;
      if (!dwell || t <= dwell.lastAt || t - dwell.lastAt > 550 ||
          Math.hypot(sample.pos[0] - dwell.pos[0], sample.pos[2] - dwell.pos[2]) > 4)
        driver.marshalStranded = dwell = { at: t, lastAt: t, pos: sample.pos };
      dwell.lastAt = t;
      if (t - dwell.at >= 1_200) stranded = bodyOccupiesWhiteLine(layout, sample, room.marshalsBody) === false;
    } else driver.marshalStranded = null;
    const incident = adjacent && !removed && !visit && onArea && speed < 85 &&
      ((sample.hz === true && rapidLoss) || ((impact || managedImpact) && (sample.hz || rapidLoss || speed < 45)));
    const jump = compatible &&
      Math.hypot(sample.pos[0] - prev.pos[0], sample.pos[2] - prev.pos[2]) > 4 + Math.max(speed, prev.speed) * (t - prev.t) / 2500;
    const slow = scoredDriving && speed < 20 && nearCourse && !jump && !driver.dq && !driver.retired && !room.book?.reports?.[driver.id];
    if (visit || removed || previous && jump) {
      room.zones.delete(driver.id);
      driver.marshalImpactAt = null;
      driver.marshalStranded = null;
      if (jump) history.length = 0;
    }
    else if (incident || stranded || previous?.until > t && previous.cause !== "slow" && !previous.stranded &&
        onArea && (sample.hz || speed < 48) && (!driver.retired || speed < 12)) {
      const occupiesRoad = stranded ? false : bodyOccupiesWhiteLine(layout, sample, room.marshalsBody);
      if (occupiesRoad != null) {
        room.zones.set(driver.id, { minisector, sector,
          flag: occupiesRoad ? "double" : "yellow", cause: "incident", until: t + 5000, clearAt: null, observedAt: t,
          stranded: !incident && stranded && (!previous || previous.cause === "slow" || previous.stranded) });
        if (managedImpact) driver.marshalImpactAt = null;
      }
    } else if (slow) {
      room.zones.set(driver.id, { minisector, sector, flag: "yellow", cause: "slow", until: t + 5000, clearAt: null, observedAt: t });
    } else if (previous && previous.until > t && (previous.cause === "slow" || onArea || speed >= 48)) {
      previous.clearAt ??= t;
      if (t - previous.clearAt >= 350) room.zones.delete(driver.id);
    }
  } else if (!ongoing) {
    if (driver.marshalSpeed?.length) driver.marshalSpeed.length = 0;
    driver.marshalStranded = null;
  }
  const restart = room.restart;
  if (!restart) return;
  if (["return", "countdown"].includes(restart.stage)) {
    if (pit !== null && !restart.order.includes(driver.id)) restart.order.push(driver.id);
    return;
  }
  let f = driver.formation;
  if (!f) driver.formation = f = { m: -(layout.merge - (pit ?? prev?.pit ?? 0)), out: false };
  if (f.out) {
    if (adjacent && onArea && Math.abs(delta) < 25 + .12 * (t - prev.t)) f.m += delta;
  } else if (pit !== null) f.m = pit - layout.merge;
  else if (prev?.pit != null && prev.pit >= layout.end - 12 && onArea && (s < layout.exitS + 100 || s > room.length - 40)) {
    f.out = true;
    f.m = Math.max(0, step(s, layout.exitS, room.length));
  }
  motion.formation = f.m;
}

export function zoneRows(room, t) {
  const edges = room.miniTrack?.edgesM, zones = new Map();
  if (!edges) return [];
  const priority = z => z.flag === "double" ? 2 : z.cause === "slow" ? 0 : 1;
  for (const [driver, z] of room.zones) {
    const d = room.drivers?.get(driver);
    const retiredAndGone = d?.retired && (d.marshalObstructionPresent !== true || t - (z.observedAt ?? -Infinity) > freshMs);
    if (z.until <= t || d?.dq || d?.marshalRemoved || retiredAndGone) { room.zones.delete(driver); continue; }
    const id = z.minisector, old = zones.get(id);
    if (!(id > 0 && id < edges.length) || old &&
        (priority(old) > priority(z) || priority(old) === priority(z) && old.until >= z.until)) continue;
    zones.set(id, { id, minisector: id, sector: z.sector, flag: z.flag, cause: z.cause ?? "incident",
      startS: edges[id - 1], endS: edges[id], until: z.until });
  }
  return [...zones.values()].sort((a, b) => a.id - b.id);
}

export function restartMarshalSignal(restart) {
  if (!["countdown", "formation", "lights"].includes(restart?.stage)) return null;
  if (restart.method === "standing") return "ss";
  if (restart.method === "rolling") return "rs";
  return null;
}

export function resolveMarshalPanels(count, { flag, scEntered = false, allGreen = false, zones = [], blue = [] } = {}) {
  if (!Number.isInteger(count) || count < 1 || count > 60) return [];
  const all = flag => Array.from({ length: count }, (_, i) => ({ station: i + 1, flag }));
  if (flag === "red" || flag === "ss" || flag === "rs" || flag === "vsc" || flag === "sc" && !scEntered) return all(flag);
  if (flag !== "green" && !(flag === "sc" && scEntered)) return [];
  const panels = new Map((allGreen ? all("green") : blue.map(x => ({ ...x, flag: "blue" }))).map(x => [x.station, x]));
  // Survey station n is the end of minisector n. Warn at the entrance
  // and clear at its exit, including minisector 1's entrance on the line.
  for (const z of zones) panels.set(z.id, { station: z.id, flag: "green" });
  // A new danger immediately downstream overrides the previous exit green.
  for (const z of zones) {
    const station = z.id === 1 ? count : z.id - 1;
    panels.set(station, { station, flag: z.flag });
  }
  return [...panels.values()].sort((a, b) => a.station - b.station);
}

export function resolveCircuitMarshalPanels(layout, miniCount, state) {
  const sites=layout?.marshalStations;
  if (!sites?.length) return resolveMarshalPanels(miniCount,state);
  const stations=resolveMarshalPanels(sites.length,{...state,zones:[],blue:state.blue});
  if (!["green","sc"].includes(state.flag) || state.flag==="sc"&&!state.scEntered || !state.zones?.length) return stations;
  const at=(s,direction)=>{
    let best=Infinity, chosen=0;
    for(let i=0;i<sites.length;i++){
      const d=wrap((sites[i]-s)*direction,layout.length);
      if(d<best){best=d;chosen=i+1;}
    }
    return chosen;
  };
  const out=new Map(stations.map(row=>[row.station,row]));
  for(const z of state.zones){
    const station=at(z.endS,1);
    out.set(station,{station,flag:"green"});
  }
  for(const z of state.zones){
    const station=at(z.startS,-1);
    if(out.get(station)?.flag!=="double")out.set(station,{station,flag:z.flag});
  }
  return [...out.values()].sort((a,b)=>a.station-b.station);
}

export function restartRows(room, eligible, t) {
  const restart = room.restart;
  if (!restart || !room.layout) return [];
  const surviving = new Set(eligible.map(d => d.id));
  const parkingOrder = restart.order.filter(id => surviving.has(id));
  const liningUp = restart.stage === "formation" || restart.stage === "lights";
  const order = liningUp && restart.lineup ? restart.lineup.filter(id => surviving.has(id)) : parkingOrder;
  return eligible.map(d => {
    const index = order.indexOf(d.id);
    const parkedIndex = parkingOrder.indexOf(d.id);
    const target = parkedIndex < 0 ? null : room.layout.end - 12 - parkedIndex * 8;
    const m = d.motion?.pit;
    const fresh = d.motion && t - d.motion.t <= freshMs;
    const parked = Boolean(fresh && m != null && target !== null && Math.abs(target - m) <= 4 && d.motion.speed < 4);
    const leader = index > 0 ? eligible.find(p => p.id === order[index - 1]) : null;
    const gap = leader?.formation && d.formation ? leader.formation.m - d.formation.m : Infinity;
    const formed = Boolean(d.formation?.out && fresh && m == null);
    const following = liningUp && formed && leader?.formation?.out && leader.motion?.pit == null &&
      leader.motion && t - leader.motion.t <= freshMs && gap <= 80;
    let paceKmh = following ? Math.max(0, leader.motion.speed * .99 + (gap - 13) * 2.4) : Infinity;
    const slot = restart.method === "standing" ? room.layout.grid?.[index] : null;
    // Drill cars retry a missed grid approach on the next physical lap. Readiness still
    // requires fresh, correctly oriented stationary telemetry at the original slot.
    const slotProgress = slot && formed && room.drill ? slot.progress +
      Math.max(0, Math.round((d.formation.m - slot.progress) / room.length)) * room.length : slot?.progress;
    const toSlot = formed && slot ? slotProgress - d.formation.m : Infinity;
    const credibleApproach = formed && d.formation.m >= room.length / 2;
    const remaining = slot && formed ? -step(d.motion.s, slot.s, room.length) : Infinity;
    const gridReady = Boolean(slot && formed && (room.drill ? credibleApproach && d.motion?.forward && d.motion.speed <= .1 : Math.abs(toSlot) <= 45) &&
      stoppedOnGrid(room.layout, slot, d.motion, t, !room.drill));
    if (slot && formed && (room.drill ? credibleApproach && (gridReady || remaining >= -3 && remaining <= 75) : toSlot <= 75)) {
      // Staggered slots have their own approach path alongside a parked car.
      paceKmh = gridReady ? 0 : Math.max(7, Math.min(65, 3.6 * Math.sqrt(3.6 * Math.max(0, remaining))));
    }
    return { id: d.id, order: index < 0 ? null : index + 1, target, parked, pit: m ?? null,
      formed, progress: d.formation?.m ?? null,
      gridTarget: slot ? gridTarget(slot, slotProgress) : null, gridReady,
      paceKmh: Number.isFinite(paceKmh) ? Math.round(paceKmh) : null };
  });
}

export function warmupSample(room, driver, t) {
  if (!room.warmup || room.warmup.stage === "hold") return;
  const layout = room.layout, slot = layout.grid[room.start.grid.indexOf(driver.id)], motion = driver.motion;
  if (!slot || !motion) return;
  const prev = driver.warmupRun ?? { m: 0, s: slot.s, pos: [slot.x, slot.y, slot.z], t: room.warmup.releaseAt, speed: 0, complete: false };
  const line = sampleAtOrAfter(layout.samples, motion.s).p;
  const dt = Math.max(0, t - prev.t);
  const delta = step(motion.s, prev.s, layout.length);
  const displacement = Math.hypot(motion.pos[0] - prev.pos[0], motion.pos[2] - prev.pos[2]);
  // The readiness freshness window measures whether a parked car is still
  // connected. Do not use it to throw away plausible travel during a brief
  // telemetry gap, or every later sample may be rejected against a stale pose.
  const limit = dt <= freshMs ? 12 + .123 * dt : dt <= 6000
    ? Math.min(180, 16 + Math.max(75, prev.speed, motion.speed) / 3.6 * dt / 1000) : 12;
  if (Math.hypot(motion.pos[0] - line[0], motion.pos[2] - line[2]) > 28 || Math.abs(motion.pos[1] - line[1]) > 18) {
    driver.warmupProbe = null;
    return;
  }
  let m = prev.m + delta;
  if (Math.abs(delta) > limit || displacement > limit) {
    const probe = driver.warmupProbe;
    driver.warmupProbe = motion;
    const age = t - (probe?.t ?? t);
    if (dt <= 6000 || age <= 0 || age > freshMs || Math.abs(step(motion.s, probe.s, layout.length)) > 12 + .123 * age ||
        Math.hypot(motion.pos[0] - probe.pos[0], motion.pos[2] - probe.pos[2]) > 12 + .123 * age) return;
    // Resume counting from an observed neighboring pair. Do not count the
    // unobserved jump as driving distance.
    m = prev.m + step(motion.s, probe.s, layout.length);
  }
  driver.warmupProbe = null;
  driver.warmupRun = { m, s: motion.s, pos: motion.pos, t, speed: motion.speed,
    complete: prev.complete || (t - room.warmup.releaseAt >= layout.length / .125 && m >= layout.length - 7) };
}

export function warmupRows(room, eligible, t) {
  if (!room.warmup || !room.layout) return [];
  const layout = room.layout;
  return eligible.map(d => {
    const index = room.start.grid.indexOf(d.id), slot = layout.grid[index];
    const run = d.warmupRun;
    const parking = !slot || !run?.complete ? "lap" : run.t !== d.motion?.t ? "telemetry" : warmupParking(layout, slot, d.motion, t);
    // The autonomous grid controller can settle at exactly zero. Keep the
    // painted-box tolerance of the human and the mixed runner's local pilot.
    const gridStatus = room.drill && !d.pilot && parking === "ready" && d.motion.speed > .1 ? "stop" : parking;
    return { id: d.id, order: index + 1, progress: run?.m ?? 0,
      gridTarget: slot ? gridTarget(slot, layout.length) : null, gridStatus, gridReady: gridStatus === "ready" };
  });
}

export function formationIssue(rows) {
  const waiting = rows.filter(d => !d.formed || d.order == null || !Number.isFinite(d.progress)).length;
  if (waiting) return `还有 ${waiting} 辆车未出站或缺少最新编队位置`;
  const order = rows.slice().sort((a, b) => a.order - b.order);
  if (!order.length || order[0].order !== 1) return "等待确认编队领跑车";
  if (order.some((d, i) => i > 0 && (d.order !== i + 1 || order[i - 1].progress - d.progress < 3))) return "请按重启顺序保持至少 3 米间距";
  // An ordered 24-car train at the 13 m target already measures 299 m.
  const limit = Math.max(260, 15 * (order.length - 1) + 30);
  return order[0].progress - order.at(-1).progress < limit ? null : "车阵尚未收拢";
}

export function formationReady(room, rows) {
  const lead = rows.find(r => r.order === 1);
  return Number.isFinite(lead?.progress) && lead.progress >= room.length - room.layout.exitS - 350 && !formationIssue(rows);
}

export function nextFormationLine(room, m) {
  const line = room.length - room.layout.exitS;
  return line + Math.max(0, Math.ceil((m - line) / room.length)) * room.length;
}
