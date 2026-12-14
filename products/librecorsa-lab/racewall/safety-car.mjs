import { freshMs } from "./race-safety.mjs";

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const wrap = (s, length) => ((s % length) + length) % length;
const step = (s, before, length) => wrap(s - before + length / 2, length) - length / 2;
const lerp = (a, b, f) => a + (b - a) * f;
const smooth = f => f * f * (3 - 2 * f);
const nextS = (s, from, length, margin = 0) => s + (1 + Math.floor((from + margin - s) / length)) * length;
const speedAt = (layout, s) => trackPoint(layout, s).kmh;
const finite = Number.isFinite;
const rounded = (x, digits = 1) => Number(x.toFixed(digits));
const error = (status, message) => Object.assign(Error(message), { status });
const LOST_CONTACT_MS = 6000;
const SC_PULLAWAY = 2.4;
const SC_ROAD_BRAKE_MS2 = 5.4;
const SC_RECALL_PLAN_BRAKE_MS2 = 5;
const SC_RECALL_FOLLOW_CEILING = 285;
const SC_QUEUED_ACCEL_MS2 = 1.65;
// Dry AMG GT3 skill-100 expected speeds, limited by the same planner on the SC's centreline.
// Reproduce with physics-ab/generate-safety-car-reference.mjs. The values are uniformly spaced around each lap.
const SC_RECALL_KMH = {
  // BEGIN generated dry AMG GT3 profile
  5895: [ // Full layout, dry skill 100, planner grip 1.01.
    198, 201, 203, 205, 207, 209, 211, 213, 215, 217, 219, 220, 222, 223, 225, 226, 227, 210, 211, 199, 202, 204,
    207, 194, 180, 175, 178, 185, 193, 215, 223, 225, 227, 230, 232, 234, 236, 238, 239, 241, 243, 245, 246, 248,
    239, 216, 192, 171, 162, 173, 165, 153, 147, 136, 124, 112, 107, 115, 128, 134, 139, 145, 149, 154, 158, 162,
    166, 169, 172, 175, 178, 180, 171, 143, 113, 94, 90, 95, 107, 114, 123, 132, 141, 149, 156, 135, 105, 81,
    77, 78, 81, 88, 98, 109, 117, 125, 131, 137, 142, 146, 150, 154, 158, 162, 151, 123, 95, 79, 76, 80,
    91, 105, 117, 128, 137, 145, 152, 159, 165, 171, 176, 181, 185, 190, 194, 198, 201, 205, 208, 211, 214, 216,
    219, 222, 224, 227, 229, 232, 234, 236, 239, 241, 243, 245, 247, 249, 251, 253, 255, 257, 258, 260, 261, 263,
    264, 265, 266, 267, 267, 268, 268, 269, 269, 270, 270, 270, 270, 270, 270, 269, 269, 259, 235, 210, 184, 158,
    128, 98, 79, 74, 73, 73, 81, 94, 108, 121, 132, 141, 150, 157, 164, 170, 176, 181, 186, 190, 194, 197,
    199, 173, 146, 116, 80, 78, 94, 108, 119, 128, 135, 142, 148, 153, 157, 161, 165, 168, 172, 175, 178, 181,
    184, 187, 189, 192, 195, 197, 200, 203, 205, 208, 211, 213, 216, 218, 220, 222, 223, 225, 227, 229, 231, 214,
    194, 174, 154, 132, 108, 91, 84, 85, 91, 103, 115, 125, 133, 140, 146, 152, 157, 162, 166, 170, 174, 178,
    179, 167, 155, 147, 137, 130, 126, 128, 137, 149, 153, 158, 162, 166, 169, 173, 176, 179, 182, 185, 187, 188,
    174, 157, 146, 144, 170, 175, 162, 174, 165, 158, 154, 153, 170, 159, 132, 109, 103, 104, 126, 134, 141, 148,
    155, 161, 165, 170, 173, 176, 178, 180, 177, 164, 159, 162, 166, 147, 128, 123, 124, 133, 155, 161, 167, 172,
    176, 179, 182, 185, 188, 191, 194, 197, 200, 201, 199, 170, 138, 109, 86, 71, 68, 75, 90, 103, 114, 123,
    130, 137, 143, 149, 154, 159, 164, 168, 173, 176, 180, 184, 187, 190, 193, 195,
  ],
  5340: [ // Short layout, dry skill 100, planner grip 0.94.
    196, 198, 201, 203, 205, 207, 209, 211, 213, 215, 216, 218, 219, 221, 223, 224, 226, 227, 229, 230, 232, 233,
    235, 237, 232, 226, 231, 237, 245, 247, 248, 250, 251, 252, 254, 255, 256, 257, 259, 260, 261, 262, 258, 238,
    217, 194, 172, 157, 157, 159, 146, 139, 135, 128, 113, 105, 103, 133, 135, 138, 143, 148, 152, 156, 160, 164,
    167, 170, 173, 173, 146, 125, 179, 183, 184, 186, 188, 181, 156, 129, 102, 71, 52, 53, 72, 89, 104, 117,
    127, 136, 144, 152, 158, 164, 170, 175, 179, 184, 188, 192, 195, 199, 202, 206, 209, 212, 216, 219, 222, 224,
    227, 230, 232, 235, 237, 239, 241, 244, 246, 247, 249, 251, 252, 253, 254, 255, 256, 257, 258, 259, 259, 260,
    260, 260, 260, 260, 260, 260, 255, 232, 210, 185, 159, 132, 103, 82, 69, 62, 66, 76, 90, 104, 117, 127,
    137, 145, 153, 160, 166, 172, 177, 182, 186, 189, 192, 195, 198, 200, 202, 205, 207, 209, 210, 212, 214, 215,
    216, 217, 218, 197, 176, 156, 163, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 233, 234, 236, 237, 239,
    240, 230, 223, 226, 234, 245, 245, 233, 217, 198, 178, 157, 136, 116, 98, 86, 81, 83, 102, 111, 120, 128,
    135, 141, 147, 153, 158, 162, 166, 170, 174, 177, 167, 158, 150, 139, 131, 124, 121, 125, 133, 151, 154, 157,
    160, 164, 167, 170, 173, 176, 179, 182, 184, 182, 164, 148, 140, 138, 178, 164, 155, 164, 156, 150, 147, 149,
    167, 150, 123, 103, 99, 102, 142, 145, 150, 155, 161, 166, 171, 174, 176, 177, 178, 179, 168, 156, 153, 176,
    161, 140, 123, 119, 120, 132, 187, 189, 192, 195, 197, 200, 202, 204, 206, 208, 210, 212, 214, 210, 184, 158,
    132, 106, 85, 71, 68, 84, 94, 105, 115, 123, 130, 137, 143, 148, 153, 158, 163, 167, 171, 175, 178, 182,
    185, 188, 191, 193,
  ],
  // END generated dry AMG GT3 profile
};
const recallPlans = new Map();
// Same warm-tyre AMG GT3 traction samples as the native AI, m/s and m/s².
const AMG_TRACTION = [[15, 7.90], [25, 7.04], [35, 5.40], [45, 3.95], [55, 2.67], [65, 1.54], [75, .45], [85, 0]];
const APPROACH_WINDOW_M = 380;
const SC_QUEUE_GAP_M = 14;
const QUEUE_ENTER_M = 38;
const QUEUE_KEEP_M = 48;
const QUEUE_SIGNAL_GRACE_MS = 2500;
const UNLAP_SAMPLE_MS = 850;
const UNLAP_PAIR_MS = 220;
const UNLAP_TAIL_CONFIRM_MS = 250;

