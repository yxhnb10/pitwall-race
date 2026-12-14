// The relay supplies verified white-line occupancy, incident, crossing, and pit observations.
// These decisions never use a player's claimed lap count, damage state, or repair completion.
const insideDwellMs = 180;
const sampleGapMs = 450;
const incidentWindowMs = 900;
const repairOpportunities = 2;
const spinPairGapMs = 240;
const spinWindowMs = 1050;
const spinCarryMs = 420;
export const trackLimitWarningStrike = 3;
export const trackLimitPenaltySeconds = 5;
/** Warn at three, then penalise each confirmed strike from five onward. */
export const trackLimitPenaltyFromStrike = 5;

function driverState() {
  return { at: null, pit: null, pitSince: null, insideSince: null, episode: null,
    strikes: 0, repair: null, damageHigh: false, exemptUntil: null, spin: null, dsq: false };
}

// A spin is judged from observed motion alone. Start on the circuit, after a
// forward-aligned sample, then require both a turning nose and persistent
// sideways travel before the four-wheel departure can claim the evidence.
function observeSpin(driver, sample, mainTrack, continuous) {
  const motion = sample.spinMotion;
  if (!mainTrack || sample.countRace !== true || typeof sample.outside !== "boolean" ||
      !Array.isArray(motion?.pos) || motion.pos.length !== 3 || !motion.pos.every(Number.isFinite) ||
      !Array.isArray(motion.forward) || motion.forward.length !== 2 || !motion.forward.every(Number.isFinite) ||
      Math.hypot(...motion.forward) < .9 || Math.hypot(...motion.forward) > 1.1) {
    driver.spin = null;
    return false;
  }
  const point = { t: sample.t, sampledAt: Number.isFinite(motion.sampledAt) ? motion.sampledAt : sample.t,
    pos: motion.pos, forward: motion.forward, outside: sample.outside,
    fullyInside: motion.wheelsOutside === 0 };
  let state = continuous ? driver.spin : null;
  if (!state) { driver.spin = { prev: point, controlledAt: -Infinity, run: null }; return false; }
  const prev = state.prev, dt = point.sampledAt - prev.sampledAt, receiptGap = point.t - prev.t;
  state.prev = point;
  const dx = point.pos[0] - prev.pos[0], dz = point.pos[2] - prev.pos[2], travel = Math.hypot(dx, dz);
  const [ax, az] = prev.forward, [bx, bz] = point.forward;
  const turn = Math.atan2(ax * bz - az * bx, ax * bx + az * bz), yaw = Math.abs(turn);
  if (dt < 12 || dt > spinPairGapMs || receiptGap > spinPairGapMs + 85 || Math.abs(receiptGap - dt) > 115 ||
      travel < .0035 * dt || travel > .35 + .126 * dt ||
      Math.abs(point.pos[1] - prev.pos[1]) > .45 + .014 * dt || yaw > .18 + .009 * dt || prev.outside) {
    state.controlledAt = -Infinity;
    state.run = null;
    return false;
  }
  const len = Math.hypot(ax + bx, az + bz), scale = (len || 1) * travel;
  const alignment = ((ax + bx) * dx + (az + bz) * dz) / scale;
  const sideSlip = Math.abs((ax + bx) * dz - (az + bz) * dx) / scale;
  const yawing = yaw >= Math.max(.035, .00115 * dt);
  const skid = sideSlip >= .50 && alignment < .87;
  if (!point.outside && alignment >= .87) state.controlledAt = point.t;

  let run = state.run;
  if (run && (point.t - run.beganAt > spinWindowMs || point.t - run.lastTurnAt > spinCarryMs)) state.run = run = null;
  if (yawing && skid && (!run || Math.sign(turn) === run.direction)) {
    if (!run && prev.fullyInside && !point.outside && prev.t - state.controlledAt <= spinWindowMs) {
      state.run = run = { beganAt: prev.t, lastTurnAt: point.t, direction: Math.sign(turn), yaw: 0, pairs: 0, insidePairs: 0 };
    }
    if (run) {
      run.yaw += yaw;
      run.pairs++;
      if (!point.outside) run.insidePairs++;
      run.lastTurnAt = point.t;
    }
  } else if (alignment > .65 || (run?.pairs ?? 0) < 2 || (run?.yaw ?? 0) < .52) {
    state.run = run = null;
  }
  return point.outside && alignment <= .65 && Boolean(run && run.insidePairs > 0 &&
    run.pairs >= 2 && run.yaw >= .52 && point.t - run.beganAt >= 80);
}

function publicStatus(s) {
  const strikes = s?.strikes ?? 0;
  if (s?.dsq) return { strikes, flag: "black" };
  if (s?.repair) return { strikes, flag: "black-orange", remainingLaps: s.repair.remaining,
    repairStatus: s.pitSince === null ? "required" : "in-pit" };
  return { strikes, flag: strikes >= trackLimitWarningStrike ? "black-white" : null };
}

