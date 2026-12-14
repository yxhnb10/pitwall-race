// FIA Sporting B1.9.5–6. Service is inferred from consecutive physical observations,
// never from a finish report or a client's claim that the penalty was served.
export const stewardPenaltyKinds = Object.freeze(["plus5", "plus10", "drive-through", "stop-go"]);
const rules = Object.freeze({
  plus5: { holdMs: 5000, seconds: 5, time: true },
  plus10: { holdMs: 10000, seconds: 10, time: true },
  "drive-through": { holdMs: 0, seconds: 20, time: false },
  "stop-go": { holdMs: 10000, seconds: 30, time: false },
});
const maxGapMs = 650;
const finite = Number.isFinite;
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const wrappedStep = (s, before, length) => ((s - before + length * 1.5) % length) - length / 2;
const validPosition = p => Array.isArray(p) && p.length === 3 && p.every(v => finite(v) && Math.abs(v) <= 60000);
const validMotion = m => m && finite(m.t) && m.t >= 0 && finite(m.s) && m.s >= 0 && finite(m.speed) &&
  m.speed >= 0 && m.speed <= 520 && validPosition(m.pos);
const pending = row => row.status === "pending" || row.status === "serving";

function nearestLane(lane, [x, y, z]) {
  let best = Infinity, result = null;
  for (const { a, b, dx, dz, y: h, dy, length, at } of lane) {
    const f = clamp(((x - a) * dx + (z - b) * dz) / (length * length), 0, 1);
    const offset = (x - a - dx * f) ** 2 + (z - b - dz * f) ** 2;
    if (offset >= best) continue;
    best = offset;
    result = { m: at + length * f, off: Math.sqrt(offset), height: Math.abs(y - h - dy * f) };
  }
  return result;
}

export function inServiceBox(box, [x, y, z]) {
  if (!box) return false;
  const dx = x - box.x, dz = z - box.z;
  return Math.abs(dx * box.sin + dz * box.cos) <= 2.85 &&
    Math.abs(dx * box.cos - dz * box.sin) <= 2.25 && Math.abs(y - box.y) <= 2;
}

function physicalSample(layout, box, motion, flag, held, onRoad, workActive) {
  const { t, s, speed, pos } = motion;
  // The pit corridor spans the control line, never the back of the circuit.
  const spot = s < layout.exitS + 150 || s > layout.entryS - 120 ? nearestLane(layout.lane, pos) : null;
  const limit = layout.halfWidth + .8;
  const flat = spot && spot.height < 3.5;
  return { t, s, speed, pos: pos.slice(), flag, held, onRoad, workActive, m: flat ? spot.m : null,
    lane: Boolean(flat && spot.off <= limit), inside: Boolean(flat && spot.off <= Math.max(limit, (box?.off ?? 0) + 3)),
    box: inServiceBox(box, pos) };
}

function continuous(a, b) {
  if (!a) return false;
  const gap = b.t - a.t;
  return gap > 0 && gap <= maxGapMs && dist(a.pos, b.pos) <= 1.5 + Math.max(a.speed, b.speed) * gap / 2800;
}

function copyRow(row) { return { ...row }; }

