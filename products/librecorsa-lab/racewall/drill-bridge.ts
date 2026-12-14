import type { NetworkVehiclePacket } from "@/lib/net/wire";
import type { CockpitTelemetry } from "./broadcast-cockpit-feed";
import type { ManagedVsc, ManagedVscDriver, MarshalZone, PracticeLaunch, RaceLobbySetup, RaceRoomState, RedPitServiceReport, RedPitServiceRequest, Restart, RoomFlag, Warmup } from "./room-protocol";
import { activeMarshalZones, readWeekendWatch, restartLampCount, sectorYellow, type WeekendWatch } from "./room-protocol";
import { readSafetyCar, type SafetyCarState } from "./safety-car-state";
import { hasMarshalPanelPhase, MarshalPanelInbox, readMarshalPanelFeed } from "./marshal-panel-feed";
const runnerHandoffKey = "pitwall-ai-weekend-runner";
export function rememberAiWeekendHandoff(next: WeekendWatch) {
  try { sessionStorage.setItem(runnerHandoffKey, JSON.stringify({ ...next, at: Date.now() })); }
  catch { /* The next lobby still allows explicitly enabling the runner. */ }
}
export function hasAiWeekendHandoff(code: string, stage: string | null | undefined, consume = false) {
  try {
    const entry = JSON.parse(sessionStorage.getItem(runnerHandoffKey) ?? "null");
    const next = readWeekendWatch(entry), age = Date.now() - entry?.at;
    if (!next || next.code !== code || next.stage !== stage || !Number.isFinite(age) || age < 0 || age > 180_000) return false;
    if (consume) sessionStorage.removeItem(runnerHandoffKey);
    return true;
  } catch { return false; }
}
type TimedPit = { box: number; state: "returning" | "in-pit" | "parked" };
type PracticeTarget = NonNullable<PracticeLaunch["slots"]>[number];
type DrillPracticeLaunch = PracticeLaunch & { progress: number; target?: PracticeTarget };
export type DrillPitPenalty = { driver: string; id: string; kind: "drive-through" | "stop-go";
  holdMs: number; crewBlocked: boolean; serving: boolean };
export type DrillCamera = "tv_side" | "tv_pod" | "cockpit" | "chase" | "helicopter";
type Driver = ManagedVscDriver & { id: string; name: string; grid: number | null; ready: boolean; dq: boolean; retired: boolean; penaltyS: number; speed: number | null;
  pilot?: boolean; autoReset?: number; autoResetUntil?: number; recoveryAt?: number; completedPitStops?: number;
  returnedToPit?: boolean;
  aiSkill?: number; countedLaps?: number; countedDistM?: number | null; timedPit?: TimedPit | null; practiceLaunch?: DrillPracticeLaunch | null } & Pick<RaceRoomState["drivers"][number],
    "blueFlag" | "carNumber" | "trackLimits" | "redDeltaS" | "redTargetKmh" | "redPit">;
