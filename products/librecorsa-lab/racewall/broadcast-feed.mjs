import { createHmac } from "node:crypto";
import { compareTimedDrivers, isTimedSession, miniTimingFor } from "./live-timing.mjs";
import { broadcastPitTiming } from "./mandatory-pit.mjs";

export const broadcastApi = "/api/race-broadcast";
export const watchCode = event => createHmac("sha256", event.code).update("pitwall/race/spectator/v1").digest("base64url").slice(0, 16);
export const isMixedAi = preset => preset?.mode === "solo" && preset.managedSolo === true;
export const isManagedAi = preset => preset?.mode === "drill" || isMixedAi(preset);
export const canWatch = event => event?.active && (event.preset.mode === "multiplayer" || isManagedAi(event.preset));

// The event fixes both the presentation car and its approved physics. BMW's
// original model uses the same sim as AMG in LibreCorsa's native codec.
export const raceCars = Object.freeze({
  lc26: { label: "LC26 Prototype · 2026 方程式", physics: "lc26", carClass: "f1" },
  lc25: { label: "LC25 Prototype · 2025 方程式", physics: "lc25", carClass: "f1" },
  "amg-gt3": { label: "Mercedes-AMG GT3 Evo", physics: "amg-gt3", carClass: "gt3" },
  "bmw-m4-gt3": { label: "BMW M4 GT3 Evo", physics: "amg-gt3", carClass: "gt3" },
});
export const raceVehicle = vehicle => Object.hasOwn(raceCars, vehicle) ? vehicle : "lc26";

export function broadcastInfo(event) {
  const { name, trackId, vehicle, mode, conditions, race, sessionType, segment, durationMinutes } = event.preset;
  return { name, trackId, vehicle: raceVehicle(vehicle), mode, conditions, race: { laps: race.laps },
    ...(isMixedAi(event.preset) && { managedSolo: true }),
    ...(isTimedSession({ event }) && { sessionType, segment, durationMinutes }) };
}

function racingGaps(rows, classified, r, t) {
  const published = new Map(), finishers = rows.filter(d => Number.isFinite(classified.get(d.id)?.timeS));
  const firstFinish = finishers[0] && classified.get(finishers[0].id).timeS;
  for (const d of finishers) published.set(d.id, { basis: "finish", relative: classified.get(d.id).timeS - firstFinish, estimated: false });
  const running = rows.filter(d => !d.dq && !d.retired && !published.has(d.id) && Number.isFinite(d.progress?.distM) &&
    Number.isFinite(d.motion?.t) && t - d.motion.t < 1800);
  if (running.length < 1) return published;
  const reference = running[0], slowest = running.at(-1);
  const newest = reference.miniTiming?.furthestGate;
  const commonGate = [...(slowest.miniTiming?.times?.keys() ?? [])].reverse().find(gate =>
    (!Number.isFinite(newest) || newest - gate <= 5) && running.every(d => d.miniTiming?.times?.has(gate)));
  if (commonGate !== undefined) {
    const passes = running.map(d => d.miniTiming.times.get(commonGate));
    if (passes.every((at, i) => Number.isFinite(at) && (i === 0 || at >= passes[i - 1]))) {
      for (const [i, d] of running.entries()) published.set(d.id, { basis: "gate", relative: (passes[i] - passes[0]) / 1000, estimated: false });
      return published;
    }
  }
  // Compare estimates at a single pace. Dividing each pair by a different
  // follower's speed can display a closer car as being further off the lead.
  const pace = running.find(d => d.speed > 35)?.speed;
  if (!r.restart && Number.isFinite(pace)) for (const d of running) {
    published.set(d.id, { basis: "now", relative: (reference.progress.distM - d.progress.distM) / (pace / 3.6), estimated: true });
  }
  return published;
}

