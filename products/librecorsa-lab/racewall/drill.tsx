import React, { useEffect, useRef, useState } from "react";
import { PROTOCOL_VERSION, encodeState, stateInfoJson } from "@/lib/net/wire";
import { drill, hasAiWeekendHandoff, managedPilotRedQueue, rememberAiWeekendHandoff, type DrillFieldTelemetry, type DrillRoom } from "./drill-bridge";
import { StartLamps, WarmupLamp } from "./start-lamps";
import { InputCheck } from "./input-check";
import { activeMarshalZones, forceCloseCode, hasMarshalPanelPhase, isDriverCarNumber, marshalZoneLabel, readDriverTrackLimits, readWeekendWatch } from "./room-protocol";
import { readSafetyCar, safetyCarOrder, safetyCarTitle } from "./safety-car-state";
import { DriverDecision, DriverNoticeSpacing, ManualTouchPedals, practiceStartNotice, TrackLimitHud } from "./room";
import { RedPitServicePanel } from "./red-pit-service";
import type { RedPitServiceReport } from "./room-protocol";
import { trackLimitDisplay } from "./track-limit-notice.mjs";
import { BroadcastPylon, broadcastCaution, broadcastFastestLapId, broadcastGap, type BroadcastGapMode, type BroadcastPylonFlag, type BroadcastPylonRow } from "./broadcast-pylon";
import { BroadcastCameraControls, BroadcastDirection, BroadcastFollow, type BroadcastView } from "./broadcast-direction";
import { BroadcastPitCard, type BroadcastPitTiming } from "./broadcast-pit";
import { BroadcastCockpit } from "./broadcast-cockpit";

const MAX_LIVE_BUFFER_BYTES = 16_384;
const LIVE_TIMING_MS = 40;
const LIVE_POSE_MS = 60;
const HUD_REFRESH_MS = 200;
const DELTA_HUD_REFRESH_MS = 120;

type DrillEvent = { code: string; name: string; managedSolo?: boolean; qualifyingSeries?: string;
  sessionType?: "race" | "practice" | "qualifying"; segment?: string | null;
  drillEntries?: number[]; race: { opponents: number; aiStart?: "warmup" | "direct" } };
const drillStage = (event: DrillEvent) => event.sessionType === "race" ? "race" : event.segment;
type TowerRow = { id: string; position: number | null; name: string; code: string; carNumber?: string; color?: string;
  lap: number | null; gap: number | null; lapDiff: number; liveGap: boolean; tyre: string | null; pit: boolean;
  interval?: number | null; intervalLiveGap?: boolean; pitTiming?: BroadcastPitTiming | null;
  dq: boolean; retired: boolean; bestLapMs: number | null };