export function createTrackDiscipline() {
  // One ledger per official session. Disconnects must retain the driver's status.
  const drivers = new Map();
  const status = id => publicStatus(drivers.get(id));
  function strike(s, actions) {
    const strikes = ++s.strikes;
    if (strikes === trackLimitWarningStrike) actions.push({ type: "warning", flag: "black-white", strikes });
    if (strikes >= trackLimitPenaltyFromStrike) actions.push({ type: "time-penalty", kind: "plus5", seconds: trackLimitPenaltySeconds, strikes });
  }
  function resolve(s, verdict, actions) {
    if (!s?.episode?.pending || !["strike", "loss"].includes(verdict)) return false;
    s.episode.pending = false;
    if (verdict === "loss") { s.episode.timeExempt = true; return false; }
    strike(s, actions);
    return true;
  }
  function flush(id) {
    const actions = [], struck = resolve(drivers.get(id), "strike", actions);
    return { struck, actions, state: status(id) };
  }

  /**
   * `outside` is true only when all four tyre footprints clear the painted boundary.
   * Omit it for unknown, pit or non-adjudicated samples. `countRace` permits race strikes.
   * `spinMotion` is the relay-accepted pose and surveyed wheel count, never a claimed spin.
   * `lineCrossing` is a one-shot verified forward crossing during the active session.
   * `pitEntry`/`pitExit` may establish the visit from independent relay continuity.
   * `repairVerified` is own-box service proven by the relay, including continuous dwell.
   */
  function observe(id, sample) {
    const actions = [];
    let invalidated = false, lapInvalid = false, exempt = false, struck = false;
    const result = () => ({ invalidated, lapInvalid, exempt, ...(struck && { struck }), actions, state: status(id) });
    const t = sample?.t;
    if (typeof id !== "string" || !id || !Number.isFinite(t) || t < 0) return result();
    let s = drivers.get(id);
    if (!s) { s = driverState(); drivers.set(id, s); }
    if (s.dsq || (s.at !== null && t <= s.at)) return result();

    const continuous = s.at !== null && t - s.at <= sampleGapMs;
    s.at = t;
    struck = resolve(s, continuous && sample.valid !== false ? sample.paceVerdict : "strike", actions);
    if (!continuous || sample.valid === false) s.insideSince = null;
    if (sample.valid === false) { s.pit = null; s.spin = null; return result(); }

    const pit = sample.pit === "road" || sample.pit === "lane" || sample.pit === "box" ? sample.pit : null;
    const leftPit = s.pitSince !== null && pit === "road";
    if (leftPit || sample.pitExit === true) s.pitSince = null;
    if (s.pitSince === null && pit === "lane" && sample.pitExit !== true &&
        (sample.pitEntry === true || (continuous && s.pit === "road"))) s.pitSince = t;
    s.pit = pit;

    const damage = sample.confirmedDamage === true;
    if (damage && !s.damageHigh && !s.repair) {
      s.repair = { issuedAt: t, remaining: repairOpportunities };
      // Reserve a single immediate departure after this impact. An older infringement
      // stays recorded, and an outstanding flag alone cannot exempt later departures.
      if (!s.episode && pit !== "lane" && pit !== "box") s.exemptUntil = t + incidentWindowMs;
      actions.push({ type: "repair-required", flag: "black-orange", remainingLaps: repairOpportunities });
    }
    s.damageHigh = damage;

    if (s.repair && t > s.repair.issuedAt) {
      if (pit === "box" && sample.repairVerified === true) {
        s.repair = null;
        s.exemptUntil = null;
        actions.push({ type: "repair-cleared" });
      } else {
        if (sample.lineCrossing === true) s.repair.remaining = Math.max(0, s.repair.remaining - 1);
        // Entry must be observed before the second crossing. A known visit may finish
        // repairs at zero opportunities, while a verified return to the road ends it.
        if (s.repair.remaining === 0 && (s.pitSince === null || s.pitSince >= t)) {
          s.dsq = true;
          s.repair = null;
          actions.push({ type: "disqualified", flag: "black", reason: "repair-overdue" });
          return result();
        }
      }
    }

    if (s.exemptUntil !== null && t > s.exemptUntil) s.exemptUntil = null;
    const mainTrack = pit !== "lane" && pit !== "box";
    const spin = observeSpin(s, sample, mainTrack, continuous);
    if (mainTrack && sample.outside === false) {
      s.insideSince ??= t;
      if (t - s.insideSince >= insideDwellMs && !s.episode?.pending) s.episode = null;
    } else {
      s.insideSince = null;
      if (mainTrack && sample.outside === true) {
        if (!s.episode) {
          s.episode = { damageExempt: s.exemptUntil !== null, spinExempt: spin };
          s.exemptUntil = null;
          if (!s.episode.damageExempt) {
            invalidated = true;
            if (sample.countRace === true && !s.episode.spinExempt) {
              if (sample.paceVerdict === "pending") s.episode.pending = true;
              else if (sample.paceVerdict !== "loss") { strike(s, actions); struck = true; }
            }
          }
        }
        exempt = s.episode.damageExempt || s.episode.spinExempt || s.episode.timeExempt === true;
        lapInvalid = !s.episode.damageExempt;
      }
    }
    return result();
  }

  return { observe, status, flush };
}
