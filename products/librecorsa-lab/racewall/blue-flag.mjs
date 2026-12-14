import { validCarNumber } from "./driver-numbers.mjs";

const entryGapS = 1.5;
const clearDwellMs = 500;
const freshMs = 550;
const skewMs = 180;
const gateSampleMs = 700;
const finite = Number.isFinite;
const wrap = (s, length) => ((s % length) + length) % length;
const step = (s, before, length) => wrap(s - before + length / 2, length) - length / 2;

function usable(r, t) {
  return r && typeof r.id === "string" && r.id && r.onRoad !== false && r.pit !== true && !finite(r.pit) &&
    [r.s, r.distM, r.speed, r.at].every(finite) && r.speed >= 0 && r.speed <= 520 &&
    r.at >= 0 && r.at <= t + 60 && t - r.at <= freshMs;
}

function geometry(layout) {
  const length = layout?.lengthM;
  const e = layout?.edgesM;
  if (!finite(length) || length <= 0 || !Array.isArray(e) || e.length < 3 || !e.every(finite) ||
      Math.abs(e[0]) > .01 || Math.abs(e.at(-1) - length) > .01 || e.some((v, i) => i > 0 && v <= e[i - 1])) return null;
  return { length, ends: [...e.slice(1, -1), length] };
}

function additionalTravel(before, now, length, ageLimit) {
  const dt = now.at - before.at;
  if (dt <= 0 || dt > ageLimit) return null;
  const ds = step(now.s, before.s, length), distance = now.distM - before.distM;
  const maximum = 2.5 + Math.max(before.speed, now.speed) * dt * 1.35 / 3600;
  return Math.abs(ds) <= maximum && Math.abs(distance - ds) <= 4 + dt / 100 ? ds : null;
}

function numberAfter(mark, length, ends) {
  const cycle = Math.floor(mark / length), origin = cycle * length;
  let a = 0, b = ends.length;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (origin + ends[mid] <= mark) a = mid + 1; else b = mid;
  }
  const boundary = a === ends.length ? (cycle + 1) * length + ends[0] : origin + ends[a];
  return { boundary, number: cycle * ends.length + a };
}

function crossed(before, now, { length, ends }) {
  const ds = additionalTravel(before, now, length, gateSampleMs);
  if (!(ds > 0)) return null;
  // A trusted lap number plus the actual wrapped pose yields a unique gate id,
  // including the line shared by the last minisector and the first new lap.
  const start = Math.round((before.distM - before.s) / length) * length + before.s;
  // Use identical half-open intervals for both samples. With fractional lap
  // lengths, (n-1)*length + length and n*length can differ by a few ulps.
  // The finish would otherwise be mistaken for two gates, discarding both.
  const epsilonM = 1e-7;
  const end = start + ds + epsilonM, first = numberAfter(start + epsilonM, length, ends);
  if (first.boundary > end || numberAfter(first.boundary + epsilonM, length, ends).boundary <= end) return null;
  return first.number;
}

function relate(a, b, length) {
  if (Math.abs(a.at - b.at) > skewMs) return null;
  const at = Math.max(a.at, b.at);
  const sa = a.rate * (at - a.at) / 1000, sb = b.rate * (at - b.at) / 1000;
  const gapM = step(b.s + sb, a.s + sa, length);
  const delta = a.distM + sa - b.distM - sb + gapM;
  const laps = Math.round(delta / length);
  const gapS = a.speed > 0 ? gapM * 3.6 / a.speed : Infinity;
  return Math.abs(delta - laps * length) <= Math.min(24, .03 * length) ? { gapS, gapM, laps } : null;
}

// Each physical panel can carry one number. Prefer the car nearest that panel.
// The keyed number always comes from the lapped driver's registered identity.
export function numberedBluePanels(layout, lapped) {
  if (!layout?.edgesM || !(layout.lengthM > 0)) return [];
  const { lengthM, edgesM } = layout, sites = edgesM.slice(1), byStation = new Map();
  for (const { driver, carNumber, s } of lapped) {
    if (!validCarNumber(carNumber) || !Number.isFinite(s)) continue;
    const at = wrap(s, lengthM);
    let index = sites.findIndex(end => at <= end);
    if (index === -1) index = 0;
    const distance = wrap(sites[index] - at, lengthM), station = index + 1;
    const before = byStation.get(station);
    if (before && (before.distance < distance || before.distance === distance && before.driver <= driver)) continue;
    byStation.set(station, { station, carNumber, driver, distance });
  }
  return [...byStation.values()].sort((a, b) => a.station - b.station)
    .map(({ station, carNumber, driver }) => ({ station, carNumber, driver }));
}

