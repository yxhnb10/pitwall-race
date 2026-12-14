const nominalMiniLengthM = 215;
const sampleLimitMs = 1700;
const raceMissingSplitTravelM = 45;
const wrap = (s, l) => ((s % l) + l) % l;
const step = (a, b, l) => wrap(a - b + l / 2, l) - l / 2;
export const isTimedSession = room => ["practice", "qualifying"].includes(room.event?.preset?.sessionType);

const eligibleTime = driver => !driver.dq && Number.isFinite(driver.miniTiming?.bestLapMs);
// Tie breaks use the crossing at which that exact time was set, not road order.
// This same comparator serves live timing and the frozen session classification.
export function compareTimedDrivers(a, b) {
  const va = eligibleTime(a), vb = eligibleTime(b);
  if (va && vb) return a.miniTiming.bestLapMs - b.miniTiming.bestLapMs || a.miniTiming.bestLapAt - b.miniTiming.bestLapAt;
  return Number(vb) - Number(va) || Number(Boolean(a.dq)) - Number(Boolean(b.dq));
}

export function trackMiniLayout(layout) {
  if (!layout?.sectors?.length || !Number.isFinite(layout.length) || layout.length <= 0) return null;
  const edgesM = [0], groups = [];
  for (const { id, startS, endS } of layout.sectors) {
    const span = endS - startS;
    if (!(span > 0) || Math.abs(startS - edgesM.at(-1)) > 1) return null;
    const count = Math.max(2, Math.round(span / nominalMiniLengthM));
    groups.push({ sector: id, count });
    for (let j = 1; j <= count; j++) edgesM.push(startS + span * j / count);
  }
  return Math.abs(edgesM.at(-1) - layout.length) < 1 ? { groups, edgesM, lengthM: layout.length } : null;
}

function onTrack(layout, motion, strict) {
  if (!motion || motion.pit != null || !Array.isArray(motion.pos)) return false;
  const a = layout.samples;
  let lo = 0, hi = a.length - 1;
  while (lo < hi) {
    const p = (lo + hi) >>> 1;
    if (a[p].s < motion.s) lo = p + 1; else hi = p;
  }
  const [x, y, z] = motion.pos;
  const near = a[lo];
  if (strict) {
    const prev = a[Math.max(lo - 1, 0)];
    const fraction = near.s > prev.s ? (motion.s - prev.s) / (near.s - prev.s) : 0;
    const [cx, cy, cz] = prev.p.map((v, i) => v + (near.p[i] - v) * fraction);
    const w = (prev.w ?? 15) + ((near.w ?? 15) - (prev.w ?? 15)) * fraction;
    return Math.hypot(x - cx, z - cz) <= w / 2 + .8 && Math.abs(y - cy) <= 4;
  }
  return Math.hypot(x - near.p[0], z - near.p[2]) <= (near.w ?? 15) / 2 + 5 && Math.abs(y - near.p[1]) <= 8;
}

// A short delivery stall may release several packets at once. Only matched
// forward motion can use elapsed server time left over from that stall.
// The allowance expires after two packets and is spent once. Crossings
// still use the observed server timestamps.
export function observeTimedCadence(layout, prev, motion) {
  if (!prev || !motion || motion.pit != null || prev.pit != null) return;
  const dt = motion.t - prev.t;
  if (dt <= 0 || dt > 450 || !(prev.speed >= 45 && motion.speed >= 45) ||
      Math.abs(motion.speed - prev.speed) > 36) return;
  const ds = step(motion.s, prev.s, layout.length);
  if (!(ds > 0) || ds > 48) return;
  const speed = (motion.speed + prev.speed) / 7200;
  if (!(speed <= .123)) return;
  const spare = dt - ds / speed;
  const credit = prev.deferredMs ?? 0;
  if (ds <= 8 + .123 * dt) {
    if (spare >= 45 && !prev.timingSpanMs) {
      motion.deferredMs = Math.min(350, spare);
    } else if (credit && !prev.carried && dt <= 65 && credit + spare >= 45) {
      // An intermediate packet already accounts for part of the distance.
      motion.deferredMs = Math.min(credit, credit + spare);
      motion.carried = true;
    }
    return;
  }
  if (!credit) return;
  const span = dt + credit;
  const chord = Math.hypot(...motion.pos.map((v, i) => v - prev.pos[i]));
  if (span <= 450 && ds <= 8 + .123 * span && Math.abs(ds - speed * span) <= 2 + .15 * ds &&
      Math.abs(ds - chord) <= 2 + .12 * ds && onTrack(layout, prev, false) && onTrack(layout, motion, false)) {
    motion.timingSpanMs = span;
  }
}