function laneTravelSeconds(distance, speed, limit) {
  const v = clamp(speed, 0, limit);
  const accelM = (limit ** 2 - v ** 2) / (2 * SC_PULLAWAY);
  return distance <= accelM ? (Math.sqrt(v ** 2 + 2 * SC_PULLAWAY * distance) - v) / SC_PULLAWAY
    : (limit - v) / SC_PULLAWAY + (distance - accelM) / limit;
}

function approachCap(gapM, aheadKmh) {
  if (gapM < 0 || gapM > APPROACH_WINDOW_M) return null;
  // Begin shedding speed well before the 38 m confirmed queue window.
  // Preserve a rolling gap while the SC accelerates or brakes on entry.
  const aheadMs = Math.max(7, aheadKmh / 3.6 - 1.8);
  return Math.sqrt(aheadMs ** 2 + 2 * 4.1 * Math.max(0, gapM - SC_QUEUE_GAP_M)) * 3.6;
}

function followTarget(gap, speed, ceiling = 160) {
  // Applying the same braking envelope before and after pickup avoids a throttle step at the queue threshold.
  return clamp(Math.min(speed + clamp((gap - SC_QUEUE_GAP_M) * 1.6, -45, 30), approachCap(gap, speed) ?? Infinity), 18, ceiling);
}

function recallPlan(layout) {
  const raw = SC_RECALL_KMH[layout.length];
  if (!raw) return null;
  const cached = recallPlans.get(layout.length);
  if (cached) return cached;
  const v = raw.map(speed => speed / 3.6);
  const ds = layout.length / v.length;
  // The SC keeps a gentler brake envelope than a race car. Sand off the
  // steeper braking lengths before runtime, including bends around lap wrap.
  for (let i = 2 * v.length - 1; i >= 0; i--) {
    const a = i % v.length, b = (i + 1) % v.length;
    v[a] = Math.min(v[a], Math.sqrt(v[b] ** 2 + 2 * SC_RECALL_PLAN_BRAKE_MS2 * ds));
  }
  const plan = { v, ds };
  recallPlans.set(layout.length, plan);
  return plan;
}

function recallSpeedMs(plan, layout, s) {
  const f = wrap(s, layout.length) / plan.ds, i = Math.floor(f);
  return lerp(plan.v[i % plan.v.length], plan.v[(i + 1) % plan.v.length], f - i);
}

function recallAcceleration(speed) {
  for (let i = 1; i < AMG_TRACTION.length; i++) {
    const [b, to] = AMG_TRACTION[i], [a, from] = AMG_TRACTION[i - 1];
    if (speed <= b) return Math.min(4.8, lerp(from, to, clamp((speed - a) / (b - a), 0, 1)));
  }
  return 0;
}

function trackPoint(layout, distance) {
  const { samples, length } = layout, s = wrap(distance, length);
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const i = (lo + hi) >>> 1;
    if (samples[i].s <= s) lo = i + 1; else hi = i;
  }
  const a = samples[Math.max(0, lo - 1)], b = samples[lo % samples.length];
  const span = wrap(b.s - a.s, length), f = span ? wrap(s - a.s, length) / span : 0;
  return { x: lerp(a.p[0], b.p[0], f), y: lerp(a.p[1], b.p[1], f), z: lerp(a.p[2], b.p[2], f),
    kmh: lerp(a.v, b.v, f), width: lerp(a.w, b.w, f) };
}

function pitPoint(layout, m, route) {
  let lo = 0, hi = layout.lane.length - 1;
  while (lo < hi) {
    const i = (lo + hi + 1) >>> 1;
    if (layout.lane[i].at <= m) lo = i; else hi = i - 1;
  }
  const row = layout.lane[lo], f = clamp((m - row.at) / row.length, 0, 1);
  const pit = { x: row.a + row.dx * f, y: row.y + row.dy * f, z: row.b + row.dz * f };
  const blendM = 25;
  const fRoad = route === "enter" ? clamp(1 - m / blendM, 0, 1) : clamp(1 - (layout.merge - m) / blendM, 0, 1);
  if (!fRoad) return pit;
  const road = trackPoint(layout, route === "enter" ? layout.entryS + m : layout.exitS - (layout.merge - m));
  return Object.fromEntries(["x", "y", "z"].map(key => [key, lerp(pit[key], road[key], smooth(fRoad))]));
}

// The authored pit branch defines the league's two SC timing lines. The
// original RISE geometry has no separate FIA marshal-loop coordinates.
export function leagueSafetyCarLines(layout) {
  if (!layout?.lane?.length || !layout?.samples?.length) return null;
  const { length, entryS, exitS, merge } = layout;
  if (![length, entryS, exitS, merge].every(finite) || entryS <= length * .75 || entryS >= length ||
      exitS <= 0 || exitS >= length * .25 || merge <= 0 || merge > layout.laneLength + 1) return null;
  const aligned = (s, m) => {
    const road = trackPoint(layout, s);
    const lane = layout.lane.find(part => part.at + part.length >= m) ?? layout.lane.at(-1);
    const f = clamp((m - lane.at) / lane.length, 0, 1);
    return Math.abs(road.y - lane.y - lane.dy * f) <= 6 &&
      Math.hypot(road.x - lane.a - lane.dx * f, road.z - lane.b - lane.dz * f) <= 32;
  };
  return aligned(entryS, 0) && aligned(exitS, merge) ? { sc1: entryS, control: 0, sc2: exitS } : null;
}