export function timingRows(r, t) {
  const rows = [...r.drivers.values()].filter(d => d.identity && (!r.start || r.start.grid.includes(d.id)));
  const order = new Map(r.start?.grid.map((id, i) => [id, i]));
  const classified = new Map(r.result?.rows.map(row => [row.peer, row]));
  if (isTimedSession(r)) {
    rows.sort((a, b) => compareTimedDrivers(a, b) || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const bestOf = d => !d?.dq && Number.isFinite(d?.miniTiming?.bestLapMs) ? d.miniTiming.bestLapMs : null;
    const best = bestOf(rows[0]);
    return rows.map((d, i) => {
      const mini = miniTimingFor(r, d), validBest = bestOf(d), ahead = bestOf(rows[i - 1]);
      const result = classified.get(d.id);
      const pitTiming = broadcastPitTiming(d, t);
      return {
        id: d.id, position: validBest == null ? null : i + 1, name: d.identity.name, code: d.identity.code,
        ...(r.drill && order.has(d.id) && { grid: order.get(d.id) + 1 }),
        ...(d.identity.carNumber != null && { carNumber: d.identity.carNumber }),
        color: d.identity.color ?? "#d3dde7", speed: d.speed ?? null, pit: d.motion?.pit != null, ...(pitTiming && { pitTiming }),
        tyre: d.drillTyre ?? d.viewPacket?.race?.cmp ?? null, lap: mini?.lap ?? null, dq: !!d.dq, retired: !!d.retired,
        finished: r.book?.final === true || d.timedDone === true, classified: result?.position != null || validBest != null,
        hasPose: !!d.viewPacket && t - d.viewAt < 3000, liveGap: false, lapDiff: 0,
        gap: validBest == null || best == null ? null : (validBest - best) / 1000,
        interval: validBest == null || ahead == null ? null : (validBest - ahead) / 1000, intervalLiveGap: false,
        mini,
      };
    });
  }
  rows.sort((a, b) => {
    const ra = classified.get(a.id), rb = classified.get(b.id);
    if (r.book?.final && ra && rb) return ra.position - rb.position;
    return Number(a.dq || a.retired || false) - Number(b.dq || b.retired || false) ||
      ((ra?.timeS ?? Infinity) - (rb?.timeS ?? Infinity)) ||
      (b.progress?.distM ?? -1000) - (a.progress?.distM ?? -1000) ||
      (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
  });
  const leader = rows[0];
  const minis = new Map(rows.map(d => [d.id, miniTimingFor(r, d)]));
  const gapTimes = racingGaps(rows, classified, r, t);
  return rows.map((d, i) => {
    const official = classified.get(d.id);
    const mini = minis.get(d.id);
    const pitTiming = broadcastPitTiming(d, t);
    const lapDiff = leader?.progress && d.progress ? Math.floor((leader.progress.distM - d.progress.distM) / r.length) : 0;
    function between(ahead) {
      if (!ahead) return { value: null, estimated: false };
      if (ahead === d) return { value: null, estimated: false };
      const a = gapTimes.get(ahead.id), b = gapTimes.get(d.id);
      if (a && b && a.basis === b.basis) return { value: Math.max(0, b.relative - a.relative), estimated: b.estimated };
      return { value: null, estimated: false };
    }
    const gap = between(leader), interval = between(rows[i - 1]);
    return {
      id: d.id, position: i + 1, name: d.identity.name, code: d.identity.code,
      ...(r.drill && order.has(d.id) && { grid: order.get(d.id) + 1 }),
      ...(d.identity.carNumber != null && { carNumber: d.identity.carNumber }),
      color: d.identity.color ?? "#d3dde7", speed: d.speed ?? null, pit: d.motion?.pit != null, ...(pitTiming && { pitTiming }),
      tyre: d.drillTyre ?? d.viewPacket?.race?.cmp ?? null, lap: d.progress ? Math.min(d.progress.laps + 1, r.event.preset.race.laps) : null,
      dq: !!d.dq, retired: !!d.retired || !!(r.book?.final && official?.dnf), finished: official?.timeS != null,
      hasPose: !!d.viewPacket && t - d.viewAt < 3000, liveGap: gap.estimated, gap: gap.value, lapDiff,
      interval: interval.value, intervalLiveGap: interval.estimated, mini,
    };
  });
}

// Rebase the sender onto the server epoch without treating arrival jitter as
// movement. A reloaded sender or clock step starts a new offset, while the wire
// stamp remains monotonic for an existing viewer. A keyframe can repeat a pose.
const maxViewClockSkewMs = 450;
export function broadcastPoseTimestamp(driver) {
  const arrival = driver.viewAt, source = driver.viewPacket.timestampMs;
  const last = driver.viewClock;
  if (last?.arrival === arrival) return last.at;
  const delta = last ? source - last.source : NaN;
  const elapsed = last ? last.at + delta : NaN;
  const followsSource = delta > 0 && Number.isFinite(elapsed) && Math.abs(elapsed - arrival) <= maxViewClockSkewMs;
  const at = last ? Math.max(last.at + 1, followsSource ? elapsed : arrival) : arrival;
  driver.viewClock = { arrival, source, at };
  return at;
}

// Length-prefixed native frames are encoded just once for every spectator; no driver sockets use this path.
export function encodeView(wire, room, t) {
  const packets = [];
  const keyframe = room.viewKeyframe === true;
  room.viewKeyframe = false;
  for (const d of room.drivers.values()) {
    const p = d.viewPacket;
    if (!p || t - d.viewAt > 2500 || (!keyframe && d.viewAt <= (d.sentAt ?? -Infinity))) continue;
    const outgoing = { ...p, timestampMs: broadcastPoseTimestamp(d), seq: 0, sendDelayMs: 0 };
    const info = wire.stateInfoJson(outgoing);
    const full = keyframe || info !== d.watchInfo || t - (d.watchInfoAt ?? 0) >= 1000;
    const bytes = wire.encodeState(outgoing, full ? info : undefined);
    if (full) { d.watchInfo = info; d.watchInfoAt = t; }
    if (!bytes?.byteLength || bytes.byteLength > 4096) continue;
    const head = Buffer.allocUnsafe(2);
    head.writeUInt16LE(bytes.byteLength);
    packets.push(head, Buffer.from(bytes));
    d.sentAt = d.viewAt;
  }
  return packets.length ? Buffer.concat(packets) : null;
}
