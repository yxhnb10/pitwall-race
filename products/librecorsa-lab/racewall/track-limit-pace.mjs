// Compare a departure with this driver's previous clean passages through the same distance gates.
export function createTrackLimitPace(length) {
  const cells = Math.ceil(length / 10), width = length / cells;
  const clean = new Float64Array(cells);
  let prev, distance = 0, gate, departure, cleanStart, evidence;
  function finish(reason, gainMs) {
    evidence = { s: Math.round(departure.s), reason, ...(gainMs != null && { gainMs: Math.round(gainMs) }) };
    departure = undefined;
    return "strike";
  }
  function reset() {
    const verdict = departure ? finish("interrupted") : undefined;
    prev = gate = departure = cleanStart = undefined;
    distance = 0;
    return verdict;
  }
  function sample(t, s, outside, eligible, racePosition) {
    if (!eligible || typeof outside !== "boolean" || !Number.isFinite(s) || !Number.isFinite(t)) return reset();
    if (!prev) { prev = { t, s, outside }; return; }
    const dt = t - prev.t, delta = ((s - prev.s + length * 1.5) % length) - length / 2;
    if (dt <= 0 || dt > 450 || delta < -1 || delta > 3 + .115 * dt) {
      const verdict = reset();
      prev = { t, s, outside };
      return verdict;
    }
    const point = Math.max(distance, distance + delta);
    // Anchor the unwrapped position to the very first pose of this continuous stream.
    cleanStart ??= s - delta - distance;
    let startVerdict;
    const position = departure || outside && !prev.outside ? racePosition() : null;
    if (outside && !prev.outside && !departure) {
      const comparable = gate?.clean && t - gate.at < 1500;
      departure = { gate: gate?.index, at: gate?.at, begin: t, s, position, expected: comparable ? 0 : null, endAfter: null };
      startVerdict = "pending";
    }
    if (departure) {
      if (outside) departure.endAfter = null;
      else departure.endAfter ??= t + 180;
      // A rival disappearing into the pits or retiring is not a pass.
      const gained = position instanceof Map && departure.position instanceof Map
        ? [...departure.position].some(([id, gap]) => gap > 0 && position.get(id) < 0)
        : Number.isFinite(position) && position > 0 && Number.isFinite(departure.position) && position < departure.position;
      if (gained) {
        startVerdict = finish("pass");
      } else if (outside && t - departure.begin >= 6000) {
        startVerdict = finish("outside");
      }
    }
    for (let g = Math.floor((cleanStart + distance) / width) + 1; g * width <= cleanStart + point; g++) {
      const at = prev.t + dt * (g * width - cleanStart - distance) / (point - distance);
      const cell = ((g - 1) % cells + cells) % cells;
      if (departure) {
        // Missing clean splits disable only the time comparison. Keep watching for a pass.
        if (!clean[cell]) departure.expected = null;
        if (departure.expected != null && g > departure.gate) {
          departure.expected += clean[cell];
          if (departure.endAfter != null && at >= departure.endAfter) {
            const gain = departure.expected - (at - departure.at);
            startVerdict = gain >= 150 ? finish("time", gain) : "loss";
            departure = undefined;
          }
        }
      } else if (gate?.clean && !outside && !prev.outside && at - gate.at >= 65 && at - gate.at <= 1500) {
        const elapsed = at - gate.at;
        clean[cell] = elapsed;
      }
      gate = { index: g, at, clean: !outside && !prev.outside && !departure };
    }
    if (departure?.endAfter != null && t >= departure.endAfter &&
        (departure.expected == null || t >= departure.endAfter + 1500)) {
      startVerdict = "loss";
      departure = undefined;
    }
    if (outside && gate) gate.clean = false;
    distance = point;
    prev = { t, s, outside };
    return startVerdict;
  }
  return { sample, reset, evidence: () => evidence };
}