function vehiclePose(layout, state, dynamics = false) {
  if (state.route === "parked") return null;
  const road = state.route === "track", distance = road ? state.roadM : state.pitM;
  const get = m => road ? trackPoint(layout, m) : pitPoint(layout, clamp(m, 0, layout.merge), state.route);
  const p = get(distance), front = get(distance + 1), back = get(distance - 1);
  const pose = { x: rounded(p.x, 2), y: rounded(p.y + .045, 2), z: rounded(p.z, 2),
    yaw: rounded(Math.atan2(front.x - back.x, front.z - back.z), 4),
    s: rounded(wrap(road ? distance : layout.entryS +
      wrap(layout.exitS - layout.entryS, layout.length) * distance / layout.merge, layout.length), 2),
    speed: rounded(state.speed * 3.6), at: state.updatedAt };
  if (!dynamics) return pose;
  const heading = m => {
    const ahead = get(m + .8), behind = get(m - .8);
    return Math.atan2(ahead.x - behind.x, ahead.z - behind.z);
  };
  const turn = heading(distance + 1) - heading(distance - 1);
  return { ...pose, yawRate: rounded(Math.atan2(Math.sin(turn), Math.cos(turn)) * state.speed / 2, 4),
    verticalMs: rounded((front.y - back.y) * state.speed / 2, 3) };
}

/** The actual authored kinematic rig, plus local curvature for the lean driver clock. */
export function safetyCarContactPose(room) {
  const { layout, sc } = room;
  return layout && sc && !room.book?.final ? vehiclePose(layout, sc, true) : null;
}

// The driver-only pose channel advances motion without changing the cadence
// of steward decisions or the spectator/control status envelopes.
export function refreshSafetyCarPose(room, t) {
  if (!room.sc || room.book?.final) return null;
  advanceVehicle(room, t);
  return safetyCarContactPose(room);
}

function fresh(d, t) { return !!d?.motion && t - d.motion.t <= freshMs; }
const live = (room, d, t) => fresh(d, t) && (room.drill ? room.runner?.ws?.readyState === 1 : d.ws?.readyState === 1);
const missing = (room, d, t) => !live(room, d, t) && t - Math.max(room.sc.startedAt, d?.motion?.t ?? 0) >= LOST_CONTACT_MS;
const racers = room => (room.start?.grid ?? []).map(id => room.drivers.get(id))
  .filter(d => d && !d.dq && !d.retired && !room.book?.reports?.[d.id]);
const ranked = drivers => [...drivers].sort((a, b) => (b.progress?.distM ?? -Infinity) - (a.progress?.distM ?? -Infinity));
const unlapping = (state, id) => state.unlap?.has(id) === true;
const authorized = (state, id) => state.wave.has(id) || unlapping(state, id);

function lapBehind(room, leader, driver, t) {
  if (!leader || leader === driver || !live(room, leader, t) || !live(room, driver, t) ||
      !roadSample(room.layout, leader.motion) || !roadSample(room.layout, driver.motion) ||
      Math.abs(leader.motion.t - driver.motion.t) > UNLAP_PAIR_MS ||
      t - Math.min(leader.motion.t, driver.motion.t) > UNLAP_SAMPLE_MS) return false;
  const length = room.length, a = leader.progress, b = driver.progress;
  return finite(a?.distM) && finite(b?.distM) && Number.isInteger(a.laps) && Number.isInteger(b.laps) &&
    a.laps - b.laps >= 1 && a.distM - b.distM >= length + 1 &&
    Math.abs(step(wrap(a.distM, length), leader.motion.s, length)) <= 32 &&
    Math.abs(step(wrap(b.distM, length), driver.motion.s, length)) <= 32;
}

export function canDeploySafetyCar(room, t) {
  const layout = room.layout;
  return !!(!room.timed && !room.sc && !room.restart && room.flag === "green" && room.outAt !== null && room.outAt <= t &&
    room.book && !room.book.final && layout?.samples?.length > 2 && layout.lane?.length > 2 &&
    [layout.entryS, layout.exitS, layout.merge, layout.start, layout.end, layout.pitKmh].every(finite));
}

