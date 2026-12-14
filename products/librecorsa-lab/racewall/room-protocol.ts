import type { PlayerSettings } from "@/lib/settings/player-settings";
import type { TireCompound } from "@/types/f1";
import type { RaceCarId } from "./spec-car";
import { readSafetyCar, type SafetyCarState } from "./safety-car-state";
import { hasMarshalPanelPhase, readMarshalPanelFeed, type MarshalPanelFeed } from "./marshal-panel-feed";
import { readTrackLimitNotice } from "./track-limit-notice.mjs";
export { RaceContactInbox } from "./contact-inbox";
export { managedContactVersion } from "./contact-sync.mjs";
export { hasMarshalPanelPhase, MarshalPanelInbox, readMarshalPanelFeed, type MarshalPanelFeed } from "./marshal-panel-feed";
export { readSafetyCarPoseFrame, type PitwallSafetyCarPoseFrame, type SafetyCarState } from "./safety-car-state";

export type LobbyDevice = "keyboard" | "controller" | "wheel" | "touch";
export type LobbySettingsTarget = LobbyDevice | "assists";
export type RedPitServiceRequest = { compound: TireCompound | null; repair: boolean };
export type RedPitServiceReport = RedPitServiceRequest & {
  raceId: string; redAt: number; state: "active" | "done" | "cancelled";
};
export type RedPitServiceState = {
  available: boolean; compounds: readonly TireCompound[]; currentCompound: TireCompound;
  repairAvailable: boolean; busy: boolean; remainingS: number; done: boolean;
};
export type RaceLobbySetup = {
  settings: PlayerSettings;
  openSettings: (target: LobbySettingsTarget) => void;
  slot: HTMLDivElement | null;
  unlockAudio?: () => void;
  redService?: { read: () => RedPitServiceState | null; apply: (request: RedPitServiceRequest) => boolean };
};

export type RoomFlag = "green" | "vsc" | "red" | "formation" | "sc";
export const MAX_RACE_DRIVERS = 24;
type AuthenticatedDriverNumber = { authenticated: true; name: string; carNumber: string | null; taken: string[] };
export type DriverNumberProfile = { required: false } | { authenticated: false } | AuthenticatedDriverNumber;

export function isDriverCarNumber(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,3}$/.test(value) && Number(value) !== 1 && Number(value) !== 17;
}

export function readTakenDriverNumbers(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.length <= 10 + 100 + 1000 && raw.every(isDriverCarNumber) ? [...new Set(raw)] : null;
}

export function readDriverNumberProfile(raw: unknown): DriverNumberProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<AuthenticatedDriverNumber> & { required?: boolean };
  if (value.required === false) return { required: false };
  if ("authenticated" in raw && raw.authenticated === false) return { authenticated: false };
  const taken = readTakenDriverNumbers(value.taken);
  if (value.authenticated !== true || typeof value.name !== "string" || value.name.length > 256 ||
      (value.carNumber !== null && !isDriverCarNumber(value.carNumber)) || !taken) return null;
  return { authenticated: true, name: value.name, carNumber: value.carNumber, taken };
}

export type TimedSessionType = "practice" | "qualifying";
export type TimedSegment = "FP1" | "FP2" | "FP3" | "Q1" | "Q2" | "Q3";
export type TimedPhase = "waiting" | "open" | "chequered" | "finished";
export type RaceSessionInfo = { sessionType?: "race" | TimedSessionType; segment?: TimedSegment | null; durationMinutes?: number | null; vehicle?: RaceCarId;
  qualifyingSeries?: string; gridPending?: boolean };
export type QualifyingSeat = { peerId: string; token: string };
export type PitPenalty = { id: string; kind: "plus5" | "plus10" | "drive-through" | "stop-go";
  holdMs: number; crewBlocked: boolean };

