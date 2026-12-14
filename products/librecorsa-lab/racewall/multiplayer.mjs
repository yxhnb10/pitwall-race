import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { broadcastApi, canWatch, encodeView, isManagedAi, isMixedAi, raceCars, raceVehicle, timingRows, watchCode } from "./broadcast-feed.mjs";
import { createContactSync, managedContactMode, managedContactVersion, plausibleContactPose } from "./contact-sync.mjs";
import { compareTimedDrivers, observeTimedCadence, recordMiniTiming, trackMiniLayout } from "./live-timing.mjs";
import { observeBroadcastPit, observePitService } from "./mandatory-pit.mjs";
import { defaultRecovery, observeRecovery, recoveryFields, resetRecovery } from "./recovery.mjs";
import { createRaceLineLedger } from "./race-line-ledger.mjs";
import { createTrackDiscipline, trackLimitPenaltySeconds } from "./track-discipline.mjs";
import { judgeWhiteLine } from "./white-line-judge.mjs";
import { createTrackLimitPace } from "./track-limit-pace.mjs";
import { createBlueFlags, numberedBluePanels } from "./blue-flag.mjs";
import { validCarNumber } from "./driver-numbers.mjs";
import { beginPracticeReturn, observePracticeReturn } from "./practice-finish.mjs";
import { createPracticeLaunch } from "./practice-launch.mjs";
import { tyreUseSample, tyreUseStatus } from "./tyre-use.mjs";
import { createStewardEvidence, createStewardPenalties, inServiceBox, stewardPenaltyKinds } from "./steward-penalties.mjs";
import { sampleNeutralLap, startNeutralLap } from "./neutral-laps.mjs";
import { createSafetyCarContact } from "./safety-car-contact.mjs";
import { allGreenDurationMs, eventCircuits, formationIssue, formationReady, freshMs, forwardPitEntry, gpWhiteLineExit, inPit, onContactSurface, practiceReturnSurface, redPaceFields, redPaceSample, redPaceStartedAt, resolveCircuitMarshalPanels, restartMarshalSignal, restartRows, safetyCarPaceSample, safetySample, vscDriverFields, vscSample, warmupRows, warmupSample, yellowKmh, zoneRows } from "./race-safety.mjs";
import { canDeploySafetyCar, issueSafetyCar, leagueSafetyCarLines, observeSafetyCar, refreshSafetyCarPose, safetyCarDelta, safetyCarStatus, tickSafetyCar } from "./safety-car.mjs";

