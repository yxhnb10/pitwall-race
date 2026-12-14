import React, { useId, type ReactNode } from "react";

const compounds: Record<string, readonly [string, string]> = {
  supersoft: ["SS", "超软胎"], soft: ["S", "软胎"], medium: ["M", "中性胎"],
  hard: ["H", "硬胎"], intermediate: ["I", "半雨胎"], wet: ["W", "全雨胎"],
};

export type BroadcastPylonRow = {
  id: string; position: number | string | null; label: string; name?: string;
  color?: string | null; value?: string; valueHint?: string; tyre?: string | null;
  status?: "pit" | "retired" | "dq" | "leader"; fastest?: boolean; notice?: string;
};

export type BroadcastGapMode = "leader" | "interval";
export type BroadcastPylonFlag = {
  tone: "idle" | "grid" | "green" | "yellow" | "double-yellow" | "red" | "vsc" | "sc" | "formation" | "chequered";
  label: string; caution?: "hazard" | "slow"; vscEnding?: boolean; scPhase?: string; speed?: number | null;
};

export function broadcastCaution(zones: readonly { cause: "incident" | "slow" }[]) {
  return zones.some(zone => zone.cause === "incident") ? "hazard" : zones.some(zone => zone.cause === "slow") ? "slow" : undefined;
}

function PylonFlag({ flag }: { flag: BroadcastPylonFlag }) {
  const { tone, label, caution, vscEnding, scPhase, speed } = flag;
  const quiet = tone === "green" || tone === "idle" || tone === "grid";
  const yellow = tone === "yellow" || tone === "double-yellow";
  return <div className="race-pylon-flag" data-tone={tone} data-quiet={quiet || undefined}
    data-vsc-ending={vscEnding || undefined} data-broadcast-sc={scPhase} title={quiet ? undefined : label}>
    <span className="broadcast-flag race-pylon-sr" data-flag={tone} role="status" aria-atomic="true">{label}</span>
    {!quiet && <div className="race-pylon-flag-visual" aria-hidden="true">
      {tone === "vsc" ? <div className="race-pylon-vsc">
        <svg className="race-pylon-vsc-icon" viewBox="0 0 64 46" aria-hidden="true" focusable="false">
          <ellipse cx="32" cy="23" rx="30" ry="21" fill="none" stroke="currentColor" strokeWidth="3" />
          <path d="M10 33H54" fill="none" stroke="currentColor" strokeWidth="2" />
          <text x="32" y="29" textAnchor="middle">PW</text>
        </svg>
        <b>{(vscEnding ? ["VSC", "ENDING"] : ["VIRTUAL", "SAFETY", "CAR"]).map(word => <span key={word}>{word}</span>)}</b>
      </div> : <strong className="race-pylon-flag-head">{yellow ? tone === "double-yellow" ? "DOUBLE YELLOW" : "YELLOW FLAG"
        : tone === "sc" ? "SAFETY CAR" : tone === "red" ? "RED FLAG" : tone === "formation" ? "FORMATION" : "CHEQUERED FLAG"}</strong>}
      {yellow && caution && <span className="race-pylon-flag-detail">{caution === "hazard" ? "TRACK HAZARD" : "SLOW CAR"}</span>}
      {tone === "sc" && speed != null && Number.isFinite(speed) && <span className="race-pylon-flag-detail">{Math.round(speed)} km/h</span>}
    </div>}
  </div>;
}

export function broadcastFastestLapId<T extends { id: string }>(rows: readonly T[], bestLap: (row: T) => number | null | undefined) {
  let fastestId: string | undefined;
  let fastestMs = Infinity;
  for (const row of rows) {
    const ms = bestLap(row);
    if (typeof ms === "number" && ms > 0 && ms < fastestMs) {
      fastestId = row.id;
      fastestMs = ms;
    }
  }
  return fastestId;
}

const statusLabels = { pit: "进站", retired: "退赛", dq: "DSQ", leader: "领跑" };

function PylonMarks({ row }: { row: BroadcastPylonRow }) {
  if (!row.fastest && !row.notice) return null;
  return <span className="race-pylon-marks">
    {row.fastest && <span className="race-pylon-mark race-pylon-mark-fastest" title="全场最快有效圈">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
        <circle cx="8" cy="9.25" r="4.65" /><path d="M6.25 2.5h3.5M8 2.5V4.6m3.6 1 1-1M8 9.4l2-2.1" />
      </svg>
      <span className="race-pylon-sr">全场最快有效圈</span>
    </span>}
    {row.notice && <span className="race-pylon-mark race-pylon-mark-notice" title={row.notice}>
      <span aria-hidden="true">!</span><span className="race-pylon-sr">{row.notice}</span>
    </span>}
  </span>;
}

