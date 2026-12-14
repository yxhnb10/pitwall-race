export type CockpitTelemetry = {
  speedKmh: number;
  throttle: number | null;
  brake: number | null;
  rpm: number | null;
  gear: number | null;
  hybrid?: HaloHybridTelemetry;
};

export type HaloHybridTelemetry = {
  batteryPercent?: number; powerKw?: number; boost?: boolean;
  overtake?: "available" | "active" | "off"; aeroOpen?: boolean; turn?: number; turnDirection?: -1 | 0 | 1;
  turnShape?: number;
};

// Optional payload inside existing slow metadata. A legacy client can receive
// the same poses and ignore it without losing the base engine or pedal fields.
// The sixth field is the absolute heading change of the numbered corner in degrees.
type TurnDirection = -1 | 0 | 1;
export type HaloSample = readonly [number | null, number | null, number, number | null, TurnDirection, number?];
type NativeHalo = { trackDistanceM: number; mgukPowerKw: number; ersBatteryPercent: number; manualOverrideActive: boolean;
  ersBoostActive?: boolean; overtakeRace?: boolean; overtakeInUse?: boolean; overtakeAvailable?: boolean; lowGrip?: boolean;
  overtakingRules?: string; activeAeroMode: string; f12026?: { hasErs?: boolean; hasDrs?: boolean; CHANGED_DRS_OPEN?: boolean } | null;
  liveTuner?: { hasErs?: boolean } | null };
type HaloTrackSample = { turnNumber: number; curvature: number; index?: number };
type HaloTrack = {
  getSampleAtDistance: (s: number) => HaloTrackSample;
  totalLengthM?: number;
  samples?: readonly { turnNumber: number }[];
};

export function readHaloSample(raw: unknown): HaloSample | undefined {
  if (!Array.isArray(raw) || (raw.length !== 5 && raw.length !== 6)) return undefined;
  const [power, battery, modes, turn, direction, angle] = raw;
  const integer = (n: unknown, min: number, max: number) => Number.isInteger(n) && (n as number) >= min && (n as number) <= max;
  if ((power !== null && !integer(power, -1000, 1000)) || (battery !== null && !integer(battery, 0, 100)) ||
    !integer(modes, 0, 63) || (modes & 3) === 3 || ((modes >> 2) & 3) === 3 ||
    (turn !== null && !integer(turn, 0, 99)) || !integer(direction, -1, 1) ||
    (raw.length === 6 && (!integer(angle, 1, 180) || turn === null || turn === 0 || direction === 0))) return undefined;
  return raw as unknown as HaloSample;
}

export function unpackHalo(raw: unknown): HaloHybridTelemetry | undefined {
  const sample = readHaloSample(raw);
  if (!sample) return undefined;
  const [power, battery, modes, turn, direction, angle] = sample;
  const state = (shift: number) => (modes >> shift) & 3;
  const binary = (shift: number) => state(shift) ? state(shift) === 2 : undefined;
  return {
    batteryPercent: battery ?? undefined, powerKw: power ?? undefined, aeroOpen: binary(0), boost: binary(2),
    overtake: ([undefined, "off", "available", "active"] as const)[state(4)],
    turn: turn ?? undefined, turnDirection: direction,
    ...(angle !== undefined && { turnShape: angle }),
  };
}

type TurnGeometry = { direction: TurnDirection; degrees?: number };
const noTurnGeometry: TurnGeometry = { direction: 0 };
const geometryByTrack = new WeakMap<HaloTrack, Map<number, TurnGeometry>>();

/** Integrate curvature across the whole contiguous numbered turn once. A racing-line
 * kink at one point cannot reverse the arrow. Indexing also separates disconnected
 * uses of a turn number and supports a corner crossing the start/finish seam. */
function turnGeometry(track: HaloTrack, sample: HaloTrackSample, distanceM: number): TurnGeometry | undefined {
  const n = track.samples?.length ?? 0;
  const length = track.totalLengthM ?? 0;
  if (n < 2 || !Number.isFinite(length) || length <= 0) return undefined;
  const samples = track.samples!;
  const stepM = length / n;
  const mod = (i: number) => (i % n + n) % n;
  const s = ((distanceM % length) + length) % length;
  const index = Number.isInteger(sample.index) && sample.index! >= 0 && sample.index! < n
    ? sample.index! : Math.floor(s / length * n);
  const turn = sample.turnNumber;
  if (samples[index]?.turnNumber !== turn) return noTurnGeometry;
  let cache = geometryByTrack.get(track);
  if (!cache) geometryByTrack.set(track, cache = new Map());
  const cached = cache.get(index);
  if (cached) return cached;

  const inTurn = (i: number) => samples[mod(i)]?.turnNumber === turn;
  // The longest authored corner is 240 m. Bound malformed layouts to 192 samples.
  const cap = Math.min(n, 192);
  let begin = index, count = 1;
  while (count < cap && inTurn(begin - 1)) { begin--; count++; }
  while (count < cap && inTurn(begin + count)) count++;
  let result = noTurnGeometry;
  if (count >= 2 && !inTurn(begin - 1) && !inTurn(begin + count)) {
    let signed = 0, absolute = 0, observed = 0;
    for (let i = 0; i < count; i++) {
      const point = track.getSampleAtDistance((mod(begin + i) + .5) * stepM);
      if (point.turnNumber !== turn || !Number.isFinite(point.curvature)) continue;
      signed += point.curvature * stepM;
      absolute += Math.abs(point.curvature) * stepM;
      observed++;
    }
    const degrees = Math.abs(signed) * 180 / Math.PI;
    // A near-straight or a balanced left/right pair has no reliable single arrow.
    if (observed >= Math.max(2, Math.ceil(count * .8)) && degrees >= 3 && Math.abs(signed) >= absolute * .35) {
      result = { direction: signed < 0 ? -1 : 1, degrees: Math.min(180, Math.round(degrees)) };
    }
  }
  for (let i = 0; i < count; i++) cache.set(mod(begin + i), result);
  return result;
}