function details(room, t) {
  const state = room.sc, layout = room.layout, all = racers(room), length = layout.length;
  const eligible = ranked(all), available = eligible.filter(d => !missing(room, d, t));
  const isPitting = d => live(room, d, t) && d.motion.pit != null;
  const leader = available.find(d => !isPitting(d));
  const visibleLeader = leader && live(room, leader, t) && roadSample(layout, leader.motion);
  const road = state.route === "track", frontS = road ? wrap(state.roadM, length) : null;
  const on = eligible.filter(d => live(room, d, t) && roadSample(layout, d.motion));
  const behind = s => wrap(frontS - s, length);
  const aheadOfSc = road && visibleLeader ? wrap(frontS - leader.motion.s, length) : null;
  const wave = road && ["deployed", "collecting"].includes(state.phase) && finite(aheadOfSc) && aheadOfSc > 28 && aheadOfSc < length * .55
    ? on.filter(d => d !== leader && behind(d.motion.s) > 4 && behind(d.motion.s) < aheadOfSc - 5).map(d => d.id) : [];
  const physical = road ? on.filter(d => !unlapping(state, d.id) && behind(d.motion.s) < length / 2)
    .sort((a, b) => behind(a.motion.s) - behind(b.motion.s)) : [];
  const physicalIndex = new Map(physical.map((d, i) => [d.id, i]));
  const follow = new Map();
  const observedQueue = [];
  // Even a car that the SC has picked up before the real leader must slow
  // behind it until Race Control grants it a wave-by. Only count a prefix
  // that the actual on-track leader heads as assembled for withdrawal.
  const leaderHeadsQueue = visibleLeader && physical[0] === leader;
  if (physical.length) {
    for (let i = 0; i < physical.length; i++) {
      const car = physical[i], ahead = physical[i - 1];
      const gap = ahead ? wrap(ahead.motion.s - car.motion.s, length) : behind(car.motion.s);
      const aheadId = ahead?.id ?? "sc";
      const previous = state.queueSeen.get(car.id);
      const retained = previous?.ahead === aheadId && t - previous.at <= QUEUE_SIGNAL_GRACE_MS;
      if (gap > (retained ? QUEUE_KEEP_M : QUEUE_ENTER_M) || gap < (retained ? 2 : 3) || state.wave.has(car.id)) break;
      follow.set(car.id, { ahead: ahead?.id ?? "sc", gap, speed: ahead?.motion.speed ?? state.speed * 3.6 });
      if (leaderHeadsQueue) observedQueue.push({ id: car.id, ahead: aheadId, at: Math.min(car.motion.t, ahead?.motion.t ?? t) });
    }
  }
  // Confirm the link of each previously observed follower separately. A temporarily detached leader
  // invalidates the full SC→P1→… path, but does not break intact P2→P3 and P3→P4 links behind it.
  const confirmed = new Map(observedQueue.map(row => [row.id, row]));
  for (let i = 1; i < physical.length; i++) {
    const car = physical[i], ahead = physical[i - 1], previous = state.queueSeen.get(car.id);
    if (confirmed.has(car.id) || previous?.ahead !== ahead.id || t - previous.at > QUEUE_SIGNAL_GRACE_MS ||
        state.wave.has(car.id) || state.wave.has(ahead.id)) continue;
    const gap = wrap(ahead.motion.s - car.motion.s, length);
    if (gap < 2 || gap > QUEUE_KEEP_M) continue;
    confirmed.set(car.id, { id: car.id, ahead: ahead.id, at: Math.min(car.motion.t, ahead.motion.t) });
    if (!follow.has(car.id)) follow.set(car.id, { ahead: ahead.id, gap, speed: ahead.motion.speed });
  }
  // The group stays in legal physical order after the SC starts peeling off.
  const currentQueue = road && !state.releaseAt ? follow : new Map();
  const plannedOrder = state.order.filter(id => eligible.some(d => d.id === id));
  const order = ["in-this-lap", "restart", "finish"].includes(state.phase) && plannedOrder.length ? plannedOrder
    : road && observedQueue.length ? observedQueue.map(d => d.id) : plannedOrder;
  const activeWave = [...state.wave.keys()].filter(id => available.some(d => d.id === id));
  const activeUnlap = [...(state.unlap?.keys() ?? [])].filter(id => available.some(d => d.id === id));
  const unlapCandidates = state.gates && road && leaderHeadsQueue && ["collecting", "queued"].includes(state.phase) &&
    !activeWave.length && !activeUnlap.length && state.releaseAt === null ? on.filter(d => {
      const checked = state.observed.get(d.id)?.unlapCheck;
      return checked?.leader === leader.id && checked.lapped && !state.unlapComplete.has(d.id) &&
        observedQueue.some(row => row.id === d.id) && lapBehind(room, leader, d, t);
    }).map(d => d.id) : [];
  const requiringQueue = available.filter(d => !isPitting(d));
  // Only the displayed count gets a short telemetry grace period. Gap/passing decisions still use fresh poses.
  const queued = road ? requiringQueue.filter(d => !authorized(state, d.id) &&
    (confirmed.has(d.id) || t - (state.queueSeen.get(d.id)?.at ?? -Infinity) <= QUEUE_SIGNAL_GRACE_MS)).length : 0;
  const ready = observedQueue.length > 0 && observedQueue.length === requiringQueue.length && activeWave.length === 0;
  const releasePending = state.phase === "restart" || state.phase === "in-this-lap" || state.phase === "finish" && !road;
  // Keep the frozen restart order intact, but pace each on-track car behind the next on-track car.
  const holdOrder = releasePending ? order.filter(id => !isPitting(room.drivers.get(id))) : order;
  const pacingLeader = isPitting(room.drivers.get(state.restartLeader)) ? holdOrder[0] : state.restartLeader;
  const rows = eligible.map(d => {
    const cleared = state.cleared.has(d.id), leaderPaces = state.phase === "in-this-lap" && pacingLeader === d.id;
    const hold = (releasePending || leaderPaces) && !cleared;
    const permit = state.unlap?.get(d.id);
    const attached = hold ? null : currentQueue.get(d.id), action = cleared ? "clear" : !live(room, d, t) ? "stale"
      : d.motion.pit != null ? "pit" : activeWave.includes(d.id) ? "wave-by"
      : permit?.stage === "passing" ? "unlap-pass" : permit?.stage === "returning" ? "unlap-return" : hold ? "hold"
      : attached ? "follow" : "catch-up";
    const recallingLead = action === "hold" && road && leaderPaces;
    const index = physicalIndex.get(d.id);
    const chaseAhead = action === "catch-up" && road && index != null ? physical[index - 1] : null;
    // A drill leader that just crossed the SC still needs its braking envelope.
    // The unsigned gap wraps to nearly a lap at that point and excludes it from the physical queue.
    const signedLeadGap = room.drill && action === "catch-up" && road && visibleLeader && d === leader && index == null
      ? step(frontS, d.motion.s, length) : null;
    const overrunGap = signedLeadGap !== null && signedLeadGap < 0 && signedLeadGap >= -QUEUE_KEEP_M ? signedLeadGap : null;
    const ahead = recallingLead || overrunGap !== null ? "sc" : attached?.ahead ?? (hold ? holdOrder[holdOrder.indexOf(d.id) - 1] ?? null
      : action === "catch-up" && road && index != null ? chaseAhead?.id ?? "sc" : null);
    const preceding = !attached && ahead ? room.drivers.get(ahead)?.motion : null;
    const heldGap = recallingLead ? step(frontS, d.motion.s, length) :
      action === "hold" && preceding && fresh(room.drivers.get(ahead), t) && fresh(d, t) ? wrap(preceding.s - d.motion.s, length) : null;
    const roadGap = action === "catch-up" && road && index != null ? (chaseAhead ? wrap(chaseAhead.motion.s - d.motion.s, length) : behind(d.motion.s)) : overrunGap;
    const gap = attached?.gap ?? heldGap ?? roadGap;
    const pace = d.scPace?.stamp === state.startedAt && t - d.scPace.at <= freshMs ? d.scPace : null;
    const onPace = pace?.targetKmh ?? null;
    const trackPace = fresh(d, t) ? speedAt(layout, d.motion.s) : null;
    const roadApproach = roadGap != null ? approachCap(Math.max(0, roadGap), chaseAhead?.motion.speed ?? state.speed * 3.6) : null;
    const mergeApproach = action === "catch-up" && state.route === "exit" && state.mergeCleared && d === leader
      ? approachCap(wrap(layout.exitS - d.motion.s, length), layout.pitKmh * .8) : null;
    const base = onPace ?? (trackPace == null ? null : clamp(trackPace * .75, 90, 220));
    // Native AI are invited to close the gap, then back off via the same gap envelope as the human guidance.
    const catchUp = room.drill && road && trackPace != null ? Math.max(base ?? 0, clamp(trackPace * .83, 78, 220)) : base;
    const cap = roadApproach ?? mergeApproach;
    const recallCap = recallingLead && gap !== null && gap > -100 ? approachCap(Math.max(0, gap), state.speed * 3.6) : null;
    const target = action === "follow" ? followTarget(attached.gap, attached.speed)
      : action === "hold" ? (recallingLead ? recallCap ?? catchUp : preceding && gap !== null && gap <= APPROACH_WINDOW_M ?
        followTarget(gap, preceding.speed, state.phase === "in-this-lap" && road ? SC_RECALL_FOLLOW_CEILING : undefined) :
        state.restartLeader === d.id ? null : catchUp)
      : action === "wave-by" ? Math.min(165, onPace ?? 120)
      : action === "unlap-pass" || action === "unlap-return" ? Math.min(action === "unlap-pass" ? 165 : 185, catchUp ?? 135)
      : action === "catch-up" ? (cap === null ? catchUp : Math.min(cap, catchUp ?? Infinity))
      : null;
    return { id: d.id, state: action, ahead, gapM: finite(gap) ? rounded(gap) : null,
      targetKmh: finite(target) ? Math.round(target) : null,
      cleared };
  });
  return { rows, leader, queued, observedQueue, confirmed, total: requiringQueue.length, order, ready, wave, activeWave,
    activeUnlap, unlapCandidates, available };
}