export function createStewardPenalties() {
  const entries = new Map(), byDriver = new Map(), driverStates = new Map();
  const own = id => byDriver.get(id) ?? [];
  function stateFor(id) {
    if (!driverStates.has(id)) driverStates.set(id, { last: null, visit: null, clearedLine: true });
    return driverStates.get(id);
  }
  function issue({ id, driver, kind, at, reason }, { remainingLaps = Infinity, finished = false } = {}) {
    const rule = Object.hasOwn(rules, kind) ? rules[kind] : null;
    if (!rule || typeof id !== "string" || typeof driver !== "string" || !id || !driver || !finite(at) ||
        entries.has(id)) return null;
    const afterRace = finished || (!rule.time && remainingLaps >= 0 && remainingLaps <= 3);
    const row = { id, driver, kind, at, reason, status: afterRace ? "post-race" : "pending", holdMs: null,
      seconds: afterRace || rule.time ? rule.seconds : 0, crossings: 0, issue: null };
    entries.set(id, row);
    if (!byDriver.has(driver)) byDriver.set(driver, []);
    byDriver.get(driver).push(row);
    return copyRow(row);
  }
  function active(id) {
    const visit = driverStates.get(id)?.visit;
    if (visit?.released) return null;
    const row = visit?.ids.map(key => entries.get(key)).find(pendingRow => pendingRow && pending(pendingRow)) ?? own(id).find(pending);
    if (!row) return null;
    const rule = rules[row.kind];
    return { id: row.id, kind: row.kind, holdMs: visit?.remainingMs ?? rule.holdMs, crewBlocked: true };
  }
  function command(id) {
    const instruction = active(id);
    return instruction && { ...instruction, serving: entries.get(instruction.id)?.status === "serving" };
  }
  function observe(id, { layout, index, motion, flag, held = false, onRoad = false, workActive } = {}) {
    const list = own(id).filter(pending), state = stateFor(id);
    if ((!list.length && !state.visit) || !layout?.lane?.length || !finite(layout.length) || layout.length <= 0 ||
        !validMotion(motion) || motion.s >= layout.length || motion.t <= (state.last?.t ?? -1)) return [];
    const box = layout.serviceBoxes?.[index];
    const next = physicalSample(layout, box, motion, flag, held, onRoad, workActive);
    const prev = state.last, changed = new Set(), adjacent = continuous(prev, next);
    state.last = next;
    const mark = (row, fields) => { Object.assign(row, fields); changed.add(row); };
    const finishVisit = (breach = null) => {
      for (const key of state.visit?.ids ?? []) {
        const row = entries.get(key);
        if (row && pending(row)) mark(row, { status: "pending", holdMs: null, ...(breach && { issue: breach }) });
      }
      state.visit = null;
    };

    if (held || flag === "red" || flag === "formation" || !adjacent) {
      // A dropped render/network frame while already stopped in the assigned box
      // restarts the full stationary hold there. Never credit the missing interval.
      const visit = state.visit;
      if (!held && flag !== "red" && flag !== "formation" && !adjacent && visit &&
          rules[visit.kind].time && !visit.dwellMet && !visit.failure && visit.stoppedAt !== null &&
          prev?.box && next.box && !prev.held && prev.flag !== "red" && prev.flag !== "formation" &&
          next.t - prev.t <= 5000 && prev.speed <= 1.2 && next.speed <= 1.2 &&
          prev.workActive === false && next.workActive === false && dist(prev.pos, next.pos) <= .4) {
        visit.stoppedAt = next.t;
        visit.stationaryOrigin = next.pos;
        visit.remainingMs = visit.total;
        return [];
      }
      if (state.visit) finishVisit();
      return [...changed].map(copyRow);
    }
    if (next.onRoad && next.s >= Math.min(150, layout.length * .12) && next.s < layout.length * .85) state.clearedLine = true;
    const step = wrappedStep(next.s, prev.s, layout.length);
    const crossing = state.clearedLine && prev.onRoad && next.onRoad && next.s < prev.s && step > 0 && step < 90 &&
      prev.s >= layout.length - 90 && next.s <= 90;
    if (crossing) {
      state.clearedLine = false;
      const crossedAt = prev.t + (layout.length - prev.s) / step * (next.t - prev.t);
      if (!prev.held && prev.flag === "green" && flag === "green") for (const row of list) {
        if (rules[row.kind].time || row.at >= crossedAt || state.visit?.ids.includes(row.id)) continue;
        const crossings = row.crossings + 1;
        mark(row, { crossings, ...(crossings > 2 && { status: "overdue", holdMs: null, issue: "deadline" }) });
      }
    }

    const entry = Math.max(0, layout.start - 8), exit = Math.max(layout.end - 2, layout.merge - 9);
    const advancing = prev.m !== null && next.m !== null && next.m > prev.m + .05 &&
      next.m - prev.m <= 3 + dist(prev.pos, next.pos) * 1.75;
    const laneEntry = advancing && prev.lane && next.lane && prev.m < entry && next.m >= entry && !prev.held;
    if (!state.visit && laneEntry) {
      const permitted = list.filter(row => row.status === "pending" && row.at < next.t &&
        (rules[row.kind].time || (flag === "green" && prev.flag === "green")));
      const first = permitted[0];
      if (first) {
        const group = rules[first.kind].time ? permitted.filter(row => rules[row.kind].time) : [first];
        const total = group.reduce((sum, row) => sum + rules[row.kind].holdMs, 0);
        state.visit = { ids: group.map(row => row.id), kind: first.kind, total, remainingMs: total,
          stoppedAt: null, stationaryOrigin: null, dtStoppedAt: null, failure: null, released: false, dwellMet: false };
        for (const row of group) mark(row, { status: "serving", holdMs: rules[row.kind].holdMs || null, issue: null });
      }
    }
    const visit = state.visit;
    if (!visit) return [...changed].map(copyRow);
    const timePenalty = rules[visit.kind].time;
    const observedExit = advancing && prev.lane && next.lane && prev.m < exit && next.m >= exit;
    const leftAtMerge = prev.lane && prev.m >= exit && !next.lane && next.onRoad && Math.abs(wrappedStep(next.s, layout.exitS, layout.length)) < 45;
    if (observedExit || leftAtMerge) {
      if (!visit.failure && (visit.kind === "drive-through" || visit.dwellMet)) for (const key of visit.ids) {
        const row = entries.get(key);
        if (row && pending(row)) mark(row, { status: "served", holdMs: 0, seconds: 0, servedAt: next.t });
      }
      finishVisit(visit.failure ?? (!visit.dwellMet && visit.kind !== "drive-through" ? "hold-incomplete" : null));
      return [...changed].map(copyRow);
    }
    if ((!next.inside && !next.box) || (prev.m !== null && next.m !== null && next.m < prev.m - 2.5)) {
      finishVisit();
      return [...changed].map(copyRow);
    }
    if (visit.released) return [...changed].map(copyRow);

    if (next.workActive === true) visit.failure ??= "crew-work";
    if (visit.kind === "drive-through") {
      if (!next.lane) visit.failure ??= "left-drive-through-lane";
      if (next.speed <= 1.2 && dist(prev.pos, next.pos) < .3) {
        visit.dtStoppedAt ??= next.t;
        if (next.t - visit.dtStoppedAt >= 500) visit.failure ??= "stopped-drive-through";
      } else visit.dtStoppedAt = null;
      return [...changed].map(copyRow);
    }
    if (!visit.dwellMet && !visit.failure && next.workActive === false && next.speed <= 1.2 && next.box) {
      if (visit.stoppedAt === null || dist(visit.stationaryOrigin, next.pos) > .8 || dist(prev.pos, next.pos) > .4) {
        visit.stoppedAt = next.t;
        visit.stationaryOrigin = next.pos;
      }
      visit.remainingMs = Math.max(0, visit.total - (next.t - visit.stoppedAt));
      if (visit.remainingMs === 0) {
        visit.dwellMet = true;
        if (!timePenalty) for (const key of visit.ids) {
          const row = entries.get(key);
          if (row && pending(row)) mark(row, { holdMs: 0 });
        }
        if (timePenalty) {
          visit.released = true;
          for (const key of visit.ids) {
            const row = entries.get(key);
            if (row && pending(row)) mark(row, { status: "served", holdMs: 0, seconds: 0, servedAt: next.t });
          }
        }
      }
    } else if (!visit.dwellMet) {
      visit.stoppedAt = visit.stationaryOrigin = null;
      visit.remainingMs = visit.total;
    }
    return [...changed].map(copyRow);
  }

  function finish(id, { retired = false } = {}) {
    const changed = [];
    for (const row of own(id)) {
      if (!pending(row)) continue;
      row.status = !retired && rules[row.kind].time ? "post-race" : "lapsed";
      row.holdMs = null;
      row.issue ??= retired ? "retired" : row.status === "lapsed" ? "unserved" : null;
      changed.push(copyRow(row));
    }
    driverStates.delete(id);
    return changed;
  }

  function remove(id) {
    const row = entries.get(id);
    if (!row) return false;
    byDriver.set(row.driver, own(row.driver).filter(entry => entry !== row));
    return entries.delete(id);
  }
  return { issue, active, command, observe, finish, remove,
    needsObservation: id => Boolean(driverStates.get(id)?.visit) || own(id).some(pending),
    rows: id => (id === undefined ? [...entries.values()] : own(id)).map(copyRow),
    seconds: id => own(id).reduce((sum, entry) => sum + entry.seconds, 0) };
}

