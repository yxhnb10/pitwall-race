// Both sides of a human contact use the same time bracket and the same upstream SAT/impulse solve.
// Snapshots are inputs to the pair decision, not a server simulation of tyres or race progress.
export const managedContactMode = "server-v1";
export const managedContactVersion = "4";
const maxReportAgeMs = 350;
const maxClockLeadMs = 60;
const maxBracketMs = 130;
const maxSamples = 12;
const clearTimeMs = 150;
const correctionIntervalMs = 90;
const maxDv = 60;
const maxDyaw = 6;
const maxCorrectionM = .12;
const slopM = .025;
const minImpactMs = .3;

const lerp = (a, b, f) => a + (b - a) * f;
const blend = (a, b, f) => a.map((x, i) => lerp(x, b[i], f));
const clipped = (x, max) => Math.max(-max, Math.min(max, x));
const planarDistance = (a, b) => Math.hypot(a.pos[0] - b.pos[0], a.pos[2] - b.pos[2]);

function aligned(samples, at) {
  for (let i = samples.length - 1; i >= 0; i--) {
    const a = samples[i];
    if (a.t === at) return a;
    if (a.t > at) continue;
    const b = samples[i + 1];
    if (!b || b.t - a.t > maxBracketMs) return null;
    const f = (at - a.t) / (b.t - a.t);
    const [x, z] = blend(a.forward, b.forward, f), length = Math.hypot(x, z);
    if (length < .7) return null;
    return { t: at, pos: blend(a.pos, b.pos, f), velocity: blend(a.velocity, b.velocity, f),
      yaw: lerp(a.yaw, b.yaw, f), forward: [x / length, z / length] };
  }
  return null;
}

const body = (sample, spec) => ({ ...spec, x: sample.pos[0], y: sample.pos[1], z: sample.pos[2],
  vx: sample.velocity[0], vz: sample.velocity[1], fwdX: sample.forward[0], fwdZ: sample.forward[1],
  yawRateRadS: sample.yaw });

function impulse(velocity, yaw, correction, nx, nz) {
  const size = Math.hypot(...velocity), scale = size > maxDv ? maxDv / size : 1;
  const correctionSize = Math.hypot(...correction);
  const c = correctionSize > maxCorrectionM ? maxCorrectionM / correctionSize : 1;
  return { nx, nz, dx: correction[0] * c, dz: correction[1] * c,
    dvx: velocity[0] * scale, dvz: velocity[1] * scale, dyaw: clipped(yaw, maxDyaw) };
}

function heading(quat) {
  const scale = Math.hypot(...quat);
  if (scale < .01) return null;
  const [x, y, z, w] = quat.map(value => value / scale);
  const fx = 2 * (x * z + w * y), fz = 1 - 2 * (x * x + y * y), length = Math.hypot(fx, fz);
  return length >= .15 ? [fx / length, fz / length] : null;
}

/** Bound telemetry to the circuit volume, not to the racing surface. */
export function plausibleContactPose(layout, packet) {
  const points = layout?.samples;
  if (!points?.length || !Number.isFinite(packet.trackS)) return false;
  const station = ((packet.trackS % layout.length) + layout.length) % layout.length;
  let lo = 0, hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].s < station) lo = mid + 1;
    else hi = mid;
  }
  const [x, y, z] = points[lo].p;
  return Math.abs(packet.pos[1] - y) <= 18 && Math.hypot(packet.pos[0] - x, packet.pos[2] - z) <= 145;
}

