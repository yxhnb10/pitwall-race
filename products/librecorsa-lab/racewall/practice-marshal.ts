import sites from "./practice-panel-sites.json";
import type { GuardrailSignal } from "./guardrail-panels";

export const practicePanelSites: Record<string, readonly number[][]> = sites;
const empty: readonly GuardrailSignal[] = [];

interface Observation {
  now: number;
  stationM: number;
  speedKmh: number;
  alongMs: number;
  edgeM: number;
  ready: boolean;
}

export function createPracticeMarshal(id: string, length: number) {
  const positions = practicePanelSites[id];
  if (!positions?.length || !(length > positions.at(-1)![0])) return null;
  const normalize = (s: number) => ((s % length) + length) % length;
  let armed = false, prev: Observation | null = null;
  let hazardSince: number | null = null, recoveringAt: number | null = null;
  let greenUntil = 0, signal: GuardrailSignal | null = null;
  let output: readonly GuardrailSignal[] = empty;

  function publish(next: GuardrailSignal | null) {
    if (next?.flag === signal?.flag && next?.station === signal?.station) return output;
    signal = next;
    output = !next ? empty : next.flag === "double" && id === "sepang_practice" && next.station === 8
      ? [next, { station: 7, flag: "double" }] : [next];
    return output;
  }
  function reset(p: Observation) {
    armed = false;
    prev = p;
    hazardSince = recoveringAt = null;
    greenUntil = 0;
    return publish(null);
  }
  function update(p: Observation): readonly GuardrailSignal[] {
    if (!p.ready || ![p.now, p.stationM, p.speedKmh, p.alongMs, p.edgeM].every(Number.isFinite))
      return reset(p);
    if (prev) {
      const dt = (p.now - prev.now) / 1000;
      const travel = Math.min(normalize(p.stationM - prev.stationM), normalize(prev.stationM - p.stationM));
      if (dt < 0 || dt > .8 || travel > 9 + Math.max(p.speedKmh, prev.speedKmh) / 3.6 * dt * 1.6)
        return reset(p);
    }
    prev = p;
    if (p.speedKmh > 48 && p.alongMs > 6 && p.edgeM < 0) armed = true;
    if (!armed) return output;
    const stationary = p.speedKmh < 8;
    const risky = p.edgeM <= 3.5 && (stationary || p.alongMs < -3.5);
    if (risky) {
      recoveringAt = null;
      greenUntil = 0;
      hazardSince ??= p.now;
      if (p.now - hazardSince < 1100) return signal?.flag === "green" ? publish(null) : output;
      const s = normalize(p.stationM);
      const after = positions.findIndex(row => row[0] > s);
      // Station immediately preceding the obstruction, wrapping between laps.
      const station = after <= 0 ? positions.length : after;
      return publish({ station, flag: stationary && p.edgeM <= 0 && p.now - hazardSince >= 1800 ? "double" : "yellow" });
    }
    hazardSince = null;
    if (signal?.flag === "yellow" || signal?.flag === "double") {
      recoveringAt ??= p.now;
      if (p.now - recoveringAt < 350) return output;
      greenUntil = p.now + 2200;
      return publish({ station: (signal.station % positions.length) + 1, flag: "green" });
    }
    return p.now < greenUntil ? output : publish(null);
  }
  return { update };
}
