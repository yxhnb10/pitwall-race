import React from "react";

export type BroadcastPitTiming = {
  startedAt: number;
  finishedAt: number | null;
  laneMs: number | null;
  serviceMs: number | null;
  servicing: boolean;
};

export type BroadcastPitDriver = {
  id: string;
  name?: string;
  code?: string;
  color?: string | null;
  position?: number | null;
  pitTiming?: BroadcastPitTiming | null;
};

const completedHoldMs = 8_000;

function readPit(pit: BroadcastPitTiming | null | undefined, serverTime: number) {
  if (!pit || !Number.isFinite(pit.startedAt) || pit.startedAt > serverTime) return null;
  if (pit.finishedAt === null) return pit;
  return Number.isFinite(pit.finishedAt) && pit.finishedAt >= pit.startedAt && pit.finishedAt <= serverTime &&
    serverTime - pit.finishedAt < completedHoldMs ? pit : null;
}

export function pickBroadcastPit(rows: readonly BroadcastPitDriver[], followingId?: string | null, serverTime?: number | null) {
  if (typeof serverTime !== "number" || !Number.isFinite(serverTime)) return null;
  let active = null, complete = null;
  for (const row of rows) {
    const pit = readPit(row.pitTiming, serverTime);
    if (!pit) continue;
    const entry = { row, pit };
    if (row.id === followingId) return entry;
    if (pit.finishedAt === null) {
      if (!active || pit.startedAt > active.pit.startedAt) active = entry;
    } else if (!complete || pit.finishedAt > (complete.pit.finishedAt ?? -Infinity)) complete = entry;
  }
  return active ?? complete;
}

function seconds(ms: number | null) {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? `${(Math.round(ms / 100) / 10).toFixed(1)} s` : "—";
}

export function BroadcastPitCard({ rows, followingId, serverTime, className = "" }: {
  rows: readonly BroadcastPitDriver[]; followingId?: string | null; serverTime?: number | null; className?: string;
}) {
  const entry = pickBroadcastPit(rows, followingId, serverTime);
  if (!entry) return null;
  const { row, pit } = entry;
  const phase = pit.finishedAt !== null ? "exited" : pit.servicing ? "service" : "lane";
  const driver = row.code || row.name || row.id;
  return <aside className={`race-pit-card ${className}`} aria-label={`进站计时 · ${row.name || driver}`}
    data-pit-driver={row.id} data-pit-phase={phase}>
    <header className="race-pit-card-top">
      <span className="race-pit-card-driver">
        {typeof row.position === "number" && row.position > 0 && <small>P{row.position}</small>}
        {row.color && <i aria-hidden="true" style={{ color: row.color }} />}
        <strong>{driver}</strong>
      </span>
      <span className="race-pit-card-tag" aria-hidden="true">PIT</span>
    </header>
    <dl className="race-pit-card-values">
      <div><dt className="race-pit-card-phase" title="维修区总耗时">{phase === "exited" ? "已出站" : "进站中"}</dt>
        <dd data-pit-lane>{seconds(pit.laneMs)}</dd></div>
      <div><dt title="停车作业耗时">{phase === "service" ? "作业中" : "停车作业"}</dt><dd data-pit-service>{seconds(pit.serviceMs)}</dd></div>
    </dl>
  </aside>;
}
