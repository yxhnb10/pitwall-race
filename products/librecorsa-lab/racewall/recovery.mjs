// Only a connected entrant with a recent stationary pose can receive a tow.
// Speed in the relay's safety samples is km/h. Clock time is server time throughout.
export const defaultRecovery = Object.freeze({ enabled: true, holdS: 20, damageMax: .55 });

export function recoveryRules(input) {
  const options = input === undefined ? defaultRecovery : input;
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  const { enabled = true, holdS = 20, damageMax = .55 } = options;
  if (typeof enabled !== "boolean" || !Number.isInteger(holdS) || holdS < 5 || holdS > 120 ||
      !Number.isFinite(damageMax) || damageMax < 0 || damageMax > 1) return null;
  return { enabled, holdS, damageMax };
}

export function resetRecovery(d) {
  d.stopped = null;
  d.tow = null;
}

// A clock tick by itself is never evidence of a stationary car. Missing packets,
// creeping across the circuit and a changed phase all restart the observation.
export function observeRecovery(d, t, rules, allowed) {
  const m = d.motion;
  if (!allowed || !rules.enabled || !m || t < m.t || t - m.t > 650 || m.pit != null ||
      d.limitExitProtected || d.returnedToPit || d.timedDone || d.dq || d.retired || d.marshalRemoved ||
      !(m.speed >= 0 && m.speed <= 3) || !(d.progress?.distM > 150) || !Number.isFinite(d.damageRisk) ||
      d.damageRisk > rules.damageMax || d.damageRisk < 0) {
    resetRecovery(d);
    return false;
  }
  if (d.tow && t > d.tow.until) d.tow = null;
  if (t - (d.autoResetAt ?? -Infinity) < 45_000) return false;
  const prior = d.stopped;
  if (!prior || m.t < prior.last || m.t - prior.last > 650 ||
      Math.hypot(m.pos[0] - prior.x, m.pos[2] - prior.z) > 3) {
    d.stopped = { since: m.t, last: m.t, x: m.pos[0], z: m.pos[2] };
    return false;
  }
  prior.last = m.t;
  if (m.t - prior.since < rules.holdS * 1000) return false;
  d.stopped = null;
  d.autoResetAt = t;
  d.autoResetSerial = (d.autoResetSerial ?? 0) + 1;
  d.tow = { until: t + 3000, laps: d.progress.laps ?? 0, from: Math.round(m.s) };
  return true;
}

export function recoveryFields(d, t, rules) {
  if (d.tow && t <= d.tow.until) return { autoReset: d.autoResetSerial, autoResetUntil: d.tow.until };
  if (d.stopped && t - d.stopped.last <= 650)
    return { recoveryAt: d.stopped.since + rules.holdS * 1000 };
  return {};
}

// Inlined into the two clients. Each new session has its own lap clock.
export function placeRecoveredCar(driver, now, sim, clock, lane, index, length) {
  if (!driver || !Number.isSafeInteger(driver.autoReset) || driver.autoReset <= (clock?.recoveryId ?? 0) ||
      !Number.isFinite(now) || !(driver.autoResetUntil >= now && driver.autoResetUntil <= now + 3500) ||
      driver.dq || driver.retired || driver.runComplete || !sim?.restorePose || !clock || !lane ||
      sim.telemetry.pitLane || Math.hypot(sim.vxMs, sim.vyMs ?? 0) > 1 || !(length > 0)) return false;
  const box = lane.boxes[index];
  if (!box) return false;
  const tangent = lane.pointAt(box.laneM), s = lane.trackSAt(box.laneM);
  if (![box.x, box.z, tangent.tx, tangent.tz, s].every(Number.isFinite)) return false;
  const laps = driver.countedLaps ?? clock.lapsDone;
  clock.recoveryId = driver.autoReset;
  sim.restorePose({ x: box.x, z: box.z, yawRad: Math.atan2(tangent.tx, tangent.tz),
    speedMs: 0, s, lapCount: laps, outLap: true, pitLane: true });
  clock.lapsDone = laps;
  clock.distM = laps * length + (s > length / 2 ? s - length : s);
  clock.pitwallNeutral(s);
  return true;
}