function currentCatchUpDelta(state, driver, t, row) {
  const pace = driver?.scPace;
  if (row?.state !== "catch-up" || row.cleared || pace?.stamp !== state.startedAt ||
      !finite(pace?.at) || t - pace.at > freshMs || pace.pit || !finite(pace.targetKmh) ||
      !finite(pace.deltaS) || driver.retired || driver.dq) return null;
  return rounded(pace.deltaS, 2);
}

export function safetyCarDelta(room, driver, t, row = room.sc?.details?.rows.find(r => r.id === driver.id)) {
  return room.sc ? currentCatchUpDelta(room.sc, driver, t, row) : null;
}

export function safetyCarStatus(room, t, id) {
  const state = room.sc;
  if (!state) return null;
  const d = state.details ?? details(room, t);
  const rows = (id ? d.rows.filter(row => row.id === id) : d.rows).map(row =>
    ({ ...row, deltaS: currentCatchUpDelta(state, room.drivers.get(row.id), t, row) }));
  const self = id ? rows[0] ?? null : null;
  return { phase: state.phase, route: state.route, pose: room.book?.final ? null : vehiclePose(room.layout, state), lights: state.lights,
    leader: state.restartLeader ?? d.leader?.id ?? null, queued: d.queued, queuedFresh: d.confirmed.size, total: d.total,
    canCallIn: ["collecting", "queued"].includes(state.phase) && state.route === "track",
    canCancelIn: state.phase === "in-this-lap" && state.route === "track",
    canWaveBy: d.wave.length > 0 && state.route === "track" && !d.activeWave.length && !d.activeUnlap?.length, waveBy: d.activeWave,
    canUnlap: (d.unlapCandidates?.length ?? 0) > 0, unlap: d.activeUnlap ?? [], unlapComplete: [...(state.unlapComplete ?? [])],
    releaseAt: state.releaseAt, drivers: rows, ...(id && { self }) };
}

function callIn(room, finish, count) {
  const state = room.sc, layout = room.layout;
  state.phase = finish ? "finish" : "in-this-lap";
  state.lights = "off";
  state.unlap?.clear();
  if (state.route === "track") state.pitAt = nextS(layout.entryS, state.roadM, layout.length, finish ? 0 : 30);
  else if (state.route === "exit") state.pitAt = nextS(layout.entryS, layout.exitS, layout.length);
  state.restartLeader = count?.leader?.id ?? null;
  if (!finish && count) {
    // A manually recalled field can still be spread out. Keep the current leader and include every waiting car.
    state.order = [...new Set([state.restartLeader, ...count.order, ...count.available.map(d => d.id)].filter(Boolean))];
    state.wave.clear();
  }
}

export function issueSafetyCar(room, mode, t) {
  if (mode === "deploy") {
    if (!canDeploySafetyCar(room, t)) throw error(409, "实体安全车仅可在绿旗正赛中部署。");
    const layout = room.layout;
    // Pick up the car rolling out of the pit lane. Keep the full braking
    // distance to the hold point even when the merge is blocked on deployment.
    const pitM = Math.max(layout.start, layout.merge - 105);
    const rollout = Math.min(layout.pitKmh / 3.6, Math.sqrt(8 * Math.max(0, layout.merge - 32 - pitM)));
    room.sc = { phase: "deployed", route: "exit", pitM, roadM: layout.exitS,
      speed: rollout, lights: "amber", startedAt: t, updatedAt: t, pitAt: null, atPit: null, clearAt: null,
      releaseAt: null, restartLeader: null, mergeSince: null, mergeCleared: false, order: [], wave: new Map(), cleared: new Set(), observed: new Map(),
      passPairs: new Map(), passEvidence: new Set(), queueSeen: new Map(), fullQueueAt: null, details: null,
      gates: leagueSafetyCarLines(layout), unlap: new Map(), unlapComplete: new Set() };
    room.flag = "sc";
    return "sc-deploy";
  }
  const state = room.sc;
  if (!state) throw error(409, "当前赛道上没有实体安全车。");
  const counts = details(room, t);
  if (mode === "in-this-lap") {
    if (!["collecting", "queued"].includes(state.phase) || state.route !== "track") throw error(409, "实体安全车驶上主赛道后，裁判即可召回。");
    callIn(room, false, counts);
    state.details = null;
    return "sc-in-this-lap";
  }
  if (mode === "cancel-in") {
    if (state.phase !== "in-this-lap" || state.route !== "track") throw error(409, "安全车已经进入维修道，无法取消召回。");
    state.phase = counts.ready ? "queued" : "collecting";
    state.lights = "amber";
    state.pitAt = state.restartLeader = null;
    state.details = null;
    return "sc-cancel-in";
  }
  if (mode === "wave-by") {
    if (!counts.wave.length || counts.activeWave.length || counts.activeUnlap.length) throw error(409, "当前没有需要放行的车辆。");
    for (const id of counts.wave) state.wave.set(id, { at: t, behind: true });
    state.details = details(room, t);
    return "sc-wave-by";
  }
  if (mode === "unlap") {
    if (!counts.unlapCandidates.length) throw error(409, "当前没有已核实且在队的被套圈车辆可以解套。");
    for (const id of counts.unlapCandidates) {
      state.unlap.set(id, { stage: "passing", at: t, lastBehind: null, lastRel: null, distance: 0,
        passedAt: null, returnGates: [], gateTimes: {}, gateIndex: 0, rejoinAt: null, rejoinLastAt: null });
      state.passPairs.delete(id);
    }
    state.details = details(room, t);
    return "sc-unlap";
  }
  throw error(400, "请选择有效的实体安全车指令。");
}

