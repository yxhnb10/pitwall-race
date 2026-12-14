const wrap = (value, length) => ((value % length) + length) % length;
const maxSampleAge = 1700;

export function createRaceLineLedger(layout, grid, scLines = null) {
  const { length, sectors } = layout;
  const slots = new Map(grid.map((id, n) => [id, n]));
  const history = new Map(), closed = new Map(), laps = new Map(), pending = new Map();
  const lines = (sectors ?? []).slice(0, -1).map((sector, n) => ({ s: sector.endS, label: "S" + (n + 1) }));
  if (scLines) lines.push({ s: scLines.sc1, label: "SC1" }, { s: scLines.sc2, label: "SC2" });
  lines.push({ s: length, label: "控制线" });
  lines.sort((a,b) => a.s - b.s);
  let checkpoint = null, leaderLap = 0;

  function sampleAt(id, at) {
    const track = history.get(id) ?? [];
    const before = track.findLast(sample => sample.at <= at);
    const after = track.find(sample => sample.at >= at);
    if (!before || !after) return null;
    if (before === after) return before;
    const dt = after.at - before.at, dx = after.dist - before.dist;
    if (dt > maxSampleAge || Math.abs(dx) > 12 + .123 * dt) return null;
    const f = (at - before.at) / dt;
    return { dist: before.dist + dx * f, clock: before.clock + (after.clock - before.clock) * f };
  }

  function field(at, active) {
    const live = new Set(active), rows = [];
    for (const id of slots.keys()) {
      const frozen = closed.get(id);
      const sample = live.has(id) || (frozen && frozen.at > at) ? sampleAt(id, at) : frozen ??
        history.get(id)?.findLast(row => row.at <= at);
      if (!sample) {
        if (live.has(id)) return null;
        continue;
      }
      rows.push({ id, lap: Math.max(0, Math.floor(sample.dist / length)),
        dist: sample.dist, timeS: sample.clock / 1000, retired: closed.get(id)?.retired === true });
    }
    return rows.sort((a,b) => b.dist - a.dist || slots.get(a.id) - slots.get(b.id));
  }

  function common(at, active) {
    const adjusted = Math.min(at, ...active.map(id => history.get(id)?.at(-1)?.at ?? -Infinity));
    if (at - adjusted > maxSampleAge) return null;
    const rows = field(adjusted, active);
    return rows?.length ? { at: adjusted, lap: rows[0].lap, rows } : null;
  }

  function resolvePending(at) {
    for (const [lap, { gate, leader, active }] of pending) {
      const rows = field(gate.at, active);
      if (rows?.[0]?.id === leader && rows[0].dist >= lap * length - 2) {
        rows[0] = { ...rows[0], lap, dist: lap * length, timeS: gate.clock / 1000 };
        laps.set(lap, { at: Math.round(gate.at), lap, rows });
        pending.delete(lap);
      } else if (at - gate.at > maxSampleAge) pending.delete(lap);
    }
  }

  function observe({ id, motion, distance, clock, road, active, flag, neutral = false }) {
    if (!slots.has(id) || !motion || (!road && motion.pit == null) ||
        ![motion.t, motion.s, distance, clock].every(Number.isFinite)) return [];
    const projected = motion.s + Math.round((distance - motion.s) / length) * length;
    // Keep the result tied to physical progress. The pit coordinate is used to
    // establish continuity across the control line, not as a second lap clock.
    if (Math.abs(projected - distance) > 75) return [];
    const trace = history.get(id) ?? [], previous = trace.at(-1);
    if (previous && motion.t <= previous.at) return [];
    const sample = { at: motion.t, dist: projected, clock, s: motion.s, pit: motion.pit, flag };
    trace.push(sample);
    while (trace.length > 80 || (trace.length > 2 && sample.at - trace[1].at > maxSampleAge * 2)) trace.shift();
    history.set(id, trace);
    const crossed = [];
    if (previous) {
      const dt = sample.at - previous.at, advance = sample.dist - previous.dist;
      if (dt <= maxSampleAge && advance > 0 && advance <= 12 + .123 * dt &&
          (previous.pit == null || sample.pit == null || sample.pit >= previous.pit - 2)) {
        for (let loop = Math.floor(previous.dist / length); loop <= Math.floor(sample.dist / length); loop++) {
          for (const line of lines) {
            const boundary = loop * length + line.s;
            if (boundary <= previous.dist || boundary > sample.dist) continue;
            const portion = (boundary - previous.dist) / advance;
            crossed.push({ ...line, lap: Math.max(0, loop + 1), flag, neutral,
              at: previous.at + dt * portion, clock: previous.clock + (clock - previous.clock) * portion });
          }
        }
      }
    }
    if (!neutral && crossed.length) {
      const ids = active(), all = common(sample.at, ids);
      if (all) checkpoint = { ...all, source: crossed.at(-1).label };
      for (const gate of crossed) {
        if (gate.s !== length || gate.lap <= leaderLap) continue;
        // Wait until the rest of the field brackets the same instant.
        leaderLap = gate.lap;
        pending.set(gate.lap, { gate, leader: id, active: ids });
      }
    }
    if (pending.size) resolvePending(sample.at);
    return crossed;
  }

  return {
    observe,
    close(id, retired = false) {
      const sample = history.get(id)?.at(-1);
      if (sample) closed.set(id, { ...sample, retired });
    },
    red(active, at) {
      resolvePending(at);
      const sync = common(at, active);
      const reliable = sync ? { ...sync, source: "同步遥测" } : checkpoint;
      const order = reliable?.rows.map(row => row.id).filter(id => active.includes(id)) ?? [];
      for (const id of grid) if (active.includes(id) && !order.includes(id)) order.push(id);
      const redLap = Math.max(leaderLap, reliable?.lap ?? 0) + 1;
      const lap = Math.max(0, redLap - 2);
      const result = lap ? laps.get(lap) : null;
      return { order, checkpoint: reliable ? { at: reliable.at, lap: reliable.lap, source: reliable.source } : null,
        countback: { redLap, lap, available: !lap || Boolean(result), result,
          ...(lap && !result && { reason: "指定圈末缺少可核验的全车阵记录，请由裁判核对。" }) } };
    },
  };
}
