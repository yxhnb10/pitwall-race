import React, { useEffect, useRef, useState } from "react";
import { LibreCorsaSimulator } from "@/components/LibreCorsaSimulator";
import { getMultiplayerManager } from "@/lib/sim/multiplayer-sync";
import { activateTrack } from "@/lib/track-registry";
import { decodeState, StateInfoMemory } from "@/lib/net/wire";
import { raceView } from "./broadcast-bridge";
import { hasMarshalPanelPhase } from "./marshal-panel-feed";
import { activeMarshalZones, driverReturnHref, forceCloseCode, marshalZoneLabel, readWeekendWatch, restartLampCount, watchRoomHref,
  type RoomFlag, type MarshalZone, type RestartMethod, type RestartStage, type WarmupStage, type TimedPhase, type WeekendWatch } from "./room-protocol";
import { StartLamps, WarmupLamp } from "./start-lamps";
import { createTimingDecoder, mountLiveTiming, watchTimingSilence } from "./ui/live-timing.mjs";
import { normalizeRaceCar, setRaceCar, raceCarName } from "./spec-car";
import { readSafetyCar, safetyCarTitle, type SafetyCarState } from "./safety-car-state";
import { BroadcastPylon, broadcastCaution, broadcastFastestLapId, broadcastGap, type BroadcastGapMode, type BroadcastPylonFlag, type BroadcastPylonRow } from "./broadcast-pylon";
import { BroadcastCameraControls, BroadcastDirection, BroadcastFollow, type BroadcastView } from "./broadcast-direction";
import { BroadcastPitCard, type BroadcastPitTiming } from "./broadcast-pit";
import { BroadcastCockpit, BroadcastCockpitFeed } from "./broadcast-cockpit";

type SessionType = "race" | "practice" | "qualifying";
type SessionMeta = { sessionType?: SessionType; segment?: string | null; durationMinutes?: number | null };
type EventInfo = NonNullable<React.ComponentProps<typeof LibreCorsaSimulator>["raceEvent"]> & SessionMeta & {
  name: string; mode: "multiplayer" | "drill" | "solo"; managedSolo?: boolean; trackId: string; race: { laps: number };
  relayWebSocket?: string;
};
const approvedWatchRelay = "wss://collector.pitwallf1.tech/api/pitwall-race-relay";
type Driver = {
  id: string; position: number | null; name: string; code: string; carNumber?: string; grid?: number; color: string; speed: number | null;
  lap: number | null; gap: number | null; lapDiff: number; liveGap: boolean; hasPose: boolean;
  interval?: number | null; intervalLiveGap?: boolean; pitTiming?: BroadcastPitTiming | null;
  tyre: string | null; pit: boolean; dq: boolean; retired: boolean; finished: boolean;
  vscDeltaS?: number | null; vscPit?: boolean; redDeltaS?: number | null; redPit?: boolean;
  mini?: { bestLapMs?: number | null } | null;
};
type Timing = SessionMeta & { type: "timing"; raceId?: string | null; phase: "lobby" | "grid" | "racing" | "finished"; flag: RoomFlag;
  vsc?: { phase: "deployed" | "ending"; startedAt: number } | null;
  safetyCar?: SafetyCarState | null;
  zones: MarshalZone[]; restartStage: RestartStage | null; restartArmed: boolean; restartMethod?: RestartMethod | null;
  restartLightsStartHostMs?: number | null; restartLightsOutHostMs?: number | null; serverTime?: number; receivedAt: number;
  startPanel?: unknown;
  warmupStage?: WarmupStage | null; warmupReleaseAt?: number | null;
  warmupLightsStartHostMs?: number | null; warmupLightsOutHostMs?: number | null;
  elapsedMs: number; startsInMs: number | null; lapCount: number; drivers: Driver[];
  remainingMs?: number | null; timedPhase?: TimedPhase | null;
  bulletin?: { id: string; kind: "investigation"; text: string; startedAt: number; expiresAt: number } | null };