type Tower = { raceId: string; lapCount: number | null; rows: TowerRow[]; serverTime?: number };
function towerLap(ms: number) {
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, "0")}`;
}

export function AIDrill({ event, exitHref }: { event: DrillEvent; exitHref: string }) {
  const [room, setRoom] = useState<(DrillRoom & { receivedAt: number }) | null>(null);
  const [ready, setReady] = useState(false);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState("");
  const [closed, setClosed] = useState(false);
  const [follow, setFollow] = useState("");
  const [camera, setCamera] = useState<BroadcastView>("tv_side");
  const [gapMode, setGapMode] = useState<BroadcastGapMode>("leader");
  const [field, setField] = useState<DrillFieldTelemetry | null>(null);
  const [tower, setTower] = useState<Tower | null>(null);
  const towerInbox = useRef<Tower | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const token = useRef("");
  const lastRace = useRef("");
  const wanted = useRef(false);
  const connect = useRef(() => {});
  useEffect(() => {
    drill.camera = camera;
    drill.followDriverId = follow || null;
  }, [camera, follow]);
  useEffect(() => () => { drill.camera = "tv_side"; drill.followDriverId = null; drill.pilotGear = null; }, []);
  useEffect(() => {
    let disposed = false, retries = 0, retry: number | undefined, best = Infinity, terminalText = "";
    const stop = (text: string, forced: boolean) => {
      terminalText = text;
      wanted.current = false;
      drill.connected = false;
      drill.clearMarshal();
      setOnline(false);
      setError(text);
      if (forced) setClosed(true);
    };
    const writableSocket = () => {
      const ws = socket.current;
      return ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_LIVE_BUFFER_BYTES ? ws : null;
    };
    const send = (data: unknown) => writableSocket()?.send(JSON.stringify(data));
    const reportRedService = (report: RedPitServiceReport) => send({ t: "drill-red-service", ...report });
    drill.reportRedService = reportRedService;
    const ping = () => send({ t: "drill-ping", at: performance.now() });
    const reportVisibility = () => send({ t: "drill-visibility", visible: document.visibilityState === "visible", nativeFrame: drill.nativeFrame });
    document.addEventListener("visibilitychange", reportVisibility);
    connect.current = () => {
      if (disposed || socket.current) return;
      terminalText = "";
      if (!token.current) token.current = Array.from(crypto.getRandomValues(new Uint8Array(18)), n => n.toString(16).padStart(2, "0")).join("");
      const url = new URL("/api/race-session?" + new URLSearchParams({ event: event.code, peer: "peer_ai_runner",
        token: token.current, v: String(PROTOCOL_VERSION), pv: "2" }), location.origin);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      let ws: WebSocket;
      try { ws = new WebSocket(url); } catch { setError("暂时无法连接裁判台。"); return; }
      socket.current = ws;
      ws.onopen = () => { reportVisibility(); ping(); };
      ws.onmessage = e => {
        try {
          if (disposed || socket.current !== ws || typeof e.data !== "string" || e.data.length > 64_000) return;
          const packet = JSON.parse(e.data);
          if (packet.t === "drill-pong" && Number.isFinite(packet.now) && Number.isFinite(packet.at)) {
            const now = performance.now(), rtt = now - packet.at;
            if (rtt >= 0 && rtt < best + .5) { best = rtt; drill.offset = packet.now + rtt / 2 - now; }
            return;
          }
          if (packet.t === "pitwall-error") {
            const previousStage = drillStage(event);
            const next = terminalText || !event.qualifyingSeries || !previousStage ? null : readWeekendWatch(packet.next, previousStage);
            if (next && next.code === event.code) {
              stop(packet.text || "正在进入下一节候场。", false);
              // The invitation remains in this tab. A one-time, stage-bound handoff authorizes
              // reconnecting after real scene readiness, while the steward still starts the session.
              rememberAiWeekendHandoff(next);
              location.reload();
              return;
            }
            stop(packet.text || "演练已结束。", packet.reason === "force-close");
            return;
          }
          if (terminalText) return;
          if (packet.t === "drill-timing") {
            if (typeof packet.raceId === "string" && packet.raceId === drill.room?.raceId &&
                Array.isArray(packet.rows) && packet.rows.length <= 24 &&
                packet.rows.every((row: TowerRow) => /^ai_([1-9]|1[0-9]|2[0-4])$/.test(row?.id) && typeof row.name === "string"))
              towerInbox.current = packet;
            return;
          }
          if (packet.t === "pitwall-pace-grid") {
            drill.readPace(packet, performance.now() + drill.offset);
            return;
          }
          if (packet.t === "pitwall-marshal") {
            const receivedAt = performance.now();
            drill.readMarshal(packet, receivedAt + drill.offset, receivedAt);
            return;
          }
          const next = packet.room as DrillRoom;
          if (packet.t !== "drill" || next?.mode !== "drill" || !Array.isArray(next.drivers) ||
              next.drivers.length > 24 || (event.qualifyingSeries === undefined &&
                next.drivers.length !== event.race.opponents + Number(Boolean(event.managedSolo))) || !Number.isFinite(next.serverTime)) return;
          const ids = new Set(next.drivers.map(driver => driver?.id));
          if (ids.size !== next.drivers.length || [...ids].some(id => typeof id !== "string" || !/^ai_([1-9]|1[0-9]|2[0-4])$/.test(id))) return;
          const receivedAt = performance.now();
          if (best === Infinity) drill.offset = next.serverTime - receivedAt;
          if (next.raceId !== drill.room?.raceId || next.trackId !== drill.room?.trackId || !hasMarshalPanelPhase(next.phase, next.flag, next.warmup?.stage)) drill.clearMarshal();
          drill.room = next;
          drill.readMarshal(next, receivedAt + drill.offset, receivedAt);
          drill.connected = true;
          retries = 0;
          setOnline(true); setError(""); setRoom({ ...next, receivedAt });
          if (next.phase === "lobby" && !next.drivers.every(d => d.ready)) send({ t: "drill-ready", count: next.drivers.length });
          if (next.raceId && next.phase !== "finished" && next.drivers.length && lastRace.current !== next.raceId) {
            if (drill.start?.()) lastRace.current = next.raceId;
            else setError("未能启用 AI 车阵。请结束本轮后重开演练。");
          }
        } catch { /* Keep the latest good state. */ }
      };
      ws.onclose = event => {
        if (socket.current !== ws) return;
        drill.clearMarshal();
        socket.current = null; drill.connected = false; setOnline(false);
        if (event.code === forceCloseCode) { stop("演练已由裁判强制关闭。", true); return; }
        if (terminalText) return;
        if (!disposed && wanted.current && retries++ < 4) retry = window.setTimeout(() => connect.current(), 900 * retries);
        else setError(lastRace.current ? "演练连接已断，车辆暂停。" : "该邀请不可用，或另一台观赛窗口正在运行。");
      };
    };
    let lastRender = -Infinity;
    const ticker = window.setInterval(() => {
      // Sending fresh timing does not need to re-render the runner's own board.
      const state = drill.room, flag = state?.flag, now = performance.now();
      const pace = flag === "red" || flag === "formation" || flag === "vsc" || flag === "sc";
      const render = now - lastRender >= (pace ? DELTA_HUD_REFRESH_MS : HUD_REFRESH_MS) - 4;
      if (render) {
        lastRender = now;
        setReady(window.__lcRaceRoomScene?.() === "ready");
        setTower(towerInbox.current);
      }
      const raceId = state?.raceId, publish = raceId && drill.connected && writableSocket();
      if (!render && !publish) return;
      const stream = drill.sample?.();
      if (stream && render) setField(stream);
      if (stream && publish && (state?.warmup || stream.phase === "racing" || stream.phase === "finished")) {
        send({ t: "drill-frame", id: raceId, cars: stream.cars, nativeFrame: drill.nativeFrame });
      }
    }, LIVE_TIMING_MS);
    const frames = window.setInterval(() => {
      const ws = writableSocket(), state = drill.room;
      if (!state?.broadcastActive || !state.raceId || !drill.connected || !ws) return;
      for (const p of drill.poses?.(state.raceId, performance.now()) ?? []) {
        if (ws.bufferedAmount >= MAX_LIVE_BUFFER_BYTES) break;
        ws.send(encodeState(p, stateInfoJson(p)));
      }
    }, LIVE_POSE_MS);
    const interval = window.setInterval(ping, 1400);
    return () => {
      document.removeEventListener("visibilitychange", reportVisibility);
      disposed = true; wanted.current = false; window.clearTimeout(retry); window.clearInterval(ticker); window.clearInterval(interval); window.clearInterval(frames);
      socket.current?.close(1000); socket.current = null; drill.connected = false; drill.room = null; drill.prepared = false;
      if (drill.reportRedService === reportRedService) drill.reportRedService = null;
      drill.clearMarshal(); towerInbox.current = null;
    };
  }, [event.code, event.race.opponents, event.managedSolo, event.qualifyingSeries, event.segment, event.sessionType]);
  useEffect(() => {
    if (!ready || online || closed || !event.qualifyingSeries || wanted.current) return;
    if (!hasAiWeekendHandoff(event.code, drillStage(event))) return;
    if (!drill.prepared && !drill.start?.()) return;
    hasAiWeekendHandoff(event.code, drillStage(event), true);
    wanted.current = true;
    connect.current();
  }, [ready, online, closed, event.code, event.qualifyingSeries, event.segment, event.sessionType]);
  const active = !closed && (room?.phase === "grid" || room?.phase === "racing" || room?.phase === "finished");
  const flag = room?.flag ?? "green";
  const sc = flag === "red" ? null : readSafetyCar(room?.safetyCar);
  const standing = room?.restart?.method === "standing";
  const standingLights = standing && room?.restart?.stage === "lights";
  const warmup = room?.warmup;
  const pilot = event.managedSolo === true && (room ? !!room.pilotId : event.drillEntries?.includes(1) ?? true);
  const fieldCount = room?.drivers.length ?? event.drillEntries?.length ?? event.race.opponents + Number(event.managedSolo === true);
  const title = pilot ? "AI 测试赛 · 自己驾驶" : "全 AI 演练";
  const own = pilot ? room?.drivers.find(driver => driver.id === room.pilotId) : null;
  const ownTrackState = pilot && online && room?.phase === "racing" && !own?.retired ? readDriverTrackLimits(own?.trackLimits) : null;
  const ownTrackLimit = !own?.dq || ownTrackState?.flag === "black" ? trackLimitDisplay(ownTrackState) : null;
  const ownLaunch = flag === "green" && pilot ? practiceStartNotice(own?.practiceLaunch) : null;
  const ownPenalty = pilot ? room?.pitPenalties?.find(p => p.driver === room.pilotId) : null;
  const redQueue = pilot && online && own && !own.retired && !own.dq ? managedPilotRedQueue(room) : null;
  const redSlot = redQueue?.row;
  const laneDistance = typeof redSlot?.pit === "number" && typeof redSlot.target === "number" ? redSlot.target - redSlot.pit : null;
  const redPace = redQueue && own ? drill.paceFor(own.id) : null;
  const redService = redSlot?.parked ? drill.redService?.read() : null;
  const slotText = redSlot?.parked ? "已停稳 · 等待裁判放行" :
    laneDistance !== null && Math.abs(laneDistance) <= 4 ? "在车位内停稳" :
    laneDistance !== null && laneDistance < 0 ? "已越过车位 · 请安全调整" :
    laneDistance !== null ? `前方 ${Math.round(laneDistance)} 米` : null;
  const penaltyNote = ownPenalty?.kind === "drive-through" ? "驶过维修区罚 · 按限速通过，直接驶出" : ownPenalty
    ? `停站罚 · ${ownPenalty.serving && ownPenalty.holdMs > 0 ? "剩余 " + Math.ceil(ownPenalty.holdMs / 1000) + " 秒" : "到自己的车位停稳 10 秒"}` : null;
  const localZones = activeMarshalZones(room?.zones, performance.now() + drill.offset);
  const liveTower = tower?.raceId && tower.raceId === room?.raceId ? tower : null;
  const cars = field?.cars ?? [];
  const timed = event.sessionType === "practice" || event.sessionType === "qualifying";
  const isTvPod = !pilot && camera === "tv_pod";
  const cockpitTelemetry = isTvPod && online ? drill.cockpit?.() ?? null : null;
  const followed = !pilot && (liveTower?.rows.find(row => row.id === (drill.viewedDriverId || follow)) ?? liveTower?.rows[0]);
  const aheadPosition = followed && typeof followed.position === "number" ? followed.position - 1 : null;
  const ahead = aheadPosition != null && aheadPosition > 0 ? liveTower?.rows.find(row => row.position === aheadPosition && !row.dq && !row.retired) : undefined;
  const fastest = pilot ? undefined : broadcastFastestLapId(liveTower?.rows.filter(row => !row.dq) ?? [], row => row.bestLapMs);
  const rows = liveTower?.rows.map((row): BroadcastPylonRow => ({ id: row.id, position: row.dq ? "DSQ" : row.position,
    label: row.code || row.name, name: `${row.name}${row.carNumber ? ` · #${row.carNumber}` : ""}`, color: row.color, tyre: row.tyre,
    fastest: row.id === fastest,
    status: row.dq ? "dq" : row.retired ? "retired" : row.pit ? "pit" : row.position === 1 ? "leader" : undefined,
    ...(row.dq || row.retired || timed ? { value: row.dq ? "—" : row.retired ? "退赛" : row.bestLapMs == null ?
      (row.pit ? "进站" : "—") : towerLap(row.bestLapMs) }
      : row.pit || warmup || row.position === 1 ? { value: row.pit ? "进站" : warmup ? "—" : "领跑" }
      : broadcastGap(row, gapMode)) })) ?? [];
  const text = error || (!online ? (active ? "正在重连 · 车辆暂停" : "等待演练窗口启用") : room?.phase === "finished" ? "演练已结算" :
    warmup ? (warmup.stage === "hold" ? "暖胎圈 · 等待绿灯" : warmup.stage === "lap" ?
      localZones.length ? `暖胎圈 · ${localZones.map(marshalZoneLabel).join(" / ")}` : "暖胎圈 · 返回各自发车位" : "正式发车 · 等待熄灯") :
    flag === "red" ? (room?.resumeAt ? (standing ? "红旗 · 等待出站前往发车格" : "红旗 · 等待编队出站") : "红旗 · 赛车返回维修区") :
      flag === "formation" ? standingLights ? "静止重启 · 发车灯" : standing ? "静止重启 · 按 Delta 前往发车格" : "滚动重启 · 按 Delta 编队" :
      sc ? `${safetyCarTitle(sc)} · ${safetyCarOrder(sc)}` : flag === "vsc" ? (room?.vsc?.phase === "ending" ? "虚拟安全车即将结束 · 等待绿旗" : "虚拟安全车（VSC） · 保持正 Delta") :
      localZones.length ? localZones.map(marshalZoneLabel).join(" / ") :
      room?.phase === "racing" ? (pilot ? "AI 测试赛进行中" : "全 AI 演练进行中") : "等待裁判同步发车");
  const tone = standingLights || warmup?.stage === "lights" ? "grid" : flag === "formation" || flag === "vsc" || flag === "sc" ||
    (flag === "green" && localZones.length) ? "yellow" : flag;
  const localCaution = localZones.some(zone => zone.flag === "double") ? "double-yellow" : localZones.length ? "yellow" : "green";
  const pylonTone: BroadcastPylonFlag["tone"] = !online || error ? "idle" : timed && flag === "red" ? "red"
    : room?.phase === "finished" || (timed && room?.timedPhase === "chequered") ? "chequered"
    : warmup?.stage === "lap" ? localCaution : warmup || standingLights ? "grid" : room?.phase !== "racing" ? "idle"
    : flag === "green" ? localCaution : flag;
  const pylonLabel = pylonTone === "green" && !warmup ? "绿旗"
    : timed && room?.timedPhase === "chequered" && room?.phase !== "finished" && pylonTone === "chequered" ? "方格旗 · 完成当前计时圈"
    : pylonTone === "sc" && !sc ? "安全车（SC）" : text;
  const pilotNotice = !online || flag === "red" || flag === "formation" || (timed && flag !== "green");
  return active ? (
    <aside className={pilot ? "league-hud league-hud--restart ai-drill-pilot-hud" : "league-hud ai-drill-hud race-tv-frame"}
      aria-label={title} data-tv-onboard={isTvPod || undefined}>
      {pilot && <DriverNoticeSpacing />}
      {!pilot ? <BroadcastDirection investigationFrame={online ? room : null} /> : redQueue ? <div className="ai-drill-red-queue" aria-label="红旗回站">
        <div className="league-flag" data-tone="red" role="status">
          <strong>红旗</strong><span>{redSlot?.parked ? "快车道列队" : "返回维修区"}</span>
        </div>
        <div className="league-red-delta" aria-live="off">
          {redSlot?.order != null && <b>快车道 {redSlot.order} 号停车位</b>}
          {slotText && <span>{slotText}</span>}
          {laneDistance !== null || redPace?.pit
            ? !redSlot?.parked && Number.isFinite(redQueue.pitKmh) && <span>限速 {redQueue.pitKmh} km/h</span>
            : redPace?.deltaS == null ? <span>Delta 等待同步 · 保持减速</span>
              : <span>Delta {redPace.deltaS < 0 ? "−" : "+"}{Math.abs(redPace.deltaS).toFixed(2)} s
                {redPace.deltaS < 0 ? " · 请减速" : " · 保持正值"}</span>}
        </div>
        {redService && drill.redService && <RedPitServicePanel key={`${room?.raceId}:${room?.restart?.serviceAt ?? room?.redAt}`}
          state={redService} apply={drill.redService.apply} />}
      </div> : pilotNotice && <div className="league-flag" data-tone={tone} role="status"><strong>{text}</strong></div>}
      {warmup?.stage === "lap" && <WarmupLamp className={pilot ? "" : "broadcast-start-lamps"} />}
      {room?.phase === "grid" && (!warmup || warmup.stage === "lights") &&
        <StartLamps count={field?.lights ?? 0} label={warmup ? "正式发车灯" : "同步发车灯"} className={pilot ? "" : "broadcast-start-lamps"} />}
      {standingLights && <StartLamps count={drill.signal()?.restartLights ?? 0} className={pilot ? "" : "broadcast-start-lamps"} />}
      {ownLaunch && <div className="league-sc-pace" role="status"><strong>{ownLaunch[0]}</strong><span>{ownLaunch[1]}</span></div>}
      {pilot && (!redQueue || ownTrackState?.flag === "black" || ownTrackState?.flag === "black-orange") && <TrackLimitHud notice={ownTrackLimit} />}
      {penaltyNote && !redQueue && <div className="league-sc-pace" role="status">{penaltyNote}</div>}
      {pilot && online && !redQueue && room?.phase === "racing" && !own?.dq && !own?.retired &&
        <DriverDecision driver={own} log={room.log} host={performance.now() + drill.offset} showPenalty={ownTrackLimit?.kind !== "penalty"} />}
      {pilot && drill.pilotGear !== null && <ManualTouchPedals gear={drill.pilotGear} />}
      {!pilot && <div className="race-picture-aux">
        <BroadcastCockpit className="race-tv-cockpit" telemetry={cockpitTelemetry} focused={followed || undefined} ahead={ahead} />
        <BroadcastPitCard className="race-tv-pit" rows={online ? (liveTower?.rows ?? []) : []} followingId={drill.viewedDriverId}
          serverTime={liveTower?.serverTime} />
      </div>}
      {!pilot && <>
      <BroadcastPylon className="broadcast-stage-pylon" rows={rows} valueLabel={timed ? "最快圈" : "距首"} selectedId={follow || (followed ? followed.id : undefined)}
        gapMode={timed ? undefined : gapMode} onGapChange={setGapMode}
        onSelect={setFollow} onAuto={() => setFollow("")} autoLabel={timed ? "跟拍最快" : "跟拍领跑"}
        flag={{ tone: pylonTone, label: pylonLabel, caution: broadcastCaution(localZones),
          vscEnding: pylonTone === "vsc" && room?.vsc?.phase === "ending", scPhase: online ? sc?.phase : undefined, speed: online ? sc?.pose?.speed : undefined }}
        optionalLabel={timed ? (event.segment?.toUpperCase() ?? "计时") : (liveTower?.lapCount ? `第 ${liveTower.rows[0]?.lap ?? "—"} / ${liveTower.lapCount} 圈` : "候场")}/>
      <BroadcastFollow view={camera} name={followed ? followed.name : undefined}
        place={followed ? followed.position == null ? timed ? "待出成绩" : "—" : "P" + followed.position : null} />
      <BroadcastCameraControls view={camera} onView={setCamera} />
      <div className="race-tv-operator">
      <details className="ai-drill-view-controls ai-drill-details"><summary>车辆状态</summary>
      <ol className="ai-drill-board" aria-label="AI 车辆状态" tabIndex={cars.length ? 0 : undefined}>
        {cars.map(car => {
          const driver = room?.drivers.find(d => d.grid === car.grid);
          const number = isDriverCarNumber(driver?.carNumber) ? driver.carNumber : null;
          const blue = online && room?.phase === "racing" && flag === "green" ? driver?.blueFlag : null;
          const blueNumber = isDriverCarNumber(blue?.lappedCarNumber) ? blue.lappedCarNumber : null;
          const blueLabel = blue?.role === "lapped" ? "蓝旗 · 让行" : blue?.role === "lapping" ?
            (blueNumber ? `蓝旗 · #${blueNumber}` : "蓝旗 · 套圈") : null;
          const pace = driver ? drill.paceFor(driver.id) : null;
          const speed = Math.max(0, Math.round(car.speed)) + " km/h";
          const delta = pace?.deltaS;
          const paceLabel = pace?.pit ? "维修区 · " + speed : delta != null ? (delta >= 0 ? "+" : "−") + Math.abs(delta).toFixed(2) + " s" : null;
          const timedPit = driver?.timedPit;
          const bay = timedPit ? `${timedPit.state === "parked" ? "已停入" : "前往"} ${timedPit.box} 号车位` : null;
          const launch = flag === "green" ? driver?.practiceLaunch : null;
          const practiceLabel = launch?.phase === "return-to-grid" ? (launch.target ? `发车练习 · 发车格 ${launch.target.slot}` : "发车练习 · 返回发车格") :
            launch?.phase === "ready" ? `Manual · 发车格 ${launch.slot ?? "—"}` : launch?.phase === "launching" ? "Manual · 练习发车" : null;
          const guidance = blueLabel || practiceLabel || (bay && paceLabel && timedPit?.state !== "parked" ? `${bay} · ${paceLabel}` : bay || paceLabel);
          const penalty = driver?.penaltyS ? "+" + driver.penaltyS + "s" : null;
          const rank = liveTower?.rows.find(row => row.id === driver?.id)?.position;
          return <li key={driver?.id ?? car.grid} data-followed={!!follow && driver?.id === follow}><b>{driver?.dq ? "DSQ" : rank == null ? "—" : "P" + rank}</b>
            <span><span>{driver?.name || "AI " + String(car.grid).padStart(2, "0")}</span>{number ? <> <small>#{number}</small></> : null}</span>
            <small data-driver-blue-flag={blueLabel && !driver?.dq && !car.retired ? blue?.role : undefined}>
              {driver?.dq ? "取消资格" : car.retired ? "DNF" : <>
                {guidance || (penalty ? null : speed)}
                {penalty && <>{guidance && " · "}<span>{penalty}</span></>}
              </>}</small></li>;
        })}
      </ol></details>
      </div></>}
    </aside>
  ) : (
    <aside className={closed ? "league-lobby league-lobby--closed" : "league-lobby"} aria-labelledby="drill-title">
      <header><div><p>{title} · {fieldCount} 辆赛车</p><h2 id="drill-title">{event.name}</h2></div><a href={exitHref}>退出演练</a></header>
      {!closed && <button className="league-primary" type="button" disabled={!ready || online} onClick={() => {
        if (!drill.prepared) {
          if (!drill.start?.()) { setError("AI 车阵未加载成功。"); return; }
        }
        wanted.current = true; connect.current();
      }}>{pilot ? "启用驾驶窗口" : "启用观赛窗口"}</button>}
      <p className="league-help" role="status">{error || (online ? `车阵已准备。在裁判台点击「${event.sessionType === "practice" || event.sessionType === "qualifying"
        ? "开放赛道 · 绿旗" : event.race.aiStart === "warmup" ? "放行暖胎圈" : "同步发车"}」。` :
        ready ? "请保留此窗口。发车、旗号和判罚在裁判台操作。" : "正在载入游戏与赛道。")}</p>
      {!closed && pilot && <div className="race-preflight"><InputCheck /></div>}
    </aside>
  );
}
