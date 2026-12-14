// League free-practice procedure. Only relay-accepted world poses may enter this ledger.
const stationaryKmh = 2.5;
const launchKmh = 6;
const parkDwellMs = 600;
const parkGapMs = 450;
const roadGapMs = 1700;
const freshOccupiedMs = 1700;
const finite = Number.isFinite;
const wrap = (s, length) => ((s % length) + length) % length;
const step = (s, previous, length) => wrap(s - previous + length / 2, length) - length / 2;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function motionValid(m) {
  return !!m && finite(m.t) && m.t >= 0 && finite(m.s) && finite(m.speed) && m.speed >= 0 &&
    m.speed <= 520 && Array.isArray(m.pos) && m.pos.length === 3 && m.pos.every(finite);
}

function fit(slot, m, length, alignment) {
  if (!motionValid(m) || m.pit != null || Math.abs(step(m.s, slot.s, length)) > 7) return false;
  const [x, y, z] = m.pos;
  const dx = x - slot.x, dz = z - slot.z, sin = Math.sin(slot.yawRad), cos = Math.cos(slot.yawRad);
  if (Math.abs(y - slot.y) > 3.4 || Math.abs(dx * sin + dz * cos) > 3.3 ||
      Math.abs(dx * cos - dz * sin) > 1.65) return false;
  if (!alignment) return true;
  const forward = m.forward;
  if (!Array.isArray(forward) || forward.length !== 2 || !forward.every(finite)) return false;
  const norm = Math.hypot(...forward);
  return norm > .1 && forward[0] * sin + forward[1] * cos >= .85 * norm;
}

function view(s) {
  return s ? { phase: s.phase, ...(s.slot && { slot: s.slot.slot }),
    ...(s.offence && { offence: { ...s.offence } }) } : null;
}