function overtakeBits(t: NativeHalo): number {
  if (t.overtakingRules !== "straight-mode-2026" || typeof t.overtakeAvailable !== "boolean") return 0;
  if (t.overtakeRace !== true || t.lowGrip || !t.overtakeAvailable) return 1;
  return t.overtakeInUse ? 3 : 2;
}

export function nativeHaloSample(t: NativeHalo, track: HaloTrack): HaloSample {
  const hasErs = t.f12026?.hasErs ?? t.liveTuner?.hasErs ?? false;
  const hasAero = t.f12026?.hasDrs ?? (t.overtakingRules != null && t.overtakingRules !== "none");
  const channel = (value: boolean) => value ? 2 : 1;
  const mode = (hasAero ? channel(t.f12026?.CHANGED_DRS_OPEN ?? (t.activeAeroMode === "X_MODE")) : 0) |
    (hasErs ? channel(t.ersBoostActive ?? t.manualOverrideActive) << 2 : 0) |
    (overtakeBits(t) << 4);
  const sampled = Number.isFinite(t.trackDistanceM) ? track.getSampleAtDistance(t.trackDistanceM) : null;
  const turn = sampled && Number.isInteger(sampled.turnNumber) && sampled.turnNumber >= 0 && sampled.turnNumber <= 99 ? sampled.turnNumber : null;
  const signedPower = hasErs ? numberBetween(t.mgukPowerKw, -1000, 1000) : null;
  const battery = hasErs ? numberBetween(t.ersBatteryPercent, 0, 100) : null;
  const geometry = turn && sampled ? turnGeometry(track, sampled, t.trackDistanceM) : undefined;
  const direction = geometry?.direction ?? (turn && sampled && Number.isFinite(sampled.curvature) && Math.abs(sampled.curvature) >= .0001
    ? sampled.curvature < 0 ? -1 : 1 : 0);
  const base = [signedPower === null ? null : Math.round(signedPower), battery === null ? null : Math.round(battery), mode, turn, direction] as const;
  return geometry?.degrees === undefined ? base : [...base, geometry.degrees];
}

const byCar = new WeakMap<object, { at: number; track: HaloTrack; sample: HaloSample }>();
/** Update rich samples on the existing metadata cadence, while base pose and pedals stay at native rate. */
export function sampledNativeHalo(car: object, t: NativeHalo, track: HaloTrack, now = performance.now()) {
  const old = byCar.get(car);
  if (old && old.track === track && now >= old.at && now - old.at < 110 &&
      (old.sample[2] >> 4) === overtakeBits(t)) return old.sample;
  const sample = nativeHaloSample(t, track);
  byCar.set(car, { at: now, track, sample });
  return sample;
}

const ageLimitMs = 900;
const rowLimit = 48;
const numberBetween = (raw: unknown, min: number, max: number) =>
  typeof raw === "number" && Number.isFinite(raw) && raw >= min && raw <= max ? raw : null;

export function readCockpitTelemetry(raw: unknown): CockpitTelemetry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const speedKmh = numberBetween(obj.speedKmh, 0, 600);
  if (speedKmh === null) return null;
  const gear = numberBetween(obj.gear, -1, 8);
  const hybrid = unpackHalo(obj.halo);
  return {
    speedKmh,
    throttle: numberBetween(obj.throttle, 0, 1),
    brake: numberBetween(obj.brake, 0, 1),
    rpm: numberBetween(obj.rpm, 0, 22_000),
    gear: gear !== null && Number.isInteger(gear) ? gear : null,
    ...(hybrid && { hybrid }),
  };
}

type Source = { peerId: string; timestampMs: number; race?: { id: string } | null };

/** Existing binary poses carry this data. Scope the cache to each race and reject stale/retimed frames. */
export class BroadcastCockpitFeed {
  #rows = new Map<string, { at: number; sourceAt: number; telemetry: CockpitTelemetry }>();

  push(packet: Source, receivedAt: number) {
    const { peerId, timestampMs, race } = packet;
    if (!peerId || !race?.id || !Number.isFinite(timestampMs) || !Number.isFinite(receivedAt)) return;
    const key = JSON.stringify([race.id, peerId]);
    const last = this.#rows.get(key);
    if (last && (timestampMs <= last.sourceAt || receivedAt < last.at)) return;
    const telemetry = readCockpitTelemetry(packet);
    if (!telemetry) return;
    if (last) this.#rows.delete(key);
    else if (this.#rows.size >= rowLimit) this.#rows.delete(this.#rows.keys().next().value!);
    this.#rows.set(key, { at: receivedAt, sourceAt: timestampMs, telemetry });
  }

  read(id: string | null | undefined, raceId: string | null | undefined, now: number) {
    if (!id || !raceId || !Number.isFinite(now)) return null;
    const row = this.#rows.get(JSON.stringify([raceId, id]));
    return row && now >= row.at && now - row.at <= ageLimitMs ? row.telemetry : null;
  }

  clear() { this.#rows.clear(); }
}
