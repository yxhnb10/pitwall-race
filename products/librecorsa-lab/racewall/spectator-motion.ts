// Playout is tied to source time, not to which render frame received a packet.
// Keep the existing 230–330 ms buffer and limit changes in playout speed while
// the arrival-jitter estimate moves. Nothing predicts beyond the latest pose.
export class SpectatorPlayout {
  private at = -Infinity;
  private now = -Infinity;

  read(now: number, oldest: number, newest: number, adaptiveDelayMs: number): number {
    const delay = 230 + Math.min(100, Math.max(0, adaptiveDelayMs - 65));
    const target = now - delay;
    const dt = Math.max(0, now - this.now);
    const inBuffer = this.at >= oldest && this.at <= newest && Number.isFinite(dt) && dt < 1200;
    const next = inBuffer
      ? Math.min(this.at + dt * 1.08, Math.max(this.at + dt * .92, target)) : target;
    this.now = now;
    return this.at = Math.max(oldest, Math.min(newest, next));
  }
}

// The source root is the CG projected onto the road plane, not the CG itself.
// Only upright, nearly road-bound cars are candidates for visual tyre seating.
// Normal velocity handles steep grades without mistaking them for jumping.
export function spectatorRoadContact(clearance: number, upY: number, normalSpeed: number): boolean {
  return Number.isFinite(clearance) && clearance >= -.45 && clearance <= .13 && upY >= .7 && Math.abs(normalSpeed) <= 3;
}