const caseLimit = 72, incidentWindowMs = 1300, alignedGapMs = 250, minGapM = 2.8;
const traceWindowMs = 1900, traceHistoryLimit = 52, traceSampleLimit = 12;
const round = (value, factor = 100) => Math.round(value * factor) / factor;
const evidenceDriver = (id, motion) => ({ id, trackS: round(motion.s), position: motion.pos.map(v => round(v)),
  speedKmh: round(motion.speed, 10), sampleAt: motion.t });
const cloneSample = sample => ({ ...sample, position: sample.position.slice() });
const cloneEvidence = row => ({ ...row, detail: { ...row.detail }, drivers: row.drivers.map(cloneSample),
  ...(row.trace && { trace: { ...row.trace, drivers: row.trace.drivers.map(driver => ({ id: driver.id, samples: driver.samples.map(cloneSample) })) } }) });
const scopeFor = (flag, zone, epoch) => flag === "vsc" && finite(epoch) ? `vsc:${epoch}`
  : flag === "green" && typeof zone === "string" && zone ? `yellow:${zone}:${epoch ?? ""}` : null;
const lerp = (a, b, f) => a + (b - a) * f;
function aligned(samples, at, length) {
  const current = samples.at(-1), earlier = samples[0];
  if (current.t === at) return current;
  if (earlier === current || at < earlier.t || at > current.t || current.t - earlier.t > alignedGapMs ||
      current.scope !== earlier.scope || !continuous(earlier, current)) return null;
  const f = (at - earlier.t) / (current.t - earlier.t), s = earlier.s + wrappedStep(current.s, earlier.s, length) * f;
  return { ...current, t: at, s: (s + length) % length, speed: lerp(earlier.speed, current.speed, f),
    pos: earlier.pos.map((v, i) => lerp(v, current.pos[i], f)) };
}

