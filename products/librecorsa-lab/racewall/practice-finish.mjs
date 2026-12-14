const sampleGapMs = 1700;

export function beginPracticeReturn(motion, after) {
  return { firstAt: after === undefined ? motion.t : null, after, previous: motion, distance: 0, extraCrossAt: null, recorded: false };
}

export function observePracticeReturn(state, motion, length, onRoad) {
  if (state.extraCrossAt !== null) return state.extraCrossAt;
  if (!onRoad || motion?.pit != null || !Array.isArray(motion?.pos)) {
    state.previous = null;
    return null;
  }
  const before = state.previous;
  if (before && motion.t <= before.t) return null;
  state.previous = motion;
  if (!before) return null;
  const dt = motion.t - before.t;
  const ds = ((motion.s - before.s + length * 1.5) % length) - length / 2;
  const distance = Math.hypot(...motion.pos.map((n, i) => n - before.pos[i]));
  if (dt > sampleGapMs || Math.abs(ds) > 8 + .123 * dt || distance > 9 + .124 * dt) return null;
  if (state.firstAt !== null) state.distance = Math.max(0, state.distance + ds);
  if (ds > 0 && before.s > length - 110 && motion.s < 110) {
    const at = Math.round(before.t + (length - before.s) / ds * dt);
    if (state.firstAt === null && at >= state.after) {
      state.firstAt = at;
      state.distance = motion.s;
    } else if (state.firstAt !== null && state.distance >= length * .85) state.extraCrossAt = at;
  }
  return state.extraCrossAt;
}