export function createBlueFlags(layout) {
  const track = geometry(layout), pairs = new Map(), snapshots = new Map(), prompts = new Map();
  let lastUpdate = -Infinity;
  const key = (a, b) => JSON.stringify([a, b]);
  const order = (a, b) => Number(b.role === "lapped") - Number(a.role === "lapped") ||
    a.gapS - b.gapS || (a.peer < b.peer ? -1 : Number(a.peer > b.peer));
  const selected = id => (prompts.get(id) ?? []).slice().sort(order);
  const statuses = id => selected(id).map(s => ({ ...s }));
  const status = id => {
    const [first] = selected(id);
    return first ? { ...first } : null;
  };

  function prompt(id, payload) {
    if (!prompts.has(id)) prompts.set(id, []);
    prompts.get(id).push(payload);
  }
  function pause(pair, t) {
    pair.last = null;
    pair.leftAt = null;
    pair.resumeAt = t;
  }

  /**
   * Relay supplies a current iterable of accepted, ongoing-race, pass-eligible
   * main-road rows. Speed is km/h; each row time shares the host millisecond clock.
   * Omitted rows or disabled safety periods pause proof, without spending gates.
   */
  function update(t, acceptedRows, { enabled = true } = {}) {
    const penalties = [];
    if (!track || !finite(t) || t < lastUpdate) return penalties;
    lastUpdate = t;
    prompts.clear();
    if (!enabled) {
      snapshots.clear();
      for (const pair of pairs.values()) pause(pair, t);
      return penalties;
    }
    const { length } = track, rows = new Map();
    for (const candidate of acceptedRows ?? []) {
      if (!usable(candidate, t) || (rows.has(candidate.id) && rows.get(candidate.id).at >= candidate.at)) continue;
      const previous = snapshots.get(candidate.id);
      if (previous && candidate.at < previous.at) continue;
      const row = { ...candidate, s: wrap(candidate.s, length), rate: 0 };
      if (previous && candidate.at === previous.at) row.rate = previous.rate;
      if (previous && candidate.at > previous.at) {
        const ds = additionalTravel(previous, row, length, freshMs);
        if (ds !== null) row.rate = ds * 1000 / (candidate.at - previous.at);
      }
      rows.set(candidate.id, row);
    }
    snapshots.clear();
    for (const row of rows.values()) snapshots.set(row.id, row);

    // Each directed vehicle pair has independent evidence. If two warnings
    // coexist for a driver, the HUD may prioritise lapped, then nearest.
    const lookedAt = new Set();
    for (const a of rows.values()) for (const b of rows.values()) {
      if (a.id === b.id) continue;
      const k = key(a.id, b.id), relation = relate(a, b, length);
      let p = pairs.get(k);
      if (!relation) continue;
      lookedAt.add(k);
      const { gapS, gapM, laps } = relation;
      if (p && (gapM <= -4 || laps !== p.laps)) { pairs.delete(k); p = null; }
      const nearby = laps >= 1 && gapM > 0 && gapS <= entryGapS + 1e-9;
      if (!nearby) {
        if (p) {
          p.last = null;
          p.resumeAt = t;
          const observedAt = Math.min(a.at, b.at);
          p.leftAt ??= observedAt;
          if (observedAt - p.leftAt >= clearDwellMs) pairs.delete(k);
        }
        continue;
      }
      if (!p) {
        p = { laps, passedGates: 0, lastGate: -Infinity, last: null, leftAt: null, resumeAt: -Infinity, penalized: false };
        pairs.set(k, p);
      }
      p.leftAt = null;
      if (!p.penalized && p.last && b.at > p.last.at) {
        const gate = crossed(p.last, b, track);
        if (gate !== null && gate > p.lastGate) {
          p.lastGate = gate;
          if (++p.passedGates === 5) {
            p.penalized = true;
            penalties.push({ id: b.id, peer: a.id });
          }
        }
      }
      if (b.at >= p.resumeAt) p.last = b;
      prompt(a.id, { role: "lapping", peer: b.id, gapS, passedGates: p.passedGates });
      prompt(b.id, { role: "lapped", peer: a.id, gapS, passedGates: p.passedGates });
    }
    for (const [k, p] of pairs) if (!lookedAt.has(k)) pause(p, t);
    return penalties;
  }

  return { update, status, statuses };
}