export function qualifyingSeat(series?: string): QualifyingSeat | null {
  if (!series || !/^[\w-]{16}$/.test(series)) return null;
  const prefix = "pitwall-qualifying-seat:";
  const key = prefix + series;
  const hex = (size: number) => Array.from(crypto.getRandomValues(new Uint8Array(size)), n => n.toString(16).padStart(2, "0")).join("");
  const created = Date.now(), maxAge = 7 * 86400_000;
  const read = (value: string | null) => {
    try {
      const seat = JSON.parse(value ?? "null");
      return seat && /^[a-f0-9]{36}$/.test(seat.token) && /^peer_[a-f0-9]{24}$/.test(seat.peerId) &&
        Number.isFinite(seat.created) && created - seat.created <= maxAge ? seat as QualifyingSeat & { created: number } : null;
    } catch { return null; }
  };
  try {
    const existing = read(localStorage.getItem(key));
    if (existing) return existing;
    for (const other of Object.keys(localStorage)) if (other.startsWith(prefix) && !read(localStorage.getItem(other))) localStorage.removeItem(other);
    const seat = { peerId: "peer_" + hex(12), token: hex(18), created };
    localStorage.setItem(key, JSON.stringify(seat));
    return seat;
  } catch { return null; }
}

const timedHandoffKey = "pitwall-timed-handoff";
const handoffStages = ["FP1", "FP2", "FP3", "Q1", "Q2", "Q3", "race"] as const;
type WeekendStage = (typeof handoffStages)[number];
const handoffCode = /^[\w-]{16}$/;
const stageIndex = (stage: unknown) => handoffStages.findIndex(s => s === stage);

/** Carry only the driver label, once, to the admitted next room in this browser tab. */
export function storeTimedHandoff(next: { code: string; stage: string }, series: string, name: string) {
  const nickname = name.trim().slice(0, 16);
  if (!nickname || !handoffCode.test(next.code) || !handoffCode.test(series) || stageIndex(next.stage) < 0) return false;
  try {
    sessionStorage.setItem(timedHandoffKey, JSON.stringify({ code: next.code, stage: next.stage, series, nickname, at: Date.now() }));
    return true;
  } catch { return false; }
}

function readTimedHandoff(code: string, info: RaceSessionInfo, consume: boolean) {
  if (!info.qualifyingSeries || !handoffCode.test(info.qualifyingSeries) || !handoffCode.test(code)) return null;
  const stage = timedSession(info) ? info.segment : "race";
  try {
    const entry = JSON.parse(sessionStorage.getItem(timedHandoffKey) ?? "null");
    if (!entry || entry.series !== info.qualifyingSeries || entry.code !== code) return null;
    const age = typeof entry.at === "number" ? Date.now() - entry.at : Infinity;
    if (!Number.isFinite(age) || age < 0 || age > 5 * 60_000) {
      sessionStorage.removeItem(timedHandoffKey);
      return null;
    }
    // The invite code can be the same in adjacent stages. Match the stage too.
    if (entry.stage !== stage) return null;
    if (consume) sessionStorage.removeItem(timedHandoffKey);
    return typeof entry.nickname === "string" ? entry.nickname.trim().slice(0, 16) || null : null;
  } catch { return null; }
}

export function hasTimedHandoff(code: string, info: RaceSessionInfo) {
  return readTimedHandoff(code, info, false) !== null;
}

export function takeTimedHandoff(code: string, info: RaceSessionInfo) {
  return readTimedHandoff(code, info, true);
}

export type WeekendWatch = { code: string; stage: WeekendStage };

export function readWeekendWatch(value: unknown, currentStage?: string | null): WeekendWatch | null {
  if (!value || typeof value !== "object") return null;
  const { code, stage } = value as Record<string, unknown>;
  const target = stageIndex(stage), previous = stageIndex(currentStage);
  if (typeof code !== "string" || !handoffCode.test(code) || target < 0 ||
      (currentStage !== undefined && (previous < 0 || target <= previous))) return null;
  return { code, stage: handoffStages[target] };
}

export const watchRoomHref = (watch: WeekendWatch) => `/watch/?${new URLSearchParams({ code: watch.code })}`;

const watchReturnKey = "pitwall-weekend-watch-return";
/** Keep the already-held invitation in this tab, never add it to a broadcast request. */
export function rememberWatchReturn(watchCode: string, driverCode: string) {
  if (!handoffCode.test(watchCode) || !handoffCode.test(driverCode)) return;
  try { sessionStorage.setItem(watchReturnKey, JSON.stringify({ watchCode, driverCode, at: Date.now() })); }
  catch { /* Watching remains available without web storage. */ }
}