const duration = (ms = 0) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(v => String(v).padStart(2, "0")).join(":");
};
const countdown = (ms: number | null) => {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};
const bestLap = (ms?: number | null) => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  const wholeMs = Math.round(ms);
  return Math.floor(wholeMs / 60_000) + ":" + ((wholeMs % 60_000) / 1000).toFixed(3).padStart(6, "0");
};
const watchTitle = (stage: WeekendWatch["stage"]) => stage === "race" ? "正赛" : stage;
function followNextWatch(code: string, next: WeekendWatch) {
  try {
    if (next.code !== code) location.replace(watchRoomHref(next));
    else {
      // The watch code is shared across one weekend. Guard the actual reload
      // so even a repeated obsolete response cannot keep the tab reloading.
      const state = history.state;
      if (state?.pitwallWatchAdvance === next.stage) return false;
      history.replaceState({ ...state, pitwallWatchAdvance: next.stage }, "");
      location.reload();
    }
    return true;
  } catch { return false; }
}
function flagText(t: Timing | null, connected: boolean, timed: boolean, zones: MarshalZone[]) {
  if (!connected) return "转播信号未连接";
  if (t?.phase === "finished") return timed ? t.flag === "red" ? "红旗 · 成绩已锁定" : "场次结束" : "比赛结束";
  if (timed && t?.timedPhase === "chequered" && t.flag !== "red") return "方格旗 · 完成当前计时圈";
  if (t?.warmupStage === "hold") return "暖胎圈 · 等待放行";
  if (t?.warmupStage === "lap") return zones.length ? `暖胎圈 · ${zones.map(marshalZoneLabel).join(" / ")}` : "暖胎圈 · 绿灯";
  if (t?.warmupStage === "lights") return "正式发车 · 等待熄灯";
  if (t?.phase === "grid") return timed ? "即将显示绿旗" : "发车程序";
  if (t?.phase !== "racing") return timed ? "等待赛道开放" : "等待发车";
  if (t.flag === "red") return t.restartStage === "countdown" ? "即将开放维修区出口" : timed ? "红旗 · 计时暂停" : "红旗 · 按 Delta 返回维修区";
  if (t.flag === "formation") {
    if (t.restartMethod === "standing") return t.restartStage === "lights" ? "静止重启 · 发车灯" : "静止重启 · 前往发车格";
    return t.restartArmed ? "领跑车过线恢复比赛" : "编队圈 · 等待绿旗";
  }
  if (t.flag === "vsc") return t.vsc?.phase === "ending" ? "虚拟安全车即将结束" : "虚拟安全车（VSC）";
  if (t.flag === "sc") return t.safetyCar ? safetyCarTitle(t.safetyCar) : "安全车（SC）";
  return zones.length ? zones.map(marshalZoneLabel).join(" / ") : "绿旗";
}

