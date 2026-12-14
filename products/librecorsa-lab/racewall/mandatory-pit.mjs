// The native crew works for at least 2.2 seconds. The official result relies
// on observed motion at the assigned box, independently of client counters.
export const pitServiceMs = 2200;
const maxGapMs = 650;
const stopKmh = 3.5;

function project(lane, [x, y, z]) {
  let nearest = null, best = Infinity;
  for (const { a, b, dx, dz, y: h, dy, length, at } of lane) {
    const f = Math.max(0, Math.min(1, ((x - a) * dx + (z - b) * dz) / (length * length)));
    const d = (x - a - f * dx) ** 2 + (z - b - f * dz) ** 2;
    if (d < best) {
      best = d;
      nearest = { m: at + length * f, off: Math.sqrt(d), height: Math.abs(y - h - f * dy) };
    }
  }
  return nearest;
}

export function serviceBoxes(lane, raw, limitStart, limitEnd) {
  return (Array.isArray(raw) ? raw : []).flatMap(pos => {
    if (!Array.isArray(pos) || pos.length < 4 || !pos.slice(0, 4).every(Number.isFinite)) return [];
    const spot = project(lane, pos);
    if (!spot || spot.m < limitStart || spot.m > limitEnd) return [];
    const [x, y, z, yaw] = pos;
    return [{ x, y, z, m: spot.m, sin: Math.sin(yaw), cos: Math.cos(yaw), off: spot.off }];
  }).sort((a, b) => a.m - b.m);
}

function stoppedAtBox(box, motion) {
  if (motion.speed > stopKmh) return false;
  const [x, y, z] = motion.pos;
  const dx = x - box.x, dz = z - box.z;
  // Match the native service rectangle; a little tolerance absorbs pose quantization.
  return Math.abs(dx * box.sin + dz * box.cos) <= 2.85 &&
    Math.abs(dx * box.cos - dz * box.sin) <= 2.25 && Math.abs(y - box.y) <= 2;
}

export function observePitService(layout, assignedIndex, evidence, motion, crewOpen, outsideOnRoad = false) {
  const box = layout?.serviceBoxes?.[assignedIndex];
  if (!box || !motion || !Array.isArray(motion.pos) || motion.pos.length !== 3 || !motion.pos.every(Number.isFinite) ||
      !Number.isFinite(motion.t) || !Number.isFinite(motion.speed)) return false;
  const prev = evidence.last;
  if (prev && motion.t <= prev.t) return false;
  // The box ribbon sits five metres off the corridor centre. Use the narrow
  // drive-through lane for the gates and the separate surveyed box for the stop.
  const spot = project(layout.lane, motion.pos);
  const onLane = spot && spot.height < 3.5 && spot.off <= layout.halfWidth + .8;
  const away = Boolean(outsideOnRoad && spot && spot.off > 28);
  const atBox = Boolean(crewOpen && stoppedAtBox(box, motion));
  const gap = prev ? motion.t - prev.t : Infinity;
  const movement = prev ? Math.hypot(...motion.pos.map((v, i) => v - prev.pos[i])) : Infinity;
  const continuous = prev && gap <= maxGapMs && movement <= 1.5 + Math.max(prev.speed, motion.speed) * gap / 2800;
  const forward = continuous && onLane && prev.onLane && spot.m - prev.m > .12;
  if (forward && spot.m >= layout.start - 6 && spot.m <= Math.min(layout.start + 62, box.m - 30) && !evidence.counted) {
    evidence.entered = true;
  }
  const observedExit = forward && spot.m >= layout.end - 8 && spot.m <= layout.merge + 12;
  // The car may lose packets at the merge. Two continuous samples on the
  // circuit, well away from the pit complex, also prove that visit has ended.
  if (observedExit || (continuous && away && prev.away)) {
    evidence.entered = false;
    evidence.counted = false;
  }
  // A teleport or a missed portion of the track can never arm a new visit.
  // Keep a completed visit locked until the car is observed outside, even across reconnects.
  if (!continuous && movement > 30) evidence.entered = false;
  if (continuous && !onLane && !atBox && (!spot || spot.height >= 3.5 || spot.off > box.off + 3)) evidence.entered = false;
  evidence.last = { t: motion.t, pos: motion.pos, speed: motion.speed, m: spot?.m, onLane, atBox, away };
  if (!evidence.entered || evidence.counted || !atBox) {
    evidence.stillAt = null;
    return false;
  }
  if (!continuous || !prev.atBox || movement > .8) evidence.stillAt = motion.t;
  else evidence.stillAt ??= prev.t;
  if (motion.t - evidence.stillAt < pitServiceMs) return false;
  evidence.counted = true;
  evidence.completed = (evidence.completed ?? 0) + 1;
  return true;
}

