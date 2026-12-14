import assert from "node:assert/strict";

const duration = { brake: .6, exit: .5 };
const maxGapS = 0.55;
const finiteRange = (v, min, max) => typeof v === "number" && v >= min && v <= max;
const round = (n, digits = 3) => Number(n.toFixed(digits));

export function prepareReference(rows, driverNumber, sessionKey) {
  assert(Array.isArray(rows));
  const byTime = new Map();
  for (const row of rows) {
    assert.equal(row.session_key, sessionKey, "Mismatched OpenF1 session");
    assert.equal(row.driver_number, driverNumber, "Mismatched OpenF1 driver");
    const ms = Date.parse(row.date);
    if (!Number.isFinite(ms) || !finiteRange(row.speed, 0, 400) ||
      !finiteRange(row.throttle, 0, 100) || !Number.isInteger(row.n_gear) || !finiteRange(row.n_gear, 0, 8) ||
      (row.brake !== 0 && row.brake !== 100)) continue;
    const sample = { ms, speed: row.speed, throttle: row.throttle, brake: row.brake, gear: row.n_gear };
    if (byTime.has(ms)) {
      const old = byTime.get(ms);
      // Conflicting duplicates represent an unreliable instant, so remove all representations of it.
      if (old && Object.keys(sample).some(key => sample[key] !== old[key])) byTime.set(ms, null);
    } else byTime.set(ms, sample);
  }
  return [...byTime.values()].filter(Boolean).sort((a, b) => a.ms - b.ms);
}

export function selectWindows(samples, lap) {
  const start = Date.parse(lap.date_start);
  const end = start + lap.lap_duration * 1000;
  assert(Number.isFinite(start) && end > start && lap.is_pit_out_lap === false);
  const data = samples.filter(s => s.ms >= start && s.ms <= end);
  const blocks = [];
  const next = { exit: 0, brake: 0 };
  for (let i = 1; i < data.length; i++) {
    const from = data[i];
    const type = from.brake === 100 && from.throttle <= 10 && from.speed >= 235 ? "brake"
      : from.brake === 0 && from.throttle >= 95 && from.speed >= 80 && from.speed <= 175 &&
        from.gear >= 2 && from.gear <= 4 ? "exit" : null;
    if (type === null || from.ms < next[type] || from.ms - data[i - 1].ms > maxGapS * 1000) continue;
    if (type === "exit" && !data.some(s => s.brake === 100 && s.ms < from.ms && s.ms >= from.ms - 3000)) continue;
    const windowS = duration[type];
    const target = from.ms + windowS * 1000;
    // Both observations bracketing the end must satisfy the same phase and the maximum telemetry gap.
    let j = i + 1;
    for (; j < data.length; j++) {
      const s = data[j];
      const previous = data[j - 1];
      if (s.ms - previous.ms > maxGapS * 1000 || s.brake !== from.brake ||
        (type === "exit" ? s.throttle < 95 || s.gear !== from.gear : s.throttle > 10)) break;
      if (s.ms >= target) {
        const interp = (target - previous.ms) / (s.ms - previous.ms);
        const to = previous.speed + (s.speed - previous.speed) * interp;
        const delta = to - from.speed;
        if (type === "exit" ? delta >= 8 : delta <= -25) {
          blocks.push({
            type, lap: lap.lap_number, driver: lap.driver_number,
            startUtc: new Date(from.ms).toISOString(), elapsedInLapS: round((from.ms - start) / 1000),
            durationS: windowS, speedKmh: from.speed, endSpeedKmh: round(to),
            deltaSpeedKmh: round(delta), gear: from.gear, endGear: s.gear,
            observedMeanG: round(delta / 3.6 / windowS / 9.80665),
            telemetrySamples: j - i + 1,
          });
          next[type] = from.ms + 4500;
        }
        break;
      }
    }
  }
  return blocks;
}

export function quantiles(values) {
  assert(values.length && values.every(Number.isFinite));
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => {
    const idx = (sorted.length - 1) * p;
    const low = Math.floor(idx);
    const high = Math.ceil(idx);
    return round(sorted[low] + (sorted[high] - sorted[low]) * (idx - low));
  };
  return { count: sorted.length, min: percentile(0), p10: percentile(.1), median: percentile(.5), p90: percentile(.9), max: percentile(1) };
}