/** Evidence only. Recording a case never decides blame, applies a penalty or changes the race. */
export function createStewardEvidence() {
  const cases = [], contacts = new Set(), histories = new Map(), traces = new Map(), pairs = new Map();
  let sequence = 0;
  function add(kind, at, flag, zone, drivers, detail, trace = null) {
    const row = { id: `incident-${++sequence}`, kind, at, flag, zone: typeof zone === "string" ? zone.slice(0, 40) : null, drivers, detail,
      ...(trace && { trace }) };
    cases.push(row);
    if (cases.length > caseLimit) cases.shift();
    return cloneEvidence(row);
  }
  function forgetDetection(id) {
    histories.delete(id);
    for (const [key, pair] of pairs) if (pair.ids.includes(id)) pairs.delete(key);
  }
  function forget(id) {
    forgetDetection(id);
    traces.delete(id);
  }
  function remember(id, motion, scope) {
    const previous = traces.get(id), last = previous?.at(-1);
    if (last && last.t >= motion.t) return;
    const current = { t: motion.t, s: motion.s, speed: motion.speed, pos: motion.pos.slice(), scope };
    if (!last || !continuous(last, current)) {
      // A reconnect, teleport or big data gap starts a new segment. No lines through missing positions.
      if (!previous && traces.size >= traceHistoryLimit) traces.delete(traces.keys().next().value);
      traces.set(id, [current]);
      return;
    }
    previous.push(current);
    while (previous.length > traceHistoryLimit || previous[0].t < current.t - traceWindowMs) previous.shift();
  }
  function traceFor(ids, { beforeAt, afterAt, reversalAt = null, scope = null }) {
    const anchors = [beforeAt, reversalAt, afterAt].filter(finite);
    const start = Math.min(...anchors) - 300, end = afterAt + alignedGapMs;
    const drivers = ids.map(id => {
      const selected = (traces.get(id) ?? []).filter(sample => sample.t >= start && sample.t <= end && (scope === null || sample.scope === scope));
      if (selected.length <= traceSampleLimit) return { id, samples: selected.map(sample => evidenceDriver(id, sample)) };
      const keep = new Set([selected[0], selected.at(-1)]);
      // Retain the raw samples either side of each evidence anchor before thinning the remaining path.
      for (const tick of anchors) {
        const after = selected.findIndex(sample => sample.t >= tick);
        if (after < 0) keep.add(selected.at(-1));
        else { keep.add(selected[after]); if (after) keep.add(selected[after - 1]); }
      }
      for (let i = 1; i < traceSampleLimit - 1 && keep.size < traceSampleLimit; i++) {
        keep.add(selected[Math.round(i * (selected.length - 1) / (traceSampleLimit - 1))]);
      }
      return { id, samples: selected.filter(sample => keep.has(sample)).map(sample => evidenceDriver(id, sample)) };
    });
    return drivers.every(driver => driver.samples.length) ? { version: 1, beforeAt, reversalAt, afterAt, drivers } : null;
  }
  function observe({ id, motion, length, flag, zone = null, epoch, onRoad } = {}) {
    const scope = scopeFor(flag, zone, epoch);
    if (typeof id !== "string" || !id) return [];
    if (!onRoad || !validMotion(motion) || motion.pit != null || !finite(length) || length <= 100 || motion.s >= length) {
      forget(id);
      return [];
    }
    remember(id, motion, scope);
    if (!scope) { forgetDetection(id); return []; }
    const history = histories.get(id) ?? [], previous = history.at(-1);
    if (previous && motion.t <= previous.t) return [];
    const current = { t: motion.t, s: motion.s, speed: motion.speed, pos: motion.pos.slice(), scope, flag, zone };
    if (previous && (!continuous(previous, current) || previous.scope !== scope ||
        wrappedStep(current.s, previous.s, length) < -.8 || Math.abs(wrappedStep(current.s, previous.s, length)) > dist(current.pos, previous.pos) * 2.5 + 4)) forgetDetection(id);
    histories.set(id, histories.has(id) ? [previous, current] : [current]);

    const added = [];
    for (const [otherId, other] of histories) {
      if (id === otherId || other.at(-1).scope !== scope) continue;
      const at = Math.min(current.t, other.at(-1).t), ids = [id, otherId].sort(), key = JSON.stringify(ids);
      if (Math.abs(current.t - other.at(-1).t) > alignedGapMs || histories.get(id).length < 2 || other.length < 2) {
        pairs.delete(key);
        continue;
      }
      const [a, b] = ids.map(peer => aligned(histories.get(peer), at, length));
      const gap = a && b ? wrappedStep(a.s, b.s, length) : null;
      if (gap === null || Math.abs(gap) > 36 || Math.abs(a.pos[1] - b.pos[1]) > 2.5 || dist(a.pos, b.pos) > 40) {
        pairs.delete(key);
        continue;
      }
      let pair = pairs.get(key);
      if (pair && at <= pair.lastAt) continue;
      if (!pair || pair.scope !== scope || at - pair.lastAt > alignedGapMs) {
        pair = { ids, scope, lastAt: at, side: null, reversalAt: null, emittedAt: -Infinity };
        pairs.set(key, pair);
      }
      pair.lastAt = at;
      if (Math.abs(gap) < minGapM) continue;
      if (!pair.side || Math.sign(gap) === Math.sign(pair.side.gap) || at - pair.side.at > incidentWindowMs) {
        pair.side = { at, gap };
        pair.reversalAt = null;
        continue;
      }
      pair.reversalAt ??= at;
      if (at - pair.reversalAt < 75) continue;
      if (at - pair.emittedAt >= 1800) {
        const overtakerId = gap > 0 ? ids[0] : ids[1], passedId = gap > 0 ? ids[1] : ids[0];
        added.push(add(flag === "vsc" ? "vsc-pass" : "yellow-pass", at, flag === "vsc" ? "vsc" : "yellow",
          flag === "vsc" ? null : zone, [evidenceDriver(ids[0], a), evidenceDriver(ids[1], b)],
          { overtakerId, passedId, gapBeforeM: round(Math.abs(pair.side.gap)), gapAfterM: round(Math.abs(gap)) },
          traceFor(ids, { beforeAt: pair.side.at, reversalAt: pair.reversalAt, afterAt: at, scope })));
        pair.emittedAt = at;
      }
      pair.side = { at, gap };
      pair.reversalAt = null;
    }
    return added;
  }
  function recordContact({ id, at, flag, zone = null, drivers, closingMs } = {}) {
    if (typeof id !== "string" || !id || contacts.has(id) || !finite(at) || !finite(closingMs) || closingMs < .3 || closingMs > 140 ||
        !Array.isArray(drivers) || drivers.length !== 2 || drivers[0]?.id === drivers[1]?.id ||
        drivers.some(driver => typeof driver?.id !== "string" || !driver.id || !validMotion(driver.motion) ||
          Math.abs(driver.motion.t - at) > 350) || Math.abs(drivers[0].motion.t - drivers[1].motion.t) > alignedGapMs) return null;
    contacts.add(id);
    if (contacts.size > 2 * caseLimit) contacts.delete(contacts.values().next().value);
    for (const driver of drivers) remember(driver.id, driver.motion, null);
    const earlier = drivers.map(driver => traces.get(driver.id)?.findLast(sample => sample.t < at - 100)?.t);
    const beforeAt = earlier.every(finite) ? Math.min(...earlier) : null;
    return add("collision", at, flag, zone, drivers.map(driver => evidenceDriver(driver.id, driver.motion)), { closingMs: round(closingMs) },
      traceFor(drivers.map(driver => driver.id), { beforeAt, afterAt: at }));
  }
  return { observe, recordContact, forget, rows: () => cases.map(cloneEvidence) };
}
