import React, { useEffect, useState, type ReactNode } from "react";
import { createInvestigationTicker } from "./broadcast-investigation.mjs";

type InvestigationFrame = {
  bulletin?: { id: string; kind: "investigation"; text: string; startedAt: number; expiresAt: number } | null;
  serverTime?: number; receivedAt: number;
};
type VisibleInvestigation = { id: string; text: string; endsAt: number };

function useInvestigation(frame?: InvestigationFrame | null) {
  const [observe] = useState(() => createInvestigationTicker());
  const [visible, setVisible] = useState<VisibleInvestigation | null>(null);
  useEffect(() => { setVisible(observe(frame, performance.now())); }, [observe, frame]);
  useEffect(() => {
    if (!visible) return;
    const expire = () => setVisible(current => current === visible ? null : current);
    const onVisible = () => { if (!document.hidden && performance.now() >= visible.endsAt) expire(); };
    const timer = window.setTimeout(expire, Math.max(0, Math.ceil(visible.endsAt - performance.now())));
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [visible]);
  return frame?.bulletin ? visible?.text : null;
}

const views = [
  ["tv_side", "赛道镜头"], ["tv_pod", "车载"], ["cockpit", "座舱"], ["chase", "追车"], ["helicopter", "空中"],
] as const;
export type BroadcastView = (typeof views)[number][0];

export function BroadcastCameraControls({ view, onView }: { view: BroadcastView; onView: (view: BroadcastView) => void }) {
  return <div className="broadcast-tools" role="group" aria-label="转播镜头">
    {views.map(([id, label]) => <button key={id} type="button" aria-pressed={view === id}
      title={id === "tv_pod" ? "车载转播 · Halo 遥测" : id === "cockpit" ? "第一人称座舱" : undefined}
      onClick={() => onView(id)}>{label}</button>)}
  </div>;
}

export function BroadcastFollow({ view, name, place, children }: {
  view: BroadcastView; name?: string | null; place?: string | null; children?: ReactNode;
}) {
  return <div className="broadcast-ident" aria-live="off">
    <span>{views.find(([id]) => id === view)?.[1]}</span><strong>{name ?? "尚无车手画面"}</strong>
    {place && <span>{place}</span>}{children}
  </div>;
}

export function BroadcastDirection({ investigationFrame }: {
  investigationFrame?: InvestigationFrame | null;
}) {
  const bulletin = useInvestigation(investigationFrame);
  return <div className="race-tv-direction">
    {bulletin && <div className="race-strap race-tv-control" data-tone="investigation" role="status">
      <span className="race-tv-control-mark" aria-hidden="true">RC</span>
      <div className="race-tv-control-copy">
        <strong>PITWALL 裁判组</strong><span>{bulletin}</span>
      </div>
      <div className="race-tv-control-signal"><span aria-hidden="true">!</span></div>
    </div>}
  </div>;
}
