export const CONTACT_MAX_AGE_MS = 450;
const MAX_PENDING = 48;
const MAX_SEEN = 256;
const ids = /^[A-Za-z0-9_:-]{1,96}$/;

export type RaceContact = {
  t: 'pitwall-contact'; raceId: string; id: string; peerId: string; at: number;
  nx: number; nz: number; dx: number; dz: number; dvx: number; dvz: number; dyaw: number; closingMs: number;
};

/** The room socket is the only source of managed contact. Deltas are never positions to snap to. */
export class RaceContactInbox {
  private pending: RaceContact[] = [];
  private seen = new Map<string, number>();

  clear() { this.pending.length = 0; this.seen.clear(); }
  discard() { this.pending.length = 0; }

  receive(data: unknown, raceId: string, ownPeerId: string, hostNow: number): boolean {
    if (!data || typeof data !== 'object' || !Number.isFinite(hostNow)) return false;
    const c = data as RaceContact;
    if (c.t !== 'pitwall-contact' || c.raceId !== raceId || typeof c.id !== 'string' || !ids.test(c.id) ||
        typeof c.peerId !== 'string' || !ids.test(c.peerId) || c.peerId === ownPeerId ||
        ![c.at, c.nx, c.nz, c.dx, c.dz, c.dvx, c.dvz, c.dyaw, c.closingMs].every(Number.isFinite) ||
        Math.abs(Math.hypot(c.nx, c.nz) - 1) > .015 || Math.hypot(c.dx, c.dz) > .120001 ||
        Math.hypot(c.dvx, c.dvz) > 60.000001 || Math.abs(c.dyaw) > 6 || c.closingMs < 0 || c.closingMs > 250 ||
        hostNow - c.at > CONTACT_MAX_AGE_MS || c.at - hostNow > 125 || this.seen.has(c.id)) return false;
    for (const [id, at] of this.seen) if (hostNow - at > CONTACT_MAX_AGE_MS + 125) this.seen.delete(id);
    if (this.seen.size >= MAX_SEEN || this.pending.length >= MAX_PENDING) return false;
    this.seen.set(c.id, c.at);
    this.pending.push(c);
    return true;
  }

  take(raceId: string | null, hostNow: number, canApply: boolean): RaceContact[] {
    const batch = this.pending;
    this.pending = [];
    if (!canApply || !raceId || !Number.isFinite(hostNow)) return [];
    return batch.filter(c => c.raceId === raceId && hostNow - c.at <= CONTACT_MAX_AGE_MS && c.at - hostNow <= 125);
  }
}
