// Select 1.5 seconds of active real input without sending any output to a controller.
// The low-speed straight run confirms the input path and isn't a racing fidelity comparison.
export function makeControllerReplay(trace) {
  if (trace?.source !== "Windows XInput" || !Array.isArray(trace.samples) || !trace.summary?.observed?.inputsChanged) return null;
  const samples = trace.samples.filter(s => ["timeMs", "lx", "lt", "rt"].every(k => Number.isFinite(s[k])));
  if (samples.length < 120) return null;
  const lengthMs = 1500;
  let best = null, hi = 0;
  for (let lo = 0; lo + 80 < samples.length; lo += 11) {
    const start = samples[lo].timeMs;
    if (samples.at(-1).timeMs < start + lengthMs) break;
    while (hi < samples.length && samples[hi].timeMs <= start + lengthMs) hi++;
    const window = samples.slice(lo, hi);
    const range = key => {
      const v = window.map(s => s[key]);
      return Math.max(...v) - Math.min(...v);
    };
    const score = range("lx") + .7 * (range("lt") + range("rt"));
    if (window.length > 70 && (!best || score > best.score)) best = { start, window, score };
  }
  if (!best || best.score < .35) return null;
  const inputs = [{ t: 0, steer: 0, throttle: 0, brake: 0 }, { t: .26, steer: 0, throttle: 0, brake: 0 }];
  for (const s of best.window) {
    inputs.push({ t: .36 + (s.timeMs - best.start) / 1000, steer: s.lx,
      throttle: s.rt, brake: s.lt });
  }
  inputs.push({ t: 2, steer: 0, throttle: 0, brake: 0 });
  return {
    id: "actual-gamepad", name: "实体手柄短重放", startS: 90, offsetM: 0, speedMps: 7,
    durationS: 2, measureAfterS: .3, inputs,
    evidence: { windowStartS: best.start / 1000, windowDurationS: 1.5, sourceSamples: best.window.length },
  };
}