export function createPracticeLaunch(layout) {
  const length = layout?.length;
  if (!finite(length) || length < 300) throw new TypeError("invalid practice layout");
  const bays = (layout.grid ?? []).map((slot, i) => ({ ...slot, slot: i + 1 }))
    .filter(slot => [slot.s, slot.x, slot.y, slot.z, slot.yawRad].every(finite));
  const states = new Map(), poses = new Map(), reservations = new Map();
  const status = id => view(states.get(id));

  function remember(id, m) {
    if (typeof id === "string" && id && motionValid(m) && (!poses.has(id) || poses.get(id).t < m.t)) poses.set(id, m);
  }
  function rememberDrivers(drivers) {
    if (drivers) for (const driver of drivers) if (driver) remember(driver.id, driver.motion);
  }
  function parkedBy(slot, t, exclude = null) {
    for (const [id, m] of poses) {
      if (id !== exclude && m.t <= t + 80 && t - m.t <= freshOccupiedMs && m.speed <= 5 &&
          fit(slot, m, length, false)) return id;
    }
    return null;
  }
  function grid(t, drivers) {
    rememberDrivers(drivers);
    return bays.map(bay => {
      const { slot, s, x, y, z, yawRad } = bay;
      const occupiedBy = parkedBy(bay, t);
      return { slot, s, x, y, z, yawRad, ...(occupiedBy && { occupiedBy }) };
    });
  }

  function assignDrill(t, drivers, managed) {
    const roster = [...drivers];
    rememberDrivers(roster);
    const owners = new Map(roster.map(driver => [driver.id, driver]));
    const occupies = new Map(bays.map(bay => [bay.slot, parkedBy(bay, t)]));
    for (const [id, bay] of reservations) {
      const owner = owners.get(id), occupant = occupies.get(bay.slot), phase = states.get(id)?.phase;
      if (!owner || !managed(owner) || !["return-to-grid", "ready", "launching"].includes(phase) ||
          (phase === "return-to-grid" && occupant && occupant !== id)) reservations.delete(id);
    }
    const held = new Set([...reservations.values()].map(bay => bay.slot));
    const inbound = roster.filter(d => {
      const s = states.get(d.id);
      return managed(d) && !reservations.has(d.id) && s?.phase === "return-to-grid" &&
        s.roadDistance >= length * .72 && d.motion && t - d.motion.t <= freshOccupiedMs;
    }).sort((a, b) => states.get(b.id).roadDistance - states.get(a.id).roadDistance);
    for (const d of inbound) {
      // Clear the furthest bays first so an early arrival doesn't block entrants
      // bound for bays further along the start straight. Physical occupation wins.
      const bay = bays.filter(b => !held.has(b.slot) && (!occupies.get(b.slot) || occupies.get(b.slot) === d.id) &&
        wrap(b.s - d.motion.s, length) < length * .32)
        .sort((a, b) => wrap(b.s - d.motion.s, length) - wrap(a.s - d.motion.s, length))[0];
      if (!bay) continue;
      held.add(bay.slot);
      reservations.set(d.id, bay);
    }
  }

  function drillStatus(id) {
    const state = states.get(id);
    if (!state) return null;
    const target = reservations.get(id);
    return { ...view(state), progress: state.roadDistance, ...(target && { target: { ...target } }) };
  }

  function begin(id, motion, after) {
    if (states.has(id)) return status(id);
    if (typeof id !== "string" || !id || (!finite(after) && !motionValid(motion))) return null;
    const initialRoad = motionValid(motion) && motion.pit == null;
    const first = !finite(after) && initialRoad;
    const m = initialRoad ? { ...motion, s: wrap(motion.s, length), road: true, inPit: false } : null;
    remember(id, motion);
    const s = { phase: first ? "return-to-grid" : "awaiting-finish", after: finite(after) ? after : motion.t,
      first, last: m, at: m?.t ?? null, roadDistance: first && m.s < 110 ? m.s : 0,
      slot: null, parked: null, launch: null, pit: null, offence: null };
    states.set(id, s);
    return view(s);
  }

  function offence(s, at, reason) {
    s.phase = "penalized";
    s.slot = null;
    s.offence = { at, reason };
    return view(s);
  }

  function observe(id, motion, { onRoad = false, pitLane, drivers } = {}) {
    rememberDrivers(drivers);
    remember(id, motion);
    const s = states.get(id);
    if (!s || s.offence || !motionValid(motion) || (s.at !== null && motion.t <= s.at)) return view(s);
    const inPit = pitLane === true || finite(pitLane) || (pitLane === undefined && motion.pit != null);
    const m = { ...motion, s: wrap(motion.s, length), road: onRoad === true && !inPit, inPit };
    const b = s.last, dt = b ? m.t - b.t : Infinity;
    const ds = b ? step(m.s, b.s, length) : 0;
    const movement = b ? distance(m.pos, b.pos) : Infinity;
    const continuous = dt > 0 && dt <= roadGapMs && Math.abs(ds) <= 8 + .123 * dt && movement <= 9 + .124 * dt;
    const bothRoad = continuous && b.road && m.road;
    const cross = bothRoad && ds > 0 && b.s > length - 110 && m.s < 110 && b.s + ds >= length - 1e-5
      ? Math.round(b.t + (length - b.s) / ds * dt) : null;
    s.last = m;
    s.at = m.t;
    if (m.t < s.after) return view(s);

    if (continuous && b.road && m.inPit && !s.pit) {
      s.pit = { at: m.t, exitAt: null };
      s.slot = s.parked = s.launch = null;
      s.phase = "pit-entered";
    }
    if (s.pit) {
      if (continuous && b.inPit && m.road) s.pit.exitAt = m.t;
      else if (s.pit.exitAt !== null && bothRoad) return offence(s, s.pit.exitAt, "pit-exit");
      else if (!m.road || !continuous) s.pit.exitAt = null;
    }

    if (!s.first) {
      if (cross !== null && cross >= s.after) {
        s.first = true;
        s.roadDistance = m.s;
        if (!s.pit) s.phase = "return-to-grid";
      }
      return view(s);
    }
    if (bothRoad) s.roadDistance = Math.max(0, s.roadDistance + ds);

    function abandonLaunch() {
      s.slot = s.parked = s.launch = null;
      s.phase = "return-to-grid";
    }
    if (s.phase === "ready" || s.phase === "launching") {
      // Preserve a close grid launch across whole 24-car formation, but require
      // real forward motion and vehicle-speed-compatible adjacent position samples.
      const physical = bothRoad && dt <= 800 && movement <= 1.8 + dt * Math.max(b.speed, m.speed) / 3600 * 1.35;
      const launch = s.launch;
      if (!physical || ds < -1.5 || (launch.until !== null && m.t > launch.until)) abandonLaunch();
      else {
        launch.travel += ds;
        if (s.phase === "ready") {
          if (launch.travel >= .8 && m.speed >= launchKmh) {
            s.phase = "launching";
            launch.until = m.t + Math.max(18_000, 12_000 + launch.toLine * 220);
          } else if (!fit(s.slot, m, length, false)) abandonLaunch();
        }
      }
    }
    if (cross !== null) {
      if (s.phase === "launching") {
        s.phase = "return-to-pit";
        s.roadDistance = m.s;
        s.slot = s.parked = s.launch = null;
      } else if (s.roadDistance >= length * .85) return offence(s, cross, "extra-crossing");
    }

    if (s.phase === "return-to-grid") {
      // Match the actual authored grid, including both columns and all 24 rows
      // spread along the straight. Wait for genuine lap progress, not a reset to grid.
      const slot = m.road && m.speed <= stationaryKmh && bays.find(bay =>
        fit(bay, m, length, true) && s.roadDistance >= wrap(bay.s, length) - 32 && parkedBy(bay, m.t, id) === null);
      if (!slot) s.parked = null;
      else if (!s.parked || s.parked.slot !== slot.slot || !bothRoad || dt > parkGapMs ||
          distance(s.parked.pos, m.pos) > .5) s.parked = { slot: slot.slot, at: m.t, pos: m.pos };
      else if (m.t - s.parked.at >= parkDwellMs) {
        s.phase = "ready";
        s.slot = slot;
        s.launch = { travel: 0, toLine: length - m.s, until: null };
      }
    }
    return view(s);
  }

  return { begin, observe, grid, status, assignDrill, drillStatus };
}