type PaceReading = { deltaS: number | null; targetKmh: number | null; pit: boolean };
type PaceEpoch = { raceId: string; flag: "vsc" | "red" | "formation" | "sc"; startedAt: number };
type PaceGrid = PaceEpoch & { at: number; rows: Map<string, PaceReading> };
type MarshalDecisions = {
  yellowAt?(s: number, length: number): 0 | 1 | 2;
  blueLapperFor?(id: string): string | null;
  paceFor?(id: string): PaceReading | null;
};
export type DrillRoom = {
  startPanel?: unknown;
  mode: "drill"; phase: "lobby" | "grid" | "racing" | "finished"; raceId: string | null; startsAt: number | null;
  managedSolo?: boolean;
  managedTrackLimits?: boolean;
  pilotId?: string | null;
  sessionType?: "race" | "practice" | "qualifying";
  practiceGrid?: PracticeTarget[];
  flag: RoomFlag; yellowKmh: number; redAt: number | null; resumeAt: number | null;
  vsc?: ManagedVsc | null;
  safetyCar?: SafetyCarState | null;
  safetyCarEpoch?: number;
  bulletin?: { id: string; kind: "investigation"; text: string; startedAt: number; expiresAt: number } | null;
  warmup?: Warmup | null;
  zones: MarshalZone[]; restart: Restart | null; restartEpoch: number; broadcastActive: boolean;
  redServiceJobs?: Array<RedPitServiceRequest & { driver: string; job: string; redAt: number }>;
  pitPenalties?: DrillPitPenalty[];
  serverTime: number; trackId?: string; drivers: Driver[];
  log?: RaceRoomState["log"];
};
export type DrillFieldTelemetry = {
  phase: string; lights: number; elapsed: number;
  cars: Array<{ id?: string; grid: number; dist: number; retired: boolean; speed: number; time: number | null;
    pos: [number, number, number]; forward?: [number, number]; s: number; hazard: boolean;
    removed?: boolean; impactMs?: number; impactSeq?: number;
    aiSkill?: number; cmp?: string; pitWork?: boolean; damageRisk?: number; repairWork?: boolean;
    redRepairS?: number; redJob?: [string, "active" | "done" | "cancelled"];
    laps: number | null; best: number | null; basePenalty: number; limited: boolean; vscCapMs: number | null }>;
};
const marshal = new MarshalPanelInbox();
let pilotZones: MarshalZone[] = [];
const PACE_WINDOW_MS = 600;
function paceEpoch(room: DrillRoom | null): PaceEpoch | null {
  if (!room?.raceId || room.phase !== "racing") return null;
  const { flag, raceId } = room;
  const startedAt = flag === "vsc" ? room.vsc?.startedAt
    : flag === "red" && (!room.restart || room.restart.stage === "return") ? room.redAt
    : flag === "formation" && room.restart?.stage === "formation" ? room.restart.formationAt
    : flag === "sc" && room.safetyCar ? room.safetyCarEpoch : null;
  return (flag === "vsc" || flag === "red" || flag === "formation" || flag === "sc") &&
    typeof startedAt === "number" && Number.isFinite(startedAt) ? { raceId, flag, startedAt } : null;
}
function samePaceEpoch(epoch: PaceEpoch, packet: Partial<PaceEpoch>) {
  return epoch.raceId === packet.raceId && epoch.flag === packet.flag && epoch.startedAt === packet.startedAt;
}
const finiteBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
let paceGrid: PaceGrid | null = null;
export const drill = {
  nativeFrame: 0,
  camera: "tv_side" as DrillCamera,
  followDriverId: null as string | null,
  viewedDriverId: null as string | null,
  pilotGear: null as number | null,
  prepared: false, connected: false, room: null as DrillRoom | null, offset: 0,
  start: null as (() => boolean) | null, sample: null as (() => DrillFieldTelemetry | null) | null,
  redService: null as RaceLobbySetup["redService"] | null,
  reportRedService: null as ((report: RedPitServiceReport) => void) | null,
  cockpit: null as (() => CockpitTelemetry | null) | null,
  poses: null as ((raceId: string, timestampMs: number) => NetworkVehiclePacket[]) | null,
  readMarshal(raw: unknown, hostAtReceipt: number | undefined, receivedAt = performance.now()) {
    const r = this.room;
    if (!r || !hasMarshalPanelPhase(r.phase, r.flag, r.warmup?.stage) || !r.raceId || !r.trackId ||
        !marshal.accept(readMarshalPanelFeed(raw, receivedAt), r.trackId, r.raceId, hostAtReceipt)) return;
    const zones = (raw as { zones?: MarshalZone[] }).zones;
    if (r.managedSolo && Array.isArray(zones) && zones.length <= 60)
      pilotZones = activeMarshalZones(zones, hostAtReceipt).filter(z => (z.flag === "yellow" || z.flag === "double") && Number.isFinite(z.until));
  },
  clearMarshal() { marshal.clear(); pilotZones = []; paceGrid = null; },
  pilotYellowAt(s: number, length: number, nowMs = performance.now()) {
    const r = this.room;
    return r?.managedSolo && r.pilotId && r.flag === "green" && r.trackId && this.marshalFeed(r.trackId, nowMs)
      ? sectorYellow(pilotZones, s, length, nowMs + this.offset) : null;
  },
  readPace(raw: unknown, hostMs: number) {
    const room = this.room, epoch = paceEpoch(room);
    if (!room || !epoch || !raw || typeof raw !== "object" || !Number.isFinite(hostMs)) return false;
    const packet = raw as Partial<PaceEpoch> & { at?: unknown; rows?: unknown };
    if (!samePaceEpoch(epoch, packet) ||
        !finiteBetween(packet.at, Math.max(epoch.startedAt, room.serverTime, hostMs - PACE_WINDOW_MS), hostMs + 450) ||
        (paceGrid && samePaceEpoch(epoch, paceGrid) && packet.at <= paceGrid.at) ||
        !Array.isArray(packet.rows) || packet.rows.length > room.drivers.length) return false;
    const allowed = new Set(room.drivers.filter(d => !d.dq && !d.retired && d.grid).map(d => d.id));
    const rows = new Map<string, PaceReading>();
    for (const row of packet.rows) {
      if (!row || typeof row.id !== "string" || !allowed.has(row.id) || rows.has(row.id) || typeof row.pit !== "boolean" ||
          (row.deltaS !== null && !finiteBetween(row.deltaS, -120, 120)) ||
          (row.targetKmh !== null && !finiteBetween(row.targetKmh, 0, 600))) return false;
      rows.set(row.id, { deltaS: row.deltaS, targetKmh: row.targetKmh, pit: row.pit });
    }
    paceGrid = { ...epoch, at: packet.at, rows };
    return true;
  },
  paceFor(id: string, hostMs = performance.now() + this.offset): PaceReading | null {
    const room = this.room, epoch = paceEpoch(room);
    if (!this.connected || !room || !epoch) return null;
    const driver = room.drivers.find(d => d.id === id);
    if (!driver || driver.dq || driver.retired) return null;
    if (paceGrid && samePaceEpoch(epoch, paceGrid) && paceGrid.at >= room.serverTime && hostMs - paceGrid.at <= PACE_WINDOW_MS)
      return paceGrid.rows.get(id) ?? null;
    if (epoch.flag === "sc" || hostMs - room.serverTime > PACE_WINDOW_MS || room.serverTime < epoch.startedAt) return null;
    const vsc = epoch.flag === "vsc";
    const pit = vsc ? driver.vscPit : driver.redPit;
    const deltaS = vsc ? driver.vscDeltaS : driver.redDeltaS;
    const targetKmh = vsc ? driver.vscTargetKmh : driver.redTargetKmh;
    return {
      pit: pit === true,
      deltaS: finiteBetween(deltaS, -120, 120) ? deltaS : null,
      targetKmh: finiteBetween(targetKmh, 0, 600) ? targetKmh : null,
    };
  },
  marshalFeed(trackId: string, nowMs = performance.now()) {
    const r = this.room;
    return this.connected && r && hasMarshalPanelPhase(r.phase, r.flag, r.warmup?.stage) && r.raceId ? marshal.current(trackId, nowMs, r.raceId) : null;
  },
  signal() {
    const r = this.room;
    if (!r?.raceId || (r.startsAt === null && !r.warmup)) return null;
    const host = performance.now() + this.offset;
    const zones = r.zones ?? [];
    const timed = r.sessionType === "practice" || r.sessionType === "qualifying";
    const timedReturning = timed && r.drivers.some(d => d.practiceLaunch || d.timedPit && d.timedPit.state !== "parked");
    const green = this.connected && r.phase === "racing" && r.flag === "green" && !r.restart && !r.safetyCar && !r.vsc &&
      r.redAt === null && host - r.serverTime < 1200;
    const flags: MarshalDecisions = {
      yellowAt(s, length) {
        const zone = sectorYellow(zones, s, length, host);
        return zone ? zone.flag === "double" ? 2 : 1 : 0;
      },
      blueLapperFor(id) {
        if (!green) return null;
        const car = r.drivers.find(d => d.id === id);
        const blue = car?.blueFlag;
        if (!car || car.dq || car.retired || blue?.role !== "lapped" || typeof blue.peer !== "string" || blue.peer === id) return null;
        return r.drivers.find(d => d.id === blue.peer && d.grid && !d.dq && !d.retired)?.id ?? null;
      },
      paceFor: id => this.paceFor(id, host),
    };
    return { hostMs: host, restartLights: restartLampCount(r.restart?.lightsStartHostMs, r.restart?.lightsOutHostMs, host),
      red: r.flag === "red", neutral: r.redAt !== null, timed, hold: !this.connected || r.phase === "finished" && !timedReturning,
      untilGoMs: (r.startsAt ?? Infinity) - host,
      ...(r.warmup && { warmup: r.warmup,
        warmupLights: restartLampCount(r.warmup.lightsStartHostMs, r.warmup.lightsOutHostMs, host) }),
      vsc: r.flag === "vsc" ? r.vsc ?? null : null, safetyCar: r.flag !== "red" ? readSafetyCar(r.safetyCar) : null,
      drivers: r.drivers, practiceGrid: r.practiceGrid, epoch: r.restartEpoch, redServiceJobs: r.redServiceJobs, redServiceRaceId: r.raceId,
      pitPenalties: r.pitPenalties, pitPenaltyGreen: green,
      zones, restart: r.restart, ...flags };
  },
};

export function managedPilotRedQueue(room: DrillRoom | null) {
  if (!room?.managedSolo || !room.pilotId || room.sessionType === "practice" || room.sessionType === "qualifying" ||
      room.phase !== "racing" || room.flag !== "red" || room.restart?.stage !== "return") return null;
  const row = room.restart.drivers.find(entry => entry.id === room.pilotId);
  return { row, pitKmh: room.restart.pitKmh };
}