export function broadcastGap(row: { gap?: number | null; interval?: number | null; lapDiff: number;
  liveGap: boolean; intervalLiveGap?: boolean }, mode: BroadcastGapMode) {
  if (mode === "leader" && row.lapDiff > 0) return { value: `+${row.lapDiff} 圈`, valueHint: undefined };
  const seconds = mode === "interval" ? row.interval : row.gap;
  const estimated = mode === "interval" ? row.intervalLiveGap === true : row.liveGap;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? { value: `${estimated ? "≈" : "+"}${seconds.toFixed(1)}`,
      valueHint: estimated ? "按距离与车速估算，单位为秒" : "单位为秒" }
    : { value: "—", valueHint: undefined };
}

export function BroadcastPylon({ rows, valueLabel = "距首", selectedId, onSelect, onAuto,
  autoLabel = "自动跟拍", optionalLabel, flag, className = "", gapMode, onGapChange }: {
  rows: readonly BroadcastPylonRow[]; valueLabel?: string; selectedId?: string | null;
  onSelect?: (id: string) => void; onAuto?: () => void; autoLabel?: string; optionalLabel?: string; className?: string;
  gapMode?: BroadcastGapMode; onGapChange?: (mode: BroadcastGapMode) => void; flag?: BroadcastPylonFlag;
}) {
  const titleId = useId();
  const directRanking = flag?.tone === "green" || flag?.tone === "yellow" || flag?.tone === "vsc";
  const columnLabelClass = directRanking ? "race-pylon-sr" : undefined;
  const gapLabel = gapMode === "interval" ? "距前车" : "距首";
  const gapToggle = rows.length > 0 && gapMode && onGapChange ? <button type="button" className="race-pylon-gap-mode"
    title="切换距首和距前车" aria-label="显示距前车（距首／距前车切换）" aria-pressed={gapMode === "interval"}
    onClick={() => onGapChange(gapMode === "leader" ? "interval" : "leader")}>
    {gapLabel}<span aria-hidden="true">↔</span>
  </button> : null;
  return <aside className={`race-pylon ${className}`} data-direct-ranking={directRanking || undefined} aria-labelledby={titleId}>
    <header className="race-pylon-top">
      <h2 id={titleId} className="race-pylon-sr">计时塔</h2>
      <div className="race-pylon-brand">
        <img className="race-pylon-mark-image" src="/branding/pitwall-mark.webp" width={192} height={192} alt="" decoding="async" />
        <img className="race-pylon-wordmark" src="/branding/pitwall-wordmark.webp" width={704} height={123} alt="PITWALL" decoding="async" />
      </div>
    </header>
    {(optionalLabel || onAuto || gapToggle) && <div className="race-pylon-session">
      {gapToggle}
      <span>{optionalLabel}</span>
      {onAuto && <button className="race-pylon-auto" type="button" onClick={onAuto} aria-label={autoLabel} title={autoLabel}>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M3 6V3h3m4 0h3v3m0 4v3h-3m-4 0H3v-3" /><circle cx="8" cy="8" r="1.7" />
        </svg>
      </button>}
    </div>}
    {flag && <PylonFlag flag={flag} />}
    {rows.length ? <div className="race-pylon-scroll" role="region" aria-label="车手计时列表" tabIndex={0}>
      <table>
        <thead><tr><th scope="col" aria-label="名次"><span className={columnLabelClass}>P</span></th>
          <th scope="col"><span className={columnLabelClass}>车手</span></th>
          <th scope="col"><span className={columnLabelClass}>{gapToggle ? gapLabel : valueLabel}</span></th>
          <th scope="col" aria-label="轮胎"><span className={columnLabelClass}>胎</span></th></tr></thead>
        <tbody>{rows.map(row => {
          const tyre = row.tyre ? compounds[row.tyre.toLowerCase()] : undefined;
          const name = row.name || row.label;
          const status = row.status ?? (row.position === 1 ? "leader" : undefined);
          const content = <><i aria-hidden="true" style={row.color ? { color: row.color } : undefined} />
            <span>{row.label}</span></>;
          return <tr key={row.id} data-followed={selectedId === row.id} data-driver-status={status}>
            <td className="race-pylon-rank" data-classification={typeof row.position === "string" ? row.position : undefined}>
              <span>{row.position ?? "—"}</span>
            </td>
            <th scope="row">{onSelect ? <button className="race-pylon-driver" type="button" title={name}
              aria-label={"跟拍 " + name} aria-pressed={selectedId === row.id} onClick={() => onSelect(row.id)}>{content}</button>
              : <span className="race-pylon-driver" aria-label={name} title={name}>{content}</span>}</th>
            <td title={row.valueHint ?? (status ? statusLabels[status] : undefined)}>{row.value ?? "—"}</td>
            <td className="race-pylon-tyre">
              {tyre ? <abbr data-tyre={tyre[0]} title={tyre[1]} aria-label={tyre[1]}>{tyre[0]}</abbr> : "—"}
              <PylonMarks row={row} />
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <p className="race-pylon-empty">等待车手进入候场</p>}
  </aside>;
}

export function BroadcastStrap({ tone = "idle", children, label = "赛况", className = "" }: {
  tone?: string; children: ReactNode; label?: string; className?: string;
}) {
  return <div className={`race-strap ${className}`} data-tone={tone} role="status">
    <b className="race-strap-label">{label}</b><span className="race-strap-body">{children}</span>
  </div>;
}