export const driverSocketPath = "/api/race-session";
const hostId = "pitwall-race-director";
const driverCapacity = r => Math.min(MAX_DRIVERS,r.layout?.grid?.length ?? eventCircuits[r.event.preset.trackId]?.grid ?? MAX_DRIVERS);
export { yellowKmh };
const MAX_DRIVERS = 24;
export const MAX_DRILL_DRIVERS = 24;
const MAX_DRILL_MESSAGE_BYTES = 12 * 1024;
const MAX_LOG = 96;
const PUBLIC_BULLETIN_MS = 5_000;
const START_NOTICE_MS = 4500;
const START_LIGHTS_MS = 5500;
// Sepang. Direct MP shows its first red at the start epoch. The warmup and
// standing restart clocks show it one second after that epoch (restartLampCount).
export function startNoticeMs(trackId, afterFormation) {
  return trackId === "sepang_practice" ? 5000 - (afterFormation ? 1000 : 0) : START_NOTICE_MS;
}
export function startPanelState(r, phase, now) {
  if (r.event.preset.trackId !== "sepang_practice") return {};
  let startPanel = null;
  if (r.start && !r.timed && (phase === "grid" || phase === "racing")) {
    const grid = phase === "grid";
    const stage = grid ? r.warmup : r.restart?.method === "standing" ? r.restart : null;
    const direct = grid && !r.warmup;
    if (direct || stage?.stage === "lights") {
      const first = direct ? r.start.lightsStartHostMs : stage.lightsStartHostMs + 1000;
      const end = direct ? r.outAt : stage.lightsOutHostMs;
      if (Number.isFinite(first) && now < end) startPanel = { kind: "start", at: first, end };
    } else if (r.panelAbort?.race === r.start.id && now < r.panelAbort.at + 5000 &&
               (grid && stage?.stage === "lap" || !grid && stage?.stage === "formation")) {
      startPanel = { kind: "abort", at: r.panelAbort.at, end: r.panelAbort.at + 5000 };
    } else if (grid && stage && (stage.stage === "lap" || stage.stage === "hold") &&
               Number.isFinite(stage.releaseAt) && now < stage.releaseAt + 10000) {
      startPanel = { kind: "formation", at: stage.releaseAt, end: stage.releaseAt + 10000 };
    } else if (r.flag === "red" && r.restart?.stage === "return") {
      startPanel = { kind: "suspended", at: r.redAt, end: null };
    }
  }
  return { startPanel };
}
const TRACK_LIMIT_NOTICE_MS = 6500;
const VSC_STATUS_MS = 200;
const SC_CONTROL_MS = 120;
const TIMING_STATUS_MS = 40;
const NORMAL_TIMING_STATUS_MS = 80;
const IDLE_TIMING_STATUS_MS = 400;
const TIMING_KEYFRAME_MS = 1800;
// Managed AI cannot always finish the physical in-lap after a timed session (the drill host
// may keep lapping, stall, or lose the pit plan). The weekend must not wait forever: once the
// grace expires the remaining AI seats are confirmed as returned so the next lobby can open.
const DRILL_PARK_GRACE_MS = 75_000;
const VIEW_FRAME_MS = 60;
const SC_POSE_ACK_MS = 400;
const SC_POSE_STAMPS = 8;
const DRIVER_PACE_MS = 40;
const DRILL_TIMING_MIN_MS = 32;
const DRILL_POSES_PER_CAR_S = 21;
const TIMED_NOTICE_MS = 4500;
const TIMED_FINISH_GRACE_MS = 180_000;
const TIMED_LOST_CONTACT_MS = 12_000;
const TIMED_WIRE_LAPS = 50;
const RED_SERVICE_COMPOUNDS = new Set(["supersoft", "soft", "medium", "hard", "intermediate", "wet"]);
const DRILL_RED_TYRES = new Set(["soft", "medium", "hard", "intermediate", "wet"]);
const invalid = (status, message) => Object.assign(Error(message), { status });
const nonce = () => randomBytes(12).toString("base64url");
const asTime = Number.isFinite;
const clean = (v, max) => typeof v === "string" ? Array.from(v.trim().replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(0, max).join("") : "";
const constantEqual = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const segmentIds = ["FP1", "FP2", "FP3", "Q1", "Q2", "Q3"];
const archiveModes = ["multiplayer", "drill", "solo"];
const archiveBaseKeys = [...archiveModes, ...archiveModes.flatMap(mode => segmentIds.map(seg => mode + "-" + seg))];
export const raceArchiveKeys = [
  ...archiveBaseKeys,
  ...Object.keys(raceCars).filter(id => id !== "lc26").flatMap(id => archiveBaseKeys.map(key => key + "-" + id)),
];
export const raceArchiveKey = ({ mode, sessionType, segment, vehicle }) => {
  const base = sessionType && sessionType !== "race" ? mode + "-" + segment : mode;
  const id = raceVehicle(vehicle);
  return id === "lc26" ? base : base + "-" + id;
};
const scopedArchiveKey = entry => raceArchiveKey(entry) + (entry.qualifyingSeries ? ":" + entry.qualifyingSeries : "");
const forwardStep = (s, from, length) => ((s - from + length * 1.5) % length) - length / 2;
const requiredPitStops = r => r.timed ? 0 : r.event.preset.race.pitStops ?? 0;
const completedPitStops = d => d.pitService?.completed ?? 0;
const tyreRule = r => r.event.preset.race.tyreRule;
const effectiveFlag = r => r.restart ? r.flag : r.sc ? "sc" : r.vsc ? "vsc" : r.flag;
const stewardSeconds = d => d.penaltyS + (d.pitStopPenaltyS ?? 0) + (d.drillLanePenaltyS ?? 0);
const lanePenaltyKind = kind => kind === "drive-through" || kind === "stop-go";
const stewardRows = r => r.penalties?.rows().map(row => {
  const d = r.drivers.get(row.driver);
  const terminal = r.book?.final && (row.status === "pending" || row.status === "serving");
  return { ...row, name: d?.identity?.name,
    ...(terminal && { status: row.kind === "plus5" || row.kind === "plus10" ? "post-race" : "lapsed", holdMs: null }) };
});

export function createRaceRelay(wire, { event, saved = {}, persist = () => {}, now = Date.now, layouts = {}, vscRandom = Math.random,
  qualifying = null } = {}) {
  const wss = new wire.WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const drillWss = new wire.WebSocketServer({ noServer: true, maxPayload: MAX_DRILL_MESSAGE_BYTES, perMessageDeflate: false });
  const viewers = new wire.WebSocketServer({ noServer: true, maxPayload: 512, perMessageDeflate: false });
  const connections = new Set();
  const timers = [];
  const every = (fn, interval) => timers.push(setInterval(fn, interval).unref());
  let room = null;
  const archives = { ...saved, ...Object.fromEntries((qualifying?.archives() ?? []).map(entry => [scopedArchiveKey(entry), entry])) };
  const open = ws => ws?.readyState === 1;
  const hasViewers = r => r.watchers.size > 0 || r.timingWatchers.size > 0;
  const send = (ws, body) => { if (open(ws) && ws.bufferedAmount < 96_000) ws.send(JSON.stringify(body)); };
  const envelope = (ctl, to) => ({ from: hostId, ...(to && { to }), ctl });
  function each(r, fn) { for (const driver of r.drivers.values()) if (open(driver.ws)) fn(driver, driver.ws); }
  function retireRoom(r, forced = false, nextEvent = null) {
    const reason = forced ? { reason: "force-close" } : {};
    const disconnect = ws => forced ? ws.close(4009, reason.reason) : ws.close(1000);
    const series = r.event.preset.qualifyingSeries;
    const handoff = !forced && r.book?.final && series && series === nextEvent?.preset?.qualifyingSeries && nextEvent.active
      ? qualifying?.plan(nextEvent.preset) : null;
    const nextWatch = handoff && !handoff.complete && canWatch(nextEvent) ? { code: watchCode(nextEvent), stage: handoff.stage } : null;
    for (const ws of [...r.watchers, ...r.timingWatchers]) {
      send(ws, { type: "closed", ...reason, ...(forced && { text: "赛事已由裁判强制关闭，转播已结束。" }),
        ...(nextWatch && r.watchers.has(ws) && { nextWatch }) });
      disconnect(ws);
    }
    if (open(r.runner?.ws)) {
      send(r.runner.ws, { t: "pitwall-error", ...reason,
        text: forced ? "演练已由裁判强制关闭。" : nextWatch ? "本节演练已结束，正在进入下一节候场。" : "本轮演练已结束。刷新此窗口后可重新准备。",
        ...(nextWatch && isManagedAi(nextEvent.preset) && { next: { code: nextEvent.code, stage: nextWatch.stage } }) });
      disconnect(r.runner.ws);
    }
    each(r, (driver, ws) => {
      const admitted = handoff && !handoff.complete && (!handoff.entrants ||
        handoff.entrants.includes(qualifying.entrant(driver, nextEvent.preset)));
      const spectate = !admitted && nextWatch && r.event.preset.sessionType === "qualifying" && driver.identity && assigned(r, driver)
        ? nextWatch : null;
      send(ws, { t: "pitwall-error", ...reason, text: forced ? "赛事已由裁判强制关闭。"
        : admitted ? "本节已结束，下一环节可以入场。" : spectate ? "本节已结束，可以观赛。"
        : handoff ? "本节已结束，本席位暂未获得下一节参赛资格。"
        : "此赛事已关闭或换了邀请链接。",
        ...(admitted && { next: { code: nextEvent.code, stage: handoff.stage } }), ...(spectate && { spectate }) });
      disconnect(ws);
    });
  }
  function roomFor() {
    const active = event();
    if (room?.event === active) return room;
    const before = room?.event?.preset, next = active?.preset;
    if (room && !room.start && active?.active && active.automaticFromRevision && active.code === room.event.code &&
        before?.qualifyingSeries && before.qualifyingSeries === next.qualifyingSeries &&
        before.sessionType === next.sessionType && before.segment === next.segment) {
      room.event = active;
      room.sequence++;
      announce(room, true);
      return room;
    }
    if (room) retireRoom(room, false, active);
    const preset = active?.preset;
    room = active?.active && (preset.mode === "multiplayer" || isManagedAi(preset)) ? {
      event: active, vehicle: raceVehicle(preset.vehicle), drivers: new Map(), sequence: 0, start: null, outAt: null, endedAt: null, flag: "green",
      redAt: null, resumeAt: null, neutralMs: 0, vsc: null, sc: null, safetyCarEpoch: 0, sanctions: [], log: [], book: null, result: null,
      length: layouts[preset.trackId]?.length ?? eventCircuits[preset.trackId].length, layout: layouts[preset.trackId], zones: new Map(),
      marshalsBody: wire.raceContactSpec?.(raceCars[raceVehicle(preset.vehicle)].physics), allGreenUntil: null,
      watchers: new Set(), timingWatchers: new Set(),
      restart: null, restartEpoch: 0, lastRestartMethod: null, warmup: null, seenPhase: "lobby",
      drill: isManagedAi(preset), mixed: isMixedAi(preset), runner: null,
      timed: ["practice", "qualifying"].includes(preset.sessionType), timedFinish: null, timedStaging: null,
      practiceLaunch: preset.sessionType === "practice" && layouts[preset.trackId] ? createPracticeLaunch(layouts[preset.trackId]) : null,
      qualifying: qualifying?.plan(preset) ?? null,
      penalties: !["practice", "qualifying"].includes(preset.sessionType) ? createStewardPenalties() : null,
      trackDiscipline: layouts[preset.trackId]?.whiteLines && typeof wire.raceTyreSpec === "function" ? createTrackDiscipline() : null,
      tyreSpecs: new Map(),
      blueFlags: preset.sessionType === "race" ? createBlueFlags(trackMiniLayout(layouts[preset.trackId])) : null,
      evidence: preset.mode === "multiplayer" || preset.sessionType === "race" ? createStewardEvidence() : null,
      contactSync: null, scContact: null,
    } : null;
    if (room?.drill) reconcileDrillRoster(room);
    return room;
  }
  function reconcileDrillRoster(r) {
    const preset = r.event.preset;
    const seats = r.qualifying?.drillSeats ?? Array.from({ length: preset.race.opponents + Number(r.mixed) }, (_, i) => i + 1);
    const old = r.drivers;
    const sameRoster = seats.length === old.size && seats.every(i => old.has(`ai_${i}`));
    r.drivers = new Map(seats.map(i => {
      const id = `ai_${i}`, suffix = String(i).padStart(2, "0"), pilot = r.mixed && i === 1;
      const driver = old.get(id) ?? { id, pilot, identity: { name: pilot ? "自己驾驶" : `AI ${suffix}`,
        code: pilot ? "YOU" : `A${suffix}`, carNumber: String(100 + i),
        aiSkill: r.qualifying?.drillSkills?.[i - 1] ?? preset.drillSkills?.[i - 1] ?? 90,
        ...(pilot && { pilot: true }) }, ready: false, penaltyS: 0, dq: false };
      if (!sameRoster) driver.ready = false;
      // The ID, stock driver definition and registered-in-this-exercise number stay with this seat across every cut.
      return [id, driver];
    }));
  }
  const phaseAt = (r, t = now()) => r.book?.final ? "finished" : r.start ? (r.outAt === null || t < r.outAt ? "grid" : "racing") : "lobby";
  const contactDriving = (r, t) => {
    if (!r.start || r.restart?.stage === "lights") return false;
    if (r.warmup) return r.warmup.stage === "lap";
    const phase = phaseAt(r, t);
    return phase === "racing" || (r.timed && phase === "finished");
  };
  const held = r => r.redAt !== null;
  const paused = (r, t) => r.neutralMs + (r.redAt === null ? 0 : Math.max(0, t - r.redAt));
  const elapsed = (r, t = now()) => {
    const end = r.endedAt ?? t;
    return r.outAt === null ? 0 : Math.max(0, end - r.outAt - paused(r, end));
  };
  const durationMs = r => r.event.preset.durationMinutes * 60_000;
  const remainingMs = (r, t) => r.timed ? r.book?.final ? 0 : Math.max(0, durationMs(r) - elapsed(r, t)) : null;
  const sessionFields = (r, t) => ({
    sessionType: r.event.preset.sessionType ?? "race", segment: r.event.preset.segment ?? null,
    durationMinutes: r.event.preset.durationMinutes ?? null, remainingMs: remainingMs(r, t),
    timedPhase: !r.timed ? null : r.book?.final ? "finished" : !r.start || t < r.outAt ? "waiting" :
      remainingMs(r, t) > 0 ? "open" : "chequered",
  });
  const raceMiniTrack = r => {
    if (r.miniTrack === undefined) r.miniTrack = trackMiniLayout(r.layout);
    return r.miniTrack;
  };
  function recordRaceTiming(r, driver, t, clock) {
    if (driver.motion?.t === t && raceMiniTrack(r) &&
        (!r.timed || (!r.book.final && (!r.timedFinish || r.timedFinish.pending.has(driver.id))))) {
      recordMiniTiming(r, driver, t, clock);
      if (!r.timed && held(r)) muteNeutralTiming(driver);
    }
  }
  function muteNeutralTiming(driver) {
    if (!driver.miniTiming) return;
    const m = driver.miniTiming;
    m.neutral = m.intervalNeutral = true;
    m.gate = null;
    m.prev.on = false;
  }
  const activeDrivers = r => [...r.drivers.values()].filter(d => d.identity && (r.drill ? open(r.runner?.ws) : open(d.ws)));
  const assigned = (r, d) => !!d && (r.start?.grid.includes(d.id) ?? false);
  const inRace = (r, d) => assigned(r, d) && !d.dq && !d.retired;
  const eligible = r => [...r.drivers.values()].filter(d => inRace(r, d) && !r.book?.reports[d.id]);
  const awaitingPitCount = r => !r?.timed || !r.book?.final || !r.event.preset.qualifyingSeries ? 0 :
    eligible(r).filter(d => !d.returnedToPit).length;
  function refreshGrid(r) {
    if (!r?.qualifying || r.timed || r.start) return;
    r.qualifying = qualifying.plan(r.event.preset);
    if (r.drill) {
      reconcileDrillRoster(r);
      r.sequence++;
      announce(r);
      return;
    }
    const admitted = new Set(r.qualifying.entrants);
    for (const driver of r.drivers.values()) {
      if (admitted.has(qualifying.entrant(driver, r.event.preset))) continue;
      send(driver.ws, { t: "pitwall-error", text: "裁判调整了正赛发车资格。请向裁判确认席位。" });
      if (open(driver.ws)) driver.ws.close(1008, "Seat not available");
      r.drivers.delete(driver.id);
    }
    r.sequence++;
    announce(r, true);
  }
  const gridKey = rows => rows.slice().sort((a, b) => a.order - b.order).map(d => d.id).join(",");
  const standingReady = rows => rows.length > 0 && rows.every(d => d.gridReady);
  function warmupRunnerVisibility(r, t) {
    const runner = r.drill ? r.runner : null;
    if (!runner) return null;
    // The drill host keeps simulating (and streaming frames) in a background tab; only a host that
    // stopped producing fresh frames is unusable. Visibility itself is a hint, not a gate.
    return runner.visibleSampleAt == null || t - runner.visibleSampleAt > freshMs ? "stale" : "visible";
  }
  const warmupRunnerReady = (r, t) => !["hidden", "stale"].includes(warmupRunnerVisibility(r, t));
  const warmupState = (r, t) => {
    if (!r.warmup) return null;
    const cars = eligible(r), drivers = warmupRows(r, cars, t);
    const { stage, releaseAt, lightsStartHostMs, lightsOutHostMs } = r.warmup;
    return { stage, releaseAt, lightsStartHostMs, lightsOutHostMs, drivers,
      runnerVisibility: warmupRunnerVisibility(r, t),
      canStart: stage === "lap" && restartLinked(r, cars) && warmupRunnerReady(r, t) && standingReady(drivers) };
  };
  const restartLinked = (r, cars) => r.drill ? open(r.runner?.ws) : cars.every(d => open(d.ws));
  const rollingBlocker = (linked, drivers) => linked ? formationIssue(drivers) : "车手或演练窗口连接中断";
  const restartState = (r, t, steward = false) => {
    if (!r.restart) return null;
    const cars = eligible(r), drivers = restartRows(r, cars, t);
    const linked = restartLinked(r, cars);
    const { stage, method, lightsStartHostMs, lightsOutHostMs, serviceAt, formationAt } = r.restart;
    const lineup = (r.restart.lineup ?? []).filter(id => cars.some(d => d.id === id));
    const rolling = stage === "formation" && method === "rolling";
    const armed = stage === "lights" || Number.isFinite(r.restart.armedAt);
    const lead = rolling ? drivers.find(d => d.order === 1) : null;
    return { stage, method, lightsStartHostMs, lightsOutHostMs, serviceAt, formationAt,
      drivers: !steward ? drivers : drivers.map(row => {
        const d = r.drivers.get(row.id), service = d?.redService;
        const available = r.drill && canOrderDrillService(r, d, t);
        const shown = available ? { ...row, serviceReady: true, repairAvailable: d.redServiceSample.repairS > 0 } : row;
        if (!service || service.serviceAt !== serviceAt) return shown;
        const { compound, repair } = service;
        const state = (service.state === "active" || service.state === "pending") && (stage !== "return" || !row.parked) ? "cancelled" : service.state;
        return { ...shown, service: { state, compound, repair } };
      }),
      ...steward && {
        confirmedOrder: lineup.map((id, i) => ({ id, ...r.drivers.get(id).identity, order: i + 1 })),
        lineupConfirmed: r.restart.lineupConfirmed === true,
        checkpoint: r.restart.checkpoint ?? null,
        countback: r.restart.countback ? { ...r.restart.countback, result: undefined } : null,
        ...(rolling && { rollingWaiting: rollingBlocker(linked, drivers), rollingHeld: r.restart.rollingHeld ?? null }),
      },
      canRelease: linked && drivers.length > 0 && drivers.every(d => d.parked),
      canGreen: linked && stage === "formation" && (method === "standing" ? standingReady(drivers) : formationReady(r, drivers)),
      canArm: rolling && linked && lead?.formed === true,
      armed, pitKmh: r.layout.pitKmh };
  };
  const signedRestartDistance = (r, d, laps) => {
    const s = d.motion?.s ?? 0;
    return laps * r.length + (s > r.length * .8 ? s - r.length : s);
  };
  const vscState = r => r.vsc ? { phase: r.vsc.phase, startedAt: r.vsc.startedAt } : null;
  const blueActive = (r, t) => !r.book?.final && !r.warmup && phaseAt(r, t) === "racing" && effectiveFlag(r) === "green";
  const blueStatus = (r, d, t) => {
    if (!r.blueFlags || !blueActive(r, t) || d.dq || d.retired || r.book?.reports[d.id]) return undefined;
    const blue = r.blueFlags.status(d.id);
    if (!blue) return undefined;
    const lapped = blue.role === "lapped" ? d : r.drivers.get(blue.peer);
    const lappedCarNumber = lapped?.identity?.carNumber;
    return { ...blue, ...(validCarNumber(lappedCarNumber) && { lappedCarNumber }) };
  };
  const bluePanels = (r, t) => !r.blueFlags || !blueActive(r, t) ? [] : numberedBluePanels(
    r.layout?.marshalStations ? {lengthM:r.length,edgesM:[0,...r.layout.marshalStations]} : raceMiniTrack(r),
    [...r.drivers.values()].flatMap(d => {
      const b = blueStatus(r, d, t);
      return b?.role === "lapped" && b.lappedCarNumber ? [{ driver: d.id, carNumber: b.lappedCarNumber, s: d.bluePose?.s }] : [];
    }));
  const driverRows = (r, t) => {
    const timedRanks = r.timed ? new Map(timedOrder(r).map(({ id }, i) => [id, i + 1])) : null;
    return [...r.drivers.values()].filter(d => d.identity).map(d => ({
    id: d.id, ...d.identity, connected: r.drill ? open(r.runner?.ws) : open(d.ws), ready: d.ready,
    grid: (r.drill || !r.timed) && r.start ? r.start.grid.indexOf(d.id) + 1 || null : null,
    ...(!r.timed && assigned(r, d) && { countedLaps: d.progress?.laps ?? 0,
      countedDistM: d.neutralLap?.trusted ? d.neutralLap.distance : d.neutralLap && !held(r)
        ? signedRestartDistance(r, d, d.neutralLap.laps) : d.progress?.distM ?? null }),
    lap: d.progress ? r.timed ? d.progress.laps + 1 : Math.min(r.start.laps, d.progress.laps + 1) : null,
    speed: d.speed ?? null, trackS: d.motion?.s ?? null, penaltyS: stewardSeconds(d), dq: d.dq, retired: !!d.retired,
    ...(requiredPitStops(r) > 0 && { completedPitStops: completedPitStops(d) }),
    ...(tyreRule(r) && { tyreUse: tyreUseStatus(d, tyreRule(r), !!r.book?.final || !!r.book?.reports[d.id]) }),
    ...((d.stopped || d.tow) && recoveryOpen(r, t, phaseAt(r, t)) && !r.book?.reports[d.id] &&
      recoveryFields(d, t, r.event.preset.autoReset ?? defaultRecovery)),
    ...(r.timed && { position: timedRanks.get(d.id) ?? null, bestLapMs: !d.dq ? d.miniTiming?.bestLapMs ?? null : null,
      lastLapMs: !d.dq ? d.miniTiming?.lastLapMs ?? null : null, validLaps: !d.dq ? d.miniTiming?.validLaps ?? 0 : 0,
      lapInvalid: d.miniTiming?.invalidLap === true, runComplete: d.timedDone === true || !!r.book?.final || !!r.timedFinish && !r.timedFinish.pending.has(d.id),
      ...(d.returnedToPit && { returnedToPit: true }),
      ...(r.drill && { timedPit: timedDrillPit(r, d, t),
        ...(r.flag === "green" && !d.returnedToPit && !d.practiceDirectReturn && !d.dq && !d.retired &&
          r.practiceLaunch && { practiceLaunch: r.practiceLaunch.drillStatus(d.id) }) }),
      ...(d.practiceGridDrop && { practiceGridDrop: d.practiceGridDrop }) }),
    ...(r.trackDiscipline && { trackLimits: { ...trackStatus(r, d),
      ...(d.lastLimitMessage && !d.limitExitProtected && t - d.lastLimitAt <= TRACK_LIMIT_NOTICE_MS && {
        last: d.lastLimitMessage, notice: d.lastLimitNotice,
      }) } }),
    blueFlag: blueStatus(r, d, t),
    ...vscDriverFields(r, d, t),
    ...redPaceFields(r, d, t),
    }));
  };
  const settings = r => {
    const { trackId, race, conditions } = r.event.preset;
    const { physics, carClass } = raceCars[r.vehicle];
    return { trackId, laps: r.timed ? TIMED_WIRE_LAPS : race.laps, collisions: "protected", carClass, vehicle: physics,
      ...conditions, timeScale: 0, startType: "standing", manualStart: !r.timed, gridOrder: "qualifying",
      qualifyingMinutes: 0, rules: { preset: race.rulePreset, trackLimits: r.trackDiscipline ? "off" : race.trackLimits,
        damage: race.damage, penalties: true } };
  };
  const lastArchive = r => {
    const entry = archives[scopedArchiveKey(r.event.preset)];
    return entry?.code === r.event.code ? entry : null;
  };
  function marshalFields(r, t, phase = phaseAt(r, t), zones = zoneRows(r, t), blue = bluePanels(r, t), mini = raceMiniTrack(r)) {
    const allGreenUntil = r.allGreenUntil > t && phase === "racing" ? r.allGreenUntil : null;
    const scEntered = r.sc?.atPit != null && ["in-this-lap", "restart"].includes(r.sc.phase);
    const lampFlag = phase === "racing" ? restartMarshalSignal(r.restart) ?? effectiveFlag(r)
      : phase === "grid" && r.warmup?.stage === "lap" && r.flag === "green" ? "green"
      : r.flag === "red" ? "red" : "off";
    return { trackId: r.event.preset.trackId, allGreenUntil, ...startPanelState(r, phase, t),
      panelSignals: resolveCircuitMarshalPanels(r.layout,(mini?.edgesM.length ?? 1) - 1,
        { flag: lampFlag, scEntered, allGreen: allGreenUntil != null, zones, blue }) };
  }
  function commonSnapshot(r, t, previous, steward = false) {
    const phase = phaseAt(r, t), zones = zoneRows(r, t), pitStops = requiredPitStops(r);
    return {
      revision: r.sequence, raceId: r.start?.id ?? null, phase, flag: r.flag, serverTime: t,
      bulletin: publicBulletin(r, t),
      ...marshalFields(r, t, phase, zones),
      startsAt: r.outAt, yellowKmh, redAt: r.redAt, resumeAt: r.resumeAt, pausedMs: r.neutralMs, vsc: vscState(r),
      safetyCarEpoch: r.safetyCarEpoch, canDeploySafetyCar: canDeploySafetyCar(r, t),
      elapsedMs: elapsed(r, t), maxDrivers: driverCapacity(r), drivers: driverRows(r, t),
      ...(pitStops > 0 && { requiredPitStops: pitStops }),
      gridPending: !r.timed && r.qualifying?.locked === false,
      managedTrackLimits: Boolean(r.trackDiscipline),
      ...sessionFields(r, t),
      ...(r.drill && r.flag === "green" && r.timedFinish && r.practiceLaunch &&
        { practiceGrid: r.practiceLaunch.grid(t, r.drivers.values()) }),
      zones, trackLength: r.length, restart: restartState(r, t, steward), restartEpoch: r.restartEpoch,
      restartMethod: r.restart?.method ?? r.lastRestartMethod, warmup: warmupState(r, t),
      broadcastActive: r.watchers.size > 0,
      mode: r.drill ? "drill" : "multiplayer", vehicle: r.vehicle, runnerOnline: r.drill && open(r.runner?.ws),
      ...(r.mixed && { managedSolo: true, pilotId: r.drivers.has("ai_1") ? "ai_1" : null }),
      results: r.result ?? previous?.results ?? null,
      ...(steward && { canServePenalties: Boolean(r.penalties),
        activeBulletinCaseId: publicBulletin(r, t) ? r.bulletinCase : null,
        awaitingPitCount: awaitingPitCount(r), autoAdvanceFailed: Boolean(r.autoAdvanceFailed),
        penalties: (r.start ? stewardRows(r) : previous?.penalties) ?? [],
        cases: (r.start ? r.evidence?.rows() : previous?.cases) ?? [] }),
    };
  }
  const recentLog = (r, previous) => (r.log.length ? r.log : previous?.log ?? []).slice(-24);
  function driverSnapshot(r, who, t, log, timingCode) {
    const launch = !who.returnedToPit && r.practiceLaunch?.status(who.id);
    return {
      safetyCar: safetyCarStatus(r, t, who.id),
      ...(launch && { practiceLaunch: { phase: launch.phase, slot: launch.slot,
        slots: ["return-to-grid", "ready"].includes(launch.phase) ? r.practiceLaunch.grid(t, r.drivers.values()) : [] } }),
      log: log.filter(e => e.driver === who.id && e.action !== "sc-suspected-pass").map(({ actor, ...entry }) => entry),
      self: who.id, dq: who.dq, penaltyS: stewardSeconds(who), timingCode,
      pitPenalty: r.penalties?.active(who.id) ?? null,
      ...(r.contactSync && { contactMode: managedContactMode, contactDriving: contactDriving(r, t) }),
      ...(r.timed && { timedStaging: r.timedStaging === "pit" && r.start.grid.indexOf(who.id) >= (r.layout?.pitCapacity ?? 22) ? "grid" : r.timedStaging }),
    };
  }
  function snapshot(r, who = null, steward = false) {
    const t = now(), previous = lastArchive(r), log = recentLog(r, previous);
    const shared = commonSnapshot(r, t, previous, steward);
    return { ...shared, ...(who ? driverSnapshot(r, who, t, log, watchCode(r.event)) : { safetyCar: safetyCarStatus(r, t), log }) };
  }
  function lobbyFrame(r) {
    const players = activeDrivers(r).filter(d => !r.start || assigned(r, d)).map(d => ({
      peerId: d.id, ...d.identity, vehicle: raceCars[r.vehicle].physics, trackId: r.event.preset.trackId, ready: d.ready, isHost: false,
    }));
    // Reconciliation starts the race once the client has measured the server clock.
    return envelope({ type: "lobby", lobby: {
      hostId, settings: settings(r), players, race: r.start, proto: wire.PROTOCOL_VERSION, sim: wire.SIM_VERSION,
    } });
  }
  function lobby(r, ws) { send(ws, lobbyFrame(r)); }
  function announce(r, withLobby = false) {
    if (r.drill) {
      const ws = r.runner?.ws;
      if (open(ws) && ws.bufferedAmount < 96_000) {
        const jobs = r.restart?.stage === "return" ? [...r.drivers.values()].flatMap(d => {
          const job = d.redService;
          return job?.job && (job.state === "pending" || job.state === "active")
            ? [{ driver: d.id, job: job.job, redAt: job.serviceAt, compound: job.compound, repair: job.repair }] : [];
        }) : [];
        const pitPenalties = r.penalties && r.start && !r.book?.final ? eligible(r).flatMap(d => {
          const command = r.penalties.command(d.id);
          return command && lanePenaltyKind(command.kind) && !r.book?.reports[d.id] ? [{ driver: d.id, ...command }] : [];
        }) : [];
        send(ws, { t: "drill", room: { ...snapshot(r), ...(jobs.length && { redServiceJobs: jobs }),
          ...(pitPenalties.length && { pitPenalties }) } });
      }
      return;
    }
    const t = now();
    let prefix, log, timingCode, lobbyPayload;
    function sendDriver(d, ws) {
      if (!d.identity || ws.bufferedAmount >= 96_000) return;
      if (prefix === undefined) {
        const previous = lastArchive(r);
        // All seats receive the same roster, flags and timing. Encode them once
        // per event, leaving private notices and safety-car guidance per seat.
        prefix = '{"t":"pitwall","room":' + JSON.stringify(commonSnapshot(r, t, previous)).slice(0, -1);
        log = recentLog(r, previous);
        timingCode = watchCode(r.event);
      }
      const own = JSON.stringify(driverSnapshot(r, d, t, log, timingCode));
      ws.send(prefix + "," + own.slice(1) + "}");
    }
    each(r, (d, ws) => {
      // Timed start uses a stable, per-seat staging assignment. Provide it before
      // an already-synced native client handles the lobby's start immediately.
      if (r.timed) sendDriver(d, ws);
      if (withLobby && ws.bufferedAmount < 96_000) ws.send(lobbyPayload ??= JSON.stringify(lobbyFrame(r)));
      if (!r.timed) sendDriver(d, ws);
    });
  }
  function announceWithTiming(r) { announce(r); broadcast(r); }
  function publishMarshal(r, serverTime, fields, zones) {
    if (!r.start && r.lastMarshalKey == null) return;
    const key = JSON.stringify(fields) + ":" + zones.map(z => `${z.id}:${z.cause}`).join(",");
    if (key === r.lastMarshalKey && (!fields.panelSignals.length || serverTime - r.lastMarshalAt < 720)) return;
    r.lastMarshalKey = key;
    r.lastMarshalAt = serverTime;
    // One compact event on the existing authenticated socket, without per-seat room snapshots.
    const payload = JSON.stringify({ t: "pitwall-marshal", raceId: r.start?.id ?? null, serverTime, ...fields,
      ...((!r.drill || r.mixed) && { zones }) });
    const deliver = ws => { if (open(ws) && ws.bufferedAmount < 96_000) ws.send(payload); };
    if (r.drill) deliver(r.runner?.ws);
    else each(r, (d, ws) => { if (d.identity && assigned(r, d)) deliver(ws); });
  }
  function timingChanges(value, previous, skip) {
    const fields = Object.create(null), changes = {};
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (skip.has(key) || item === undefined) continue;
      // Keep an immutable comparison for nested timing data. Some arrays
      // in a timing row are mutated by the next telemetry frame.
      const encoded = item != null && typeof item === "object" ? { json: JSON.stringify(item) } : item;
      fields[key] = encoded;
      const last = previous?.[key];
      if (typeof encoded === "object" && encoded !== null ? last?.json !== encoded.json : last !== encoded) changes[key] = item;
    }
    return { fields, changes, removed: !!previous && Object.keys(previous).some(key => !Object.hasOwn(fields, key)) };
  }
  const timingKeysInEnvelope = new Set(["type", "drivers"]);
  const timingRowIdentity = new Set(["id"]);
  function reviseTiming(r, status, wallTime) {
    const previous = r.timingRevision;
    const timingSeq = (previous?.timingSeq ?? 0) + 1;
    const top = timingChanges(status, previous?.fields, timingKeysInEnvelope);
    const order = [], fieldsById = new Map(), rows = [];
    let keyframe = !previous || status.raceId !== previous.fields.raceId ||
      wallTime - previous.keyframeAt >= TIMING_KEYFRAME_MS || top.removed;
    for (const row of status.drivers) {
      const previousFields = previous?.fieldsById.get(row.id);
      const next = timingChanges(row, previousFields, timingRowIdentity);
      order.push(row.id);
      fieldsById.set(row.id, next.fields);
      keyframe ||= !previousFields || next.removed;
      if (Object.keys(next.changes).length) rows.push({ id: row.id, ...next.changes });
    }
    keyframe ||= order.length !== previous?.order.length;
    const reordered = !keyframe && order.some((id, i) => previous.order[i] !== id);
    const patch = keyframe ? null : JSON.stringify({ type: "timing-delta", base: previous.timingSeq,
      timingSeq, changes: top.changes, rows, ...(reordered && { order }) });
    r.timingRevision = { timingSeq, order, fieldsById, fields: top.fields,
      keyframeAt: keyframe ? wallTime : previous.keyframeAt };
    return { timingSeq, base: previous?.timingSeq, patch };
  }
  function broadcast(r, ws) {
    const clients = (ws ? [ws] : [...r.watchers, ...r.timingWatchers])
      .filter(client => open(client) && client.bufferedAmount < 96_000);
    const wallTime = performance.now();
    const runner = !ws && r.drill && r.start && open(r.runner?.ws) && r.runner.ws.bufferedAmount < 16_384 &&
      wallTime - (r.lastRunnerTowerSent ?? -Infinity) >= 116 ? r.runner.ws : null;
    if (!clients.length && !runner) return;
    const t = now(), phase = phaseAt(r, t);
    const rows = timingRows(r, t);
    if (runner) {
      send(runner, { t: "drill-timing", raceId: r.start.id, serverTime: t, lapCount: r.timed ? null : r.event.preset.race.laps,
        rows: rows.map(({ id, position, name, code, carNumber, color, lap, gap, interval, intervalLiveGap, lapDiff, liveGap, tyre, pit, pitTiming, dq, retired, mini }) =>
          ({ id, position, name, code, carNumber, color, lap, gap, interval, intervalLiveGap, lapDiff, liveGap, tyre, pit, pitTiming, dq, retired, bestLapMs: mini?.bestLapMs ?? null })) });
      r.lastRunnerTowerSent = wallTime;
    }
    if (!clients.length) return;
    const lightsOut = r.outAt ?? r.warmup?.lightsOutHostMs;
    const zones = zoneRows(r, t), blue = bluePanels(r, t), mini = raceMiniTrack(r);
    const status = { type: "timing", raceId: r.start?.id ?? null, phase, flag: r.flag, vsc: vscState(r),
      ...marshalFields(r, t, phase, zones, blue, mini), safetyCar: safetyCarStatus(r, t), zones, bluePanels: blue,
      restartStage: r.restart?.stage ?? null, restartArmed: r.restart?.stage === "lights" || Number.isFinite(r.restart?.armedAt),
      restartMethod: r.restart?.method ?? null, serverTime: t, bulletin: publicBulletin(r, t),
      restartLightsStartHostMs: r.restart?.lightsStartHostMs ?? null, restartLightsOutHostMs: r.restart?.lightsOutHostMs ?? null,
      warmupStage: r.warmup?.stage ?? null, warmupReleaseAt: r.warmup?.releaseAt ?? null,
      warmupLightsStartHostMs: r.warmup?.lightsStartHostMs ?? null, warmupLightsOutHostMs: r.warmup?.lightsOutHostMs ?? null,
      elapsedMs: elapsed(r, t), startsInMs: phase === "grid" && lightsOut != null ? Math.max(0, lightsOut - t) : null,
      ...sessionFields(r, t), vehicle: r.vehicle,
      lapCount: r.timed ? null : r.event.preset.race.laps, miniLayout: mini?.groups ?? [],
      drivers: rows.map(row => ({ ...row, ...vscDriverFields(r, r.drivers.get(row.id), t),
        ...redPaceFields(r, r.drivers.get(row.id), t), blueFlag: blueStatus(r, r.drivers.get(row.id), t) })) };
    const canPatch = !ws && clients.some(client => client.compactTiming);
    const revision = canPatch ? reviseTiming(r, status, wallTime) : null;
    let full, compactFull;
    for (const client of clients) {
      if (!client.compactTiming || !revision) {
        client.send(full ??= JSON.stringify(status));
        // A bootstrap is current but is not the shared patch base.
        client.timingBase = null;
      } else {
        const { timingSeq, base, patch } = revision;
        if (patch && client.timingBase === base) client.send(patch);
        else client.send(compactFull ??= JSON.stringify({ ...status, timingSeq }));
        // When a socket cannot accept a send, its base stays on the last
        // frame it got. Catch it up with a complete frame on the next send.
        client.timingBase = timingSeq;
      }
    }
    if (!ws) r.lastTimingSent = wallTime;
  }
  every(() => {
    const r = room;
    if (!r?.watchers.size) return;
    try {
      const clients = [...r.watchers].filter(ws => open(ws) && ws.bufferedAmount < 40_000);
      if (!clients.length) return;
      const bytes = encodeView(wire, r, now());
      if (bytes) for (const ws of clients) ws.send(bytes);
    } catch { /* Skip invalid frames without interrupting official scoring. */ }
  }, VIEW_FRAME_MS);

  function installViewer(r, ws, timingOnly, compact) {
    const subscribers = timingOnly ? r.timingWatchers : r.watchers;
    const first = !r.watchers.size;
    subscribers.add(ws);
    ws.compactTiming = compact;
    if (!timingOnly) r.viewKeyframe = true;
    ws.lastSeen = ws.lastPing = now();
    ws.on("pong", () => { ws.lastSeen = now(); });
    ws.on("message", () => ws.close(1008, "Read-only feed"));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      subscribers.delete(ws);
      if (!timingOnly && room === r && !r.watchers.size && r.drill) announce(r);
    });
    if (!timingOnly && first && r.drill) announce(r);
    broadcast(r, ws);
  }
  const timedOrder = r => [...r.drivers.values()].filter(d => d.identity && assigned(r, d) &&
    !d.dq && Number.isFinite(d.miniTiming?.bestLapMs)).sort(compareTimedDrivers);
  function classifyTimed(r) {
    const { sessionType, segment } = r.event.preset;
    let position = 0;
    const rows = [...r.drivers.values()].filter(d => d.identity && assigned(r, d)).sort(compareTimedDrivers).map(d => {
      const bestLapMs = !d.dq ? d.miniTiming?.bestLapMs ?? null : null;
      return { peer: d.id, ...d.identity, position: bestLapMs === null ? null : ++position,
        timeS: bestLapMs === null ? null : bestLapMs / 1000, bestLapMs, penaltyS: 0,
        laps: !d.dq ? d.miniTiming?.validLaps ?? 0 : 0, dq: d.dq, dnf: !!d.retired && bestLapMs === null,
        ...(d.practiceGridDrop && { practiceGridDrop: d.practiceGridDrop }),
        ...(r.qualifying && { entrantId: qualifying.entrant(d, r.event.preset), attempt: d.qualifyingAttempt ?? "pit",
          bestLapAt: !d.dq ? d.miniTiming?.bestLapAt ?? null : null }) };
    });
    return { type: "timed-result", id: r.start.id, sessionType, segment, final: r.book.final, rows };
  }
  function classify(r) {
    if (r.timed) return classifyTimed(r);
    if (r.redResult) {
      const { lap, redLap, result } = r.redResult;
      const known = result?.rows ?? [];
      const ordered = [...known, ...r.start.grid.filter(id => !known.some(row => row.id === id)).map(id => ({ id, lap: 0, timeS: null }))];
      return { type: "result", id: r.start.id, final: true,
        classificationBasis: { kind: lap ? "red-countback" : "no-result", lap, redLap, at: result?.at ?? null },
        rows: !lap ? [] : ordered.map(sample => {
          const d = r.drivers.get(sample.id);
          const classified = !d.dq && sample.timeS !== null && sample.lap >= Math.max(1, Math.floor(lap * .9));
          return { peer: d.id, ...d.identity, grid: r.start.grid.indexOf(d.id) + 1, laps: sample.lap, dq: d.dq,
            dnf: !d.dq && !classified, timeS: classified ? sample.timeS + stewardSeconds(d) : null,
            bestLapMs: null, penaltyS: stewardSeconds(d), ...(tyreRule(r) && { tyreUse: tyreUseStatus(d, tyreRule(r), true) }) };
        }).sort((a,b) => Number(!!a.dq) - Number(!!b.dq) || Number(a.dnf) - Number(b.dnf))
          .map((row, i) => ({ ...row, position: i + 1 })) };
    }
    const reports = Object.fromEntries(Object.entries(r.book.reports).flatMap(([peer, report]) => {
      const d = r.drivers.get(peer);
      return d.dq ? [] : [[peer, { ...report, penaltyS: Math.min(600, report.penaltyS + stewardSeconds(d)) }]];
    }));
    const result = wire.resultMessage({ ...r.book, reports }, peer => r.drivers.get(peer)?.progress);
    // Preserve the game's ordering for classified cars. DSQ is distinct from DNF, and follows all eligible cars.
    result.rows = result.rows.map(row => {
      const d = r.drivers.get(row.peer), { name, code, carNumber } = d.identity;
      return { ...row, name, code, ...(carNumber != null && { carNumber }), ...(d.dq && { dq: true, dnf: false, timeS: null }),
        ...(r.trackDiscipline && { trackLimits: trackStatus(r, d) }),
        ...(requiredPitStops(r) > 0 && { requiredPitStops: requiredPitStops(r), completedPitStops: completedPitStops(d),
          pitStopPenaltyS: d.pitStopPenaltyS ?? 0 }),
        ...(tyreRule(r) && { tyreUse: tyreUseStatus(d, tyreRule(r), !!r.book.final || !!r.book.reports[d.id]) }),
        ...(row.timeS === null && { penaltyS: stewardSeconds(d) }) };
    }).sort((a, b) => Number(!!a.dq) - Number(!!b.dq)).map((row, i) => ({ ...row, position: i + 1 }));
    return result;
  }
  function postResult(r) {
    r.result = classify(r);
    if (!r.timed) each(r, (_, ws) => send(ws, envelope(r.result)));
  }
  function record(r, action, actor, extra = {}) {
    const entry = { at: now(), action, actor: clean(actor, 80) || "Race Control", ...extra };
    r.log.push(entry);
    if (r.log.length > MAX_LOG) r.log.shift();
  }
  function publicBulletin(r, t) {
    return r.bulletin && r.bulletin.expiresAt > t ? r.bulletin : null;
  }
  function changeBulletin(r, input, actor, t) {
    const clear = input.action === "live-bulletin-clear";
    const current = publicBulletin(r, t);
    let bulletin = null;
    if (clear) {
      if (!current) throw invalid(409, "当前没有公开调查通告。");
    } else {
      if (current && r.bulletinCase === input.caseId) throw invalid(409, "这条调查通告正在显示。");
      const item = r.evidence?.rows().find(row => row.id === input.caseId);
      if (!item) throw invalid(400, "请选择本场比赛的一条调查线索。");
      const involved = item.drivers.map(sample => clean(r.drivers.get(sample.id)?.identity?.name, 35));
      if (involved.length !== 2 || involved.some(name => !name)) throw invalid(409, "这条线索的车手身份需要先确认。");
      const flags = { vsc: "VSC（全场）", sc: "安全车（全场）", red: "红旗（全场）", formation: "重启编队" };
      const scope = /^MS\d{2,3}$/.test(item.zone ?? "") ? `${item.zone} 区段` : flags[item.flag] ?? "赛道事件";
      bulletin = { id: nonce(), kind: "investigation", text: `调查中 · ${scope} · ${involved.join(" / ")}`,
        startedAt: t, expiresAt: t + PUBLIC_BULLETIN_MS };
    }
    const log = r.log.slice();
    record(r, clear ? "investigation-bulletin-clear" : "investigation-bulletin", actor, { reason: (bulletin ?? current).text });
    try { save(r); } catch (error) {
      r.log.splice(0, r.log.length, ...log);
      throw error;
    }
    r.bulletin = bulletin;
    r.bulletinCase = bulletin ? input.caseId : null;
    r.sequence++;
    announceWithTiming(r);
  }
  function save(r) {
    if (r.timed && !r.book?.final) return;
    const entry = { mode: r.event.preset.mode, vehicle: r.vehicle, code: r.event.code, at: now(), raceId: r.start?.id ?? null, log: r.log,
      ...(r.timed && { sessionType: r.event.preset.sessionType, segment: r.event.preset.segment }),
      ...(r.event.preset.qualifyingSeries && { sessionType: r.event.preset.sessionType,
        qualifyingSeries: r.event.preset.qualifyingSeries, trackId: r.event.preset.trackId }),
      ...(r.penalties && { penalties: stewardRows(r) }),
      ...(r.evidence && { cases: r.evidence.rows() }),
      results: r.book?.final ? r.result : lastArchive(r)?.results ?? null };
    persist(entry, r.drivers);
    archives[scopedArchiveKey(entry)] = entry;
  }
  function applySanction(r, d, kind, reason, t, actor) {
    const penalty = { id: nonce(), driver: d.id, name: d.identity.name, kind, reason, at: t };
    const before = [d.penaltyS, d.dq, d.retired, d.drillLanePenaltyS];
    const log = r.log.slice();
    const leaderLaps = Math.max(0, ...eligible(r).map(car => car.progress?.laps ?? 0));
    const service = (!r.drill || lanePenaltyKind(kind)) && r.penalties?.issue(penalty, {
      remainingLaps: Math.max(0, r.start.laps - leaderLaps),
      finished: Number.isFinite(r.book.firstFinishMs) || r.book.final });
    if (r.drill && service) d.drillLanePenaltyS = r.penalties.seconds(d.id);
    else d.penaltyS = service ? r.penalties.seconds(d.id) : d.penaltyS + (kind === "plus5" ? 5 : kind === "plus10" ? 10 : 0);
    d.dq = kind === "dq";
    if (kind === "retire") d.retired = true;
    r.sanctions.push(penalty);
    r.sequence++;
    record(r, kind, actor, penalty);
    try { save(r); } catch (error) {
      [d.penaltyS, d.dq, d.retired, d.drillLanePenaltyS] = before;
      if (service) r.penalties.remove(service.id);
      r.sanctions.pop();
      r.log.splice(0, r.log.length, ...log);
      r.sequence--;
      throw error;
    }
    if (d.dq || d.retired) {
      r.lineLedger?.close(d.id, true);
      r.penalties?.finish(d.id, { retired: true });
      r.evidence?.forget(d.id);
    }
  }
  function publishPenaltyChanges(r, d, changes, publish = true) {
    if (!changes.length) return;
    if (r.drill) d.drillLanePenaltyS = r.penalties.seconds(d.id);
    else d.penaltyS = r.penalties.seconds(d.id);
    for (const row of changes) if (row.status === "served" || row.status === "overdue") {
      record(r, row.status === "served" ? "penalty-served" : "penalty-overdue", "赛控系统",
        { driver: d.id, name: d.identity.name, kind: row.kind, penaltyId: row.id });
    }
    r.sequence++;
    if (publish) { postResult(r); announce(r); }
  }
  function observeDrillPenalty(r, d, t, workActive) {
    if (d.motion?.t !== t || !r.penalties?.needsObservation(d.id) ||
        !inRace(r, d) || r.book.reports[d.id]) return false;
    const changes = r.penalties.observe(d.id, { layout: r.layout, index: r.start.grid.indexOf(d.id), motion: d.motion,
      flag: effectiveFlag(r), held: held(r), onRoad: onContactSurface(r.layout, d.motion),
      workActive: typeof workActive === "boolean" ? workActive : undefined });
    publishPenaltyChanges(r, d, changes, false);
    return changes.length > 0;
  }
  function neutralPaceSample(r, d, t) {
    if (d.retired || r.book.reports[d.id]) return;
    const red = redPaceStartedAt(r) !== null;
    const run = r.vsc ? vscSample(r, d, wire) : red ? redPaceSample(r, d, wire) : null;
    if (run?.paceVerdict !== "pending" || r.timed || r.book.final || !inRace(r, d) ||
        (r.vsc?.greenAt != null && t >= r.vsc.greenAt) || r.sanctions.length >= 60) return;
    const reason = red ? (r.flag === "formation" ? "红旗恢复编队期间持续超出参考配速，Delta 为负。"
      : "红旗返回维修区期间持续超出参考配速，Delta 为负。")
      : "虚拟安全车期间持续超出参考配速，Delta 为负。";
    try {
      applySanction(r, d, "plus5", reason, t, "自动裁判");
      if (!red && r.vsc) {
        record(r, "vsc-pace-location", "赛控系统", { driver: d.id, sector: d.motion?.sector ?? null,
          trackS: Number.isFinite(d.motion?.s) ? Math.round(d.motion.s) : null,
          crossing: d.vscCrossing?.startedAt === r.vsc.startedAt ? d.vscCrossing.gate : null });
      }
      run.paceVerdict = "issued";
    } catch { return; /* Retry on another frame if persistence recovers in this period. */ }
    postResult(r);
    announce(r);
  }
  function seal(r, actor) {
    const previous = { result: r.result, resumeAt: r.resumeAt, flag: r.flag, vsc: r.vsc, sc: r.sc, redAt: r.redAt, neutralMs: r.neutralMs, redResult: r.redResult };
    if (!r.drill && !r.timed && r.restart?.countback) {
      if (!r.restart.countback.available) throw invalid(409, r.restart.countback.reason);
      r.redResult = r.restart.countback;
    }
    if (!r.timed && r.trackDiscipline) for (const d of r.drivers.values()) flushTrackDecisions(r, d, now());
    r.book.final = true;
    r.sequence++;
    r.endedAt = now();
    r.resumeAt = null;
    if (r.vsc) { r.vsc = null; r.flag = "green"; }
    if (r.sc?.phase !== "finish" && r.sc) { r.sc = null; r.flag = "green"; }
    record(r, "finish", actor);
    try {
      r.result = classify(r);
      save(r);
    } catch (error) {
      r.book.final = false;
      Object.assign(r, previous);
      r.endedAt = null;
      r.sequence--;
      r.log.pop();
      throw error;
    }
    postResult(r);
    announce(r);
  }
  function advanceTimed(r, t) {
    if (r.book?.final || !r.start || t < r.outAt || remainingMs(r, t) > 0) return;
    const practice = r.event.preset.sessionType === "practice";
    const closesAt = durationMs(r);
    if (!r.timedFinish) {
      const pending = new Map(eligible(r).filter(d => d.motion && t - d.motion.t <= freshMs && (
        practice ? onContactSurface(r.layout, d.motion) :
          !d.miniTiming?.invalidLap && d.miniTiming?.lapStart != null && d.miniTiming.lapStart < closesAt
      )).map(d => [d.id, d.miniTiming?.lapStart ?? null]));
      r.timedFinish = { pending, at: t };
      const deadline = r.outAt + r.neutralMs + closesAt;
      for (const d of eligible(r)) {
        d.timedReturn = beginPracticeReturn(onContactSurface(r.layout, d.motion) ? d.motion : null, deadline);
        r.practiceLaunch?.begin(d.id, d.motion, deadline);
        if (!pending.has(d.id)) {
          d.timedDone = true;
          if (r.drill && practice) d.practiceDirectReturn = true;
        }
      }
      r.sequence++;
      record(r, "chequered", "计时结束");
      announceWithTiming(r);
    }
    const { pending, at } = r.timedFinish;
    let doneChanged = false;
    for (const [id, flyingSince] of pending) {
      const d = r.drivers.get(id), mini = d.miniTiming;
      const lostOrDone = d.dq || d.retired || t - d.motion.t > TIMED_LOST_CONTACT_MS || t - at >= TIMED_FINISH_GRACE_MS;
      const practiceDone = practice && (d.motion.pit != null || Number.isFinite(mini?.lastCrossAt) && mini.lastCrossAt >= closesAt);
      const crossed = !practice && mini?.lastCrossAt != null && mini.lastLapStart === flyingSince;
      const enteredBeforeDeadline = crossed && mini.lapStart !== null && mini.lapStart < closesAt;
      if (lostOrDone || practiceDone || !practice && (mini?.invalidLap || crossed && !enteredBeforeDeadline)) {
        pending.delete(id);
        d.timedDone = true;
        if (r.drill && practice && (lostOrDone || d.motion?.pit != null) &&
            r.practiceLaunch?.status(id)?.phase === "awaiting-finish") d.practiceDirectReturn = true;
        doneChanged = true;
      } else if (enteredBeforeDeadline) pending.set(id, mini.lapStart);
    }
    if (!pending.size) seal(r, "计时场次自动结算");
    else if (doneChanged) { r.sequence++; announceWithTiming(r); }
  }
  function resumeRace(r, t, actor) {
    const method = r.restart.method ?? "rolling";
    r.lastRestartMethod = method;
    r.neutralMs += t - r.redAt;
    r.redAt = r.resumeAt = r.restart = null;
    r.restartEpoch++;
    r.flag = "green";
    r.sequence++;
    r.zones.clear();
    record(r, "restart-green", actor, { restartMethod: method });
    const clock = elapsed(r, t);
    let countedFinish = false;
    for (const d of eligible(r)) {
      if (d.neutralLap?.laps >= r.start.laps && d.neutralLap.credits > 0) {
        const finish = { id: r.start.id, timeS: clock / 1000, laps: r.start.laps,
          bestLapMs: d.miniTiming?.bestLapMs ?? null, penaltyS: d.basePenaltyBeforeHold ?? 0 };
        if (storeRaceFinish(r, d, finish, clock)) countedFinish = true;
      }
    }
    if (countedFinish) postResult(r);
  }
    // A stopped car with repairable damage is put back at the pit entry rather than holding up the field.
  function recoveryOpen(r, t, phase) {
    return phase === "racing" && r.flag === "green" && !r.sc && !r.vsc && !r.restart && !r.warmup &&
      !held(r) && !r.book?.final && r.outAt != null && elapsed(r, t) >= 45_000 &&
      (!r.timed || !r.timedFinish && remainingMs(r, t) > 0);
  }

  function autoResetStoppedCars(r, t, phase) {
    const rules = r.event.preset.autoReset ?? defaultRecovery;
    const active = rules.enabled && recoveryOpen(r, t, phase);
    let changed = false, issued = false;
    for (const d of r.drivers.values()) {
      if (!active || !d.motion || d.motion.speed > 3 || !(d.progress?.distM > 150) ||
          !inRace(r, d) || r.book.reports[d.id] || !open(r.drill ? r.runner?.ws : d.ws) ||
          r.penalties?.active(d.id)?.crewBlocked) {
        if (d.tow || d.stopped) { resetRecovery(d); changed = true; }
        continue;
      }
      const box = r.layout?.serviceBoxes?.[r.start.grid.indexOf(d.id)];
      const allowed = box && !inServiceBox(box, d.motion.pos) && inPit(r.layout, d.motion.pos, d.motion.s, true) == null &&
        ![...r.drivers.values()].some(other => other !== d && other.motion && t - other.motion.t <= freshMs &&
          inServiceBox(box, other.motion.pos));
      const prior = d.stopped?.since ?? d.tow?.until;
      if (!observeRecovery(d, t, rules, allowed)) {
        if (prior !== (d.stopped?.since ?? d.tow?.until)) changed = true;
        continue;
      }
      issued = true;
      record(r, "auto-reset", "赛控系统", { driver: d.id, name: d.identity.name, s: d.tow.from,
        damageRisk: Math.round(d.damageRisk * 100) / 100, reason: `停车 ${rules.holdS} 秒，安排救援至本车车位。` });
    }
    if (issued) { r.sequence++; announceWithTiming(r); }
    else if (changed) announce(r);
  }

  function confirmRecovery(r, d, t, clock) {
    const m = d.motion, tow = d.tow;
    if (!tow || t > tow.until || !recoveryOpen(r, t, phaseAt(r, t)) || m?.t !== t || m.speed > 4 ||
        !inServiceBox(r.layout.serviceBoxes[r.start.grid.indexOf(d.id)], m.pos)) return false;
    resetRecovery(d);
    // Lose the interrupted part of the lap, without crossing a timing gate or earning a pit visit.
    const distance = tow.laps * r.length + (m.s > r.length / 2 ? m.s - r.length : m.s);
    d.progress = { clock, distM: distance, laps: tow.laps };
    if (r.timed) d.timedPath = { s: m.s, t, pos: m.pos, distance };
    if (d.miniTiming) { d.miniTiming.invalidLap = true; if (d.miniTiming.prev) d.miniTiming.prev.on = false; }
    d.pitService = { completed: completedPitStops(d) };
    d.limitMotion = d.bluePose = d.neutralLap = null;
    d.limitExitProtected = d.limitPitSeen = Boolean(r.trackDiscipline);
    d.limitPace?.reset();
    record(r, "recovery-complete", "赛控系统", { driver: d.id, name: d.identity.name, s: Math.round(m.s),
      reason: "已回到本车车位，本次救援不抵扣强制进站。" });
    announce(r);
    return true;
  }

  function tick(r, t = now()) {
    const phase = phaseAt(r, t);
    if (phase !== r.seenPhase) { r.seenPhase = phase; announce(r); }
    autoResetStoppedCars(r, t, phase);
    if (r.timed) { if (phase === "racing") advanceTimed(r, t); return; }
    if (r.restart) for (const d of r.drivers.values()) {
      if (d.redService?.state !== "active" && d.redService?.state !== "pending") continue;
      if (phase !== "racing" || r.restart.stage !== "return" || !inRace(r, d) || !parkedForRedService(r, d, t))
        cancelRedService(d);
      else if (d.redService.state === "pending" && t - d.redService.issuedAt > 4000) cancelRedService(d);
    }
    if (r.sc && (phase === "racing" || r.sc.phase === "finish")) {
      const awaitingEntry = phase === "racing" && r.sc.phase === "in-this-lap" && r.sc.atPit == null;
      const changes = tickSafetyCar(r, t);
      if (awaitingEntry && r.sc?.atPit != null && r.sc.phase !== "finish") {
        r.allGreenUntil = r.sc.atPit + allGreenDurationMs;
        changes.push({ action: "sc-pit-entry-green", until: r.allGreenUntil });
      }
      if (changes.length) {
        for (const change of changes) {
          if (typeof change === "string") record(r, change, "赛控系统");
          else {
            const { action, ...evidence } = change;
            record(r, action, "赛控系统", evidence);
          }
        }
        r.sequence++;
        announceWithTiming(r);
      }
    }
    if (phase === "racing" && r.vsc?.phase === "ending" && t >= r.vsc.greenAt) {
      r.allGreenUntil = r.vsc.greenAt + allGreenDurationMs;
      r.vsc = null;
      r.flag = "green";
      r.sequence++;
      record(r, "vsc-green", "虚拟安全车解除");
      announceWithTiming(r);
    }
    if (phase === "grid" && r.warmup?.stage === "hold" && r.warmup.releaseAt <= t) {
      r.warmup.stage = "lap";
      // Samples accepted while the grid was locked are not warmup incidents.
      for (const d of r.drivers.values()) d.marshalImpactAt = null;
      r.sequence++;
      record(r, "warmup-green", "暖胎圈绿灯");
      announce(r);
    }
    if (phase === "grid" && r.warmup?.stage === "lights") {
      const cars = eligible(r), rows = warmupRows(r, cars, t);
      if (!restartLinked(r, cars) || !warmupRunnerReady(r, t) || !standingReady(rows) || gridKey(rows) !== r.warmup.armedGrid) {
        r.warmup.stage = "lap";
        r.warmup.lightsStartHostMs = r.warmup.lightsOutHostMs = r.warmup.armedGrid = null;
        r.sequence++;
        r.panelAbort = { race: r.start.id, at: t };
        record(r, "warmup-lights-abort", "发车位需要重新确认");
        announce(r);
      } else if (r.warmup.lightsOutHostMs <= t) {
        r.outAt = r.warmup.lightsOutHostMs;
        if (r.drill) r.drillWarmupLaunched = true;
        else r.lineLedger = createRaceLineLedger(r.layout, r.start.grid, leagueSafetyCarLines(r.layout));
        r.warmup = null;
        r.sequence++;
        r.seenPhase = "racing";
        record(r, "warmup-start", "五盏红灯熄灭");
        announce(r);
      }
    }
    if (phase === "racing" && r.restart?.stage === "countdown") {
      if (!restartState(r, t).canRelease) {
        r.restart.stage = "return"; r.resumeAt = null; r.sequence++; announceWithTiming(r);
      } else if (r.resumeAt <= t) {
        r.restart.formationAt = r.resumeAt;
        r.restart.stage = "formation"; r.flag = "formation"; r.resumeAt = null; r.sequence++; announceWithTiming(r);
      }
    }
    if (phase === "racing" && r.restart?.stage === "formation" && r.restart.method === "rolling" && Number.isFinite(r.restart.armedAt)) {
      const state = restartState(r, t);
      const lead = state.drivers.find(d => d.order === 1);
      const gateAt = r.drivers.get(lead?.id)?.neutralLap?.lastOnTrackForwardGateAt;
      if (Number.isFinite(gateAt) && gateAt > (r.restart.checkedGateAt ?? r.restart.armedAt) && t - gateAt <= freshMs) {
        r.restart.checkedGateAt = gateAt;
        if (state.canGreen) {
          resumeRace(r, t, "裁判放行 · 领跑车过线");
        } else {
          const reason = rollingBlocker(restartLinked(r, eligible(r)), state.drivers) ?? "未能核实计时线处的完整编队";
          r.restart.rollingHeld = { reason, at: t };
          record(r, "restart-green-held", "赛控系统", { reason, restartMethod: "rolling" });
          r.sequence++;
        }
        announceWithTiming(r);
      }
    }
    if (phase === "racing" && r.restart?.stage === "lights") {
      const cars = eligible(r), rows = restartRows(r, cars, t);
      const linked = r.drill ? open(r.runner?.ws) : cars.every(d => open(d.ws));
      if (!linked || !standingReady(rows) || gridKey(rows) !== r.restart.armedGrid) {
        r.restart.stage = "formation";
        r.restart.lightsStartHostMs = r.restart.lightsOutHostMs = r.restart.armedGrid = null;
        r.sequence++;
        r.panelAbort = { race: r.start.id, at: t };
        record(r, "restart-lights-abort", "发车位需要重新确认", { restartMethod: "standing" });
        announce(r);
      } else if (r.restart.lightsOutHostMs <= t) {
        resumeRace(r, t, "五盏红灯熄灭");
        announceWithTiming(r);
      }
    }
    if (phase === "racing" && !held(r) && r.book) {
      const raceMs = elapsed(r, t);
      const done = r.start.grid.every(id => r.book.reports[id] || r.drivers.get(id).dq || r.drivers.get(id).retired);
      if (done || (r.book.firstFinishMs !== null && raceMs >= r.book.firstFinishMs + wire.RESULT_CLOSE_MS)) seal(r, "自动结算");
    }
  }
  every(() => {
    try {
      let r = roomFor();
      if (r) tick(r);
      const t = now();
      if (r?.drill && r.timed && r.book?.final) {
        // A steward can close a session before the timer runs out. The deadline
        // must still use the fixed finish time and must never park a human.
        const deadline = r.endedAt + DRILL_PARK_GRACE_MS;
        if (t >= deadline) {
          const late = eligible(r).filter(d => !d.pilot && !d.returnedToPit &&
            t - (d.returnProgress?.at ?? r.endedAt) >= DRILL_PARK_GRACE_MS);
          if (late.length) {
            for (const d of late) { d.returnedToPit = true; d.practiceDirectReturn = true; }
            r.sequence++;
            record(r, "ai-park-timeout", "计时结束", { reason: `等待 AI 回站超时，已结束 ${late.length} 辆 AI 赛车本节行驶。` });
            announce(r);
          }
        }
      }
      if (r?.timed && r.book?.final && r.event.preset.qualifyingSeries && !awaitingPitCount(r) &&
          performance.now() >= (r.autoAdvanceRetryAt ?? 0)) {
        try { if (qualifying?.openNextLobby?.(r.event, r.start.id)) r = roomFor(); }
        catch { r.autoAdvanceFailed = true; r.autoAdvanceRetryAt = performance.now() + 2000; }
      }
      if (r && (hasViewers(r) || r.start)) {
        if (r.bulletin && !publicBulletin(r, t)) {
          r.bulletin = r.bulletinCase = null;
          r.sequence++;
          announceWithTiming(r);
        }
        const zones = zoneRows(r, t);
        const zoneKey = zones.map(z => `${z.id}:${z.flag}:${z.cause}`).join(",");
        const changed = zoneKey !== r.zoneKey;
        r.zoneKey = zoneKey;
        const pitPenaltyActive = r.drill && r.penalties && r.start && !r.book?.final &&
          eligible(r).some(d => !r.book.reports[d.id] && r.penalties.active(d.id));
        let trackNoticeExpired = false;
        if (r.trackDiscipline) for (const d of r.drivers.values()) {
          if (!d.lastLimitMessage || t - d.lastLimitAt <= TRACK_LIMIT_NOTICE_MS) continue;
          d.lastLimitMessage = d.lastLimitNotice = undefined;
          trackNoticeExpired = true;
        }
        if (r.restart || r.warmup || changed || pitPenaltyActive || trackNoticeExpired || (r.timed && r.start && (!r.book.final || r.flag === "red" || r.practiceLaunch ||
          r.drill && eligible(r).some(d => !d.returnedToPit)))) announce(r);
        for (const ws of [...r.watchers, ...r.timingWatchers]) {
          if (t - ws.lastSeen > 18_000) ws.terminate();
          else if (open(ws) && t - ws.lastPing >= 5000) { ws.lastPing = t; ws.ping(); }
        }
      }
      for (const ws of connections) {
        if (t - ws.lastSeen > (ws.identified ? 22_000 : 8000)) ws.terminate();
        else if (open(ws) && t - ws.lastPing >= 5000) { ws.lastPing = t; ws.ping(); }
      }
    } catch { /* Keep the race up if durable storage is temporarily unavailable. */ }
  }, 500);
  every(() => {
    const r = room;
    if (!r?.vsc) return;
    try {
      tick(r);
      if (!r.vsc) return;
      announce(r);
    } catch { /* A temporary score archive error must not stop the control timer. */ }
  }, VSC_STATUS_MS);
  every(() => {
    const r = room;
    if (!r?.sc || (r.book?.final && r.sc.route === "parked")) return;
    try {
      const t = now();
      tick(r, t);
      if (r.sc && t - (r.sc.lastAnnounced ?? -Infinity) >= (r.drill ? SC_CONTROL_MS : SC_CONTROL_MS * 2)) {
        r.sc.lastAnnounced = t;
        announce(r);
      }
    } catch { /* Keep control connected through a transient data error. */ }
  }, SC_CONTROL_MS);
  function paceScope(r, t) {
    if (!r.start || (!r.timed && r.book?.final)) return null;
    if (r.flag === "vsc" && r.vsc && (r.vsc.greenAt == null || t < r.vsc.greenAt))
      return { flag: "vsc", startedAt: r.vsc.startedAt };
    const redAt = redPaceStartedAt(r);
    if (redAt !== null) return { flag: r.flag, startedAt: redAt };
    return r.flag === "sc" && r.sc ? { flag: "sc", startedAt: r.safetyCarEpoch } : null;
  }
  every(() => {
    const r = room;
    if (!r) return;
    try {
      const t = now();
      const passiveNow = performance.now();
      if (r.start && passiveNow - (r.marshalCheckedAt ?? -Infinity) >= NORMAL_TIMING_STATUS_MS - 4) {
        r.marshalCheckedAt = passiveNow;
        const zones = zoneRows(r, t);
        publishMarshal(r, t, marshalFields(r, t, phaseAt(r, t), zones), zones);
      }
      if (!hasViewers(r) && !(r.drill && open(r.runner?.ws))) return;
      const active = r.start && (!r.book?.final || (r.timed && r.flag === "red"));
      const interval = active ? (paceScope(r, t) ? TIMING_STATUS_MS : NORMAL_TIMING_STATUS_MS) - 4 : IDLE_TIMING_STATUS_MS;
      if (performance.now() - (r.lastTimingSent ?? -Infinity) >= interval) broadcast(r);
    } catch { /* Retain timing connections through a transient data error. */ }
  }, TIMING_STATUS_MS);
  every(() => {
    const r = room, t = now();
    if (!r?.blueFlags || !r.start) return;
    const active = blueActive(r, t);
    const unsafe = active ? new Set(zoneRows(r, t).map(z => z.id)) : null;
    const rows = active ? eligible(r).flatMap(d => {
      const p = d.bluePose;
      return p && !unsafe.has(p.minisector) ? [p] : [];
    }) : [];
    try {
      const penalties = r.blueFlags.update(t, rows, { enabled: active });
      if (penalties.length) (r.pendingBlue ??= []).push(...penalties);
      let applied = false;
      while (r.pendingBlue?.length && !r.book.final) {
        const { id, peer } = r.pendingBlue[0];
        const d = r.drivers.get(id), car = r.drivers.get(peer);
        if (inRace(r, d)) {
          applySanction(r, d, "plus5", `蓝旗期间经过 5 个微分段仍未让 ${car?.identity?.name ?? "套圈车"} 通过。`, t, "自动裁判");
          applied = true;
        }
        r.pendingBlue.shift();
      }
      const state = [...r.drivers.keys()].flatMap(id => {
        const b = r.blueFlags.status(id);
        return b ? [`${id}:${b.peer}:${b.role}:${b.passedGates}`] : [];
      }).join("|");
      if (applied) postResult(r);
      if (applied || state !== (r.blueKey ?? "") || (state && t - (r.blueSentAt ?? 0) >= 400)) {
        r.blueKey = state;
        r.blueSentAt = t;
        announceWithTiming(r);
      }
    } catch { /* Pending official penalties will retry on the next update. */ }
  }, 120);
  every(() => {
    const r = room;
    const at = now(), scope = r && paceScope(r, at);
    if (!scope) return;
    try {
      const { flag } = scope;
      const frame = { raceId: r.start.id, ...scope, at };
      const row = d => {
        if (flag === "sc") return { deltaS: safetyCarDelta(r, d, at), targetKmh: null, pit: d.motion?.pit != null };
        if (flag === "vsc") {
          const { vscDeltaS: deltaS, vscTargetKmh: targetKmh, vscPit: pit } = vscDriverFields(r, d, at);
          return { deltaS, targetKmh, pit };
        }
        const { redDeltaS: deltaS, redTargetKmh: targetKmh, redPit: pit } = redPaceFields(r, d, at);
        return { deltaS, targetKmh, pit };
      };
      if (r.drill) {
        const ws = r.runner?.ws;
        if (open(ws) && ws.bufferedAmount < 32_000) send(ws, { t: "pitwall-pace-grid", ...frame,
          rows: eligible(r).filter(d => !r.book?.reports?.[d.id]).map(d => ({ id: d.id, ...row(d) })) });
        return;
      }
      each(r, (d, ws) => {
        if (ws.bufferedAmount >= 32_000 || !d.identity || !inRace(r, d) || r.book?.reports?.[d.id]) return;
        send(ws, { t: "pitwall-pace", ...frame, ...row(d) });
      });
    } catch { /* The next tick samples the latest state without queuing missed frames. */ }
  }, DRIVER_PACE_MS);
  every(() => {
    const r = room, at = now();
    if (!r?.start || r.drill || (!r.sc && !r.scPoseWasLive) || at <= (r.scPoseLastSentAt ?? -Infinity)) return;
    const clients = [];
    each(r, (d, ws) => { if (inRace(r, d) && d.identity && ws.bufferedAmount < 32_000) clients.push([d, ws]); });
    if (!clients.length) return;
    try {
      const pose = contactDriving(r, at) ? refreshSafetyCarPose(r, at) : null;
      if (!pose && !r.scPoseWasLive) return;
      const epoch = r.safetyCarEpoch;
      r.scPoseWasLive = !!pose;
      r.scPoseLastSentAt = at;
      const payload = JSON.stringify({ t: "pitwall-sc-pose", raceId: r.start.id, epoch, at, pose });
      for (const [d, ws] of clients) {
        ws.send(payload);
        if (!pose) { d.scPoseSent = []; d.scPoseAck = null; r.scContact?.forget(d.id); continue; }
        const recent = d.scPoseSent ??= [];
        recent.push({ at, epoch, pose });
        while (recent.length > SC_POSE_STAMPS || at - recent[0].at > SC_POSE_ACK_MS) recent.shift();
      }
    } catch { /* Never replay an old body pose after a transport interruption. */ }
  }, VIEW_FRAME_MS);

  function acceptFinish(r, d) {
    const offered = d.finish;
    const t = now();
    if (!offered || !inRace(r, d) || phaseAt(r, t) !== "racing" || held(r, t) ||
        r.book.reports[d.id] || !d.progress || d.progress.distM < offered.laps * r.length - 20) return;
    const raceMs = elapsed(r, t);
    if (finishProblem(r, d, offered, raceMs)) return;
    if (storeRaceFinish(r, d, offered, raceMs)) { postResult(r); announce(r); tick(r, t); }
  }
  const finishProblem = (r, d, report, raceMs) => wire.finishProblem(r.book, d.id, report, {
    minLapS: r.length / 111 * Math.max(0, report.laps - (d.neutralLapCredits ?? 0)) / report.laps,
    raceTimeS: raceMs / 1000, sentState: true,
  });
  function storeRaceFinish(r, d, offered, raceMs) {
    if (r.trackDiscipline) offered = { ...offered, bestLapMs: d.miniTiming?.bestLapMs ?? null };
    if (!wire.addFinish(r.book, d.id, offered, raceMs)) return false;
    if (r.trackDiscipline) flushTrackDecisions(r, d, now());
    r.lineLedger?.close(d.id);
    r.penalties?.finish(d.id);
    const required = requiredPitStops(r), completed = completedPitStops(d), missed = required - completed;
    if (missed > 0) {
      const seconds = d.pitStopPenaltyS = missed * 30;
      record(r, "pit-stop-missed", "自动裁判", { driver: d.id, name: d.identity.name, seconds,
        reason: `强制进站完成 ${completed}/${required} 次，赛后加罚 ${seconds} 秒。` });
      r.sequence++;
    }
    return true;
  }
  function neutralLapProgress(r, d, t, clock) {
    if (!r.layout || !inRace(r, d) || d.motion?.t !== t || r.book.reports[d.id]) return;
    const run = d.neutralLap ??= startNeutralLap(r.layout, d.progress, d.motion, t);
    const counted = sampleNeutralLap(r.layout, run, d.motion, r.start.laps, { pitRelease: r.restart?.stage === "formation" });
    const prev = d.progress;
    if (counted) d.neutralLapCredits = (d.neutralLapCredits ?? 0) + 1;
    if (run.trusted || counted) d.progress = { clock, distM: run.distance, laps: run.laps };
    else if (prev) d.progress = { ...prev, clock };
    return counted;
  }
  function restartProgress(r, d, t) {
    const run = d.neutralLap;
    if (!run || d.motion?.t !== t) return null;
    sampleNeutralLap(r.layout, run, d.motion, r.start.laps, { neutral: false });
    if (!run.trusted) run.distance = signedRestartDistance(r, d, run.laps);
    d.neutralLap = null;
    return run;
  }
  function receivePitService(r, d, t, lanePenaltyVisit = false) {
    if (!requiredPitStops(r) || !inRace(r, d) || r.book.reports[d.id] || d.motion?.t !== t) return;
    const evidence = d.pitService ??= {};
    const { s } = d.motion;
    const outsideOnRoad = evidence.counted && s > r.layout.exitS + 140 && s < r.layout.entryS - 140 && onContactSurface(r.layout, d.motion);
    const crewOpen = !held(r) && !r.restart && !lanePenaltyVisit && !r.penalties?.active(d.id)?.crewBlocked;
    if (observePitService(r.layout, r.start.grid.indexOf(d.id), evidence, d.motion, crewOpen, outsideOnRoad)) announce(r);
  }
  function suspend(r, t, actor) {
    if (!r.layout) throw invalid(409, "本布局没有维修区数据，暂不能执行红旗程序。");
    r.flag = "red";
    r.vsc = null;
    r.sc = null;
    r.allGreenUntil = null;
    r.redAt ??= t;
    r.resumeAt = null;
    if (r.timed) {
      // The pit lane stays drivable under red. Only the timing clock and scoring stop.
      r.zones.clear();
      for (const d of r.drivers.values()) if (d.miniTiming) {
        d.miniTiming.invalidLap = true;
        d.miniTiming.gate = null;
        d.miniTiming.prev.on = false;
      }
    } else {
      const order = eligible(r).filter(d => d.motion?.pit != null && t - d.motion.t <= 1700)
        .sort((a, b) => b.motion.pit - a.motion.pit).map(d => d.id);
      const beforeRed = r.restart ?? {};
      const frozen = beforeRed.countback ? { order: beforeRed.lineup, checkpoint: beforeRed.checkpoint, countback: beforeRed.countback }
        : r.lineLedger?.red(eligible(r).map(d => d.id), t);
      r.restart = { stage: "return", method: null, order, armedAt: null, lightsStartHostMs: null, lightsOutHostMs: null, armedGrid: null, serviceAt: t,
        ...(frozen && { lineup: frozen.order, checkpoint: frozen.checkpoint, countback: frozen.countback }) };
      r.zones.clear();
      for (const d of r.drivers.values()) {
        d.formation = null;
        d.redService = null;
        d.redServiceSample = null;
        if (inRace(r, d) && !r.book.reports[d.id]) d.neutralLap ??= startNeutralLap(r.layout, d.progress, d.motion, t);
        muteNeutralTiming(d);
      }
    }
    r.sequence++;
    record(r, "red", actor);
    if (r.timed && r.timedFinish) advanceTimed(r, t);
    announceWithTiming(r);
  }
  function timedProgress(r, d, t, clock, invalidLap = false) {
    const motion = d.motion;
    if (!motion) return;
    const last = d.timedPath;
    const ds = last ? forwardStep(motion.s, last.s, r.length) : 0;
    const age = last ? t - last.t : 0;
    if (last && age <= 0) return;
    const span = motion.timingSpanMs ?? age;
    const continuous = last && age > 0 && age <= freshMs && Math.abs(ds) <= 8 + .123 * span &&
      Math.hypot(...motion.pos.map((n, i) => n - last.pos[i])) <= 9 + .124 * span;
    // Use observed position, not client lap/distance claims. A gap or garage reset
    // reanchors the next outlap, without making any missing gate a timed crossing.
    const lapOffset = !last ? (motion.s > r.length * .5 ? -1 : 0) : continuous
      ? Math.round((last.distance + ds - motion.s) / r.length) : Math.ceil((last.distance - motion.s) / r.length);
    const distance = lapOffset * r.length + motion.s;
    if (last && !continuous && d.miniTiming) {
      d.miniTiming.invalidLap = true;
      d.miniTiming.prev.on = false;
    }
    if (invalidLap && d.miniTiming?.lapStart != null) d.miniTiming.invalidLap = true;
    d.timedPath = { s: motion.s, t, pos: motion.pos, distance, motion };
    d.progress = { clock, distM: distance, laps: Math.max(d.progress?.laps ?? 0, Math.floor(distance / r.length), 0) };
    recordRaceTiming(r, d, t, clock);
    if (r.qualifying) {
      if (d.miniTiming?.lapStart != null) d.qualifyingAttempt = "flying";
      else if (d.motion.pit == null && d.motion.speed > 25 && !d.qualifyingAttempt) d.qualifyingAttempt = "out";
    }
  }
  function trackStatus(r, d) {
    const state = r.trackDiscipline.status(d.id);
    return { ...state, ...(state.repairStatus === "required" && { repairStatus: "due" }),
      ...(state.repairStatus === "in-pit" && { repairStatus: "entered" }),
      ...(state.flag === "black" && { repairStatus: "missed" }) };
  }
  function nearBarrier(layout, m) {
    const boundary = layout.boundaries, sides = [boundary?.wallLeft, boundary?.wallRight];
    return sides.some(rows => {
      if (!rows?.length || !(boundary.spacingM > 0)) return false;
      const mid = Math.round(m.s / boundary.spacingM);
      for (let i = -4; i <= 4; i++) {
        const p = rows[(mid + i + rows.length) % rows.length];
        if (Math.abs(p[1] - m.pos[1]) < 4 && Math.hypot(p[0] - m.pos[0], p[2] - m.pos[2]) < 6) return true;
      }
      return false;
    });
  }
  function limitTyres(r, compound = "soft") {
    if (!r.trackDiscipline) return;
    if (!r.tyreSpecs.has(compound)) r.tyreSpecs.set(compound, wire.raceTyreSpec(raceCars[r.vehicle].physics, compound));
    return r.tyreSpecs.get(compound);
  }
  function adjudicateLimits(r, d, packet, t, crossings = []) {
    if (!r.trackDiscipline || r.book.final || r.book.reports[d.id] || d.motion?.t !== t || held(r)) return false;
    const m = d.motion, prev = d.limitMotion, dt = t - (prev?.t ?? t);
    const continuous = !prev || dt > 0 && dt <= freshMs && Math.hypot(...m.pos.map((axis, i) => axis - prev.pos[i])) <= 9 + .124 * (m.timingSpanMs ?? dt);
    d.limitMotion = m;
    const boxIndex = r.start.grid.indexOf(d.id), box = r.layout.serviceBoxes?.[boxIndex];
    const garage = inServiceBox(box, m.pos) || d.limitPitSeen && r.layout.serviceBoxes?.some(bay =>
      Math.abs(bay.y - m.pos[1]) <= 2 && Math.hypot(bay.x - m.pos[0], bay.z - m.pos[2]) <= 6);
    const route = inPit(r.layout, m.pos, m.s, true), lastRoute = d.lastLimitRoute;
    const entry = continuous && prev && forwardPitEntry(r.layout, m, route, lastRoute, d.limitPitSeen);
    const lineJudgement = continuous && (m.pit == null || !d.limitPitSeen) ?
      m.pitLine ?? judgeWhiteLine(r.layout, packet, limitTyres(r, packet.race?.cmp)) : null;
    if (!continuous || route == null) d.limitPitSeen = false;
    if ((entry || m.pit != null || garage) && continuous) d.limitPitSeen = true;
    const lane = continuous && d.limitPitSeen && route != null;
    if (!continuous) d.limitGpExitArmed = false;
    if (lane && lastRoute != null && lastRoute >= r.layout.laneLength - 16 &&
        route >= r.layout.laneLength - 5 && route > lastRoute) d.limitGpExitArmed = true;
    d.lastLimitRoute = route;
    const onLane = lane || garage || m.pit != null;
    const gpExit = !onLane && d.limitGpExitArmed && lineJudgement?.outside !== false && gpWhiteLineExit(r.layout, m, prev);
    if (!onLane && !gpExit) d.limitGpExitArmed = d.limitPitSeen = false;
    d.limitExitProtected = onLane || gpExit;
    const judgement = onLane || gpExit ? null : lineJudgement;
    const inBox = m.speed <= 3.5 && inServiceBox(box, m.pos);
    const pit = inBox ? "box" : d.limitExitProtected ? "lane" : judgement?.outside === false ? "road" : null;
    const risk = packet.race?.damageRisk;
    const vel = packet.linVel, v = Array.isArray(vel) ? Math.hypot(vel[0], vel[2]) : 0;
    const alignment = v > 4 && m.forward ? (vel[0] * m.forward[0] + vel[2] * m.forward[1]) / v : 1;
    const wallImpact = continuous && prev && dt <= 380 && prev.speed - m.speed >= 25 && nearBarrier(r.layout, m);
    if (wallImpact) d.limitImpactAt = t;
    const confirmedDamage = !r.timed && judgement?.outside === true && risk >= .75 &&
      t - (d.limitImpactAt ?? -Infinity) <= 4200 && (alignment < .82 || Math.abs(packet.angVel?.[1] ?? 0) >= 1);
    const repair = r.trackDiscipline.status(d.id).flag === "black-orange";
    let repairVerified = false;
    if (repair) {
      const evidence = d.limitRepair ??= {};
      const safe = continuous && !r.restart && !r.penalties?.active(d.id)?.crewBlocked;
      if (safe && inBox && packet.race?.repairWork === true) evidence.repairObserved = true;
      if (!inBox && !evidence.counted) evidence.repairObserved = false;
      observePitService(r.layout, boxIndex, evidence, m, safe && evidence.repairObserved === true, pit === "road");
      repairVerified = inBox && continuous && evidence.counted && evidence.repairObserved && packet.race?.repairWork !== true &&
        Number.isFinite(risk) && risk < .2;
    } else d.limitRepair = null;
    const geometricCross = !r.timed && continuous && prev && prev.s > r.length - 75 && m.s < 75 &&
      r.length - prev.s + m.s <= 9 + .124 * dt && (judgement != null || pit === "lane");
    const line = crossings.find(gate => gate.label === "控制线" && gate.lap > (d.limitLastCrossLap ?? 0));
    const crossingLap = line?.lap ?? (geometricCross ? Math.round(((d.progress?.distM ?? 0) - m.s) / r.length) : 0);
    const newCrossing = crossingLap > (d.limitLastCrossLap ?? 0);
    if (newCrossing) d.limitLastCrossLap = crossingLap;
    const spinMotion = judgement && !r.timed && (!r.drill || packet.spinNativeFrame === true) && m.forward
      ? { pos: m.pos, forward: m.forward, wheelsOutside: judgement.wheelsOutside, sampledAt: packet.timestampMs } : null;
    const paceVerdict = !r.timed ? (d.limitPace ??= createTrackLimitPace(r.length)).sample(t, m.s,
      judgement?.outside, continuous && r.flag === "green" && !r.sc && !r.vsc && !r.restart && !r.warmup,
      () => {
        const dist = d.progress?.distM;
        if (!Number.isFinite(dist)) return null;
        const gaps = new Map();
        for (const car of r.drivers.values()) {
          if (car === d || !inRace(r, car) || r.book.reports[car.id] || !car.motion || car.motion.pit != null ||
              car.limitExitProtected || !Number.isFinite(car.progress?.distM)) continue;
          const age = t - car.motion.t;
          if (age < 0 || age > 250) continue;
          // Compare at the same instant even when the other car's packet arrived first.
          const gap = car.progress.distM + age * car.motion.speed / 1000 - dist;
          if (Math.abs(gap) > .5) gaps.set(car.id, gap);
        }
        return gaps;
      }) : undefined;
    const out = r.trackDiscipline.observe(d.id, { t, outside: judgement?.outside, pit,
      valid: continuous, countRace: !r.timed, paceVerdict, spinMotion, confirmedDamage, repairVerified, lineCrossing: newCrossing });
    applyTrackDecisions(r, d, t, out, newCrossing && repair, paceVerdict === "strike" && d.limitPace.evidence());
    return out.lapInvalid;
  }
  function applyTrackDecisions(r, d, t, out, repairCrossing = false, evidence = null) {
    const cause = evidence && ({ pass: "越界超车", outside: "持续越界 6 秒", interrupted: "越界后记录中断",
      time: `越界获利 ${evidence.gainMs} 毫秒` })[evidence.reason];
    const reportViolation = r.timed ? out.invalidated && !out.exempt : out.struck;
    if (reportViolation) {
      d.lastLimitMessage = r.timed ? "本圈成绩删除" : `赛道限制第 ${out.state.strikes} 次` + (cause ? " · " + cause : "");
      d.lastLimitNotice = { kind: r.timed ? "lap-deleted" : "strike" };
      d.lastLimitAt = t;
      record(r, "track-limits", "自动裁判", { driver: d.id, name: d.identity.name, s: evidence?.s ?? Math.round(d.motion.s),
        reason: d.lastLimitMessage });
    }
    if (out.actions.length) (d.trackActions ??= []).push(...out.actions);
    const changed = reportViolation || repairCrossing || Boolean(d.trackActions?.length);
    while (d.trackActions?.length) {
      const a = d.trackActions[0];
      if (a.type === "time-penalty") {
        const reason = `第 ${a.strikes} 次四轮越过白线，加罚 ${a.seconds} 秒。` + (cause ? " " + cause : "");
        applySanction(r, d, a.kind, reason, t, "自动裁判");
        d.lastLimitMessage = reason;
        d.lastLimitNotice = { kind: "penalty", seconds: a.seconds };
        d.lastLimitAt = t;
      } else if (a.type === "disqualified") applySanction(r, d, "dq", "黑旗 · 收到黑底橙圆旗后未在规定时间内完成进站维修。", t, "自动裁判");
      else {
        if (a.type === "warning") d.lastLimitNotice = { kind: "warning", seconds: trackLimitPenaltySeconds };
        record(r, a.flag ?? a.type, "自动裁判", { driver: d.id, name: d.identity.name,
          reason: a.type === "repair-required" ? "确认损伤失控，需在两圈内进站维修。" : a.type === "warning" ? "赛道限制第三次，出示黑白旗。" : "已核验本车维修。" });
      }
      d.trackActions.shift();
    }
    if (changed) {
      r.sequence++;
      if (!r.timed) postResult(r);
      announceWithTiming(r);
    }
  }
  function flushTrackDecisions(r, d, t) {
    d.limitPace?.reset();
    const out = r.trackDiscipline.flush(d.id);
    if (out.struck || d.trackActions?.length) applyTrackDecisions(r, d, t, out);
  }
  function observeTimedPenalty(r, d) {
    const state = d.timedReturn;
    if (!state || state.recorded || d.dq || d.retired) return;
    const practice = r.flag !== "red" && r.practiceLaunch?.observe(d.id, d.motion, {
      ...practiceReturnSurface(r.layout, d.motion), drivers: r.drivers.values() });
    const at = r.practiceLaunch ? practice?.offence?.at ?? null : observePracticeReturn(state, d.motion, r.length,
      r.flag !== "red" && onContactSurface(r.layout, d.motion));
    if (at === null) return;
    const linked = r.event.preset.qualifyingSeries;
    const action = r.event.preset.sessionType === "practice" ? "practice-extra-crossing" : "qualifying-extra-crossing";
    const violation = practice?.offence?.reason === "pit-exit" ? "方格旗后再次出站，按二次冲线处理" : "方格旗后二次冲线";
    const detail = { driver: d.id, name: d.identity.name, crossingAt: at, places: 5,
      reason: `${violation}，${linked ? "正赛自动" : "独立场次由裁判转录"}罚退 5 位。` };
    if (linked) {
      const entrantId = qualifying?.entrant(d, r.event.preset);
      if (!entrantId) return;
      try {
        qualifying.practiceOffence(r.event.preset, { raceId: r.start.id, entrantId, at, name: d.identity.name, code: d.identity.code,
          audit: { ...detail, at: now(), action, actor: "赛控系统" } });
      } catch { return; /* Keep the verified incident for another storage attempt. */ }
    }
    state.recorded = true;
    d.practiceGridDrop = 5;
    r.sequence++;
    record(r, action, "赛控系统", detail);
    if (r.book.final) { postResult(r); save(r); }
    announceWithTiming(r);
  }
  function timedDrillPit(r, d, t) {
    const index = r.start?.grid.indexOf(d.id) ?? -1, box = r.layout?.serviceBoxes?.[index];
    if (!box || d.retired || d.dq || !(r.flag === "red" || r.book?.final || d.timedDone)) return null;
    if (r.flag !== "red" && drillPracticePending(r, d)) return null;
    const parked = d.returnedToPit || r.flag === "red" && d.timedRedParked === r.redAt;
    const fresh = d.motion && t - d.motion.t <= freshMs;
    return { box: index + 1, state: parked ? "parked" : fresh && (d.motion.pit != null || inServiceBox(box, d.motion.pos)) ? "in-pit" : "returning" };
  }
  function drillPracticePending(r, d) {
    return r.drill && !d.returnedToPit && !d.practiceDirectReturn &&
      ["awaiting-finish", "return-to-grid", "ready", "launching"].includes(r.practiceLaunch?.status(d.id)?.phase);
  }
  function observeTimedParking(r, d, t, batch = false) {
    if (d.returnedToPit) return;
    const finalReturn = r.book.final || d.timedDone;
    if (r.drill && r.book.final && !d.pilot && d.motion?.t === t) {
      // A practice start and its in-lap can take several minutes. Only renew
      // the wait on real forward progress, up to two laps and the pit approach.
      const s = d.motion.s, track = d.returnProgress ??= { at: t, s, meters: 0 };
      const step = (s - track.s + r.length * 1.5) % r.length - r.length / 2;
      if (step >= 10 && step < 250 && track.meters < 2.1 * r.length) {
        track.s = s;
        track.at = t;
        track.meters += step;
      } else if (Math.abs(step) >= 250) track.s = s;
    }
    const redAt = r.drill && r.flag === "red" && !finalReturn ? r.redAt : null;
    if (!finalReturn && redAt == null || r.flag !== "red" && drillPracticePending(r, d)) { d.timedParking = null; return; }
    const m = d.motion, box = r.layout?.serviceBoxes?.[r.start.grid.indexOf(d.id)];
    if ((!r.drill && r.flag === "red" && !r.book.final) || m.speed > 2.5 || !inServiceBox(box, m.pos)) {
      d.timedParking = null;
      if (redAt != null) d.timedRedParked = null;
      return;
    }
    if (redAt != null && d.timedRedParked === redAt) return;
    let parked = d.timedParking;
    if (!parked || parked.redAt !== redAt || t - parked.last > 700 || Math.hypot(...m.pos.map((axis, i) => axis - parked.position[i])) > .6) {
      d.timedParking = { at: t, last: t, position: m.pos, redAt };
      return;
    }
    parked.last = t;
    if (t - parked.at < 1000) return;
    if (redAt != null) d.timedRedParked = redAt;
    else d.returnedToPit = true;
    d.timedParking = null;
    if (!batch) { r.sequence++; announceWithTiming(r); }
    return true;
  }
  function receiveContact(r, d, pkt, t) {
    if (!r.contactSync) return;
    const active = player => inRace(r, player) && player.identity && open(player.ws);
    if (!contactDriving(r, t) || !active(d) || !plausibleContactPose(r.layout, pkt)) {
      r.contactSync.forget(d.id);
      r.scContact?.forget(d.id);
      return;
    }
    r.contactSync.add({ driver: d.id, packet: pkt, now: t,
      validOpponent: id => active(r.drivers.get(id)),
      emit(a, b, hitA, hitB) {
        const first = r.drivers.get(a)?.ws, second = r.drivers.get(b)?.ws;
        if (!open(first) || !open(second) || first.bufferedAmount >= 32_000 || second.bufferedAmount >= 32_000) return;
        if (hitA.closingMs >= 6) for (const id of [a, b]) r.drivers.get(id).limitImpactAt = t;
        const contact = hit => ({ t: "pitwall-contact", raceId: r.start.id, ...hit, id: `${r.start.id}:${hit.id}` });
        send(first, contact(hitA));
        send(second, contact(hitB));
        r.evidence?.recordContact({ id: `${r.start.id}:${hitA.id}`, at: t, flag: effectiveFlag(r),
          drivers: [a, b].map(id => {
            const participant = r.drivers.get(id);
            return { id, motion: id === d.id ? { t, s: pkt.trackS, speed: pkt.speedKmh, pos: pkt.pos } : participant?.motion };
          }), closingMs: hitA.closingMs });
      },
    });
    const source = d.scPoseAck;
    if (!r.sc || !source || source.epoch !== r.safetyCarEpoch ||
        source.at > pkt.timestampMs + 60 || t - source.at > SC_POSE_ACK_MS) {
      r.scContact?.forget(d.id);
      return;
    }
    r.scContact?.add({ driver: d.id, packet: pkt, now: t, pose: source.pose, epoch: source.epoch,
      emit(hit) {
        if (hit.closingMs >= 6) d.limitImpactAt = t;
        const ws = d.ws;
        if (open(ws) && ws.bufferedAmount < 32_000)
          send(ws, { t: "pitwall-contact", raceId: r.start.id, ...hit, id: `${r.start.id}:${hit.id}` });
      },
    });
  }
  function receiveState(r, d, data, t) {
    if (!inRace(r, d) || !d.identity || (!r.timed && r.book.final) || data.length > wire.MAX_STATE_BYTES) return;
    if (t - d.frameWindow >= 1000) { d.frameWindow = t; d.frames = 0; }
    if (++d.frames > 45) return;
    const decoded = wire.decodeState(data, d.memory);
    if (!decoded.ok) return;
    const pkt = wire.sanitizePacket(decoded.packet);
    if (!pkt || pkt.peerId !== d.id || pkt.trackId !== r.event.preset.trackId || pkt.vehicle !== raceCars[r.vehicle].physics ||
        pkt.race?.id !== r.start.id || pkt.timestampMs <= d.lastFrame) return;
    if (decoded.info) d.memory.set(d.id, decoded.info);
    d.lastFrame = pkt.timestampMs;
    if (r.warmup?.stage === "hold" && r.warmup.releaseAt <= t) tick(r, t);
    // Contact uses fresh physical poses even when the separate scoring distance
    // is held or rejected. Server-controlled frozen grids remain stationary.
    receiveContact(r, d, pkt, t);
    if (r.timed) advanceTimed(r, t);
    const racing = phaseAt(r, t) === "racing";
    const clock = elapsed(r, t), ran = racing && !held(r);
    if (racing || (r.timed && r.book.final) || (r.warmup && r.warmup.stage !== "hold")) {
      const previous = d.motion;
      safetySample(r, d, pkt, t, limitTyres(r, pkt.race.cmp));
      // Several packets can share a server millisecond. Compare with the same
      // accepted sample used by timedProgress, even if safety telemetry advanced.
      if (r.timed && ran && previous?.t === d.timedPath?.t) observeTimedCadence(r.layout, d.timedPath?.motion, d.motion);
      d.speed = pkt.speedKmh;
      d.damageRisk = r.event.preset.race.damage === "off" ? 0 : pkt.race.damageRisk;
      if (racing && !r.warmup && d.motion?.t === t && !d.dq && !d.retired && !r.book.reports[d.id])
        observeBroadcastPit(r.layout, r.start.grid.indexOf(d.id), d, previous, d.motion, pkt.race.pitWork);
      if (d.redService?.state === "active" && !parkedForRedService(r, d, t)) cancelRedService(d);
      if (r.warmup) warmupSample(r, d, t);
    }
    const recovered = racing && d.tow && confirmRecovery(r, d, t, clock);
    if (r.timed && racing) {
      const invalidLap = r.trackDiscipline ? adjudicateLimits(r, d, pkt, t) : pkt.race.invalid === true;
      timedProgress(r, d, t, clock, invalidLap);
      advanceTimed(r, t);
    }
    if (r.timed && d.motion?.t === t) {
      if (d.timedReturn) observeTimedPenalty(r, d);
      observeTimedParking(r, d, t);
    }
    if (!r.timed && ran) {
      let dist = recovered ? d.progress.distM : pkt.race.dist, countedLaps = 0;
      // Check race distance against elapsed time and the last accepted report. The client still simulates its car.
      const prev = d.progress;
      const resumed = r.restartEpoch > (d.restartEpoch ?? 0);
      if (resumed) {
        const rebased = restartProgress(r, d, t);
        const laps = rebased?.laps ?? prev?.laps ?? 0;
        const base = rebased?.distance ?? signedRestartDistance(r, d, laps);
        if (!rebased && Math.abs(dist - base) > 36) return;
        dist = base;
        countedLaps = laps;
        d.restartEpoch = r.restartEpoch;
        d.distanceOffset = Math.max(0, dist - clock * .119);
      } else {
        const advance = Math.max(0, clock - (prev?.clock ?? 0)) * .119 + (prev ? 26 : 112);
        if (dist < -400 || dist > r.length * (r.start.laps + 1) || dist > (prev?.distM ?? 0) + advance ||
            dist > clock * .119 + 140 + (d.distanceOffset ?? 0) || (prev && dist < prev.distM - 120)) return;
      }
      d.progress = { clock, distM: dist, laps: Math.min(r.start.laps, Math.max(prev?.laps ?? 0, countedLaps, Math.floor(dist / r.length), 0)) };
      if (d.motion?.t === t && inRace(r, d) && !r.book.reports[d.id]) {
        const road = onContactSurface(r.layout, d.motion);
        d.bluePose = { id: d.id, s: d.motion.s, distM: dist, speed: d.motion.speed, at: t,
          minisector: d.motion.minisector, pit: d.motion.pit != null, onRoad: road };
        const flag = effectiveFlag(r);
        const crossings = r.lineLedger?.observe({ id: d.id, motion: d.motion, distance: dist, clock, road, flag,
          active: () => eligible(r).map(car => car.id) });
        if (adjudicateLimits(r, d, pkt, t, crossings) && d.miniTiming?.lapStart != null) d.miniTiming.invalidLap = true;
        if (d.dq) return;
        const gate = crossings?.at(-1);
        if (r.vsc && gate) d.vscCrossing = { startedAt: r.vsc.startedAt,
          gate: { name: gate.label, trackS: gate.s % r.length, at: Math.round(gate.at) } };
        if (tyreRule(r)) tyreUseSample(d, pkt.race.cmp, d.motion, road);
        const zone = zoneRows(r, t).find(z => z.id === d.motion.minisector);
        r.evidence?.observe({ id: d.id, motion: d.motion, length: r.length, flag, epoch: r.vsc?.startedAt ?? 0,
          zone: zone ? `MS${String(zone.id).padStart(2, "0")}` : null, onRoad: road });
        if (r.penalties?.needsObservation(d.id)) {
          const changes = r.penalties.observe(d.id, { layout: r.layout, index: r.start.grid.indexOf(d.id), motion: d.motion,
            flag, held: false, onRoad: road, workActive: pkt.race.pitWork });
          publishPenaltyChanges(r, d, changes);
          if (r.penalties.active(d.id) && d.motion.pit != null && t - (d.penaltyStatusAt ?? 0) >= 450) {
            d.penaltyStatusAt = t;
            send(d.ws, { t: "pitwall", room: snapshot(r, d) });
          }
        }
      }
      if (asTime(pkt.race.pen)) d.basePenaltyBeforeHold = Math.max(0, Math.min(600, pkt.race.pen));
      receivePitService(r, d, t);
      recordRaceTiming(r, d, t, clock);
      if (r.sc) {
        safetyCarPaceSample(r, d, wire);
        if (observeSafetyCar(r, d)) tick(r, t);
      }
      acceptFinish(r, d);
    } else if (!r.timed && racing) {
      if (tyreRule(r)) d.tyreUseRun = null;
      if (r.penalties?.needsObservation(d.id) && d.motion?.t === t) {
        publishPenaltyChanges(r, d, r.penalties.observe(d.id, { layout: r.layout, index: r.start.grid.indexOf(d.id),
          motion: d.motion, flag: r.flag, held: true, workActive: pkt.race.pitWork }));
      }
      const lapCounted = neutralLapProgress(r, d, t, clock);
      receivePitService(r, d, t);
      recordRaceTiming(r, d, t, clock);
      if (lapCounted) announceWithTiming(r);
    }
    if (d.motion?.t === t) neutralPaceSample(r, d, t);
    const stopped = !racing && r.warmup?.stage !== "lap" && !(r.timed && r.book.final);
    const unscoredGridS = r.warmup ? r.layout.grid[r.start.grid.indexOf(d.id)]?.s : null;
    const official = r.book.reports[d.id];
    const selected = stopped && d.pose ? { ...pkt, pos: d.pose.pos, quat: d.pose.quat, trackS: d.pose.trackS } : pkt;
    if (!stopped || !d.pose) d.pose = { pos: pkt.pos, quat: pkt.quat, trackS: pkt.trackS };
    const outgoing = { ...selected, name: d.identity.name, driverCode: d.identity.code, teamColorHex: d.identity.color,
      race: { ...pkt.race, dist: d.progress?.distM ?? (unscoredGridS != null ? unscoredGridS - r.length : Math.min(0, pkt.race.dist)), fin: official?.timeS ?? null,
        laps: official?.laps, pen: Math.min(600, (official?.penaltyS ?? pkt.race.pen ?? 0) + stewardSeconds(d)) },
      ...(stopped && { linVel: [0, 0, 0], angVel: [0, 0, 0], wheelRPMs: [0, 0, 0, 0], speedKmh: 0, throttle: 0, hz: true }),
    };
    d.viewPacket = outgoing; d.viewAt = t;
    // One radio packet per frame, with slow fields repeated for new or reconnecting receivers.
    const info = wire.stateInfoJson(outgoing);
    const include = d.info !== info || t - d.infoAt >= 800;
    if (include) { d.info = info; d.infoAt = t; }
    const out = wire.encodeState(outgoing, include ? info : undefined);
    each(r, (other, ws) => { if (other !== d && ws.bufferedAmount < 32_000) ws.send(out, { binary: true }); });
    if (r.restart?.stage === "lights" || r.warmup?.stage === "lights") tick(r, t);
  }
  function parkedForRedService(r, d, t) {
    if (r.restart?.stage !== "return" || r.flag !== "red" || !d.motion || d.motion.t < r.restart.serviceAt ||
        t - d.motion.t > freshMs || d.motion.pit == null || d.motion.speed >= 4) return false;
    const index = r.restart.order.filter(id => inRace(r, r.drivers.get(id)) && !r.book.reports[id]).indexOf(d.id);
    return index !== -1 && Math.abs(r.layout.end - 12 - index * 8 - d.motion.pit) <= 4;
  }
  function cancelRedService(d) {
    if (d.redService?.state === "active" || d.redService?.state === "pending") d.redService.state = "cancelled";
  }
  function canOrderDrillService(r, d, t) {
    return !!d && r.drill && !r.timed && !r.book?.final && inRace(r, d) && !r.book?.reports[d.id] && open(r.runner?.ws) &&
      parkedForRedService(r, d, t) && !r.penalties?.active(d.id)?.crewBlocked &&
      d.redServiceSample?.serviceAt === r.restart.serviceAt && t - d.redServiceSample.at <= freshMs &&
      (!d.redService || d.redService.state === "cancelled");
  }
  function receiveDrillRedService(r, d, row, compound, t) {
    if (r.timed || r.book.final || r.restart?.stage !== "return" || r.flag !== "red" || !inRace(r, d) ||
        r.book.reports[d.id] || d.motion?.t !== t) return false;
    const parked = parkedForRedService(r, d, t), sample = row.redRepairS;
    if (parked && DRILL_RED_TYRES.has(compound) && asTime(sample) && sample >= 0 && sample <= 14)
      d.redServiceSample = { at: t, serviceAt: r.restart.serviceAt, repairS: sample };
    const job = d.redService;
    if (!job?.job || job.serviceAt !== r.restart.serviceAt || (job.state !== "pending" && job.state !== "active")) return false;
    if (!parked || r.penalties?.active(d.id)?.crewBlocked) { cancelRedService(d); return true; }
    if (!Array.isArray(row.redJob) || row.redJob.length !== 2 || row.redJob[0] !== job.job) return false;
    const ack = row.redJob[1];
    if (ack === "cancelled") { cancelRedService(d); return true; }
    if (ack === "active" && job.state === "pending") {
      job.state = "active";
      job.startedAt = t;
      return true;
    }
    if (ack !== "done" || job.state !== "active" || t - job.startedAt < job.minimumMs ||
        (job.compound && compound !== job.compound) || (job.repair && sample !== 0)) return false;
    job.state = "done";
    return true;
  }
  function receiveRedService(r, d, ctl, t, managedPilot = false) {
    if (!d?.identity || !inRace(r, d) || (managedPilot ? !r.mixed || !d.pilot : r.drill) ||
        r.timed || r.book?.reports?.[d.id] || managedPilot && r.penalties?.active(d.id)?.crewBlocked ||
        phaseAt(r, t) !== "racing" || r.flag !== "red" || r.restart?.stage !== "return" ||
        ctl.raceId !== r.start?.id || ctl.redAt !== r.restart.serviceAt ||
        ctl.type !== "red-service" || Object.keys(ctl).length !== 6 ||
        !["active", "done", "cancelled"].includes(ctl.state) || typeof ctl.repair !== "boolean" ||
        (ctl.compound !== null && !RED_SERVICE_COMPOUNDS.has(ctl.compound)) || (ctl.compound === null && !ctl.repair)) return;
    const prev = d.redService;
    if (ctl.state === "active") {
      if (prev?.state === "active" || prev?.state === "done" || !parkedForRedService(r, d, t)) return;
    } else if (prev?.state !== "active" || prev.serviceAt !== ctl.redAt ||
        prev.compound !== ctl.compound || prev.repair !== ctl.repair ||
        (ctl.state === "done" && !parkedForRedService(r, d, t))) return;
    d.redService = { serviceAt: ctl.redAt, state: ctl.state, compound: ctl.compound, repair: ctl.repair };
    return true;
  }
  function receiveScPoseAck(r, d, ctl, t) {
    if (!r.sc || !d.identity || !inRace(r, d) || !contactDriving(r, t) ||
        ctl.raceId !== r.start?.id || !Number.isFinite(ctl.at) || Object.keys(ctl).length !== 3 ||
        ctl.at <= (d.scPoseAck?.at ?? -Infinity) || ctl.at > t || t - ctl.at > SC_POSE_ACK_MS) return;
    const sent = d.scPoseSent?.find(row => row.at === ctl.at && row.epoch === r.safetyCarEpoch);
    if (sent) d.scPoseAck = sent;
  }
  function installSocket(r, d, ws) {
    resetRecovery(d);
    d.ws = ws;
    d.scPoseAck = null;
    d.scPoseSent = [];
    connections.add(ws);
    ws.lastPing = ws.lastSeen = now();
    ws.identified = !!d.identity;
    ws.on("pong", () => { ws.lastSeen = now(); });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      connections.delete(ws);
      if (d.ws !== ws) return;
      d.ws = null;
      resetRecovery(d);
      r.contactSync?.forget(d.id);
      r.scContact?.forget(d.id);
      if (!assigned(r, d)) r.drivers.delete(d.id);
      if (room === r) announce(r, true);
    });
    ws.on("message", (data, binary) => {
      if (r !== room || d.ws !== ws) return;
      const t = now();
      ws.lastSeen = t;
      try {
        if (binary) { receiveState(r, d, data, t); return; }
        if (t - d.controlWindow >= 1000) { d.controlWindow = t; d.controls = 0; }
        if (++d.controls > 16) return;
        let env;
        try { env = JSON.parse(data.toString("utf8")); } catch { return; }
        if (env?.from !== d.id) return;
        if (env.ctl?.type === "red-service") { receiveRedService(r, d, env.ctl, t); return; }
        if (env.ctl?.type === "sc-pose-ack") { receiveScPoseAck(r, d, env.ctl, t); return; }
        const msg = wire.sanitizeControl(env.ctl);
        if (!msg) return;
        if (msg.type === "ping") { send(ws, envelope({ type: "pong", t0: msg.t0, now: t }, d.id)); return; }
        if (msg.type === "hello" && !d.identity) {
          if (msg.proto !== wire.PROTOCOL_VERSION || msg.sim !== wire.SIM_VERSION) {
            send(ws, { t: "pitwall-error", text: "游戏版本已更新，请刷新后重新入场。" }); ws.close(1002); return;
          }
          const expected = raceCars[r.vehicle];
          if ((msg.vehicle ?? (r.vehicle === "lc26" ? "lc26" : null)) !== expected.physics) {
            send(ws, { t: "pitwall-error", text: `本场统一使用 ${expected.label}。请刷新邀请页面后重新入场。` }); ws.close(1008); return;
          }
          const name = clean(d.passIdentity?.name ?? msg.name, 16);
          if (!name) { ws.close(1008); return; }
          if (r.start && !assigned(r, d)) {
            if (!r.timed || r.book.final || remainingMs(r, t) <= 0) {
              send(ws, { t: "pitwall-error", text: "本节已结束入场，仍可通过观赛链接查看结果。" }); ws.close(1008); return;
            }
            r.start.grid.push(d.id);
            d.ready = true;
          }
          d.identity = { name, code: msg.code, color: msg.color, ...(d.passIdentity && { carNumber: d.passIdentity.carNumber }) };
          const codes = wire.dedupeDriverCodes([...r.drivers.values()].filter(p => p.identity).map(p => ({
            id: p.id, code: p.identity.code, name: p.identity.name,
          })));
          for (const [id, code] of codes) r.drivers.get(id).identity.code = code;
          ws.identified = true;
          if (r.timed && r.start) r.sequence++;
          announce(r, true);
          return;
        }
        if (!d.identity) return;
        if (msg.type === "ready" && !r.start) { d.ready = msg.ready; announce(r, true); }
        else if (!r.timed && msg.type === "finish" && msg.id === r.start?.id && inRace(r, d) && !d.finish &&
          phaseAt(r, t) === "racing" && !held(r, t) && msg.timeS <= elapsed(r, t) / 1000 + 2) {
          d.finish = msg;
          acceptFinish(r, d);
        }
      } catch { /* Malformed input or a temporary persistence failure doesn't crash the relay. */ }
    });
    send(ws, { t: "welcome", index: 1, now: now(), startsMs: r.outAt ?? now() });
    if (!r.timed || !d.identity) lobby(r, ws);
    announce(r, !!d.identity);
    if (r.result && !r.timed) send(ws, envelope(r.result));
  }

  // A single invitation-scoped simulator supplies real telemetry for every car in this test field.
  function installDrill(r, key, ws) {
    const replacement = r.runner?.ws;
    r.runner = { key, ws, frameAt: 0, poseWindow: now(), poseCount: 0, memory: new wire.StateInfoMemory() };
    replacement?.terminate();
    connections.add(ws);
    ws.lastSeen = ws.lastPing = now();
    ws.identified = true;
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => { ws.lastSeen = now(); });
    ws.on("close", () => {
      connections.delete(ws);
      if (r.runner?.ws !== ws) return;
      r.runner.ws = null;
      for (const d of r.drivers.values()) resetRecovery(d);
      if (!r.start) for (const d of r.drivers.values()) d.ready = false;
      if (room === r && r.layout && r.start && phaseAt(r) === "racing") suspend(r, now(), "演练窗口断开");
    });
    ws.on("message", (data, binary) => {
      if (room !== r || r.runner?.ws !== ws) return;
      const t = now();
      ws.lastSeen = t;
      try {
        if (binary) {
          const runner = r.runner;
          if (!r.watchers.size || !r.start || data.length > wire.MAX_STATE_BYTES) return;
          if (t - runner.poseWindow >= 1000) { runner.poseCount = 0; runner.poseWindow = t; }
          // The runner streams up to ~16.7 poses/car/s; leave room for arrival jitter.
          if (++runner.poseCount > r.drivers.size * DRILL_POSES_PER_CAR_S) return;
          const decoded = wire.decodeState(data, runner.memory);
          const pkt = decoded.ok && wire.sanitizePacket(decoded.packet);
          const d = pkt && r.drivers.get(pkt.peerId);
          if (!d || pkt.trackId !== r.event.preset.trackId || pkt.vehicle !== raceCars[r.vehicle].physics ||
              pkt.race?.id !== r.start.id || pkt.timestampMs <= (d.aiFrame ?? -Infinity)) return;
          if (decoded.info) runner.memory.set(d.id, decoded.info);
          d.aiFrame = pkt.timestampMs;
          d.viewPacket = { ...pkt, name: d.identity.name, driverCode: d.identity.code };
          d.identity.color = pkt.teamColorHex;
          d.viewAt = t;
          return;
        }
        const frame = JSON.parse(data.toString("utf8"));
        if (frame?.t === "drill-visibility" && typeof frame.visible === "boolean" &&
            Number.isSafeInteger(frame.nativeFrame) && frame.nativeFrame >= 0) {
          const runner = r.runner;
          if (runner.visible !== frame.visible) {
            runner.visible = frame.visible;
            runner.nativeFrameFloor = Math.max(runner.nativeFrameFloor ?? -1, frame.nativeFrame);
            runner.visibleSampleAt = null;
            if (r.warmup) { tick(r, t); announce(r); }
          }
          return;
        }
        if (frame?.t === "drill-ping" && Number.isFinite(frame.at)) {
          send(ws, { t: "drill-pong", at: frame.at, now: t }); return;
        }
        if (frame?.t === "drill-ready" && !r.start && frame.count === r.drivers.size) {
          for (const d of r.drivers.values()) d.ready = true;
          announce(r); return;
        }
        if (frame?.t === "drill-red-service") {
          const { t: _type, ...report } = frame;
          if (receiveRedService(r, eligible(r).find(d => d.pilot), { type: "red-service", ...report }, t, true))
            announce(r);
          return;
        }
        if (frame?.t !== "drill-frame" || !r.start || frame.id !== r.start.id ||
            (phaseAt(r, t) !== "racing" && !r.warmup && !(r.timed && r.book.final)) ||
            t - r.runner.frameAt < DRILL_TIMING_MIN_MS || !Array.isArray(frame.cars) || frame.cars.length !== r.start.grid.length ||
            new Set(frame.cars.map(row => row?.grid)).size !== frame.cars.length || frame.cars.some(row => !Number.isInteger(row?.grid) ||
              row.grid < 1 || row.grid > r.start.grid.length || (row.id !== undefined && row.id !== r.start.grid[row.grid - 1]))) return;
        if (r.warmup) {
          if (!Number.isSafeInteger(frame.nativeFrame) || frame.nativeFrame <= r.runner.nativeFrameFloor) return;
          r.runner.nativeFrameFloor = frame.nativeFrame;
        }
        if (r.timed) advanceTimed(r, t);
        r.runner.frameAt = t;
        // Use each rendered simulator update once. A backgrounded runner can
        // deliver repeated JSON snapshots while its native simulation is paused.
        const freshPitFrame = frame.nativeFrame === undefined || Number.isSafeInteger(frame.nativeFrame) &&
          frame.nativeFrame > (r.runner.broadcastPitFrame ?? -1);
        if (freshPitFrame && frame.nativeFrame !== undefined) r.runner.broadcastPitFrame = frame.nativeFrame;
        let changed = false, lapCounted = false, serviceChanged = false, timedParkingChanged = false;
        const clock = elapsed(r, t);
        for (const row of frame.cars) {
          const d = r.drivers.get(r.start.grid[row.grid - 1]);
          if (!d || d.dq || !asTime(row.speed) || row.speed < -50 || row.speed > 440 ||
              (!r.warmup && !r.timed && (!asTime(row.dist) || row.dist < -400 || row.dist > r.length * (r.start.laps + 1)))) continue;
          d.speed = Math.max(0, row.speed);
          const risk = Number.isFinite(row.damageRisk) && row.damageRisk >= 0 && row.damageRisk <= 1 ? row.damageRisk : undefined;
          if (freshPitFrame) {
            d.recoveryFrameAt = t;
            d.damageRisk = r.event.preset.race.damage === "off" ? 0 : risk;
          } else if (t - (d.recoveryFrameAt ?? -Infinity) > 650) d.damageRisk = undefined;
          if (row.retired === true && !d.retired) {
            d.retired = true;
            const changes = r.penalties?.finish(d.id, { retired: true });
            if (changes?.length) { publishPenaltyChanges(r, d, changes, false); changed = true; }
          }
          if (Array.isArray(row.pos) && row.pos.length === 3 && row.pos.every(asTime) && asTime(row.s)) {
            const previous = d.motion;
            if (freshPitFrame) {
              d.marshalRemoved = row.removed === true;
              d.marshalObstructionPresent = row.removed === false;
              if (!d.marshalRemoved && Number.isSafeInteger(row.impactSeq) && row.impactSeq > 0 &&
                  asTime(row.impactMs) && row.impactMs >= 6 && row.impactMs <= 200) {
                const seen = r.runner.marshalImpactSeqs ??= new Map();
                if (row.impactSeq > (seen.get(d.id) ?? 0)) { seen.set(d.id, row.impactSeq); d.marshalImpactAt = t; }
              }
            }
            safetySample(r, d, { pos: row.pos, trackS: row.s, speedKmh: d.speed, hz: row.hazard === true,
              forward: row.forward, marshalFresh: freshPitFrame }, t,
              limitTyres(r, RED_SERVICE_COMPOUNDS.has(row.cmp) ? row.cmp : undefined));
            if (r.timed && freshPitFrame && !held(r) && previous?.t === d.timedPath?.t) observeTimedCadence(r.layout, d.timedPath?.motion, d.motion);
            if (freshPitFrame && !r.warmup && d.motion?.t === t && !d.retired && !r.book.reports[d.id])
              observeBroadcastPit(r.layout, row.grid - 1, d, previous, d.motion, row.pitWork);
            if (r.warmup) warmupSample(r, d, t);
            else neutralPaceSample(r, d, t);
          }
          if (r.warmup) continue;
          // Keep the tyre-geometry cache bounded, and only credit a real compound sampled on track.
          const compound = RED_SERVICE_COMPOUNDS.has(row.cmp) ? row.cmp : undefined;
          d.drillTyre = compound;
          const recovered = d.tow && confirmRecovery(r, d, t, clock);
          const linePacket = { pos: row.pos, forward: row.forward, trackS: row.s,
            race: { cmp: compound, damageRisk: risk, repairWork: row.repairWork === true },
            spinNativeFrame: freshPitFrame && Number.isSafeInteger(frame.nativeFrame) };
          if (r.timed) {
            if (d.motion?.t === t) {
              if (!r.book.final && !d.timedDone) timedProgress(r, d, t, clock,
                r.trackDiscipline ? adjudicateLimits(r, d, linePacket, t) : row.invalidLap === true);
              if (r.practiceLaunch) observeTimedPenalty(r, d);
              if (observeTimedParking(r, d, t, true)) timedParkingChanged = true;
            }
            continue;
          }
          const lanePenaltyVisit = r.penalties?.active(d.id)?.crewBlocked === true;
          if (observeDrillPenalty(r, d, t, row.pitWork)) changed = true;
          receivePitService(r, d, t, lanePenaltyVisit);
          if (receiveDrillRedService(r, d, row, compound, t)) serviceChanged = true;
          if (held(r)) {
            if (tyreRule(r)) d.tyreUseRun = null;
            if (neutralLapProgress(r, d, t, clock)) lapCounted = true;
            recordRaceTiming(r, d, t, clock);
            continue;
          }
          let dist = recovered ? d.progress.distM : row.dist, countedLaps = d.progress?.laps ?? 0;
          if (d.neutralLap) {
            const rebased = restartProgress(r, d, t);
            if (rebased) { dist = rebased.distance; countedLaps = rebased.laps; }
          } else if (r.drillWarmupLaunched && !r.restartEpoch) {
            // A warmup frame can arrive just after lights-out. Until the first racing
            // lap is possible, use the same absolute distance ceiling as human starts.
            const launchReachM = clock * .119 + 140;
            if (launchReachM < r.length && dist > launchReachM) continue;
          }
          d.progress = { clock, distM: dist, laps: Math.min(r.start.laps, Math.max(countedLaps, Math.floor(dist / r.length), 0)) };
          if (d.motion?.t === t && inRace(r, d) && !r.book.reports[d.id]) {
            const road = onContactSurface(r.layout, d.motion);
            d.bluePose = { id: d.id, s: d.motion.s, distM: dist, speed: d.motion.speed, at: t,
              minisector: d.motion.minisector, pit: d.motion.pit != null, onRoad: road };
            if (adjudicateLimits(r, d, linePacket, t) && d.miniTiming?.lapStart != null) d.miniTiming.invalidLap = true;
            if (d.dq) continue;
            if (tyreRule(r)) tyreUseSample(d, compound, d.motion, road);
          }
          if (asTime(row.basePenalty)) d.basePenaltyBeforeHold = Math.max(0, Math.min(600, row.basePenalty));
          recordRaceTiming(r, d, t, clock);
          if (r.sc) {
            safetyCarPaceSample(r, d, wire);
            observeSafetyCar(r, d);
          }
          const msg = wire.sanitizeControl({ type: "finish", id: r.start.id, timeS: row.time,
            laps: row.laps, bestLapMs: row.best, penaltyS: row.basePenalty });
          if (msg && !finishProblem(r, d, msg, clock) &&
              dist >= msg.laps * r.length - 20 && storeRaceFinish(r, d, msg, clock)) changed = true;
        }
        if (r.warmup) {
          const active = eligible(r);
          if (active.length && active.every(d => d.motion?.t === t)) r.runner.visibleSampleAt = t;
        }
        if (r.flag === "green" && r.timedFinish && r.practiceLaunch) r.practiceLaunch.assignDrill(t, r.drivers.values(),
          d => inRace(r, d) && !d.pilot && !d.returnedToPit && !d.practiceDirectReturn);
        if (r.evidence && !r.book.final && !r.warmup) {
          // Evaluate the whole sample after all cars have updated the incident zones.
          const flag = held(r) ? "red" : effectiveFlag(r);
          const zones = flag === "green" ? zoneRows(r, t) : [];
          for (const d of r.drivers.values()) {
            const motion = d.motion;
            if (motion?.t !== t || !inRace(r, d) || r.book.reports[d.id]) {
              r.evidence.forget(d.id);
              continue;
            }
            const zone = zones.find(z => z.id === motion.minisector);
            r.evidence.observe({ id: d.id, motion, length: r.length, flag, epoch: r.vsc?.startedAt ?? 0,
              zone: zone ? `MS${String(zone.id).padStart(2, "0")}` : null,
              onRoad: (flag === "vsc" || !!zone) && onContactSurface(r.layout, motion) });
          }
        }
        if (timedParkingChanged) { r.sequence++; announceWithTiming(r); }
        if (changed) { postResult(r); announce(r); }
        else if (lapCounted) announceWithTiming(r);
        else if (serviceChanged) announce(r);
        tick(r, t);
      } catch { /* The event keeps its last actual telemetry through a bad or interrupted report. */ }
    });
    announce(r);
  }

  return {
    upgrade(req, socket, head, url, origin, { requireDriver = false, driver = null } = {}) {
      if (url.pathname !== driverSocketPath && url.pathname !== broadcastApi) return false;
      const refuse = (status, label) => socket.end("HTTP/1.1 " + status + " " + label + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      if (!origin || req.method !== "GET" || req.headers.origin !== origin || req.headers.host !== new URL(origin).host) {
        refuse(403, "Forbidden"); return true;
      }
      const r = roomFor(), p = url.searchParams, id = p.get("peer"), key = p.get("token");
      if (url.pathname === broadcastApi) {
        const code = p.get("code") || "";
        const timingOnly = p.get("timing") === "1", compact = p.get("compact") === "1";
        if (!r || p.size !== 1 + Number(timingOnly) + Number(compact) ||
            !/^[\w-]{16}$/.test(code) || !constantEqual(watchCode(r.event), code)) {
          refuse(404, "Not Found"); return true;
        }
        if ((timingOnly ? r.timingWatchers : r.watchers).size >= 32) { refuse(429, "Too Many Requests"); return true; }
        viewers.handleUpgrade(req, socket, head, ws => installViewer(r, ws, timingOnly, compact));
        return true;
      }
      const contactProtocol = p.get("pv"), authoritative = contactProtocol === managedContactVersion;
      if (!r || p.get("event") !== r.event.code || p.size !== 5 || p.get("v") !== String(wire.PROTOCOL_VERSION) ||
          (contactProtocol !== "2" && contactProtocol !== "3" && !authoritative) ||
          !/^peer_[A-Za-z0-9_-]{5,58}$/.test(id || "") || !/^[a-f0-9]{36}$/.test(key || "")) {
        refuse(404, "Not Found"); return true;
      }
      if (r.drill) {
        if (contactProtocol !== "2" || id !== "peer_ai_runner" || (r.runner && (r.start || open(r.runner.ws)) && !constantEqual(r.runner.key, key))) {
          refuse(409, "Conflict"); return true;
        }
        drillWss.handleUpgrade(req, socket, head, ws => installDrill(r, key, ws));
        return true;
      }
      if (id === "peer_ai_runner") { refuse(404, "Not Found"); return true; }
      if (requireDriver && (!driver || !/^[A-Za-z0-9_-]{43}$/.test(driver.subject) || !validCarNumber(driver.carNumber))) {
        refuse(401, "Unauthorized"); return true;
      }
      if (!authoritative) {
        // One authority per official grid. A cached game must refresh before
        // taking a seat, otherwise it could silently discard live impacts.
        wss.handleUpgrade(req, socket, head, ws => {
          send(ws, { t: "pitwall-error", reason: "refresh", text: "比赛服版本已更新，请刷新页面后重新入场。" });
          ws.close(1002, "refresh required");
        });
        return true;
      }
      const spec = wire.raceContactSpec?.(raceCars[r.vehicle].physics), scSpec = wire.raceContactSpec?.("amg-gt3");
      if (!spec || !scSpec || typeof wire.resolveCarToCarObbCollision !== "function") {
        refuse(503, "Service Unavailable"); return true;
      }
      let d = r.drivers.get(id);
      if (driver && ((d && d.passIdentity?.subject !== driver.subject) ||
          (!d && [...r.drivers.values()].some(other => other.passIdentity?.subject === driver.subject)))) {
        wss.handleUpgrade(req, socket, head, ws => {
          send(ws, { t: "pitwall-error", text: "该通行令牌已在本节占用一个发车席位，请从原页面重连。" });
          ws.close(1008, "Driver already seated");
        });
        return true;
      }
      let legacyEntrant = null;
      if (r.qualifying) {
        const { entrants, capacity, complete } = r.qualifying;
        const entrant = qualifying.entrant({ id, key, passIdentity: driver }, r.event.preset);
        // A meeting started on the previous release already has entrants bound to the
        // original browser credential. Keep those existing places after Pass login.
        if (driver && entrants && !entrants.includes(entrant)) {
          const prior = qualifying.entrant({ id, key }, r.event.preset);
          if (entrants.includes(prior)) legacyEntrant = prior;
        }
        if (complete || (entrants && !entrants.includes(entrant) && !legacyEntrant) || (!d && r.drivers.size >= capacity)) {
          wss.handleUpgrade(req, socket, head, ws => {
            send(ws, { t: "pitwall-error", text: "此发车席位未晋级、已满或已结算。请使用原浏览器和本节邀请。" });
            ws.close(1008, "Seat not available");
          });
          return true;
        }
      }
      const late = r.timed && !r.book?.final && remainingMs(r, now()) > 0;
      if ((d && !constantEqual(d.key, key)) || (!d && ((r.start && !late) || r.drivers.size >= driverCapacity(r)))) {
        refuse(409, "Conflict"); return true;
      }
      const peer = req.socket.remoteAddress;
      const proxy = req.headers["x-real-ip"];
      const ip = origin.startsWith("https:") && peer === "127.0.0.1" && typeof proxy === "string" && isIP(proxy) ? proxy : peer;
      if (connections.size >= MAX_DRIVERS + 4 || (!d && [...r.drivers.values()].filter(p => p.ip === ip).length >= MAX_DRIVERS)) {
        refuse(429, "Too Many Requests"); return true;
      }
      wss.handleUpgrade(req, socket, head, ws => {
        r.contactSync ??= createContactSync(wire.resolveCarToCarObbCollision, spec);
        r.scContact ??= createSafetyCarContact(wire.resolveCarToCarObbCollision, spec, scSpec);
        r.contactSync?.forget(id);
        r.scContact?.forget(id);
        if (d?.ws) d.ws.terminate();
        if (!d) {
          d = { id, key, ip, ready: false, memory: new wire.StateInfoMemory(), frames: 0, frameWindow: now(),
            controls: 0, controlWindow: now(), lastFrame: -Infinity, infoAt: 0, penaltyS: 0, dq: false };
          if (driver) d.passIdentity = driver;
          if (legacyEntrant) d.legacyEntrant = { series: r.event.preset.qualifyingSeries, entrant: legacyEntrant };
          r.drivers.set(id, d);
        } else {
          d.memory = new wire.StateInfoMemory(); d.infoAt = 0;
          if (r.timed) {
            d.lastFrame = -Infinity;
            if (d.motion) delete d.motion.deferredMs;
            if (d.timedPath?.motion) delete d.timedPath.motion.deferredMs;
            if (d.miniTiming) { d.miniTiming.invalidLap = true; if (d.miniTiming.prev) d.miniTiming.prev.on = false; }
          }
        }
        installSocket(r, d, ws);
      });
      return true;
    },
    inspect() { const r = roomFor(); return r ? snapshot(r, null, true) : null; },
    inspectSessionArchives() {
      return Object.fromEntries(Object.entries(archives).filter(([key, a]) =>
        raceArchiveKeys.includes(key) && segmentIds.includes(a?.segment) && a?.results?.final === true).map(([key, a]) => [key, {
        sessionType: a.sessionType, segment: a.segment, vehicle: raceVehicle(a.vehicle), at: a.at, raceId: a.raceId, results: a.results,
      }]));
    },
    forceCloseTarget() {
      const r = roomFor();
      return { raceId: r?.start?.id ?? null, finished: r?.book?.final === true };
    },
    running() { const r = roomFor(); return !!r?.start && !r.warmup && !r.book.final; },
    awaitingPitCount() { return awaitingPitCount(roomFor()); },
    refreshGrid() { refreshGrid(roomFor()); },
    forceClose() {
      const abandoned = room;
      room = null;
      if (abandoned) retireRoom(abandoned, true);
    },
    command(input, actor) {
      const r = roomFor();
      if (!r) throw invalid(409, "请先发布一节联机场次。");
      tick(r);
      // Gap telemetry can move between queued and collecting faster than a steward page polls.
      // Scope explicit SC actions to the same race and deployment; the command revalidates the current phase.
      const scScope = (input.action === "live-safety-car" || (input.action === "live-flag" && input.flag === "red")) &&
        input.safetyCarEpoch !== undefined;
      const serviceScope = input.action === "live-ai-red-service";
      const stale = serviceScope ? !asTime(input.redAt) || input.redAt !== r.restart?.serviceAt
        : scScope ? !Number.isSafeInteger(input.safetyCarEpoch) || input.safetyCarEpoch !== r.safetyCarEpoch
        : input.liveRevision !== r.sequence;
      if (stale || (input.raceId ?? null) !== (r.start?.id ?? null)) {
        throw invalid(409, "赛况已变化，刷新裁判台后再操作。");
      }
      const t = now(), phase = phaseAt(r, t);
      if (serviceScope) {
        const { driver, compound, repair } = input, d = r.drivers.get(driver);
        if (typeof repair !== "boolean" || (compound !== null && !DRILL_RED_TYRES.has(compound)) || (compound === null && !repair))
          throw invalid(400, "请选择适用于车辆的换胎或维修项目。");
        if (phase !== "racing" || !canOrderDrillService(r, d, t) || (repair && d.redServiceSample.repairS === 0))
          throw invalid(409, "请确认车辆已在红旗队列停稳，且仍可执行所选服务。");
        // The native simulation uses the same tyre and repair clocks as other services.
        // A 200 ms allowance covers the discrete sampling interval at either end.
        const minimumMs = Math.max(compound ? 2200 : 0, repair ? d.redServiceSample.repairS * 1000 : 0) - 200;
        d.redService = { serviceAt: input.redAt, state: "pending", job: nonce(), compound, repair, minimumMs, issuedAt: t };
        r.sequence++;
        record(r, "ai-red-service", actor, { driver, compound, repair });
        announce(r);
        return;
      }
      if (input.action === "live-start") {
        if (!r.trackDiscipline) throw invalid(409, "本布局缺少已核验的白线或赛车轮胎数据，暂不能放行正式计时。");
        if (!r.timed && r.qualifying?.locked === false) throw invalid(409, "请先确认正式发车表，再放行暖胎圈。");
        const field = activeDrivers(r);
        if (r.qualifying?.complete) throw invalid(409, "此排位节次或正赛已经结算。请发布下一场次。");
        if (r.qualifying?.entrants) {
          const slot = d => r.qualifying.entrants.indexOf(qualifying.entrant(d, r.event.preset));
          field.sort((a, b) => slot(a) - slot(b));
        }
        const emptyQualifying = r.drill && r.timed && r.qualifying?.drillSeats?.length === 0;
        if (phase !== "lobby" || field.length < (emptyQualifying ? 0 : r.timed && (!r.drill || r.qualifying) ? 1 : 2) || field.some(d => !d.ready)) throw invalid(409,
          r.drill ? "请先在观赛窗口加载完整 AI 车阵。" : r.timed ? "需要至少一位在线车手，所有人准备后才能开放赛道。" : "需要至少两位在线车手，所有人准备后才能发车。");
        const useWarmup = !r.timed && (!r.drill || r.event.preset.race.aiStart === "warmup");
        if ((!r.drill || useWarmup) && (r.layout?.grid?.length ?? 0) < field.length)
          throw invalid(409, "此布局缺少足够的正式发车位。");
        if (requiredPitStops(r) && (r.layout?.serviceBoxes?.length ?? 0) < field.length)
          throw invalid(409, "此布局缺少足够的有效维修工位。请关闭强制进站，或更换布局。");
        const start = { ...settings(r), id: nonce(), lightsStartHostMs: t + (r.timed ? TIMED_NOTICE_MS : useWarmup ? START_NOTICE_MS : startNoticeMs(r.event.preset.trackId, false)), holdMs: 500, grid: field.map(d => d.id) };
        r.start = start;
        if (r.timed) {
          if (!r.layout?.samples?.length) { r.start = null; throw invalid(409, "计时赛道数据尚未载入。"); }
          r.timedStaging = field.length <= (r.layout.pitCapacity ?? 22) ? "pit" : "grid";
          r.outAt = start.lightsStartHostMs;
        }
        else if (useWarmup) r.warmup = { stage: "hold", releaseAt: start.lightsStartHostMs, lightsStartHostMs: null, lightsOutHostMs: null, armedGrid: null };
        else r.outAt = start.lightsStartHostMs + START_LIGHTS_MS;
        r.book = wire.newResultBook(start);
        r.sequence++;
        record(r, "start", actor);
        if (emptyQualifying) { seal(r, actor); return; }
        announce(r, true);
        return;
      }
      if (input.action === "live-warmup-lights") {
        const state = warmupState(r, t);
        if (state?.runnerVisibility === "stale")
          throw invalid(409, "演练窗口的画面回传已中断，请切回前台并等待新的车辆画面。");
        if (phase !== "grid" || !state?.canStart) throw invalid(409, "请等所有车手完成暖胎圈并在对应发车位停稳。");
        r.warmup.stage = "lights";
        // The formation-lap advice ends when the official lights are armed.
        // Keep scored-lap sanctions and incident evidence independent.
        r.zones.clear();
        for (const d of r.drivers.values()) {
          if (d.marshalSpeed?.length) d.marshalSpeed.length = 0;
          d.marshalStranded = d.marshalImpactAt = null;
        }
        r.warmup.lightsStartHostMs = t + startNoticeMs(r.event.preset.trackId, true);
        r.warmup.lightsOutHostMs = r.warmup.lightsStartHostMs + START_LIGHTS_MS;
        r.warmup.armedGrid = gridKey(state.drivers);
        r.sequence++;
        record(r, "warmup-lights", actor);
        announceWithTiming(r);
        return;
      }
      if (input.action === "live-reset") {
        if (phase !== "finished") throw invalid(409, "请先结束本场比赛。");
        room = null;
        retireRoom(r);
        return;
      }
      if (input.action === "live-finish") {
        if (phase !== "racing") throw invalid(409, "比赛开始后才能结算。");
        seal(r, actor);
        return;
      }
      if (input.action === "live-bulletin" || input.action === "live-bulletin-clear") {
        if (!["racing", "finished"].includes(phase)) throw invalid(409, "本节开始后可公布调查通告。");
        changeBulletin(r, input, actor, t);
        return;
      }
      const releaseAfterFinish = r.timed && phase === "finished" && r.redAt !== null && input.action === "live-flag" && input.flag === "green";
      if (phase !== "racing" && !releaseAfterFinish) throw invalid(409, "赛中指令在发车后可用。");
      if (input.action === "live-restart-lineup") {
        if (r.restart?.stage !== "return" || r.drill || !r.restart.lineup) throw invalid(409, "本场次没有待确认的重启顺位。");
        const eligibleIds = eligible(r).map(d => d.id);
        const proposed = input.order ?? r.restart.lineup.filter(id => eligibleIds.includes(id));
        if (!Array.isArray(proposed) || proposed.length !== eligibleIds.length ||
            new Set(proposed).size !== proposed.length || proposed.some(id => !eligibleIds.includes(id)))
          throw invalid(400, "请为每位仍在比赛中的车手确认唯一的重启顺位。");
        r.restart.lineup = proposed.slice();
        r.restart.lineupConfirmed = true;
        r.sequence++;
        record(r, "restart-lineup", actor, { order: proposed.slice(), checkpoint: r.restart.checkpoint });
        announce(r);
        return;
      }
      if (input.action === "live-restart") {
        if (r.timed) throw invalid(409, "计时场次红旗后可用绿旗直接开放赛道。");
        const method = input.restartMethod === undefined ? "rolling" : input.restartMethod;
        if (method !== "rolling" && method !== "standing") throw invalid(400, "请选择静止重启或滚动重启。");
        if (r.restart?.stage !== "return" || !restartState(r, t).canRelease)
          throw invalid(409, "请等仍在比赛中的车手在维修区排好队，再放行编队。");
        if (method === "standing" && (r.layout.grid?.length ?? 0) < eligible(r).length)
          throw invalid(409, "此布局缺少足够的静止发车位，请选择滚动重启。");
        if (r.restart.lineup && !r.restart.lineupConfirmed) {
          r.restart.lineupConfirmed = true;
          record(r, "restart-lineup", actor, { order: r.restart.lineup.slice(), checkpoint: r.restart.checkpoint });
        }
        r.restart.stage = "countdown";
        for (const d of r.drivers.values()) cancelRedService(d);
        r.restart.method = method;
        r.resumeAt = t + 10_000;
        r.sequence++;
        record(r, "restart-release", actor, { restartMethod: method });
        announceWithTiming(r);
        return;
      }
      if (input.action === "live-safety-car") {
        if (typeof wire.advanceVscDelta !== "function" || typeof wire.vscReferenceSpeedMs !== "function" ||
            !Number.isFinite(wire.VSC_INITIAL_DELTA_S)) throw invalid(503, "安全车节奏数据未能载入。");
        const action = issueSafetyCar(r, input.mode, t);
        if (action === "sc-deploy") { r.safetyCarEpoch++; r.allGreenUntil = null; }
        r.sequence++;
        record(r, action, actor);
        announceWithTiming(r);
        return;
      }
      if (input.action === "live-flag") {
        const flag = input.flag;
        if (!["green", "vsc", "red"].includes(flag)) throw invalid(400, "请选择有效旗号。");
        if (flag === "red" && (r.flag !== "red" || r.restart?.stage === "countdown")) {
          suspend(r, t, actor);
          return;
        }
        if (r.sc) throw invalid(409, "安全车流程进行中，请使用安全车召回或红旗指令。");
        if (r.timed) {
          if (flag !== "green" || r.redAt === null) throw invalid(409, "练习赛和排位赛使用红旗与绿旗管理赛道。");
          r.neutralMs = paused(r, r.endedAt ?? t);
          r.redAt = null;
          r.flag = "green";
          r.zones.clear();
          r.sequence++;
          record(r, "green", actor);
          announceWithTiming(r);
          return;
        }
        if (r.restart) {
          const state = restartState(r, t);
          if (flag !== "green" || state.armed || !(r.restart.method === "standing" ? state.canGreen : state.canArm))
            throw invalid(409, state.armed ? "重启指令已发出，正在等待发车条件。" : r.restart.method === "standing"
              ? "请等所有车手在对应发车位停稳，再启动发车灯。" : "请等待编队领跑车实际驶出维修区，再安排过线绿旗。");
          if (r.restart.method === "standing") {
            r.restart.stage = "lights";
            r.contactSync?.clear();
            r.restart.lightsStartHostMs = t + startNoticeMs(r.event.preset.trackId, true);
            r.restart.lightsOutHostMs = r.restart.lightsStartHostMs + START_LIGHTS_MS;
            r.restart.armedGrid = gridKey(state.drivers);
            record(r, "restart-lights", actor, { restartMethod: "standing" });
          } else {
            r.restart.armedAt = t;
            record(r, "restart-arm", actor, { restartMethod: "rolling" });
          }
          r.sequence++;
          announce(r);
          return;
        }
        if (flag === "vsc") {
          if (r.vsc || r.flag !== "green") throw invalid(409, "当前赛况无法出示虚拟安全车。");
          if (typeof wire.advanceVscDelta !== "function" || typeof wire.vscReferenceSpeedMs !== "function" ||
              ![wire.VSC_INITIAL_DELTA_S, wire.VSC_ENDING_MIN_S, wire.VSC_ENDING_MAX_S].every(asTime) ||
              !r.layout?.samples?.length || !r.layout.samples.every(s => Number.isFinite(s.v) && s.v >= 0)) {
            throw invalid(503, "虚拟安全车数据未能载入，请检查赛车服务版本。");
          }
          r.vsc = { phase: "deployed", startedAt: t, greenAt: null };
          r.allGreenUntil = null;
          r.flag = "vsc";
          r.sequence++;
          for (const d of eligible(r)) { d.vscRun = null; vscSample(r, d, wire); }
          record(r, "vsc", actor);
          announceWithTiming(r);
          return;
        }
        if (flag === "green" && r.vsc) {
          if (r.vsc.phase !== "deployed") throw invalid(409, "虚拟安全车已进入解除流程。");
          const draw = vscRandom();
          const blend = Number.isFinite(draw) ? Math.max(0, Math.min(1, draw)) : .5;
          r.vsc.phase = "ending";
          r.vsc.greenAt = t +
            Math.round(1000 * (wire.VSC_ENDING_MIN_S + blend * (wire.VSC_ENDING_MAX_S - wire.VSC_ENDING_MIN_S)));
          r.sequence++;
          record(r, "vsc-ending", actor);
          announceWithTiming(r);
          return;
        }
        throw invalid(409, "当前已经是此旗号。");
      }
      if (input.action === "live-penalty") {
        const d = r.drivers.get(input.driver), kind = input.kind, reason = clean(input.reason, 140);
        const kinds = r.penalties ? [...stewardPenaltyKinds, "dq", "retire"] : ["plus5", "plus10", "dq", "retire"];
        if (!assigned(r, d) || d.dq || d.retired || !kinds.includes(kind) ||
            (r.timed && !["dq", "retire"].includes(kind)) ||
            (kind === "retire" && r.book.reports[d.id]) || !reason || r.sanctions.length >= 60) {
          throw invalid(400, "请选择有效的参赛车手、判罚种类并填写原因。");
        }
        applySanction(r, d, kind, reason, t, actor);
        postResult(r);
        announce(r, d.dq);
        return;
      }
      throw invalid(400, "未知裁判指令。");
    },
    close() {
      for (const timer of timers) clearInterval(timer);
      for (const ws of viewers.clients) ws.terminate();
      viewers.close();
      for (const ws of connections) ws.terminate();
      drillWss.close();
      wss.close();
    },
  };
}