export function driverReturnHref(watchCode: string) {
  try {
    const entry = JSON.parse(sessionStorage.getItem(watchReturnKey) ?? "null");
    if (!entry || entry.watchCode !== watchCode || !handoffCode.test(watchCode) ||
        typeof entry.driverCode !== "string" || !handoffCode.test(entry.driverCode) || typeof entry.at !== "number") return null;
    const age = Date.now() - entry.at;
    return Number.isFinite(age) && age >= 0 && age <= 7 * 86_400_000 ? `/drive/?${new URLSearchParams({ event: entry.driverCode })}` : null;
  } catch { return null; }
}

export function timedSession(info?: RaceSessionInfo | null): TimedSessionType | null {
  return info?.sessionType === "practice" || info?.sessionType === "qualifying" ? info.sessionType : null;
}

export function timedTitle(info?: RaceSessionInfo | null) {
  const type = timedSession(info);
  return type ? [type === "practice" ? "练习赛" : "排位赛", info?.segment].filter(Boolean).join(" · ") : "正赛";
}

export function timedClockLabel(ms: number | null) {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return String(Math.floor(total / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
}

export function timedRemainingMs(room: RaceRoomState | null, hostMs: number, synced: boolean) {
  if (!timedSession(room) || !room || typeof room.remainingMs !== "number") return null;
  const remaining = Math.max(0, room.remainingMs);
  if (!synced || room.timedPhase !== "open" || room.redAt !== null || room.startsAt === null || !room.durationMinutes) return remaining;
  const elapsed = Math.max(0, hostMs - room.startsAt - room.pausedMs);
  return Math.max(0, Math.min(remaining, room.durationMinutes * 60000 - elapsed));
}
export type ManagedVsc = { phase: "deployed" | "ending"; startedAt: number };
export type ManagedVscDriver = { vscDeltaS?: number | null; vscTargetKmh?: number | null; vscPit?: boolean };
type ManagedRedDriver = { redDeltaS?: number | null; redTargetKmh?: number | null; redPit?: boolean };
export type DriverTrackLimits = { strikes: number; flag: "black-white" | "black-orange" | "black" | null;
  remainingLaps?: number | null; repairStatus?: "due" | "entered" | "repaired" | "missed" | null; last?: string | null;
  notice?: { kind: "strike" | "lap-deleted" } | { kind: "warning" | "penalty"; seconds: number } | null };

/** Advisory physical damage only. Ordinary tyre wear is not a safety defect. */
export function managedDamageRisk(damage: { terminal: boolean; punctured: readonly boolean[]; suspension: readonly number[];
  front: number; rear: number; left: number; right: number } | null | undefined) {
  if (!damage) return undefined;
  if (damage.terminal) return 1;
  const risk = Math.max(0, ...damage.suspension, damage.front * .92, damage.rear * .92,
    damage.left * .6, damage.right * .6, damage.punctured.some(Boolean) ? .9 : 0);
  return Number.isFinite(risk) ? Math.min(1, Math.round(risk * 1000) / 1000) : undefined;
}

export function readDriverTrackLimits(raw: unknown): DriverTrackLimits | null {
  if (!raw || typeof raw !== "object") return null;
  const { strikes, flag, remainingLaps, repairStatus, last, notice } = raw as DriverTrackLimits;
  if (!Number.isInteger(strikes) || strikes < 0 || strikes > 10000 ||
      (flag !== null && !["black-white", "black-orange", "black"].includes(flag)) ||
      (remainingLaps != null && (!Number.isInteger(remainingLaps) || remainingLaps < 0 || remainingLaps > 200)) ||
      (repairStatus != null && !["due", "entered", "repaired", "missed"].includes(repairStatus)) ||
      (last != null && (typeof last !== "string" || last.length > 160))) return null;
  const currentNotice = readTrackLimitNotice(notice) as DriverTrackLimits["notice"];
  return { strikes, flag, remainingLaps, repairStatus, last, ...(currentNotice && { notice: currentNotice }) };
}
export const forceCloseCode = 4009;
export type RestartMethod = "rolling" | "standing";
export type RestartStage = "return" | "countdown" | "formation" | "lights";
export type WarmupStage = "hold" | "lap" | "lights";
export type RestartGridTarget = { s: number; x: number; z: number; yawRad: number; progress: number };
export type WarmupCar = { id: string; order: number; progress: number | null; gridTarget: RestartGridTarget | null; gridReady: boolean;
  gridStatus?: "lap" | "telemetry" | "position" | "heading" | "stop" | "ready" };
export type Warmup = { stage: WarmupStage; releaseAt: number | null; lightsStartHostMs: number | null; lightsOutHostMs: number | null;
  canStart: boolean; runnerVisibility?: "visible" | "hidden" | "stale" | null; drivers: WarmupCar[] };
const practiceLaunchPhases = ["awaiting-finish", "return-to-grid", "ready", "launching", "return-to-pit", "pit-entered", "penalized"] as const;
type PracticeGridSlot = { slot: number; s: number; x: number; y?: number; z: number; yawRad: number; occupiedBy?: string | null };
export type PracticeLaunch = { phase: (typeof practiceLaunchPhases)[number]; slot?: number | null; slots?: PracticeGridSlot[] };
// A genuine touch pedal and gear selection feed the existing manual input path.
export const manualLaunchTouch = { clutchHeld: false, firstGear: false, cancelled: false };
type DriverBlueFlag = { role: "lapping" | "lapped"; peer: string; gapS: number; passedGates?: number; lappedCarNumber?: string };
function readDriverBlueFlag(raw: unknown): DriverBlueFlag | null {
  if (!raw || typeof raw !== "object") return null;
  const { role, peer, gapS, passedGates, lappedCarNumber } = raw as DriverBlueFlag;
  if ((role !== "lapping" && role !== "lapped") || typeof peer !== "string" || !peer || peer.length > 80 ||
      !Number.isFinite(gapS) || gapS < 0 || gapS > 120 ||
      (passedGates !== undefined && (!Number.isInteger(passedGates) || passedGates < 0 || passedGates > 24))) return null;
  return { role, peer, gapS, passedGates, ...(isDriverCarNumber(lappedCarNumber) && { lappedCarNumber }) };
}
function readPracticeLaunch(raw: unknown): PracticeLaunch | null {
  if (!raw || typeof raw !== "object") return null;
  const { phase, slot, slots } = raw as PracticeLaunch;
  const validSlot = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_RACE_DRIVERS;
  if (!practiceLaunchPhases.includes(phase) || (slot != null && !validSlot(slot))) return null;
  const grid = Array.isArray(slots) && slots.length <= MAX_RACE_DRIVERS ? slots.filter(s => s && validSlot(s.slot) &&
    [s.s, s.x, s.z, s.yawRad].every(Number.isFinite) && (s.y == null || Number.isFinite(s.y)) &&
    (s.occupiedBy == null || typeof s.occupiedBy === "string" && s.occupiedBy.length <= 80)) : [];
  return { phase, slot, slots: grid };
}
type RoomDriver = ManagedVscDriver & ManagedRedDriver & { id: string; name: string; code: string; carNumber?: string; connected: boolean; ready: boolean; dq: boolean; retired: boolean;
  position?: number | null; bestLapMs?: number | null; lastLapMs?: number | null; validLaps?: number; runComplete?: boolean; completedPitStops?: number;
  practiceGridDrop?: number; returnedToPit?: boolean; autoReset?: number; autoResetUntil?: number; recoveryAt?: number;
  countedLaps?: number; countedDistM?: number | null; trackLimits?: DriverTrackLimits | null; blueFlag?: DriverBlueFlag | null };
export type MarshalZone = { id: number; startS: number; endS: number; cause: "incident" | "slow";
  minisector?: number; sector?: number; flag?: "yellow" | "double"; until?: number };

function currentMarshalZone(zone: MarshalZone, hostMs?: number) {
  return zone && Number.isInteger(zone.id) && zone.id > 0 && Number.isFinite(zone.startS) && Number.isFinite(zone.endS) &&
    (hostMs === undefined || !Number.isFinite(zone.until) || zone.until! > hostMs);
}

export function activeMarshalZones(zones: MarshalZone[] | null | undefined, hostMs?: number) {
  return Array.isArray(zones) ? zones.filter(zone => currentMarshalZone(zone, hostMs)) : [];
}

export function marshalZoneLabel(zone: MarshalZone) {
  const mini = typeof zone.minisector === "number" && Number.isInteger(zone.minisector) && zone.minisector > 0;
  const name = mini ? `MS${String(zone.minisector).padStart(2, "0")}` : `S${zone.sector ?? zone.id}`;
  return `${name} ${zone.flag === "double" ? "双黄旗" : zone.flag === "yellow" || mini ? "单黄旗" : "区段黄旗"}`;
}
export type RestartCar = { id: string; order: number | null; target: number | null; parked: boolean; pit: number | null;
  formed: boolean; progress: number | null; paceKmh: number | null; gridTarget?: RestartGridTarget | null; gridReady?: boolean };
export type Restart = { stage: RestartStage; drivers: RestartCar[];
  canRelease: boolean; canGreen: boolean; armed: boolean; pitKmh: number;
  serviceAt?: number; formationAt?: number | null;
  method?: RestartMethod | null; lightsStartHostMs?: number | null; lightsOutHostMs?: number | null };

export type RaceRoomState = RaceSessionInfo & {
  startPanel?: unknown;
  pitPenalty?: PitPenalty | null;
  raceId: string | null; revision: number; phase: "lobby" | "grid" | "racing" | "finished";
  serverTime?: number; trackId?: string; panelFeed?: MarshalPanelFeed | null;
  self: string; flag: RoomFlag; redAt: number | null; resumeAt: number | null; pausedMs: number;
  startsAt: number | null; yellowKmh: number; maxDrivers: number; dq: boolean; penaltyS: number;
  restart: Restart | null; restartMethod?: RestartMethod | null; restartEpoch: number; zones: MarshalZone[]; trackLength: number;
  warmup?: Warmup | null;
  vsc?: ManagedVsc | null;
  safetyCar?: SafetyCarState | null;
  safetyCarEpoch?: number;
  contactMode?: "server-v1";
  contactDriving?: boolean;
  managedTrackLimits?: boolean;
  manualStart?: boolean;
  practiceLaunch?: PracticeLaunch | null;
  requiredPitStops?: number;
  timingCode?: string | null;
  remainingMs?: number | null;
  elapsedMs?: number;
  timedPhase?: TimedPhase | null;
  timedStaging?: "pit" | "grid" | null;
  drivers: RoomDriver[];
  log: Array<{ action: string; driver?: string; reason?: string; id?: string; actor?: string; at?: number }>;
};

/** Fast owner-only Delta packets cannot modify a session's authoritative roster or flag. */
export function fastPaceRoom(room: RaceRoomState | null, raw: unknown, hostMs: number, lastAt: number) {
  if (!room?.raceId || !raw || typeof raw !== "object" || !Number.isFinite(hostMs)) return null;
  const f = raw as { raceId?: unknown; flag?: unknown; startedAt?: unknown; at?: unknown;
    deltaS?: unknown; targetKmh?: unknown; pit?: unknown };
  if (f.raceId !== room.raceId || f.flag !== room.flag) return null;
  const stamp = f.flag === "vsc" ? room.vsc?.startedAt
    : f.flag === "formation" && room.restart?.stage === "formation" ? room.restart.formationAt
    : f.flag === "red" && (!room.restart || room.restart.stage === "return") ? room.redAt
    : f.flag === "sc" ? room.safetyCarEpoch : null;
  const finiteBetween = (v: unknown, min: number, max: number): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
  if (typeof stamp !== "number" || f.startedAt !== stamp ||
      !finiteBetween(f.at, Math.max(stamp, room.serverTime ?? 0, hostMs - 600), hostMs + 450) || f.at <= lastAt ||
      (f.deltaS !== null && !finiteBetween(f.deltaS, -120, 120)) ||
      (f.targetKmh !== null && !finiteBetween(f.targetKmh, 0, 600)) || typeof f.pit !== "boolean") return null;
  const i = room.drivers.findIndex(driver => driver.id === room.self && driver.connected && !driver.dq && !driver.retired);
  if (i < 0) return null;
  const { deltaS, targetKmh, pit } = f;
  if (f.flag === "sc") {
    const sc = room.safetyCar;
    if (sc?.self?.state !== "catch-up" || sc.self.cleared) return null;
    const self = { ...sc.self, deltaS: pit ? null : deltaS };
    return { room: { ...room, safetyCar: { ...sc, self,
      drivers: sc.drivers?.map(row => row.id === self.id ? self : row) } }, at: f.at };
  }
  const paceFields = f.flag === "vsc" ? { vscDeltaS: deltaS, vscTargetKmh: targetKmh, vscPit: pit }
    : { redDeltaS: deltaS, redTargetKmh: targetKmh, redPit: pit };
  const drivers = room.drivers.slice();
  drivers[i] = { ...drivers[i], ...paceFields };
  return { room: { ...room, drivers }, at: f.at };
}

export function roomState(raw: unknown): RaceRoomState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as RaceRoomState;
  const finite = (n: number | null) => n === null || (typeof n === "number" && Number.isFinite(n));
  if (!["green", "vsc", "red", "formation", "sc"].includes(r.flag) || !["lobby", "grid", "racing", "finished"].includes(r.phase) ||
      ![r.redAt, r.resumeAt, r.startsAt].every(finite) || !Number.isFinite(r.pausedMs) || !Number.isFinite(r.yellowKmh) ||
      typeof r.self !== "string" || !Array.isArray(r.drivers) || r.drivers.length > MAX_RACE_DRIVERS || !Array.isArray(r.log) ||
      r.log.length > 24 || (r.raceId !== null && typeof r.raceId !== "string") ||
      (r.contactMode != null && r.contactMode !== "server-v1")) return null;
  if (r.requiredPitStops !== undefined && (!Number.isInteger(r.requiredPitStops) || r.requiredPitStops < 0 || r.requiredPitStops > 3)) return null;
  if (r.pitPenalty != null && (typeof r.pitPenalty.id !== "string" ||
      !["plus5", "plus10", "drive-through", "stop-go"].includes(r.pitPenalty.kind) ||
      typeof r.pitPenalty.crewBlocked !== "boolean" || !Number.isFinite(r.pitPenalty.holdMs) ||
      r.pitPenalty.holdMs < 0 || r.pitPenalty.holdMs > 600_000)) return null;
  const timed = timedSession(r);
  if (r.sessionType != null && !timed && r.sessionType !== "race") return null;
  if (timed && (!(timed === "practice" ? ["FP1", "FP2", "FP3"] : ["Q1", "Q2", "Q3"]).includes(r.segment ?? "") ||
    !["waiting", "open", "chequered", "finished"].includes(r.timedPhase ?? "") ||
    typeof r.durationMinutes !== "number" || !Number.isInteger(r.durationMinutes) || r.durationMinutes < 1 ||
    typeof r.remainingMs !== "number" || !Number.isFinite(r.remainingMs) || r.remainingMs < 0 ||
    r.remainingMs > r.durationMinutes * 60000 || !Number.isFinite(r.elapsedMs) ||
    (r.timedStaging != null && r.timedStaging !== "pit" && r.timedStaging !== "grid"))) return null;
  if (r.drivers.some(d => d?.returnedToPit !== undefined && typeof d.returnedToPit !== "boolean")) return null;
  if (r.gridPending !== undefined && typeof r.gridPending !== "boolean") return null;
  if (r.managedTrackLimits !== undefined && typeof r.managedTrackLimits !== "boolean") return null;
  if (r.manualStart !== undefined && typeof r.manualStart !== "boolean") return null;
  if (r.flag === "vsc" && (!r.vsc || !["deployed", "ending"].includes(r.vsc.phase) || !Number.isFinite(r.vsc.startedAt))) return null;
  if (r.flag === "sc" && !readSafetyCar(r.safetyCar)) return null;
  const restart = r.restart;
  const validDriver = (d: { id: string; gridTarget?: RestartGridTarget | null }) => d && typeof d.id === "string" &&
    (d.gridTarget == null || [d.gridTarget.s, d.gridTarget.x, d.gridTarget.z, d.gridTarget.yawRad,
      d.gridTarget.progress].every(Number.isFinite));
  if (restart && (!["return", "countdown", "formation", "lights"].includes(restart.stage) ||
    !Array.isArray(restart.drivers) || restart.drivers.length > MAX_RACE_DRIVERS ||
    (restart.formationAt != null && !Number.isFinite(restart.formationAt)) ||
    (restart.method != null && !["standing", "rolling"].includes(restart.method)) ||
    (restart.stage === "lights" && !(restart.method === "standing" && Number.isFinite(restart.lightsStartHostMs) &&
      Number.isFinite(restart.lightsOutHostMs) && restart.lightsOutHostMs! > restart.lightsStartHostMs!)) ||
    restart.drivers.some(d => !validDriver(d)))) return null;
  const warmup = r.warmup;
  if (warmup && (!["hold", "lap", "lights"].includes(warmup.stage) ||
    !Array.isArray(warmup.drivers) || warmup.drivers.length > MAX_RACE_DRIVERS || !finite(warmup.releaseAt) ||
    (warmup.stage === "lights" && !(Number.isFinite(warmup.lightsStartHostMs) && Number.isFinite(warmup.lightsOutHostMs) &&
      warmup.lightsOutHostMs! > warmup.lightsStartHostMs!)) ||
    warmup.drivers.some(d => !validDriver(d)))) return null;
  const tracked = r.drivers.some(d => d?.trackLimits != null || d?.blueFlag != null);
  const hasMarshalFields = "panelSignals" in r || "allGreenUntil" in r || "panelFeed" in r;
  if (r.practiceLaunch == null && !tracked && !hasMarshalFields) return r;
  return { ...r,
    ...(hasMarshalFields && { panelFeed: hasMarshalPanelPhase(r.phase, r.flag, warmup?.stage) ? readMarshalPanelFeed(raw) : null }),
    ...(tracked && { drivers: r.drivers.map(d => d?.trackLimits != null || d?.blueFlag != null ? { ...d,
      ...(d.trackLimits != null && { trackLimits: readDriverTrackLimits(d.trackLimits) }),
      ...(d.blueFlag != null && { blueFlag: readDriverBlueFlag(d.blueFlag) }),
    } : d) }),
    ...(r.practiceLaunch != null && { practiceLaunch: timed === "practice" ? readPracticeLaunch(r.practiceLaunch) : null }) };
}

/** The same one-red-light-per-second sequence as the initial start. */
export function restartLampCount(start: number | null | undefined, out: number | null | undefined, hostMs: number) {
  if (start == null || out == null || !Number.isFinite(start) || !Number.isFinite(out) || hostMs >= out) return 0;
  return Math.min(5, Math.max(0, Math.floor((hostMs - start) / 1000)));
}

export function raceRoomInstruction(r: RaceRoomState | null, raceId: string, hostMs: number, connected: boolean) {
  if (!r || r.raceId !== raceId) return null;
  const redMs = r.redAt === null ? 0 : Math.max(0, hostMs - r.redAt);
  const car = r.restart?.drivers?.find(d => d.id === r.self);
  const warmupStage = r.warmup?.stage ?? null;
  const warmupCar = r.warmup?.drivers?.find(d => d.id === r.self);
  const warmupGridDistance = warmupCar?.gridTarget && warmupCar.progress != null
    ? warmupCar.gridTarget.progress - warmupCar.progress : Infinity;
  const standing = (r.restart?.method ?? r.restartMethod) === "standing";
  const standingLights = standing && r.restart?.stage === "lights";
  const self = r.drivers.find(d => d.id === r.self);
  const timed = timedSession(r);
  return { clock: hostMs - r.pausedMs - redMs,
    hold: standingLights || warmupStage === "hold" || warmupStage === "lights" || r.dq || self?.retired ||
      (timed ? r.timedPhase === "waiting" : r.phase === "finished") || !connected,
    red: r.flag === "red", formation: r.flag === "formation" && r.restart?.stage === "formation",
    neutral: r.redAt !== null || warmupStage !== null, epoch: r.restartEpoch ?? 0, warmupStage,
    timed, timedPhase: r.timedPhase ?? null, countedLaps: self?.countedLaps, countedDistM: self?.countedDistM,
    launchAt: !r.warmup && (r.phase === "racing" || r.phase === "finished") ? r.startsAt : null,
    warmupLights: warmupStage === "lights" ? restartLampCount(r.warmup?.lightsStartHostMs, r.warmup?.lightsOutHostMs, hostMs) : 0,
    warmupCountdownS: warmupStage === "hold" && r.warmup?.releaseAt != null ? Math.max(0, Math.ceil((r.warmup.releaseAt - hostMs) / 1000)) : 0,
    target: r.flag === "red" ? car?.target ?? null : null, stage: r.restart?.stage ?? null,
    standing, standingLights,
    restartLights: standingLights ? restartLampCount(r.restart?.lightsStartHostMs, r.restart?.lightsOutHostMs, hostMs) : 0,
    gridTarget: warmupStage === "lap" ? (warmupGridDistance <= 180 ? warmupCar?.gridTarget ?? null : null)
      : standing && r.restart?.stage === "formation" ? car?.gridTarget ?? null : null,
    gridReady: warmupStage === "lap" ? warmupCar?.gridReady === true : standing && car?.gridReady === true,
    vsc: r.flag === "vsc" && r.phase === "racing" ? r.vsc ?? null : null, vscSelf: self,
    safetyCar: r.flag !== "red" ? readSafetyCar(r.safetyCar) : null,
    pitPenalty: r.pitPenalty ?? null,
    paceMs: r.flag === "formation" && typeof car?.paceKmh === "number" && Number.isFinite(car.paceKmh) ? car.paceKmh / 3.6 : undefined,
    zones: r.zones ?? [] };
}

export function vscTelemetry(vsc: ManagedVsc | null | undefined, driver: ManagedVscDriver | undefined, hostMs: number, graceS: number) {
  const deltaS = driver?.vscDeltaS, speedKmh = driver?.vscTargetKmh;
  if (!vsc || driver?.vscPit || typeof deltaS !== "number" || !Number.isFinite(deltaS) ||
      typeof speedKmh !== "number" || !Number.isFinite(speedKmh)) return undefined;
  return { phase: vsc.phase, deltaS, speedKmh, graceS: Math.max(0, graceS - (hostMs - vsc.startedAt) / 1000) };
}

export function redTelemetry(room: RaceRoomState | null, driver?: ManagedRedDriver) {
  if (!room || !((room.flag === "red" && (!room.restart || room.restart.stage === "return")) ||
      (room.flag === "formation" && room.restart?.stage === "formation"))) return null;
  if (driver?.redPit) return { pit: true, deltaS: null, speedKmh: null };
  const deltaS = driver?.redDeltaS, speedKmh = driver?.redTargetKmh;
  return typeof deltaS === "number" && Number.isFinite(deltaS) && typeof speedKmh === "number" && Number.isFinite(speedKmh)
    ? { pit: false, deltaS, speedKmh } : { pit: false, deltaS: null, speedKmh: null };
}

export function sectorYellow(zones: MarshalZone[] | null | undefined, s: number, length: number, hostMs?: number) {
  if (!Array.isArray(zones) || !Number.isFinite(s) || !Number.isFinite(length) || length <= 0) return null;
  const distance = (n: number) => ((n % length) + length) % length;
  let occupied: MarshalZone | null = null, ahead: MarshalZone | null = null, nearest = 115;
  for (const zone of zones) {
    if (!currentMarshalZone(zone, hostMs)) continue;
    const extent = distance(zone.endS - zone.startS);
    if (extent <= 0) continue;
    if (distance(s - zone.startS) < extent) {
      if (!occupied || zone.flag === "double") occupied = zone;
      continue;
    }
    const gap = distance(zone.startS - s);
    if (gap < 115 && (gap < nearest || (gap === nearest && ahead?.flag !== "double" && zone.flag === "double"))) {
      ahead = zone; nearest = gap;
    }
  }
  return occupied ?? ahead;
}