export function RaceBroadcast() {
  const code = new URLSearchParams(location.search).get("code") ?? "";
  const validCode = /^[\w-]{16}$/.test(code);
  const endpoint = "/api/race-broadcast?" + new URLSearchParams({ code });
  const [event, setEvent] = useState<EventInfo | null>(null);
  const [track, setTrack] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [sceneProblem, setSceneProblem] = useState("");
  const [timing, setTiming] = useState<Timing | null>(null);
  const [lights, setLights] = useState(0);
  const [connected, setConnected] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [chosenView, setView] = useState<BroadcastView>("tv_side");
  const [gapMode, setGapMode] = useState<BroadcastGapMode>("leader");
  const [cockpitFeed] = useState(() => new BroadcastCockpitFeed());
  const cockpitTarget = useRef<string | null>(null);
  const [nextWatch, setNextWatch] = useState<WeekendWatch | null>(null);
  const [returnHref] = useState(() => driverReturnHref(code));
  const [timingOpen, setTimingOpen] = useState(false);
  const timingContainer = useRef<HTMLDivElement | null>(null);
  const timingView = useRef<ReturnType<typeof mountLiveTiming> | null>(null);
  useEffect(() => {
    if (!event || !timingOpen || !timingContainer.current) return;
    const mounted = mountLiveTiming(timingContainer.current);
    timingView.current = mounted;
    return () => { mounted.dispose(); timingView.current = null; };
  }, [event, timingOpen]);
  useEffect(() => {
    const view = timingView.current;
    if (!view) return;
    if (timing) view.update(timing);
    if (!connected) view.status(problem.includes("已关闭") || problem.includes("已结束") ? "closed" : timing ? "disconnected" : "connecting");
  }, [timing, connected, problem, event, timingOpen]);
  useEffect(() => {
    document.title = "PITWALL · 比赛转播";
    if (!validCode) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(endpoint, { signal: abort.signal, cache: "no-store" });
        if (!response.ok) throw new Error(response.status === 404 ? "赛事未开放或此观赛链接已失效。" : "无法获取赛事，请稍后重试。");
        const config = await response.json() as EventInfo;
        if (abort.signal.aborted) return;
        config.vehicle = normalizeRaceCar(config.vehicle);
        setRaceCar(config.vehicle);
        setEvent(config);
        try {
          const loaded = await activateTrack(config.trackId, { remember: false });
          if (!abort.signal.aborted) setTrack(loaded.id);
        } catch { if (!abort.signal.aborted) setSceneProblem("赛道画面未能载入，仍可查看计时。"); }
      } catch (error) {
        if (!abort.signal.aborted) setProblem(error instanceof Error && /\p{Script=Han}/u.test(error.message)
          ? error.message : "暂时无法连接赛事，请稍后重试。");
      }
    })();
    return () => abort.abort();
  }, [endpoint, validCode]);
  useEffect(() => {
    if (!event) return;
    const mp = getMultiplayerManager();
    let done = false, retry = 0, retryTimer: number | undefined, timeout: ReturnType<typeof watchTimingSilence> | undefined, ws: WebSocket | undefined;
    let lastTiming = -Infinity;
    let compact = true, useRelay = event.relayWebSocket === approvedWatchRelay;
    raceView.startBoard = null; raceView.clearMarshal();
    const stop = (forced: boolean) => {
      done = true;
      timeout?.stop();
      raceView.startBoard = null; raceView.clearMarshal();
      setConnected(false);
      if (forced) setTiming(null);
      setProblem(forced ? "赛事已由裁判强制关闭，转播已结束。" : "这场转播已关闭。");
    };
    const connect = () => {
      if (done) return;
      const viaRelay = useRelay;
      const url = viaRelay ? new URL(approvedWatchRelay) : new URL(endpoint, location.origin);
      if (viaRelay) url.searchParams.set("code", code);
      else url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      if (compact) url.searchParams.set("compact", "1");
      let conn: WebSocket;
      try { conn = ws = new WebSocket(url); }
      catch {
        if (viaRelay) { useRelay = false; connect(); }
        else setProblem("暂未恢复转播信号，刷新可重试。");
        return;
      }
      conn.binaryType = "arraybuffer";
      const info = new StateInfoMemory();
      const decode = createTimingDecoder();
      let seenTiming = false;
      timeout = watchTimingSilence(() => {
        if (done || ws !== conn) return;
        disconnected(0, true);
        conn.close();
      }, viaRelay ? 4000 : 7000);
      conn.onmessage = e => {
        if (done || ws !== conn) return;
        if (typeof e.data === "string") {
          try {
            const packet = JSON.parse(e.data);
            if (packet.type === "closed") {
              const forced = packet.reason === "force-close";
              const stage = event.sessionType === "practice" || event.sessionType === "qualifying" ? event.segment ?? null : "race";
              const next = forced ? null : readWeekendWatch(packet.nextWatch, stage);
              stop(forced);
              conn.close();
              if (next) {
                setNextWatch(next);
                setProblem(`${watchTitle(next.stage)}转播已开放，正在切换…`);
                if (!followNextWatch(code, next)) setProblem(`${watchTitle(next.stage)}转播已开放。`);
              }
            } else {
              const data = decode(packet);
              if (!data || data.serverTime < lastTiming || (data.trackId && data.trackId !== event.trackId)) return;
              lastTiming = data.serverTime;
              timeout?.heard();
              seenTiming = true;
              const receivedAt = performance.now();
              raceView.startBoard = data.trackId === event.trackId && Number.isFinite(data.serverTime) ? { state: data.startPanel, offset: data.serverTime! - receivedAt, receivedAt } : null;
              if (data.trackId === event.trackId) {
                if (hasMarshalPanelPhase(data.phase, data.flag, data.warmupStage)) raceView.readMarshal(data, event.trackId, receivedAt);
                else if (data.phase === "lobby" || data.phase === "grid" || data.phase === "finished") raceView.clearMarshal();
              }
              setTiming({ ...data, safetyCar: readSafetyCar(data.safetyCar), receivedAt }); setConnected(true); setProblem(""); retry = 0;
            }
          } catch { /* Keep the last complete update. */ }
          return;
        }
        if (!(e.data instanceof ArrayBuffer) || e.data.byteLength > 49_152) return;
        const bytes = new Uint8Array(e.data), sizes = new DataView(e.data);
        for (let at = 0; at + 2 <= bytes.length;) {
          const size = sizes.getUint16(at, true); at += 2;
          if (!size || at + size > bytes.length) break;
          const decoded = decodeState(bytes.subarray(at, at + size), info); at += size;
          if (!decoded.ok || decoded.packet.trackId !== event.trackId) continue;
          if (decoded.info) info.set(decoded.packet.peerId, decoded.info);
          const receivedAt = performance.now();
          if (decoded.packet.peerId === cockpitTarget.current) cockpitFeed.push(decoded.packet, receivedAt);
          mp.ingestPacket(decoded.packet, false, receivedAt);
        }
      };
      function disconnected(closeCode: number, stalled = false) {
        if (done || ws !== conn) return;
        ws = undefined;
        timeout?.stop();
        raceView.startBoard = null; raceView.clearMarshal();
        cockpitFeed.clear();
        if (closeCode === forceCloseCode) { stop(true); return; }
        setConnected(false);
        if (!seenTiming || stalled) {
          if (viaRelay) { useRelay = false; connect(); return; }
          compact = false;
        }
        retryTimer = window.setTimeout(connect, ++retry <= 7 ? Math.min(5200, retry * 850) : 15000);
        if (retry > 7) setProblem("转播信号中断，正在重连。");
      }
      conn.onclose = e => disconnected(e.code);
    };
    connect();
    return () => {
      done = true;
      raceView.startBoard = null; raceView.clearMarshal();
      cockpitFeed.clear();
      window.clearTimeout(retryTimer);
      timeout?.stop();
      ws?.close();
    };
  }, [event, endpoint, code, cockpitFeed]);

  useEffect(() => {
    const warmupLights = timing?.warmupStage === "lights";
    const restartLights = timing?.restartStage === "lights" && timing.restartMethod === "standing";
    if (!connected || (!warmupLights && !restartLights) || !Number.isFinite(timing?.serverTime)) {
      setLights(0);
      return;
    }
    if (!timing) return;
    const tick = () => setLights(restartLampCount(
      warmupLights ? timing.warmupLightsStartHostMs : timing.restartLightsStartHostMs,
      warmupLights ? timing.warmupLightsOutHostMs : timing.restartLightsOutHostMs,
      timing.serverTime! + performance.now() - timing.receivedAt));
    tick();
    const interval = window.setInterval(tick, 80);
    return () => window.clearInterval(interval);
  }, [connected, timing]);

  const drivers = timing?.drivers ?? [];
  const followed = selected ? drivers.find(d => d.id === selected) : drivers.find(d => d.hasPose && !d.retired && !d.dq) ?? drivers[0];
  const aheadPosition = typeof followed?.position === "number" ? followed.position - 1 : null;
  const ahead = aheadPosition != null && aheadPosition > 0 ? drivers.find(d => d.position === aheadPosition && !d.dq && !d.retired) : undefined;
  const isTvPod = chosenView === "tv_pod";
  const cockpitId = connected && isTvPod && followed?.hasPose ? followed.id : null;
  const cockpitTelemetry = cockpitId && timing?.raceId ? cockpitFeed.read(cockpitId, timing.raceId, performance.now()) : null;
  useEffect(() => { cockpitTarget.current = cockpitId; }, [cockpitId]);
  useEffect(() => {
    raceView.target = followed?.id ?? null;
    raceView.targetGrid = Number.isInteger(followed?.grid) ? followed!.grid! : null;
    raceView.camera = chosenView;
  }, [followed?.id, followed?.grid, chosenView]);
  const safetyCar = connected && timing?.flag !== "red" ? timing?.safetyCar ?? null : null;
  const scFollowed = safetyCar?.drivers?.find(row => row.id === followed?.id && row.state === "catch-up" && !row.cleared);
  const paceLabel = timing?.flag === "formation" && timing.restartStage === "formation" ? "编队 Delta"
    : timing?.flag === "red" && timing.restartStage !== "countdown" ? "返站 Delta"
    : timing?.flag === "vsc" ? "VSC Delta" : scFollowed ? "SC Delta" : "";
  const pace = timing?.flag === "vsc" ? followed?.vscDeltaS : timing?.flag === "red" || timing?.flag === "formation"
    ? followed?.redDeltaS : scFollowed?.deltaS;
  const paceInPit = followed?.pit || (timing?.flag === "vsc" ? followed?.vscPit :
    timing?.flag === "red" || timing?.flag === "formation" ? followed?.redPit : false);
  const showPace = connected && timing?.phase === "racing" && followed && !followed.retired && !followed.dq &&
    !followed.finished && !paceInPit && !!paceLabel && typeof pace === "number" && Number.isFinite(pace);
  useEffect(() => { raceView.safetyCar = safetyCar; return () => { raceView.safetyCar = null; }; }, [safetyCar]);
  useEffect(() => {
    raceView.showPitBox = (event?.mode === "drill" || event?.managedSolo === true) && connected && timing?.flag !== "red" && timing?.flag !== "formation";
    return () => { raceView.showPitBox = false; };
  }, [event?.mode, event?.managedSolo, connected, timing?.flag]);
  const sessionType = timing?.sessionType ?? event?.sessionType;
  const timed = sessionType === "qualifying" || sessionType === "practice";
  const segment = timing?.segment ?? event?.segment;
  const sessionTitle = (sessionType === "qualifying" ? "排位赛" : "练习赛") + (segment ? " · " + segment : "");
  const remaining = timing?.remainingMs ?? (typeof event?.durationMinutes === "number" && !problem ? event.durationMinutes * 60_000 : null);
  const marshalZones = activeMarshalZones(timing?.zones, timing?.serverTime);
  const flag = flagText(timing, connected, timed, marshalZones);
  const localCaution = marshalZones.some(zone => zone.flag === "double") ? "double-yellow" : marshalZones.length ? "yellow" : "green";
  const pylonTone: BroadcastPylonFlag["tone"] = !connected ? "idle" : timed && timing?.flag === "red" ? "red"
    : timing?.phase === "finished" || (timed && timing?.timedPhase === "chequered") ? "chequered"
    : timing?.warmupStage === "lap" ? localCaution : timing?.warmupStage ? "grid" : timing?.phase !== "racing" ? "idle"
    : timing.flag === "green" ? localCaution : timing.flag;
  const lap = Math.max(0, ...drivers.map(d => d.lap ?? 0));
  const fastest = broadcastFastestLapId(drivers.filter(d => !d.dq), d => d.mini?.bestLapMs);
  const rows: BroadcastPylonRow[] = drivers.map(d => ({
    id: d.id, label: d.code || d.carNumber || d.name, name: d.name, color: d.color, tyre: d.tyre,
    fastest: d.id === fastest,
    status: d.dq ? "dq" : d.retired ? "retired" : d.pit ? "pit" : d.position === 1 ? "leader" : undefined,
    position: !timed ? d.position : d.dq ? "DSQ" : d.retired && d.position === null ? "DNF" : d.position,
    ...(timed ? { value: d.dq ? "—" : bestLap(d.mini?.bestLapMs) }
      : d.dq || d.retired || d.pit || d.position === 1 ? { value: d.dq ? "DSQ" : d.retired ? "DNF" : d.pit ? "进站" : "领跑" }
      : broadcastGap(d, gapMode)),
  }));
  return <main className="race-broadcast">
    <header className="broadcast-header">
      <a className="broadcast-brand" href="/drive/" aria-label="PITWALL 赛车">
        <span>PITWALL<span aria-hidden="true">/</span>RACE</span>
      </a>
      <span className="broadcast-product">比赛转播</span>
      {event && <span className="broadcast-edition">{event.managedSolo ? "AI 测试赛" : event.mode === "drill" ? "全 AI 演练" : "联赛直播"}</span>}
    </header>
    {!event ? <section className="broadcast-entry">
      <p className="broadcast-kicker">观众席</p>
      <h1>比赛转播</h1>
      <p role="status">{problem || (validCode ? "正在连接赛事" : "使用裁判台分享的观赛链接，或输入观赛码。")}</p>
      {(!validCode || problem) && <form action="/watch/" method="get">
        <label htmlFor="spectator-code">观赛码</label>
        <div><input id="spectator-code" name="code" autoComplete="off" required pattern={"[A-Za-z0-9_\\-]{16}"} maxLength={16} />
          <button type="submit">进入观赛</button></div>
      </form>}
    </section> : <>
      <div className="broadcast-racebar">
        <div><p className="broadcast-kicker">{timed ? sessionTitle : "实时赛况"} · {raceCarName(event.vehicle)}</p><h1>{event.name}</h1></div>
        <div className="broadcast-racefacts">
          {timed ? <span className="broadcast-session-clock"><span id="broadcast-session-time-label">{timing?.flag === "red" ? "剩余（暂停）" : "剩余"}</span>
            <output role="timer" aria-labelledby="broadcast-session-time-label">{countdown(remaining)}</output></span> : <>
            <span className="broadcast-lap"><small>圈数</small> {lap || "—"} / {event.race.laps}</span>
            <span className="broadcast-time" aria-label="比赛时间">{duration(timing?.elapsedMs)}</span>
          </>}
          {event.mode === "multiplayer" && !timed && connected && returnHref && <a className="broadcast-handoff" href={returnHref}>返回车手候场</a>}
        </div>
      </div>
        <section className="broadcast-picture" aria-label="转播画面">
          <div className="broadcast-composition race-tv-frame" data-tv-onboard={isTvPod || undefined}>
          <div className="broadcast-stage">
            {track ? <LibreCorsaSimulator trackId={track} raceEvent={event} /> : <span className="broadcast-load" role="status">{sceneProblem || "正在加载赛道资源"}</span>}
            <BroadcastDirection investigationFrame={connected ? timing : null} />
            {connected && timing?.warmupStage === "lap" && <WarmupLamp className="broadcast-start-lamps" />}
            {connected && timing?.warmupStage === "lights" && <StartLamps count={lights} label="正式发车灯" className="broadcast-start-lamps" />}
            {connected && timing?.restartStage === "lights" && timing.restartMethod === "standing" && <StartLamps count={lights} className="broadcast-start-lamps" />}
            <BroadcastFollow view={chosenView} name={followed?.name}
              place={followed && (!followed.hasPose ? "信号暂缺" : followed.position === null ? timed ? "待出成绩" : "—" : "P" + followed.position)}>
              {showPace && <span data-broadcast-delta aria-live="off">{paceLabel} {pace >= 0 ? "+" : "−"}{Math.abs(pace).toFixed(2)} s</span>}
            </BroadcastFollow>
            <div className="race-picture-aux">
              <BroadcastCockpit className="race-tv-cockpit" telemetry={cockpitTelemetry} focused={followed} ahead={ahead} />
              <BroadcastPitCard className="race-tv-pit" rows={connected ? drivers : []} followingId={followed?.id} serverTime={timing?.serverTime} />
            </div>
          </div>
          <BroadcastPylon className="broadcast-board broadcast-stage-pylon" rows={rows} valueLabel={timed ? "最快圈" : "距首"}
            gapMode={timed ? undefined : gapMode} onGapChange={setGapMode}
            selectedId={followed?.id} onSelect={setSelected} onAuto={() => setSelected(null)} autoLabel={timed ? "跟拍最快" : "跟拍领跑"}
            flag={{ tone: pylonTone, label: flag, caution: broadcastCaution(marshalZones),
              vscEnding: pylonTone === "vsc" && timing?.vsc?.phase === "ending", scPhase: safetyCar?.phase, speed: safetyCar?.pose?.speed }}
            optionalLabel={timed ? (segment ?? (sessionType === "qualifying" ? "排位赛" : "练习赛")) : `第 ${lap || "—"} / ${event.race.laps} 圈`} />
          </div>
          <BroadcastCameraControls view={chosenView} onView={setView} />
          <p className="broadcast-note" role="status">{problem || (connected ? "点击计时塔里的车手可跟拍" : "等待转播信号，保留最近一次计时")}</p>
          {nextWatch && <a className="broadcast-handoff" href={watchRoomHref(nextWatch)}>观看{watchTitle(nextWatch.stage)}</a>}
        </section>
      <details className="broadcast-timing-detail" onToggle={e => setTimingOpen(e.currentTarget.open)}>
        <summary>实时计时</summary>
        <div ref={timingContainer} />
      </details>
    </>}
  </main>;
}
