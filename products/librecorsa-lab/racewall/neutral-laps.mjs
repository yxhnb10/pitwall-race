import { freshMs, inPit, onContactSurface } from "./race-safety.mjs";

const wrap = (s, length) => ((s % length) + length) % length;
const step = (s, before, length) => wrap(s - before + length / 2, length) - length / 2;
const finite = Number.isFinite;

function point(layout, motion) {
  if (!motion || ![motion.s, motion.t, motion.speed].every(finite) ||
      !motion.pos?.every(finite) || motion.pos.length !== 3) return null;
  const pit = inPit(layout, motion.pos, motion.s, true);
  if (pit === null && !onContactSurface(layout, motion)) return null;
  if (pit !== null) {
    const lane = layout.lane.find(row => row.at + row.length >= pit) ?? layout.lane.at(-1);
    if (!lane || Math.abs(motion.pos[1] - (lane.y + lane.dy * (pit - lane.at) / lane.length)) > 5) return null;
  }
  return { ...motion, pit };
}

function controlLineSides(layout, a, b) {
  const start = layout.samples[0]?.p, next = layout.samples[1]?.p;
  if (!start || !next) return null;
  const dx = next[0] - start[0], dz = next[2] - start[2], span = Math.hypot(dx, dz);
  if (span < .05) return null;
  const side = p => ((p[0] - start[0]) * dx + (p[2] - start[2]) * dz) / span;
  return [side(a.pos), side(b.pos)];
}

function reanchor(run, p, length) {
  run.anchor = p;
  run.trusted = false;
  if (p) run.distance = (run.laps - 1) * length + p.s;
}

export function startNeutralLap(layout, progress, motion, at) {
  const L = layout.length, anchor = point(layout, motion);
  const laps = Math.max(0, progress?.laps ?? 0);
  const aligned = anchor && finite(progress?.distM) &&
    Math.abs(step(anchor.s, progress.distM, L)) <= 55 && at - anchor.t <= freshMs;
  const distance = aligned ? progress.distM + step(anchor.s, progress.distM, L) : progress?.distM ?? 0;
  const run = { anchor: null, trusted: false, distance, laps, credits: 0 };
  if (aligned) { run.anchor = anchor; run.trusted = true; }
  else reanchor(run, anchor, L);
  return run;
}

/** One race's actual neutral laps, separate from its frozen timing clock. */
export function sampleNeutralLap(layout, run, motion, cap, { pitRelease = false, neutral = true } = {}) {
  const L = layout.length, next = point(layout, motion), prev = run.anchor;
  if (motion && prev && motion.t <= prev.t) return false;
  if (!next || !prev) { reanchor(run, next, L); return false; }
  const ms = next.t - prev.t, dt = ms / 1000;
  const ds = step(next.s, prev.s, L), chord = Math.hypot(next.pos[0] - prev.pos[0], next.pos[2] - prev.pos[2]);
  const limit = 4 + Math.min(120, Math.max(prev.speed, next.speed) / 3.6) * dt + 6 * dt * dt;
  if (ms > freshMs || Math.abs(ds) > limit || chord > limit ||
      Math.abs(next.pos[1] - prev.pos[1]) > 3 + 8 * dt ||
      (ds > 4 && chord < Math.min(ds * .25, 1.4))) {
    reanchor(run, next, L);
    return false;
  }
  run.anchor = next;
  const moving = chord > .08 && Math.max(prev.speed, next.speed) > 3;
  const canCredit = moving && ds > .02 && prev.s >= L - 180 && next.s < 180;
  const nearGate = moving && ds >= -.2 && prev.pit === null && next.pit === null &&
    Math.min(prev.s, L - prev.s) < 80 && Math.min(next.s, L - next.s) < 80;
  const sides = canCredit || nearGate ? controlLineSides(layout, prev, next) : null;
  const crossing = canCredit && sides !== null && sides[0] <= 2.5 && sides[1] >= -2.5 && sides[1] > sides[0] + .03;
  if (crossing) run.lastForwardGateAt = next.t;
  // Native path projection and the physical control plane can cross on different frames.
  // Use the on-road plane for restart, retaining the existing projected-wrap condition for lap credit.
  if (nearGate && sides !== null && sides[0] < 0 && sides[1] >= 0 && sides[1] > sides[0] + .03) run.lastOnTrackForwardGateAt = next.t;
  if (!run.trusted) {
    // Cars can begin a real restart circuit from the observed merge after
    // queuing in their boxes. A fresh placement near the line never arms it.
    const leftPit = pitRelease && prev.pit !== null && prev.pit >= layout.end - 16 &&
      next.pit === null && next.s <= layout.exitS + 45 && chord > .16 && next.speed > 3;
    if (crossing || leftPit) {
      run.trusted = true;
      run.distance = run.laps * L + next.s;
    } else run.distance = (run.laps - 1) * L + next.s;
    return false;
  }
  run.distance += ds;
  if (run.laps >= cap) { run.distance = cap * L; return false; }
  if (run.distance < (run.laps + 1) * L - .025) return false;
  if (!crossing) {
    run.distance = (run.laps + 1) * L - .025;
    return false;
  }
  run.laps++;
  if (neutral) run.credits++;
  run.distance = Math.min(cap * L, run.laps * L + next.s);
  return true;
}
