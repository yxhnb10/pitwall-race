import React, { useId, useRef, useState } from "react";
import type { RedPitServiceRequest, RedPitServiceState } from "./room-protocol";

const tyreNames: Record<NonNullable<RedPitServiceRequest["compound"]>, string> = {
  supersoft: "超软胎", soft: "软胎", medium: "中性胎", hard: "硬胎", intermediate: "半雨胎", wet: "全雨胎",
};

export function RedPitServicePanel({ state, apply }: {
  state: RedPitServiceState;
  apply: (request: RedPitServiceRequest) => boolean;
}) {
  const id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<RedPitServiceRequest>({ compound: null, repair: false });
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState("");
  const active = state.busy || requested;
  const expanded = open && !active && !state.done && state.available;
  const compound = draft.compound !== null && state.compounds.includes(draft.compound) ? draft.compound : null;
  const repair = state.repairAvailable && draft.repair;
  const remain = Math.max(0, Math.ceil(state.remainingS));
  const close = () => { setOpen(false); setError(""); trigger.current?.focus({ preventScroll: true }); };

  if (state.done || active) return (
    <aside className="league-red-service" aria-label="红旗服务" data-service-state={state.done ? "done" : "active"}>
      <span className="league-red-service-status" role="status">
        <span>{state.done ? "红旗服务已完成" : "红旗服务进行中"}</span>
        {!state.done && state.busy && remain > 0 && <small aria-hidden="true">约 {remain} 秒</small>}
      </span>
    </aside>
  );

  return (
    <aside className="league-red-service" aria-label="红旗服务" data-service-state={expanded ? "editing" : "ready"}
      onKeyDown={event => {
        if (expanded && event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); }
      }}>
      <button ref={trigger} type="button" className="league-red-service-trigger" aria-expanded={expanded}
        aria-controls={id} aria-label={expanded ? "收起红旗服务" : undefined}
        onClick={() => { if (expanded) close(); else setOpen(true); }}>
        <span>红旗服务</span><span aria-hidden="true">{expanded ? "−" : "+"}</span>
      </button>
      <form id={id} className="league-red-service-form" aria-label="选择快车道维修项目" hidden={!expanded}
        onSubmit={event => {
          event.preventDefault();
          if (!expanded) return;
          if (!compound && !repair) { setError("先选择新胎或维修项目。"); return; }
          if (!apply({ compound, repair })) { setError("服务未开始，请保持停车后重试。"); return; }
          setRequested(true);
          setOpen(false);
          setError("");
        }}>
        <div className="league-red-service-tyre">
          <label htmlFor={`${id}-compound`}>轮胎</label>
          <select id={`${id}-compound`} name="compound" value={compound ?? ""}
            onChange={event => {
              const selected = state.compounds.find(tyre => tyre === event.currentTarget.value) ?? null;
              setDraft(prev => ({ ...prev, compound: selected })); setError("");
            }}>
            <option value="">保留当前{tyreNames[state.currentCompound]}</option>
            {state.compounds.map(tyre => <option key={tyre} value={tyre}>换上新{tyreNames[tyre]}</option>)}
          </select>
        </div>
        <label className="league-red-service-repair">
          <input type="checkbox" name="repair" checked={repair} disabled={!state.repairAvailable}
            onChange={event => {
              const checked = event.currentTarget.checked;
              setDraft(prev => ({ ...prev, repair: checked })); setError("");
            }} />
          <span>{state.repairAvailable ? "维修车损" : "当前无需维修"}</span>
        </label>
        <button className="league-red-service-apply" type="submit">确认服务</button>
        {error && <p className="league-red-service-error" role="alert">{error}</p>}
      </form>
    </aside>
  );
}