const broadcastPitFreshMs = 1200;
const broadcastPitHoldMs = 8000;
const broadcastTick = ms => Math.floor(ms / 100) * 100;

function pitGateTime(layout, prev, next, gate) {
  const a = project(layout.lane, prev.pos), b = project(layout.lane, next.pos);
  const reach = layout.halfWidth + .8;
  if (!a || !b || a.height >= 3.5 || b.height >= 3.5 || a.off > reach || b.off > reach ||
      a.m > gate || b.m < gate || b.m - a.m < .01) return null;
  return Math.round(prev.t + (next.t - prev.t) * (gate - a.m) / (b.m - a.m));
}

// Broadcast timing is read-only and independent of mandatory-stop accounting.
// Observe the surveyed limiter lines and explicit, stationary work at the assigned bay.
export function observeBroadcastPit(layout, index, driver, prev, motion, workActive) {
  if (!layout || !motion || !prev || prev.t >= motion.t) return;
  const current = driver.broadcastPit;
  const active = current && current.finishedAt === null;
  // The fast pit hint may snap a sample to the next in-range segment before
  // the true line. Use it only to limit geometry work to the gate's vicinity.
  const nearGate = (m, gate) => m != null && Math.abs(m - gate) <= 38;
  const entry = nearGate(motion.pit, layout.start) || nearGate(prev.pit, layout.start);
  if (!active && !entry) return;
  const gap = motion.t - prev.t;
  const movement = Math.hypot(motion.pos[0] - prev.pos[0], motion.pos[1] - prev.pos[1], motion.pos[2] - prev.pos[2]);
  if (gap > maxGapMs || active && motion.t - current.lastAt > maxGapMs ||
      movement > 2 + Math.max(prev.speed, motion.speed) * gap / 2800) {
    if (active) driver.broadcastPit = null;
    return;
  }
  if (!active) {
    const enteredAt = pitGateTime(layout, prev, motion, layout.start);
    if (enteredAt == null) return;
    driver.broadcastPit = { startedAt: enteredAt, finishedAt: null, lastAt: motion.t,
      serviceMs: null, servicing: false };
    return;
  }
  const box = layout.serviceBoxes?.[index];
  const servicing = workActive === true && !!box && stoppedAtBox(box, motion);
  const exit = nearGate(motion.pit, layout.end) || nearGate(prev.pit, layout.end);
  const exitedAt = exit ? pitGateTime(layout, prev, motion, layout.end) : null;
  if (exitedAt != null && exitedAt > current.startedAt) current.finishedAt = exitedAt;
  // Off-centre pit-box rectangles and the surveyed lane use different boundaries.
  // Keep genuine visits visible during box manoeuvres, but do not carry a shortcut
  // or reverse exit on the adjacent race road into a later visit.
  if (motion.pit != null && motion.pit < layout.start - .5) { driver.broadcastPit = null; return; }
  if (exitedAt == null && motion.pit == null && !(box && stoppedAtBox(box, motion))) {
    const spot = project(layout.lane, motion.pos);
    if (!spot || spot.m < layout.start - 2 || spot.m > layout.end + 1 || spot.height >= 3.5 ||
        spot.off > Math.max(layout.halfWidth + .8, (box?.off ?? 0) + 3)) { driver.broadcastPit = null; return; }
  }
  if (current.servicing && servicing && movement <= .8 && current.lastAt === prev.t) {
    current.serviceMs = (current.serviceMs ?? 0) + gap;
  }
  current.servicing = exitedAt == null && servicing;
  current.lastAt = motion.t;
}

export function broadcastPitTiming(driver, serverTime) {
  const timing = driver.broadcastPit;
  if (!timing || driver.dq || driver.retired) return null;
  const { startedAt, finishedAt, lastAt, serviceMs, servicing } = timing;
  if (finishedAt == null ? serverTime - lastAt > broadcastPitFreshMs : serverTime - finishedAt > broadcastPitHoldMs) return null;
  return { startedAt, finishedAt, laneMs: finishedAt == null ? broadcastTick(lastAt - startedAt) || null : finishedAt - startedAt,
    serviceMs: serviceMs == null ? null : (servicing ? broadcastTick(serviceMs) || null : serviceMs), servicing };
}