function advanceVehicle(room, t) {
  const state = room.sc, layout = room.layout;
  const stepS = clamp((t - state.updatedAt) / 1000, 0, 1.5);
  if (!stepS) return;
  state.updatedAt = t;
  let left = stepS;
  while (left > 1e-6) {
    const dt = Math.min(left, .1); left -= dt;
    if (state.route === "parked") break;
    if (state.route === "track") {
      const at = state.roadM;
      const recall = state.phase === "in-this-lap" && recallPlan(layout);
      const queued = state.phase === "queued";
      let paceMs;
      if (recall) {
        // The target includes the GT3's straight-line acceleration and the
        // corner limits of the actual road path, with a small brake preview.
        paceMs = Math.min(recallSpeedMs(recall, layout, at), recallSpeedMs(recall, layout, at + state.speed * .25));
      } else {
        const curve = Math.min(speedAt(layout, at), speedAt(layout, at + state.speed * 1.6));
        const collecting = state.phase === "deployed" || state.phase === "collecting";
        // Once the full pack has attached, roll a little faster without the sharp
        // pull-away that could detach the tail. Pickup and finish keep their pace.
        paceMs = (queued ? clamp(curve * .56, 65, 115)
          : collecting ? clamp(curve * .48, 58, 94) : clamp(curve * .52, 65, 130)) / 3.6;
      }
      const nearEntry = state.pitAt === null ? Infinity : Math.max(0, state.pitAt - at);
      // Start slowing with a substep of lead distance so the faster recall
      // meets the existing pit limit on the first frame on the branch.
      const entryDistance = recall ? Math.max(0, nearEntry - state.speed * dt) : nearEntry;
      const target = Math.min(paceMs, Math.sqrt((layout.pitKmh / 3.6) ** 2 + 2 * SC_ROAD_BRAKE_MS2 * entryDistance));
      const acceleration = recall ? recallAcceleration(state.speed) : queued ? SC_QUEUED_ACCEL_MS2 : 2.8;
      state.speed += clamp(target - state.speed, -SC_ROAD_BRAKE_MS2 * dt, acceleration * dt);
      state.roadM += state.speed * dt;
      if (state.pitAt !== null && state.roadM >= state.pitAt) {
        state.pitM = state.roadM - state.pitAt;
        state.route = "enter";
        state.atPit = t;
      }
    } else {
      const parkM = Math.max(layout.start + 65, layout.merge - 145);
      const holdM = layout.merge - 30;
      if (state.route === "exit" && !state.mergeCleared) {
        if (state.pitM >= holdM - 20) state.mergeSince ??= t;
        const classified = ranked(racers(room));
        const approaching = classified.filter(d => live(room, d, t) && roadSample(layout, d.motion));
        const lead = classified.find(d => !missing(room, d, t) && !(live(room, d, t) && d.motion.pit != null));
        // A stationary leader has no finite ETA. Never require it to accelerate
        // before the SC can leave the pit branch. Check the whole merge corridor,
        // including traffic behind the leader, before committing to the road.
        const ours = laneTravelSeconds(layout.merge - state.pitM, state.speed, layout.pitKmh / 3.6);
        const waiting = state.mergeSince !== null && t - state.mergeSince >= 4000;
        const clear = approaching.every(d => {
          const gap = step(layout.exitS, d.motion.s, layout.length);
          const speed = d.motion.speed / 3.6;
          if (Math.abs(gap) < (speed < 1 ? 14 : 38)) return false;
          if (gap < 0 || speed < 1) return true;
          // Preserve the first-pickup braking envelope for P1. A passing
          // backmarker gets priority until it has cleared the merge.
          const arrival = gap / speed;
          return d === lead ? arrival >= Math.max(2.6, ours - 1.9)
            : arrival > ours + 1.5 || arrival < ours - 3;
        });
        if (clear && (approaching.includes(lead) || waiting)) state.mergeCleared = true;
      }
      const stopAt = state.route === "enter" ? parkM : state.mergeCleared ? Infinity : holdM;
      const target = Math.min(layout.pitKmh / 3.6, Math.sqrt(2 * 4.0 * Math.max(0, stopAt - state.pitM)));
      state.speed += clamp(target - state.speed, -4.2 * dt, SC_PULLAWAY * dt);
      state.pitM += Math.min(state.speed * dt, Math.max(0, stopAt - state.pitM));
      if (state.route === "enter" && state.pitM >= parkM - .15) {
        state.route = "parked"; state.speed = 0;
      } else if (state.route === "exit" && state.pitM >= layout.merge) {
        state.roadM = layout.exitS + state.pitM - layout.merge;
        state.route = "track";
      }
    }
  }
}

function roadSample(layout, p) {
  if (p.pit != null) return false;
  const road = trackPoint(layout, p.s);
  return Math.abs(p.pos[1] - road.y) < 5 && Math.hypot(p.pos[0] - road.x, p.pos[2] - road.z) <= road.width / 2 + 2.5;
}

function orderedGates(gates, s, length) {
  return Object.entries(gates).map(([name, line]) => ({ name, distance: wrap(line - s, length) || length }))
    .sort((a, b) => a.distance - b.distance);
}