function sectorIndex(groups, cell) {
  for (let i = 0; i < groups.length; i++) {
    if (cell < groups[i].count) return i;
    cell -= groups[i].count;
  }
  return -1;
}

const blank = size => Array(size).fill(null);
function resetLap(m, lap, count, groups, at = null) {
  m.lap = lap;
  m.cells = blank(count);
  m.sectorMs = blank(groups);
  m.lapStart = at;
  m.neutral = false;
  m.invalidLap = false;
  m.coveredM = 0;
  m.coveredThrough = null;
}

function coverRaceLap(m, from, to) {
  const through = Math.max(from, m.coveredThrough ?? from);
  if (to > through) m.coveredM += to - through;
  m.coveredThrough = Math.max(through, to);
}

export function recordMiniTiming(room, driver, t, elapsedMs) {
  const motion = driver.motion, dist = driver.progress?.distM;
  if (!room.start || room.warmup || !motion || !Number.isFinite(dist) || !Number.isFinite(elapsedMs) ||
      room.book?.final || driver.dq || driver.retired) return;
  const track = room.miniTrack ??= trackMiniLayout(room.layout);
  if (!track) return;
  const { groups, edgesM, lengthM: length } = track, count = edgesM.length - 1;
  const timed = isTimedSession(room);
  const cutoff = timed ? room.event.preset.durationMinutes * 60_000 : Infinity;
  const lap = Math.max(0, Math.floor(dist / length) + 1);
  const s = wrap(motion.s, length);
  const absolute = (lap - 1) * length + s;
  const managed = Boolean(room.trackDiscipline);
  const on = room.redAt == null && onTrack(room.layout, motion, !managed && timed && room.event.preset.race?.trackLimits !== "off");
  const neutral = room.flag === "vsc" || room.flag === "sc" || Boolean(room.sc && !room.sc.cleared.has(driver.id));
  const sample = { s, t, elapsedMs, on, neutral };
  let m = driver.miniTiming;
  if (!m) {
    driver.miniTiming = { lap, cells: blank(count), sectorMs: blank(groups.length), lastLapMs: null, bestLapMs: null,
      bestLapAt: null, lastCrossAt: null, lastLapStart: null, lastLapValid: null, validLaps: 0, invalidLap: false,
      personal: blank(count), times: new Map(), absolute, prev: sample, gate: null, lapStart: null, neutral,
      intervalNeutral: neutral, coveredM: 0, coveredThrough: null,
      furthestGate: -Infinity };
    return;
  }
  const prev = m.prev;
  if (t <= prev.t) return;
  m.prev = sample;
  const ds = step(s, prev.s, length), since = t - prev.t, end = m.absolute + ds, start = m.absolute;
  // Only interpolate crossings bracketed by live, plausible, on-track frames. Resume after a gap
  // at the next observed boundary, leaving every missed cell unknown.
  const span = timed ? motion.timingSpanMs ?? since : since;
  if (!(on && prev.on && since <= sampleLimitMs && elapsedMs >= prev.elapsedMs && Math.abs(ds) <= 8 + .123 * span &&
      Math.abs(end - absolute) <= 60)) {
    m.absolute = absolute;
    m.gate = null;
    m.intervalNeutral = neutral;
    if (lap !== m.lap && lap > m.lap) resetLap(m, lap, count, groups.length);
    if (!timed) m.coveredThrough = Math.max(m.coveredThrough ?? absolute, absolute);
    if (timed) m.invalidLap ||= m.lapStart !== null;
    m.neutral ||= neutral;
    return;
  }
  m.absolute = end;
  m.neutral ||= prev.neutral || neutral;
  m.intervalNeutral ||= prev.neutral || neutral;
  // A substantial backwards move can no longer establish a valid timed lap.
  // Small projection jitter and moving slowly forward do not invalidate it.
  if (timed && ds < -3 && m.lapStart !== null) m.invalidLap = true;
  if (ds <= 0) return;
  const cycle = Math.floor(start / length);
  for (let k = cycle; k <= Math.floor(end / length); k++) {
    for (let index = 1; index <= count; index++) {
      const boundary = k * length + edgesM[index], gate = k * count + index;
      if (boundary <= start || boundary > end || gate <= m.furthestGate) continue;
      const at = prev.elapsedMs + (elapsedMs - prev.elapsedMs) * (boundary - start) / ds;
      const cell = index - 1;
      const crossedLap = k + 1;
      if (crossedLap >= 1 && crossedLap === m.lap && m.gate?.id === gate - 1 && at > m.gate.at) {
        const duration = Math.round(at - m.gate.at);
        const underVsc = m.gate.neutral || m.intervalNeutral || ((timed || managed) && m.invalidLap);
        if (duration > 0) {
          const personal = !underVsc && (m.personal[cell] == null || duration < m.personal[cell]);
          m.cells[cell] = { duration, neutral: underVsc, personal };
          if (personal && !timed && !managed) m.personal[cell] = duration;
          if (!underVsc && !timed && !managed) {
            const field = room.miniBest ??= blank(count);
            if (field[cell] == null || duration < field[cell]) field[cell] = duration;
          }
          const sector = sectorIndex(groups, cell);
          if (sector >= 0 && sector !== sectorIndex(groups, cell + 1)) {
            const from = cell + 1 - groups[sector].count;
            const values = m.cells.slice(from, cell + 1);
            if (values.every(Boolean)) m.sectorMs[sector] = values.reduce((sum, part) => sum + part.duration, 0);
          }
        }
      }
      if (gate >= 0) {
        m.times.set(gate, at);
        if (m.times.size > count * 3) m.times.delete(m.times.keys().next().value);
      }
      m.furthestGate = gate;
      m.gate = { id: gate, at, neutral: prev.neutral || neutral };
      m.intervalNeutral = prev.neutral || neutral;
      if (index === count) {
        if (!timed) coverRaceLap(m, start, boundary);
        m.lastCrossAt = at;
        m.lastLapStart = crossedLap === m.lap ? m.lapStart : null;
        const flying = crossedLap >= 1 && crossedLap === m.lap && m.lapStart !== null && m.lapStart < cutoff;
        // Authoritative line-to-line time is a different measurement from the
        // mini cells. A short lost split can leave the cell unknown while the
        // live, measured trajectory still proves a whole race lap.
        const wholeRaceLap = !timed && m.coveredM >= length - raceMissingSplitTravelM;
        if (flying && (m.cells.every(Boolean) || wholeRaceLap)) {
          const duration = Math.round(at - m.lapStart);
          const valid = !m.neutral && (!(timed || managed) || !m.invalidLap);
          m.lastLapMs = (timed && !valid) || (managed && m.invalidLap) ? null : duration;
          m.lastLapValid = valid;
          if (valid) {
            m.validLaps++;
            if (m.bestLapMs == null || duration < m.bestLapMs) { m.bestLapMs = duration; m.bestLapAt = at; }
            if (timed || managed) {
              const field = room.miniBest ??= blank(count);
              for (let i = 0; i < count; i++) {
                const value = m.cells[i]?.duration;
                if (value == null) continue;
                if (m.personal[i] == null || value < m.personal[i]) m.personal[i] = value;
                if (field[i] == null || value < field[i]) field[i] = value;
              }
            }
          }
        }
        else if ((timed || managed) && flying) { m.lastLapMs = null; m.lastLapValid = false; }
        if (timed && flying && !m.lastLapValid) m.lastLapMs = null;
        if (timed || crossedLap < room.start.laps) {
          resetLap(m, crossedLap + 1, count, groups.length, at < cutoff ? at : null);
          if (!timed) m.coveredThrough = boundary;
        }
      }
    }
  }
  if (!timed) coverRaceLap(m, start, end);
  m.neutral ||= neutral;
}

export function miniTimingFor(room, driver) {
  const m = driver.miniTiming;
  if (!m || m.lap < 1) return null;
  const timed = isTimedSession(room);
  return { lap: m.lap, lastLapMs: m.lastLapMs, bestLapMs: m.bestLapMs, sectorMs: m.sectorMs,
    ...(timed && { validLaps: m.validLaps, lastLapValid: m.lastLapValid, invalidLap: m.invalidLap,
      flying: m.lapStart !== null }),
    cells: m.cells.map((cell, i) => cell && [cell.duration, cell.neutral || (timed && m.invalidLap) ? "neutral"
      : (timed ? cell.duration <= (room.miniBest?.[i] ?? Infinity) : cell.duration === room.miniBest?.[i])
        ? "best" : cell.personal ? "personal" : "normal"]) };
}

export function miniTimingGap(ahead, behind) {
  const a = ahead?.miniTiming?.times, b = behind?.miniTiming?.times;
  if (!a?.size || !b?.size) return null;
  const gate = [...b.keys()].at(-1);
  if (!a.has(gate)) return null;
  const delta = b.get(gate) - a.get(gate);
  return delta >= 0 ? delta / 1000 : null;
}
