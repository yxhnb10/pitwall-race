// Use the game's existing quality ladder in both directions. No simulator,
// input, race clock, network frequency or saved graphics setting changes here.
export class RaceQualityGovernor {
  constructor(floor, level = 0) {
    this.bins = new Uint16Array(100);
    this.reset(floor, level);
  }
  reset(floor, level = 0) {
    this.floor = floor;
    this.level = Math.max(0, Math.min(floor, level));
    this.floorSaid = false;
    this.retryMs = 0;
    this.interrupt();
  }
  clear() {
    this.bins.fill(0);
    this.count = this.sum = this.time = this.late = 0;
  }
  interrupt() {
    this.clear();
    this.until = -1;
    this.slow = this.goodMs = 0;
    this.lastRaise = -Infinity;
  }
  frame(now, interval, budget) {
    if (!(interval > 0 && budget > 0)) return null;
    if (interval > 500) { this.interrupt(); return null; }
    if (this.until < 0) this.until = now + 950;
    if (now < this.until) return null;
    // Capping each contribution keeps a single shader compile or a GC pause
    // from dragging the next several seconds of graphics down.
    this.time += interval;
    this.count++;
    this.sum += Math.min(interval, budget * 3);
    this.bins[Math.min(99, Math.floor(interval * 2))]++;
    if (interval > budget * 1.17) this.late++;
    if (this.time < 750) return null;
    let bin = 0, rank = Math.ceil(this.count * .9);
    while (rank > this.bins[bin] && bin < 99) rank -= this.bins[bin++];
    const p90Ms = (bin + .5) / 2;
    const mean = this.sum / this.count, late = this.late / this.count, time = this.time;
    const sustained = this.count >= 4;
    this.clear();
    if (!sustained) { this.slow = this.goodMs = 0; return null; }
    // 90 Hz panels can alternate short and long frames at a stable 60.
    // Judge the cadence together with the tail. Allow 59.94 Hz displays.
    const below = mean > budget * 1.034 || (p90Ms > budget * 1.45 && late >= .12);
    if (below) {
      this.goodMs = 0;
      this.slow++;
      if (this.slow < 2 && mean <= budget * 1.31) return null;
      this.slow = 0;
      if (this.level >= this.floor) {
        if (this.floorSaid) return null;
        this.floorSaid = true;
        return { kind: "floor", p90Ms, budgetMs: budget };
      }
      if (now - this.lastRaise < 5500) {
        this.retryMs = Math.min(60000, Math.max(12000, this.retryMs * 2));
        this.lastRaise = -Infinity;
      }
      this.level++;
      this.until = now + 500;
      return { kind: "step", level: this.level, p90Ms, budgetMs: budget };
    }
    this.slow = 0;
    if (this.level === 0) return null;
    const stable = mean <= budget * 1.015 && late <= .035 && p90Ms <= budget * 1.1;
    this.goodMs = stable ? this.goodMs + time : 0;
    const probeMs = mean < budget * .83 ? 5000 : 9500;
    if (this.goodMs < Math.max(probeMs, this.retryMs)) return null;
    if (now - this.lastRaise > 5500 && Number.isFinite(this.lastRaise)) this.retryMs = 0;
    this.goodMs = 0;
    this.lastRaise = now;
    this.level--;
    this.floorSaid = false;
    this.until = now + 750;
    return { kind: "restore", level: this.level, p90Ms, budgetMs: budget };
  }
}

// Available only on the local verification route. Record main scene draws
// after post-processing, not unrelated rAF callbacks or the mirror pass.
export function localDrawProbe() {
  if (location.hostname !== "127.0.0.1" || !new URLSearchParams(location.search).has("proof")) return;
  const capacity = 32768, stride = 6;
  const data = new Float64Array(capacity * stride);
  let size = 0, wrapped = false;
  window.__pitwallDrawSamples = () => {
    const result = Array.from(data.subarray(0, size));
    const lost = wrapped;
    size = 0;
    wrapped = false;
    return { stride, result, lost };
  };
  return (stamp, begin, level, ratio, calls) => {
    const end = performance.now();
    if (size >= data.length) { wrapped = true; return; }
    data[size++] = stamp;
    data[size++] = end;
    data[size++] = end - begin;
    data[size++] = level;
    data[size++] = ratio;
    data[size++] = calls;
  };
}