function observeUnlap(room, driver, entry, prev, sample, ds, plausible, onRoad) {
  const { sc: state, length, layout } = room, permit = state.unlap?.get(driver.id);
  if (!state.gates) return false;
  const age = sample.t - (prev?.t ?? -Infinity);
  const trusted = plausible && onRoad && age <= UNLAP_SAMPLE_MS && prev.t >= state.startedAt;
  const gates = trusted ? orderedGates(state.gates, prev.s, length).filter(gate => gate.distance <= ds) : [];
  const proof = entry.unlapProof ??= { firstLines: 0, hasExit: false, travel: 0 };
  const broken = !prev || age > UNLAP_SAMPLE_MS || !roadSample(layout, sample) || prev && !roadSample(layout, prev) ||
    ds < -.9 || ds > .15 && !plausible;
  if (broken) { proof.hasExit = false; proof.travel = 0; }
  else if (trusted && proof.firstLines === 1) proof.travel += ds;

  for (const gate of gates) {
    if (gate.name === "sc2" && proof.firstLines === 1) proof.hasExit = true;
    if (gate.name === "sc1" && (proof.firstLines === 0 || proof.firstLines === 1 && proof.hasExit && proof.travel >= .83 * length)) {
      proof.firstLines++;
      proof.hasExit = false;
      proof.travel = 0;
    }
    if (gate.name === "control" && proof.firstLines === 2 && !entry.unlapCheck) {
      // Use the actual ranked leader, never promote a pitting/disconnected P1
      // to another car just to make an invalid unlapping window actionable.
      const leader = ranked(racers(room))[0];
      entry.unlapCheck = { at: prev.t + age * gate.distance / ds, leader: leader?.id ?? null,
        lapped: lapBehind(room, leader, driver, sample.t) };
    }
  }
  if (!permit) return false;
  if (state.route !== "track" || !["collecting", "queued"].includes(state.phase) || broken) {
    state.unlap.delete(driver.id);
    return true;
  }
  if (!trusted || sample.t < permit.at) return false;
  if (permit.stage === "passing") {
    const relative = step(sample.s, wrap(state.roadM, length), length);
    if (relative <= -3 && relative >= -95) permit.lastBehind = sample.t;
    const crossed = relative >= 5 && relative <= 26 && permit.lastRel !== null &&
      permit.lastRel < 5 && relative - permit.lastRel <= ds + 3 &&
      permit.lastBehind !== null && sample.t - permit.lastBehind <= 2700;
    permit.lastRel = relative;
    if (!crossed) return false;
    permit.stage = "returning";
    permit.passedAt = sample.t;
    permit.returnGates = orderedGates(state.gates, sample.s, length).map(gate => gate.name);
    return true;
  }
  permit.distance += ds;
  for (const gate of gates) if (gate.name === permit.returnGates[permit.gateIndex]) {
    permit.gateTimes[gate.name] = Math.round(prev.t + age * gate.distance / ds);
    permit.gateIndex++;
  }
  return false;
}

// Keep timing line decisions tied to two fresh, physically plausible samples.
// Client race distance and packet arrival order cannot directly release anyone.
export function observeSafetyCar(room, driver) {
  const { sc: state, layout, length } = room, sample = driver.motion;
  if (!state || !sample) return;
  const entry = state.observed.get(driver.id) ?? {};
  const prev = entry.sample;
  if (prev && prev.t >= sample.t) return;
  entry.sample = sample;
  state.observed.set(driver.id, entry);
  const age = prev ? sample.t - prev.t : Infinity;
  const ds = prev ? step(sample.s, prev.s, length) : 0;
  const limit = Math.max(12, Math.min(125, Math.max(prev?.speed ?? 0, sample.speed) / 3.6) * age / 1000 + 8);
  const plausible = prev && age <= freshMs && ds > 0 && ds <= limit &&
    Math.hypot(sample.pos[0] - prev.pos[0], sample.pos[2] - prev.pos[2]) <= limit;
  let changed = false;
  const forwardOnRoad = plausible && roadSample(layout, prev) && roadSample(layout, sample);
  if (plausible) {
    if (forwardOnRoad && ds >= 0.3) entry.forwardAt = sample.t;
    if (sample.s < prev.s && forwardOnRoad) {
      entry.line = prev.t + (sample.t - prev.t) * (length - prev.s) / ds;
      changed = true;
    }
    if (prev.pit != null && prev.pit >= layout.end - 12 && sample.pit == null &&
        Math.abs(step(sample.s, layout.exitS, length)) < 35 && roadSample(layout, sample)) {
      entry.exit = sample.t;
      changed = true;
    }
  }
  if (observeUnlap(room, driver, entry, prev, sample, ds, plausible, forwardOnRoad)) changed = true;
  const permit = state.wave.get(driver.id);
  if (!permit) return changed;
  if (state.route !== "track" || sample.pit != null || !roadSample(layout, sample)) {
    state.wave.delete(driver.id); return true;
  }
  const relative = step(sample.s, wrap(state.roadM, length), length);
  if (plausible && permit.behind && relative >= 5 && relative < length * .20) {
    state.wave.delete(driver.id);
    return true;
  }
  return changed;
}

function passEvidence(room, d, t) {
  const state = room.sc;
  if (room.flag !== "sc" || state.releaseAt !== null) return [];
  const events = [];
  const pose = (id) => {
    if (id === "sc") return state.route === "track" && state.speed > 8 ? { s: wrap(state.roadM, room.length), t } : null;
    const driver = room.drivers.get(id), info = state.observed.get(id);
    return driver && !driver.dq && !driver.retired && !room.book?.reports?.[id] &&
      live(room, driver, t) && t - (info?.forwardAt ?? -Infinity) <= 750 && roadSample(room.layout, driver.motion)
      ? driver.motion : null;
  };
  for (const row of d.rows) {
    const old = state.passPairs.get(row.id), self = pose(row.id), freshAhead = row.state === "catch-up" ? null : row.ahead;
    if (!self || ["pit", "stale", "clear"].includes(row.state) || authorized(state, row.id)) {
      state.passPairs.delete(row.id);
      continue;
    }
    if (old && old.solid && !authorized(state, old.ahead)) {
      const before = pose(old.ahead);
      if (before && Math.abs(self.t - before.t) <= 320) {
        const gap = step(before.s, self.s, room.length), sampleAt = Math.min(self.t, before.t);
        if (gap <= -6 && gap >= -75) {
          if (sampleAt > old.sampleAt) {
            old.sampleAt = sampleAt;
            old.behindAt ??= sampleAt;
            old.reversed++;
          }
          const key = `${row.id}/${old.ahead}`;
          if (old.reversed >= 3 && sampleAt - old.behindAt >= 300 && !state.passEvidence.has(key)) {
            state.passEvidence.add(key);
            const driver = room.drivers.get(row.id), name = room.drivers.get(old.ahead)?.identity?.name ?? "安全车";
            events.push({ action: "sc-suspected-pass", driver: row.id, name: driver?.identity?.name ?? row.id,
              ahead: old.ahead, gapM: rounded(-gap), reason: `疑似超过${name}，领先约 ${Math.round(-gap)} 米，待裁判复核` });
          }
          continue;
        }
        if (Math.abs(gap) < 6) continue;
        old.behindAt = null; old.reversed = 0;
      }
    }
    const ahead = freshAhead && !authorized(state, freshAhead) ? pose(freshAhead) : null;
    if (!ahead || Math.abs(self.t - ahead.t) > 320) { state.passPairs.delete(row.id); continue; }
    const at = Math.min(self.t, ahead.t), gap = step(ahead.s, self.s, room.length);
    if (gap < 5 || gap > 45) { state.passPairs.delete(row.id); continue; }
    const entry = old?.ahead === freshAhead ? old : { ahead: freshAhead, from: at, sampleAt: at, count: 1,
      solid: false, behindAt: null, reversed: 0 };
    if (at > entry.sampleAt) { entry.sampleAt = at; entry.count++; }
    if (entry.count >= 3 && at - entry.from >= 300) entry.solid = true;
    state.passPairs.set(row.id, entry);
  }
  return events;
}

