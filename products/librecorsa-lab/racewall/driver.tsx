import React, { useEffect, useRef, useState } from "react";
import { exchange, radio } from "./ui/protocol.mjs";

type Call = { id: string; kind: keyof typeof radio; state: "sent" | "delivered"; expires: number };
type Seat = { id: string; driverKey: string; engineerKey: string; circuit: string };
type Frame = { circuit: string; phase: string; [key: string]: unknown };
type Capture = { frame: Frame; circuit?: { id: string; lengthM: number; line: number[][] } };
declare global {
  interface Window { __lcRaceWallCapture?: (line?: boolean) => Capture | null }
}

const capture = (line = false) => window.__lcRaceWallCapture?.(line) ?? null;
const closeSeat = (seat: Seat, keepalive = false) => exchange(location.origin, "/close", {
  id: seat.id, key: seat.driverKey, method: "POST", keepalive,
});

export function DriverWall({ circuitId }: { circuitId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inviteBox = useRef<HTMLInputElement>(null);
  const [seat, setSeat] = useState<Seat | null>(null);
  const [name, setName] = useState("");
  const [call, setCall] = useState<Call | null>(null);
  const [notice, setNotice] = useState("");
  const [net, setNet] = useState("等待遥测");
  const [busy, setBusy] = useState(false);
  const [acking, setAcking] = useState(false);
  const opening = useRef(false);
  const seq = useRef(0);
  const invite = seat ? location.origin + "/engineer/#" + seat.id + "." + seat.engineerKey : "";

  useEffect(() => {
    const open = () => { if (!dialog.current?.open) dialog.current?.showModal(); };
    window.addEventListener("racewall-open", open);
    return () => window.removeEventListener("racewall-open", open);
  }, []);

  useEffect(() => {
    if (!seat) return;
    if (seat.circuit !== circuitId) {
      setSeat(null);
      setCall(null);
      setNotice("已切换赛道。请为这个布局开启新席位。");
      void closeSeat(seat).catch(() => {});
      return;
    }
    const ctrl = new AbortController();
    let timer: number;
    let timerCall: number;
    let current: string | null = null;
    const hide = () => { current = null; clearTimeout(timerCall); setCall(null); };
    const tick = async () => {
      let next = 250;
      const c = capture()?.frame;
      const frame = c?.circuit === circuitId ? c : { phase: "loading", circuit: circuitId };
      try {
        const value = await exchange(location.origin, "/frame", {
          id: seat.id, key: seat.driverKey, data: { ...frame, seq: seq.current++ }, signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        setNet(frame.phase === "driving" ? "正在发送遥测" : frame.phase === "title" ? "等待车手上赛道" : "遥测已暂停");
        const latest = capture()?.frame;
        const pending: Call | undefined = latest?.phase === "driving" && latest.epoch === frame.epoch && !document.hidden ? value.pending?.[0] : undefined;
        if (!pending) { if (current) hide(); }
        else if (radio[pending.kind] && pending.id !== current) {
          current = pending.id;
          setCall(pending);
          clearTimeout(timerCall);
          timerCall = window.setTimeout(hide, Math.max(0, pending.expires - value.now));
        }
      } catch (e: any) {
        if (ctrl.signal.aborted) return;
        hide();
        setNet("遥测连接中断");
        if ([401, 410].includes(e?.status)) {
          setSeat(null); setNotice("席位已失效，请重新开启。");
          return;
        }
        next = 900;
      }
      if (!ctrl.signal.aborted) timer = window.setTimeout(tick, next);
    };
    const leaving = (e: PageTransitionEvent) => {
      if (!e.persisted) void closeSeat(seat, true).catch(() => {});
    };
    const vis = () => { if (document.hidden) hide(); };
    window.addEventListener("pagehide", leaving);
    document.addEventListener("visibilitychange", vis);
    void tick();
    return () => {
      ctrl.abort();
      clearTimeout(timer); clearTimeout(timerCall);
      window.removeEventListener("pagehide", leaving);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [seat, circuitId]);

  useEffect(() => {
    if (!seat || !call || call.state !== "sent" || document.hidden) return;
    // Only mark received after React has mounted the visible radio cue.
    const repaint = requestAnimationFrame(() => {
      void exchange(location.origin, "/ack", { id: seat.id, key: seat.driverKey, data: { call: call.id, state: "delivered" } }).catch(() => {});
    });
    return () => cancelAnimationFrame(repaint);
  }, [seat, call]);

  async function begin(event: React.FormEvent) {
    event.preventDefault();
    if (opening.current) return;
    opening.current = true;
    setNotice(""); setBusy(true);
    try {
      const current = capture(true);
      if (current?.circuit?.id !== circuitId) throw Error("赛道还没载入，请稍等。");
      const result = await exchange(location.origin, "/open", { data: { name, circuit: current.circuit } });
      seq.current = 0;
      setSeat({ ...result, circuit: circuitId }); setNet("等待车手上赛道");
    } catch (e: any) {
      setNotice(e?.name === "AbortError" ? "工程台连接超时，请重试。" : e?.message || "工程台暂时无法连通。");
    } finally { setBusy(false); opening.current = false; }
  }
  async function stop() {
    if (!seat || busy) return;
    setBusy(true);
    try { await closeSeat(seat); setNotice("席位已结束。"); }
    catch { setNotice("已停止发送遥测。工程师端会标为失联。"); }
    finally { setSeat(null); setCall(null); setBusy(false); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(invite); setNotice("邀请已复制。发给工程师即可。"); }
    catch { inviteBox.current?.select(); setNotice("请手动复制已选中的邀请链接。"); }
  }
  async function acknowledge() {
    if (!seat || !call || acking) return;
    if (capture()?.frame.phase !== "driving") { setCall(null); return; }
    setAcking(true);
    try {
      const result = await exchange(location.origin, "/ack", { id: seat.id, key: seat.driverKey, data: { call: call.id, state: "confirmed" } });
      setCall(v => v?.id === call.id ? null : v);
      if (result.state !== "confirmed") setNet("指令已结束");
    } catch { setNet("确认没有送达"); }
    finally { setAcking(false); }
  }

  return <>
    <dialog className="racewall-dialog" ref={dialog} aria-labelledby="racewall-driver-title" onClose={() => setNotice("")}>
      <div className="racewall-dialog-head"><div><p>PITWALL RACE</p><h2 id="racewall-driver-title">车队工程台</h2></div>
        <button type="button" onClick={() => dialog.current?.close()} aria-label="关闭车队设置">×</button></div>
      {seat ? <>
        <p>{net}。把这条邀请发给你的工程师，再继续下场。</p>
        <label htmlFor="racewall-invite">工程师邀请</label>
        <input id="racewall-invite" ref={inviteBox} value={invite} readOnly autoComplete="off" />
        <div className="racewall-dialog-actions"><button className="racewall-primary" onClick={() => void copy()} type="button">复制邀请</button>
          <button type="button" onClick={() => void stop()} disabled={busy}>结束席位</button></div>
      </> : <form onSubmit={begin}>
        <p>把本场的圈速、位置和车况发给工程师。对方的指令需要你亲自确认，不会接管赛车。</p>
        <label htmlFor="racewall-name">车手名</label>
        <input id="racewall-name" autoComplete="off" maxLength={28} required value={name} onChange={e => setName(e.target.value)} placeholder="输入车手名" />
        <div className="racewall-dialog-actions"><button type="submit" className="racewall-primary" disabled={busy}>{busy ? "正在开启…" : "开启车手席位"}</button>
          <a href="/engineer/" target="_blank" rel="noreferrer">打开工程台</a></div>
      </form>}
      {notice && <p className="racewall-notice" role="status">{notice}</p>}
      <p className="racewall-licence"><a href="/results/" target="_blank" rel="noreferrer">联赛成绩与申诉</a>　<a href="/about/">开源与素材署名</a></p>
    </dialog>
    {call && <aside className="racewall-cue" aria-label="车队指令">
      <div role="status"><strong>{radio[call.kind].label}</strong><small>{radio[call.kind].detail}</small></div>
      <button type="button" onClick={() => void acknowledge()} disabled={acking}>{acking ? "发送中" : "确认收到"}</button>
    </aside>}
  </>;
}
