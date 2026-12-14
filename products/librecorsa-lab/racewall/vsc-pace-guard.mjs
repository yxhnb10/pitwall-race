/** Soft VSC no-pass following cap in m/s. Negative signed gap means the follower drifted ahead. */
export function pitwallVscPaceCap(gapM, followerMs, aheadMs, aheadLongG) {
  if (![gapM, followerMs, aheadMs].every(Number.isFinite) || Math.abs(gapM) > 90 || aheadMs < 0) return Infinity;
  const brakeAhead = Math.max(0, Math.min(9, -(Number.isFinite(aheadLongG) ? aheadLongG : 0) * 9.81));
  const closing = Math.max(0, followerMs - aheadMs);
  const spare = gapM - 9 - closing * .35;
  const relative = Math.min(8, Math.max(-8, .62 * spare));
  return Math.max(0, aheadMs - .20 * brakeAhead + relative);
}