function completeUnlaps(room, details, t, events) {
  const state = room.sc;
  if (!state.unlap?.size) return;
  for (const id of state.unlap.keys()) if (!details.activeUnlap.includes(id)) state.unlap.delete(id);
  const tail = room.drivers.get(details.observedQueue.at(-1)?.id);
  for (const [id, permit] of state.unlap) {
    if (permit.stage !== "returning" || permit.distance < room.length * .84 || permit.gateIndex !== permit.returnGates.length) continue;
    const driver = room.drivers.get(id), sample = driver?.motion, ahead = tail?.motion;
    const gap = sample && ahead ? wrap(ahead.s - sample.s, room.length) : Infinity;
    const at = sample && ahead ? Math.min(sample.t, ahead.t) : -Infinity;
    if (gap < 4 || gap > QUEUE_ENTER_M || t - at > UNLAP_SAMPLE_MS || Math.abs(sample.t - ahead.t) > UNLAP_PAIR_MS ||
        !roadSample(room.layout, sample) || !roadSample(room.layout, ahead)) {
      permit.rejoinAt = permit.rejoinLastAt = null;
      continue;
    }
    if (permit.rejoinAt === null || at - permit.rejoinLastAt > UNLAP_SAMPLE_MS / 2) permit.rejoinAt = at;
    permit.rejoinLastAt = at;
    if (at - permit.rejoinAt < UNLAP_TAIL_CONFIRM_MS) continue;
    state.unlap.delete(id);
    state.unlapComplete.add(id);
    events.push({ action: "sc-unlap-complete", driver: id, name: driver.identity?.name ?? id,
      reason: "已通过安全车并经计时线核实回到车阵尾部", passedAt: permit.passedAt, lines: { ...permit.gateTimes },
      distanceM: Math.round(permit.distance), rejoinedAt: at });
    // Re-evaluate the actual tail after this car joins before admitting others.
    break;
  }
}

export function tickSafetyCar(room, t) {
  const state = room.sc;
  if (!state) return [];
  const events = [];
  advanceVehicle(room, t);
  if (room.book?.final) return events;
  const d = details(room, t);
  if (state.route === "track") {
    for (const row of d.confirmed.values()) state.queueSeen.set(row.id, { ahead: row.ahead, at: row.at });
    for (const [id, row] of state.queueSeen) if (t - row.at > QUEUE_SIGNAL_GRACE_MS) state.queueSeen.delete(id);
    if (["collecting", "queued"].includes(state.phase)) {
      if (d.ready) state.fullQueueAt = Math.min(...d.observedQueue.map(row => row.at));
      if (d.observedQueue.length && (d.ready || !state.order.length || state.phase === "collecting")) state.order = d.order;
    }
  }
  for (const id of state.wave.keys()) if (!d.activeWave.includes(id)) state.wave.delete(id);
  completeUnlaps(room, d, t, events);
  const leaderLap = d.leader?.progress?.laps;
  if (d.leader && (leaderLap >= room.start.laps - 1 || finite(room.book.firstFinishMs)) &&
      state.phase !== "finish" && !state.releaseAt) {
    callIn(room, true, d);
    events.push("sc-finish");
  } else if (state.phase === "deployed" && state.route === "track") {
    state.phase = "collecting";
    events.push("sc-collecting");
  } else if (["collecting", "queued"].includes(state.phase) && state.route === "track") {
    const recentFullQueue = state.phase === "queued" && state.fullQueueAt !== null && t - state.fullQueueAt <= QUEUE_SIGNAL_GRACE_MS;
    const next = d.ready || recentFullQueue ? "queued" : "collecting";
    if (state.phase !== next) {
      state.phase = next;
      events.push(next === "queued" ? "sc-queued" : "sc-collecting");
    }
  }
  if (state.phase === "in-this-lap" && state.route === "enter" && state.pitM >= room.layout.start) {
    state.phase = "restart";
    state.clearAt = t;
    events.push("sc-restart");
  }
  if (state.phase === "restart" && d.available.length) {
    // If the leader pits/retires before the restart, use the current eligible
    // ranking only after the original leader is demonstrably out of the queue.
    const original = room.drivers.get(state.restartLeader);
    if (state.releaseAt === null && (!original || original.retired || original.dq || room.book?.reports?.[original.id] ||
        missing(room, original, t) || (fresh(original, t) && original.motion.pit != null))) {
      const candidate = state.order.find(id => id !== state.restartLeader && d.rows.some(row => row.id === id &&
        !["pit", "stale"].includes(row.state) && roadSample(room.layout, room.drivers.get(id).motion))) ??
        (d.leader && d.leader.id !== state.restartLeader && live(room, d.leader, t) && roadSample(room.layout, d.leader.motion) ? d.leader.id : null);
      if (candidate) {
        const name = room.drivers.get(candidate)?.identity?.name ?? candidate;
        state.restartLeader = candidate;
        events.push({ action: "sc-leader-reassigned", name, reason: "原领跑离开主赛道或失去遥测，由在队车手领跑" });
      }
    }
    const leaderRow = d.rows.find(row => row.id === state.restartLeader);
    const cross = state.observed.get(state.restartLeader)?.line;
    if (state.releaseAt === null && finite(cross) && cross >= (state.atPit ?? state.clearAt) && leaderRow && !["stale", "pit"].includes(leaderRow.state)) {
      // The leader may cross between entering the pit branch and reaching the
      // pit lane's protected threshold. Remember that physical crossing, and
      // still only broadcast green after the safety car has cleared the road.
      state.releaseAt = Math.max(cross, state.clearAt);
      state.releaseCrossAt = cross;
      room.flag = "green";
      state.cleared.add(state.restartLeader);
      events.push("sc-green");
    }
    if (state.releaseAt !== null) {
      // Keep a proven control-line crossing from the moment the safety car
      // peeled off, even when it arrived before the designated leader's.
      // The leader still authorizes green; until then nobody is released.
      const lineOpensAt = state.atPit ?? state.clearAt ?? state.releaseCrossAt ?? state.releaseAt;
      for (const row of d.rows) {
        const post = state.observed.get(row.id);
        if (post?.line >= lineOpensAt || post?.exit >= state.releaseAt) state.cleared.add(row.id);
      }
    }
    if (state.releaseAt !== null && d.available.every(car => state.cleared.has(car.id))) {
      room.sc = null;
      events.push("sc-clear");
      return events;
    }
  }
  events.push(...passEvidence(room, d, t));
  state.details = details(room, t);
  return events;
}
