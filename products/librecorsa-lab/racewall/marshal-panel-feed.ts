const flags = ["red", "ss", "rs", "vsc", "sc", "green", "yellow", "double", "blue"] as const;
export type MarshalPanelFlag = typeof flags[number];
export type MarshalPanelSignal = Readonly<{ station: number; flag: MarshalPanelFlag; carNumber?: string; driver?: string }>;
export type MarshalPanelFeed = Readonly<{ trackId: string; raceId: string; serverTime: number; receivedAt: number;
  panelSignals: readonly MarshalPanelSignal[]; allGreenUntil: number | null }>;

// The relay heartbeats lit panels every 750 ms. Darken locally after several
// missed frames, and never hold a global green past its own host deadline.
export const marshalFeedMaxAgeMs = 2700;
const maxStations = 60;
const greenDurationMs = 30_000;
const futureToleranceMs = 450;
const identity = /^[a-zA-Z0-9_-]{1,64}$/;
const track = /^[a-z0-9_-]{1,64}$/;
const numeric = /^[0-9]{1,3}$/;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const expiredGreen = new WeakMap<MarshalPanelFeed, MarshalPanelFeed>();

export function hasMarshalPanelPhase(phase: unknown, flag: unknown, warmupStage?: unknown) {
  return phase === "racing" || phase === "finished" && flag === "red" ||
    phase === "grid" && flag === "green" && warmupStage === "lap";
}

export function readMarshalPanelFeed(raw: unknown, receivedAt = performance.now()): MarshalPanelFeed | null {
  if (!raw || typeof raw !== "object" || !isTime(receivedAt)) return null;
  const v = raw as { trackId?: unknown; raceId?: unknown; serverTime?: unknown;
    panelSignals?: unknown; allGreenUntil?: unknown };
  if (typeof v.trackId !== "string" || !track.test(v.trackId) || typeof v.raceId !== "string" ||
      !identity.test(v.raceId) || !isTime(v.serverTime) || !Array.isArray(v.panelSignals) ||
      v.panelSignals.length > maxStations) return null;
  const end = v.allGreenUntil ?? null;
  if (end !== null && (!isTime(end) || end > v.serverTime + greenDurationMs)) return null;
  const seen = new Set<number>(), panelSignals: MarshalPanelSignal[] = [];
  for (const p of v.panelSignals) {
    if (!p || typeof p !== "object" || !Number.isSafeInteger(p.station) || p.station < 1 || p.station > maxStations ||
        seen.has(p.station) || !flags.includes(p.flag)) return null;
    seen.add(p.station);
    if (p.flag === "blue") {
      if (typeof p.carNumber !== "string" || !numeric.test(p.carNumber) || Number(p.carNumber) === 1 ||
          Number(p.carNumber) === 17 || typeof p.driver !== "string" || !identity.test(p.driver)) return null;
      panelSignals.push({ station: p.station, flag: p.flag, carNumber: p.carNumber, driver: p.driver });
    } else panelSignals.push({ station: p.station, flag: p.flag });
  }
  return { trackId: v.trackId, raceId: v.raceId, serverTime: v.serverTime, receivedAt, panelSignals, allGreenUntil: end };
}

export class MarshalPanelInbox {
  private frame: MarshalPanelFeed | null = null;
  private hostAtReceipt: number | null = null;

  clear() {
    this.frame = null;
    this.hostAtReceipt = null;
  }

  accept(frame: MarshalPanelFeed | null, expectedTrack: string, expectedRace?: string, hostAtReceipt?: number) {
    if (!frame || frame.trackId !== expectedTrack || (expectedRace !== undefined && frame.raceId !== expectedRace) ||
        (this.frame && frame.serverTime < this.frame.serverTime)) return false;
    if (isTime(hostAtReceipt) && (frame.serverTime > hostAtReceipt + futureToleranceMs ||
        hostAtReceipt - frame.serverTime >= marshalFeedMaxAgeMs)) return false;
    // Same-tick state transitions may arrive on both room and fast channels.
    // Apply the newest payload, while duplicate timestamps never refresh age.
    if (this.frame?.serverTime === frame.serverTime && this.frame.raceId === frame.raceId) {
      this.frame = { ...frame, receivedAt: this.frame.receivedAt };
    } else {
      this.frame = frame;
      this.hostAtReceipt = isTime(hostAtReceipt) ? Math.max(frame.serverTime, hostAtReceipt) : null;
    }
    return true;
  }

  current(trackId: string, nowMs = performance.now(), raceId?: string): MarshalPanelFeed | null {
    const f = this.frame;
    if (!f || f.trackId !== trackId || (raceId !== undefined && f.raceId !== raceId) ||
        !isTime(nowMs) || nowMs < f.receivedAt) return null;
    const estimated = (this.hostAtReceipt ?? f.serverTime) + nowMs - f.receivedAt;
    if (estimated - f.serverTime >= marshalFeedMaxAgeMs) return null;
    if (f.allGreenUntil === null || estimated < f.allGreenUntil) return f;
    // A compact packet does not mark which green lamps belong to local
    // incidents. Hide only the expired green colour until the next update.
    let darkened = expiredGreen.get(f);
    if (!darkened) {
      darkened = { ...f, allGreenUntil: null, panelSignals: f.panelSignals.filter(p => p.flag !== "green") };
      expiredGreen.set(f, darkened);
    }
    return darkened;
  }
}