export function createContactSync(resolve, spec) {
  if (typeof resolve !== "function" || !spec) throw new Error("Managed contact requires the bundled race physics codec");
  const samples = new Map(), pairs = new Map();
  let sequence = 0;
  const check = (a, b) => planarDistance(a, b) > 2 * spec.reachM || Math.abs(a.pos[1] - b.pos[1]) > 1.4
    ? null : resolve(body(a, spec), body(b, spec), .1);

  function forget(driver) {
    samples.delete(driver);
    for (const [key, pair] of pairs) if (pair.a === driver || pair.b === driver) pairs.delete(key);
  }

  function add({ driver, packet, now, validOpponent, emit }) {
    const t = packet.timestampMs;
    const forward = heading(packet.quat);
    if (!forward || now - t > maxReportAgeMs || t > now + maxClockLeadMs) {
      forget(driver);
      return;
    }
    const sample = { t, pos: packet.pos, forward, velocity: [packet.linVel[0], packet.linVel[2]], yaw: -packet.angVel[1] };
    let history = samples.get(driver);
    const prev = history?.at(-1);
    if (prev) {
      const age = t - prev.t;
      if (age <= 0) return;
      const dt = age / 1000;
      const maxMove = (Math.max(Math.hypot(...prev.velocity), Math.hypot(...sample.velocity)) + 8) * dt + .7;
      const error = Math.hypot(sample.pos[0] - prev.pos[0] - (prev.velocity[0] + sample.velocity[0]) * .5 * dt,
        sample.pos[2] - prev.pos[2] - (prev.velocity[1] + sample.velocity[1]) * .5 * dt);
      if (age > maxBracketMs || planarDistance(sample, prev) > maxMove || error > 1.25 + 1.1 * dt + 21 * dt * dt ||
          Math.abs(sample.pos[1] - prev.pos[1]) > 4) {
        // Spawn/teleport, missing motion, or a long stall. A fresh pair must observe clear separation again.
        forget(driver);
        history = null;
      }
    }
    if (!history) { history = []; samples.set(driver, history); }
    history.push(sample);
    if (history.length > maxSamples) history.shift();
    if (history.length < 2) return;

    for (const [other, otherHistory] of samples) {
      if (driver === other) continue;
      if (!validOpponent(other) || now - otherHistory.at(-1).t > maxReportAgeMs) {
        forget(other);
        continue;
      }
      if (otherHistory.length < 2) continue;
      const at = Math.min(t, otherHistory.at(-1).t, now);
      if (now - at > maxReportAgeMs) continue;
      const [idA, idB] = driver < other ? [driver, other] : [other, driver], key = `${idA}:${idB}`;
      let pair = pairs.get(key);
      if (pair && at <= pair.at) continue;
      const historyA = driver === idA ? history : otherHistory, historyB = driver === idB ? history : otherHistory;
      const a = aligned(historyA, at);
      const b = aligned(historyB, at);
      if (!a || !b) continue;
      const hit = check(a, b);
      if (!pair) {
        pair = { a: idA, b: idB, armed: !hit?.collided, latched: false, clearAt: null, correctedAt: -Infinity }; pairs.set(key, pair);
        // The first aligned frame can already contain a real impact with
        // healthy prior frames proving separation within this same stream.
        if (hit?.collided) {
          const first = Math.max(historyA[0].t, historyB[0].t);
          const earlierA = first < at ? aligned(historyA, first) : null, earlierB = first < at ? aligned(historyB, first) : null;
          if (earlierA && earlierB && !check(earlierA, earlierB)?.collided) pair.armed = true;
        }
      }
      pair.at = at;
      if (!hit?.collided) {
        pair.armed = true;
        if (!hit) { pair.latched = false; pair.clearAt = null; }
        else if (pair.clearAt == null) pair.clearAt = at;
        else if (at - pair.clearAt >= clearTimeMs) { pair.latched = false; pair.clearAt = null; }
        continue;
      }
      pair.clearAt = null;
      if (!pair.armed || hit.penetrationM <= slopM) continue;
      const impact = !pair.latched && hit.impactSpeedMs >= minImpactMs;
      if (!impact && at - pair.correctedAt < correctionIntervalMs) continue;
      if (impact) pair.latched = true;
      pair.correctedAt = at;
      const id = ++sequence, closingMs = impact ? Math.min(250, hit.impactSpeedMs) : 0;
      const make = (peerId, vel, yaw, move, nx, nz) => ({ id, at, closingMs, peerId,
        ...impulse(impact ? vel : [0, 0], impact ? yaw : 0, move, nx, nz) });
      emit(idA, idB, make(idB, hit.velDeltaA, hit.yawDeltaA, hit.posDeltaA, -hit.nx, -hit.nz),
        make(idA, hit.velDeltaB, hit.yawDeltaB, hit.posDeltaB, hit.nx, hit.nz));
    }
  }

  return { add, forget, clear() { samples.clear(); pairs.clear(); } };
}
