import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getMultiplayerManager } from "@/lib/sim/multiplayer-sync";
import { VSC_GRACE_S } from "@/lib/sim/vsc";
import { RaceIncidentFeed } from "@/components/hud/RaceIncidentFeed";
import { isDriverCarNumber, manualLaunchTouch, marshalZoneLabel, qualifyingSeat, readDriverNumberProfile, readTakenDriverNumbers, redTelemetry, rememberWatchReturn, restartLampCount, sectorYellow, storeTimedHandoff, takeTimedHandoff, timedClockLabel, timedRemainingMs, timedSession, timedTitle, vscTelemetry, watchRoomHref,
  type DriverNumberProfile, type DriverTrackLimits, type PracticeLaunch, type RaceSessionInfo, type RestartGridTarget, type RaceRoomState, type RaceLobbySetup } from "./room-protocol";
import { StartLamps, WarmupLamp } from "./start-lamps";
import { LobbyPreflight } from "./lobby-preflight";
import { LobbyAudio } from "./lobby-audio";
import { raceCarName } from "./spec-car";
import { safetyCarOrder, safetyCarTitle } from "./safety-car-state";
import { RedPitServicePanel } from "./red-pit-service";
import { trackLimitDisplay } from "./track-limit-notice.mjs";

type SceneState = "loading" | "ready" | "failed" | "driving";
const driverNumberPath = "/api/race/driver-number";
const localPreviewHosts = ["localhost", "127.0.0.1", "[::1]"];
declare global {
  interface Window { __lcRaceRoomScene?: () => SceneState }
}

function gridDirections(slot: RestartGridTarget, ownS: number, x: number, z: number, length: number) {
  const dx = slot.x - x, dz = slot.z - z;
  if (Math.hypot(dx, dz) > 18) {
    const remaining = length > 0 ? ((slot.s - ownS) % length + length) % length : Math.hypot(dx, dz);
    return `沿赛道前往 · 约 ${Math.round(remaining)} m`;
  }
  const sin = Math.sin(slot.yawRad), cos = Math.cos(slot.yawRad);
  const ahead = dx * sin + dz * cos;
  const left = dx * cos - dz * sin;
  const offsets = [Math.abs(ahead) >= 1 ? `${ahead > 0 ? "前方" : "后方"} ${Math.round(Math.abs(ahead))} m` : "",
    Math.abs(left) >= 1 ? `${left > 0 ? "左侧" : "右侧"} ${Math.round(Math.abs(left))} m` : ""].filter(Boolean);
  return offsets.length ? `${offsets.join(" · ")} · 见赛道上标记` : "对正车头后停车";
}

function lapLabel(ms?: number | null) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, "0")}`;
}

const timedReturnWarning = "请减速驶回指定车位并停稳 · 方格旗后二次过线罚退 5 位";
const nextTitle = (stage: string) => stage === "race" ? "正赛" : stage;

function DriverFlagIcon({ kind }: { kind: NonNullable<DriverTrackLimits["flag"]> }) {
  return <svg className="league-driver-flag-icon" aria-hidden="true" viewBox="0 0 24 16" width="24" height="16">
    <rect x=".5" y=".5" width="23" height="15" rx="1" fill="#08090b" stroke="#bfc5ce" />
    {kind === "black-white" && <path fill="#f2f5f8" d="M1 1h22L1 15z" />}
    {kind === "black-orange" && <circle cx="12" cy="8" r="4.2" fill="#ff8b31" />}
  </svg>;
}

// The game and the steward UI mount in separate roots. Reserve only the actual
// height of the notices, including text wrapping, without polling each frame.
export function DriverNoticeSpacing() {
  const anchor = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const stack = anchor.current?.parentElement;
    if (!stack) return;
    const style = document.documentElement.style;
    const update = () => {
      const { bottom, height } = stack.getBoundingClientRect();
      if (height > 0) style.setProperty("--driver-notice-edge", Math.ceil(bottom + 4) + "px");
      else style.removeProperty("--driver-notice-edge");
    };
    const observer = new ResizeObserver(update);
    observer.observe(stack);
    window.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      style.removeProperty("--driver-notice-edge");
    };
  }, []);
  return <span ref={anchor} hidden />;
}

export function DriverDecision({ driver, host, log, showPenalty }: {
  driver?: { id: string; recoveryAt?: number; autoResetUntil?: number } | null;
  host: number; log?: RaceRoomState["log"]; showPenalty: boolean;
}) {
  const entry = log?.findLast(e => e.driver === driver?.id && ["plus5", "plus10", "recovery-complete"].includes(e.action));
  const recent = entry && Number.isFinite(entry.at) && host - entry.at! < 7500 && host >= entry.at! - 250;
  const until = driver?.recoveryAt ?? driver?.autoResetUntil ?? (recent ? entry.at! + 7500 : 0);
  const [now, tick] = useState(0);
  const clock = Math.max(host, now);
  const offset = useRef(0);
  offset.current = host - performance.now();
  useEffect(() => {
    if (!until) return;
    const id = window.setInterval(() => {
      const at = performance.now() + offset.current;
      tick(at);
      if (at > until) window.clearInterval(id);
    }, 250);
    return () => window.clearInterval(id);
  }, [until]);
  if (!driver || !until || clock >= until) return null;
  if (driver.recoveryAt || driver.autoResetUntil) return <div className="league-sc-pace" data-driver-recovery="">
    <strong role="status">{driver.recoveryAt ? "自动救援" : "正在送回车位"}</strong>
    {driver.recoveryAt && <span role="timer">{Math.ceil((until - clock) / 1000)} 秒后送回车位 · 恢复行驶可取消</span>}
  </div>;
  if (!entry || !recent) return null;
  if (entry.action === "recovery-complete") return <div className="league-sc-pace" role="status" data-driver-recovery="complete">
    <strong>救援完成</strong><span>本圈作废 · 必停次数不变</span></div>;
  if (!showPenalty || entry.reason?.includes("四轮越过白线")) return null;
  return <div className="league-penalty-pill league-decision" role="status">
    <strong>加罚 {entry.action === "plus5" ? 5 : 10} 秒</strong>{entry.reason && <span>{entry.reason}</span>}
  </div>;
}

export function TrackLimitHud({ notice }: { notice: ReturnType<typeof trackLimitDisplay> }) {
  const urgent = notice?.kind === "repair" || notice?.kind === "black";
  return <>
    <span className="sr-only" role="status" aria-atomic="true">
      {notice && !urgent ? `${notice.title}。${notice.message}` : ""}
    </span>
    {notice && <div className="league-flag" data-tone={notice.tone} data-driver-track-limits={notice.kind}
      aria-hidden={urgent ? undefined : true} role={urgent ? "alert" : undefined} aria-atomic={urgent ? true : undefined}>
      {notice.flag && <DriverFlagIcon kind={notice.flag as NonNullable<DriverTrackLimits["flag"]>} />}
      <strong>{notice.title}</strong>{notice.message && <span>{notice.message}</span>}
    </div>}
  </>;
}

export function practiceStartNotice(state: PracticeLaunch | null | undefined) {
  switch (state?.phase) {
    case "return-to-grid": return ["练习起步 · 前往发车格", "选择发亮的空位，沿箭头停稳。"];
    case "ready": return ["练习起步 · 手动发车", `${state.slot ? `发车格 P${state.slot} · ` : ""}挂一挡，握离合、加油，再自行释放离合。`];
    case "launching": return ["练习起步 · 驶过控制线", "过线后减速，并在本圈返回维修区。"];
    case "return-to-pit": return ["练习起步完成", "减速返回维修区，在自己的指定车位停稳。"];
    case "pit-entered": return ["已进入维修区", "按限速驶向指定车位并停稳。"];
    case "penalized": return ["请返回维修区", "按裁判指示完成回站。"];
    default: return null;
  }
}

export function ManualTouchPedals({ gear }: { gear: number }) {
  const [held, setHeld] = useState(false);
  const pointer = useRef<number | null>(null);
  const press = useCallback(() => { manualLaunchTouch.clutchHeld = true; setHeld(true); }, []);
  const release = useCallback(() => { pointer.current = null; manualLaunchTouch.clutchHeld = false; setHeld(false); }, []);
  const cancel = useCallback(() => {
    if (manualLaunchTouch.clutchHeld) manualLaunchTouch.cancelled = true;
    release();
  }, [release]);
  useEffect(() => {
    const visibility = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      if (manualLaunchTouch.clutchHeld) manualLaunchTouch.cancelled = true;
      manualLaunchTouch.clutchHeld = false;
      manualLaunchTouch.firstGear = false;
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [cancel]);
  const endPointer = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (pointer.current === event.pointerId) release();
  };
  const cancelPointer = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (pointer.current === event.pointerId) cancel();
  };
  return <div className="league-manual-touch" role="group" aria-label="手动发车操作">
    {gear !== 1 && <button type="button" onClick={() => { manualLaunchTouch.firstGear = true; }}>挂一挡</button>}
    <button type="button" data-held={held} aria-label="按住离合" onPointerDown={event => {
      if (event.button !== 0 || pointer.current !== null) return;
      event.preventDefault();
      pointer.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      press();
    }} onPointerUp={endPointer} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
      onKeyDown={event => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); press(); } }}
      onKeyUp={event => { if (event.key === " " || event.key === "Enter") release(); }} onBlur={cancel}>按住离合</button>
  </div>;
}

export function RaceRoom({ event, exitHref, setup }: { event: RaceSessionInfo & { code: string; name: string; race: { laps: number } }; exitHref: string; setup: RaceLobbySetup }) {
  const mp = getMultiplayerManager();
  const [room, setRoom] = useState<RaceRoomState | null>(null);
  const [scene, setScene] = useState<SceneState>("loading");
  const [network, setNetwork] = useState("");
  const [error, setError] = useState("");
  const [closed, setClosed] = useState(false);
  const [clock, setClock] = useState(false);
  const [timedClock, setTimedClock] = useState("—");
  const [resume, setResume] = useState<number | null>(null);
  const [warmupRelease, setWarmupRelease] = useState<number | null>(null);
  const [nearbyYellow, setNearbyYellow] = useState<ReturnType<typeof sectorYellow>>(null);
  const [gridHint, setGridHint] = useState("");
  const [ownInPit, setOwnInPit] = useState(false);
  const [lights, setLights] = useState(0);
  const [stranded, setStranded] = useState(false);
  const [name, setName] = useState("");
  const [numberProfile, setNumberProfile] = useState<DriverNumberProfile | null>(null);
  const [numberCheck, setNumberCheck] = useState(0);
  const [numberLookupFailed, setNumberLookupFailed] = useState(false);
  const [numberDraft, setNumberDraft] = useState("");
  const [numberError, setNumberError] = useState("");
  const [savingNumber, setSavingNumber] = useState(false);
  const numberInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const focusNameAfterSave = useRef(false);
  const [nextSession, setNextSession] = useState<typeof mp.pitwallNext>(null);
  const [spectateSession, setSpectateSession] = useState<typeof mp.pitwallSpectate>(null);
  const [manualGear, setManualGear] = useState<number | null>(null);
  const [returnedDriver, setReturnedDriver] = useState<string | null>(null);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const redirected = useRef(false);
  const autoJoinChecked = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const deadline = window.setTimeout(() => controller.abort(), 10000);
    void (async () => {
      try {
        const response = await fetch(driverNumberPath, { cache: "no-store", signal: controller.signal });
        const profile = response.status === 404 && localPreviewHosts.includes(location.hostname) ? { required: false } as const :
          response.status === 401 ? { authenticated: false } as const :
            response.ok ? readDriverNumberProfile(await response.json()) : null;
        if (!profile) throw new Error("Invalid driver number profile");
        if (active) setNumberProfile(profile);
      } catch {
        if (active) setNumberLookupFailed(true);
      } finally { window.clearTimeout(deadline); }
    })();
    return () => { active = false; window.clearTimeout(deadline); controller.abort(); };
  }, [numberCheck]);

  const numberAccount = numberProfile && "authenticated" in numberProfile && numberProfile.authenticated ? numberProfile : null;
  const numberReady = (numberProfile && "required" in numberProfile && numberProfile.required === false) ||
    (numberAccount != null && numberAccount.carNumber != null);
  const assignedNumber = numberAccount?.carNumber;
  useEffect(() => {
    if (numberAccount?.name) setName(previous => previous || numberAccount.name.trim().slice(0, 16));
    if (assignedNumber != null && focusNameAfterSave.current && nameInput.current) {
      focusNameAfterSave.current = false;
      nameInput.current.focus();
    }
  }, [numberAccount?.name, assignedNumber]);

  const saveNumber = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingNumber || !numberAccount || numberAccount.carNumber != null) return;
    const carNumber = numberDraft.trim();
    if (!isDriverCarNumber(carNumber) || numberAccount.taken.includes(carNumber)) {
      setNumberError(isDriverCarNumber(carNumber) ? `#${carNumber} 已被使用，请选另一个车号。` : "请输入 0–999 之间的车号，1 和 17 保留。");
      numberInput.current?.focus();
      return;
    }
    setNumberError(""); setSavingNumber(true);
    const controller = new AbortController(), deadline = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(driverNumberPath, { method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ carNumber }) });
      if (response.status === 401) { setNumberProfile({ authenticated: false }); return; }
      const body = await response.json();
      const profile = readDriverNumberProfile(body);
      if ((response.ok || response.status === 409) && profile && "authenticated" in profile &&
          profile.authenticated && profile.carNumber != null) {
        focusNameAfterSave.current = true; setNumberProfile(profile); return;
      }
      if (response.status === 409) {
        const taken = readTakenDriverNumbers(body?.taken);
        if (taken) setNumberProfile({ ...numberAccount, taken });
        setNumberError(`#${carNumber} 已被使用，请选另一个车号。`);
      } else throw new Error("Driver number save failed");
    } catch {
      setNumberError("暂时无法保存车号，请重试。");
    } finally { window.clearTimeout(deadline); setSavingNumber(false); }
  };

  useEffect(() => {
    let timer = 0;
    const update = () => {
      const current = mp.pitwallRoom, phase = window.__lcRaceRoomScene?.() ?? "loading";
      const state = mp.raceStatus.state;
      setClosed(mp.pitwallClosed);
      setNextSession(mp.pitwallNext);
      setSpectateSession(mp.pitwallSpectate);
      setManualGear(mp.pitwallManualGear);
      const own = current?.drivers.find(driver => driver.id === current.self);
      if (current && timedSession(current) && own?.returnedToPit === true) setReturnedDriver(own.name);
      else if (mp.pitwallReturnedDriverName) setReturnedDriver(mp.pitwallReturnedDriverName);
      setRoom(current);
      setNetwork(state === "joined" && !mp.pitwallOnline ? "reconnecting" : state);
      setError(state === "error" ? (mp.pitwallError || "无法加入。请检查邀请、在线人数或场次状态。") : "");
      setClock(mp.clockSynced);
      setScene(phase);
      const inPit = mp.pitwallOwnInPit;
      setOwnInPit(inPit);
      setStranded(mp.pitwallStranded);
      const host = mp.hostNowMs(), restart = current?.restart, warmup = current?.warmup;
      setNearbyYellow(current?.flag === "green" && !inPit && current.zones?.length &&
        (current.phase === "racing" || current.phase === "grid" && warmup?.stage === "lap")
        ? sectorYellow(current.zones, mp.pitwallOwnS, current.trackLength, host) : null);
      setTimedClock(timedClockLabel(timedRemainingMs(current, host, mp.clockSynced && mp.pitwallOnline)));
      setResume(current?.resumeAt ? Math.max(0, Math.ceil((current.resumeAt - host) / 1000)) : null);
      setWarmupRelease(warmup?.stage === "hold" && warmup.releaseAt != null ? Math.max(0, Math.ceil((warmup.releaseAt - host) / 1000)) : null);
      const warmupCar = warmup?.stage === "lap" ? warmup.drivers.find(d => d.id === current?.self) : undefined;
      const slot = warmupCar?.gridTarget ?? (restart?.method === "standing" && restart.stage === "formation"
        ? restart.drivers.find(d => d.id === current?.self)?.gridTarget : null);
      const remaining = warmupCar && slot && warmupCar.progress != null ? slot.progress - warmupCar.progress : 0;
      setGridHint(warmupCar?.gridStatus === "telemetry" ? "等待同步车位" : warmupCar?.gridStatus === "heading" ? "将车头对准地面箭头" :
        warmupCar?.gridStatus === "stop" ? "位置正确 · 请停稳" :
        remaining > 18 && (!warmupCar?.gridStatus || warmupCar.gridStatus === "lap") ? `完成暖胎圈 · 剩余约 ${Math.round(remaining)} m` :
        slot && current ? gridDirections(slot, mp.pitwallOwnS, mp.pitwallOwnX, mp.pitwallOwnZ, current.trackLength) : "");
      const start = warmup?.stage === "lights" ? warmup : restart?.stage === "lights" ? restart : null;
      setLights(start ? restartLampCount(start.lightsStartHostMs, start.lightsOutHostMs, host) : 0);
      if (current?.phase === "lobby" && phase !== "ready" && current.drivers.some(p => p.id === current.self && p.ready)) {
        mp.setReady(false);
      }
      const liveGuidance = current?.phase !== "lobby" && current &&
        (warmup || restart || current.flag === "red" || current.flag === "vsc" || current.flag === "sc");
      const fastDelta = current && (current.flag === "red" && (!restart || restart.stage === "return") ||
        current.flag === "formation" && restart?.stage === "formation" || current.flag === "vsc" || current.flag === "sc");
      timer = window.setTimeout(update, fastDelta ? 40 : liveGuidance ? 85 : 160);
    };
    update();
    return () => { window.clearTimeout(timer); mp.leaveScheduledRace(); };
  }, [mp]);

  const joined = !!room && network !== "error";
  const self = room?.drivers.find(p => p.id === room.self);
  const racing = joined && room.phase !== "lobby";
  const timed = timedSession(room ?? event);
  const gridPending = !timed && event.qualifyingSeries && (room?.gridPending ?? event.gridPending);
  const sessionName = timedTitle(room ?? event);
  const parkedTimedFinish = Boolean(timedSession(event) && returnedDriver && !closed && !room?.dq && !self?.retired);
  const nextUrl = nextSession ? new URL(location.href) : null;
  if (nextSession && nextUrl) nextUrl.searchParams.set("event", nextSession.code);
  const href = nextUrl?.href;
  const watching = !closed && !nextSession && event.qualifyingSeries && timedSession(event) ? spectateSession : null;
  const watchHref = watching ? watchRoomHref(watching) : null;
  const rememberWatching = useCallback(() => {
    if (watching) rememberWatchReturn(watching.code, event.code);
  }, [watching, event.code]);

  const join = useCallback((driverName: string) => {
    if (!numberReady) return;
    const seat = qualifyingSeat(event.qualifyingSeries);
    if (event.qualifyingSeries && !seat) { setNetwork(""); setError("联赛排位需保留本浏览器的席位记录，请允许站点存储后重试。"); return; }
    setError(""); setNetwork("joining");
    try { mp.joinPitwallRace(event.code, driverName, seat); }
    catch { setNetwork(""); setError("未能进入候场，请使用下方的进入按钮重试。"); }
  }, [event.code, event.qualifyingSeries, mp, numberReady]);
  useEffect(() => {
    if (!numberReady || scene !== "ready" || closed || joined || nextSession || watching || network === "joining" || autoJoinChecked.current) return;
    autoJoinChecked.current = true;
    const carried = takeTimedHandoff(event.code, event);
    if (carried) { setName(carried); join(carried); }
  }, [numberReady, scene, closed, joined, nextSession, watching, network, event, join]);
  useEffect(() => {
    if (!parkedTimedFinish || !returnedDriver || !event.qualifyingSeries || !nextSession || !href || redirected.current) return;
    redirected.current = true;
    if (!storeTimedHandoff(nextSession, event.qualifyingSeries, returnedDriver)) { setHandoffFailed(true); return; }
    try {
      if (href === location.href) location.reload();
      else location.replace(href);
    } catch { setHandoffFailed(true); }
  }, [parkedTimedFinish, returnedDriver, event.qualifyingSeries, nextSession, href]);
  useEffect(() => {
    if (!parkedTimedFinish || !watchHref || redirected.current) return;
    redirected.current = true;
    rememberWatching();
    try { location.replace(watchHref); }
    catch { setHandoffFailed(true); }
  }, [parkedTimedFinish, watchHref, rememberWatching]);
  const standingLights = room?.restart?.method === "standing" && room.restart.stage === "lights";
  const warmupStage = room?.warmup?.stage;
  const redVisit = setup.redService && network === "joined" && scene === "driving" && !closed && !timed && !room?.dq &&
    !self?.retired && room?.phase === "racing" && room.flag === "red" && room.restart?.stage === "return" &&
    room.restart.drivers.find(driver => driver.id === room.self)?.parked;
  const service = redVisit ? setup.redService?.read() : null;
  const sanction = room?.log.findLast(entry => entry.driver === room.self && ["plus5", "plus10", "dq", "pit-stop-missed"].includes(entry.action));
  const sc = room?.safetyCar, scDriver = sc?.self;
  const scAhead = scDriver?.ahead === "sc" ? "安全车" : room?.drivers.find(d => d.id === scDriver?.ahead)?.code;
  const scHeld = Boolean(sc && !scDriver?.cleared && room?.flag !== "red" && room?.phase === "racing" && !room.dq && !self?.retired && network !== "reconnecting");
  const trackStatus = room?.managedTrackLimits && network === "joined" ? self?.trackLimits : null;
  const black = trackStatus?.flag === "black";
  const trackNotice = room?.phase === "racing" && !room.dq && !self?.retired ? trackLimitDisplay(trackStatus) : null;
  const practiceCue = network === "joined" && timed === "practice" && room?.flag === "green" ? practiceStartNotice(room.practiceLaunch) : null;
  const localYellow = network === "joined" && room?.flag === "green" && !ownInPit &&
    (room.phase === "racing" || room.phase === "grid" && warmupStage === "lap")
    ? nearbyYellow : null;
  const localYellowMessage = localYellow?.flag === "double" ? "前方事故 · 大幅减速，做好停车准备，禁止超车"
    : localYellow?.cause === "incident" ? "前方事故 · 减速、禁止超车" : "前方障碍 · 减速、禁止超车";
  const blue = network === "joined" && !timed && room?.phase === "racing" && room.flag === "green" && !room.dq && !self?.retired && !ownInPit && !localYellow
    ? self?.blueFlag : null;
  let banner = "", message = "", tone = "green";
  let vsc: ReturnType<typeof vscTelemetry>;
  let red: ReturnType<typeof redTelemetry> = null;
  if (racing) {
    if (network === "reconnecting") {
      tone = "red"; banner = "正在重连"; message = "车辆暂停，连接恢复后将同步当前赛况。";
    } else if (room.dq || black) {
      tone = black ? "black" : "red"; banner = black ? "黑旗 · 取消资格" : "取消资格 · DSQ";
      message = sanction?.reason || trackStatus?.last || "裁判已取消你的参赛资格。";
    } else if (self?.retired) {
      tone = "red"; banner = "已退赛 · DNF";
    } else if (room.phase === "finished" && (!timed || room.flag !== "red") && !practiceCue) {
      banner = timed ? "本节结束" : "正赛结束";
      message = timed ? timedReturnWarning : room.penaltyS ? `最终赛果已计入 +${room.penaltyS} 秒判罚` : "";
    } else if (stranded) {
      tone = "red"; banner = "车辆受困"; message = self?.recoveryAt ? "请等待救援。" : "请联系裁判。";
    } else if (warmupStage) {
      const entry = room.warmup?.drivers.find(d => d.id === room.self);
      const order = entry?.order ? `发车格 P${entry.order} · ` : "";
      if (warmupStage === "hold") {
        tone = "grid"; banner = "暖胎圈 · 等待放行";
        message = order + (warmupRelease !== null && warmupRelease > 0 ? `绿灯将在 ${warmupRelease} 秒后亮起` : "留在发车格，等待绿灯");
      } else if (warmupStage === "lap") {
        if (localYellow) {
          tone = localYellow.flag === "double" ? "double-yellow" : "yellow";
          banner = marshalZoneLabel(localYellow);
          message = localYellowMessage;
        } else {
          banner = "暖胎圈 · 绿灯";
          message = order + (entry?.gridReady ? "已就位 · 保持停车" : gridHint || "完成一整圈后停回指定发车格");
        }
      } else {
        tone = "grid"; banner = "正式发车 · 等待熄灯";
        message = order + "踩住刹车，等五盏红灯熄灭";
      }
    } else if (room.flag === "red") {
      const stop = room.restart?.drivers.find(d => d.id === room.self);
      tone = "red"; banner = "红旗 · 返回维修区";
      red = redTelemetry(room, ownInPit ? { ...self, redPit: true } : self);
      message = timed ? "计时暂停 · 等待绿旗"
        : resume !== null ? `${room.restart?.method === "standing" ? "出站前往发车格" : "跟队出站"} · ${resume} 秒`
        : stop?.parked ? "已归队 · 等待裁判放行"
        : stop?.pit != null && stop.target != null
          ? `沿维修区快车道排第 ${stop.order} 位 · 距停车点 ${Math.max(0, Math.round(stop.target - stop.pit))} m`
          : "减速，禁止超车，沿维修区快车道排队";
    } else if (room.flag === "formation") {
      const restart = room.restart, entry = restart?.drivers.find(d => d.id === room.self);
      red = redTelemetry(room, ownInPit ? { ...self, redPit: true } : self);
      if (standingLights) {
        tone = "grid"; banner = "静止重启 · 发车灯";
        message = `${entry?.order ? `发车格 P${entry.order} · ` : ""}踩住刹车，等五盏红灯熄灭`;
      } else if (restart?.method === "standing") {
        tone = "yellow"; banner = "静止重启 · 前往发车格";
        message = `${entry?.order ? `发车格 P${entry.order} · ` : ""}${entry?.gridReady ? "已就位 · 保持停车" : gridHint || "跟队保持正 Delta · 禁止超车"}`;
      } else {
        tone = "yellow"; banner = "滚动重启 · 编队圈";
        message = restart?.armed ? "领跑车过线恢复比赛 · 禁止超车"
          : (entry?.order ? `跟队第 ${entry.order} 位 · ` : "") + "等待裁判绿旗 · 禁止超车";
      }
    } else if (sc && scHeld) {
      tone = "yellow"; banner = safetyCarTitle(sc);
      message = scDriver?.state === "wave-by" ? "安全车绿灯 · 获准通过安全车"
        : scDriver?.state === "unlap-pass" ? "获准解套 · 按赛控指示驶过安全车"
        : scDriver?.state === "unlap-return" ? "解套进行中 · 回到车阵末尾"
        : ownInPit || scDriver?.state === "pit" ? "维修区限速 · 按出口信号汇入" : safetyCarOrder(sc);
    } else if (room.flag === "vsc") {
      tone = "yellow";
      banner = room.vsc?.phase === "ending" ? "虚拟安全车即将结束" : "虚拟安全车（VSC）";
      vsc = ownInPit ? undefined : vscTelemetry(room.vsc, self, mp.hostNowMs(), VSC_GRACE_S);
      if (!vsc) message = ownInPit || self?.vscPit ? "维修区限速 · Delta 暂停" : "Delta 等待同步 · 禁止超车";
    } else if (room.phase === "grid") {
      tone = "grid"; banner = timed ? "等待赛道开放" : "发车程序已启动";
      message = timed ? "保持停车，等裁判出示绿旗" : "等五盏红灯熄灭";
    } else if (practiceCue) {
      tone = "grid"; [banner, message] = practiceCue;
    } else if (room.timedPhase === "chequered") {
      tone = "grid"; banner = "方格旗";
      message = self?.runComplete ? timedReturnWarning : "完成当前圈后回站 · 方格旗后二次过线罚退 5 位";
    } else if (localYellow) {
      tone = localYellow.flag === "double" ? "double-yellow" : "yellow";
      banner = marshalZoneLabel(localYellow);
      message = localYellowMessage;
    } else if (room.pitPenalty) {
      tone = "yellow"; banner = "待服罚";
    }
  }

  if (parkedTimedFinish) return (
    <aside className="league-lobby league-lobby--next" aria-labelledby="timed-finish-title" data-timed-finish="parked">
      <header>
        <div><p>{sessionName} · 已停入指定车位</p><h2 id="timed-finish-title">本节结束</h2></div>
        <a href={exitHref}>退出赛事</a>
      </header>
      {self?.practiceGridDrop ? <p>方格旗后二次过线 · 正赛罚退 {self.practiceGridDrop} 位</p> : null}
      <p className="league-help" role="status">
        {nextSession ? handoffFailed ? "已开放下一环节，请点击进入。" : `正在前往${nextTitle(nextSession.stage)}候场…`
          : watching ? handoffFailed ? "请选择下方的转播入口。" : `本节已结束，正在进入${nextTitle(watching.stage)}转播…`
          : error || (event.qualifyingSeries ? "等待其他车手归站。停稳后将自动转入下一环节的候场或转播。" : "可以退出本场赛事。")}
      </p>
      {nextSession && href && <a className="league-primary league-next" href={href}>进入下一环节 · {nextTitle(nextSession.stage)}</a>}
      {watching && watchHref && <a className="league-primary league-next" href={watchHref} onClick={rememberWatching}>观看{nextTitle(watching.stage)}</a>}
    </aside>
  );
  const physicalStart = (event.trackId === "sepang_practice" || event.trackId === "spa_francorchamps_practice") &&
    (standingLights || warmupStage === "lights") && tone === "grid";
  const redHold = room?.flag === "red";
  const shownTrackNotice = tone === "black" || (redHold && trackNotice?.kind !== "repair") ? null : trackNotice;
  if (racing) return (<>
    <aside className={`league-hud${manualGear !== null || blue || shownTrackNotice || standingLights || timed || red || scHeld || room.pitPenalty || warmupStage === "lap" || warmupStage === "lights" ? " league-hud--restart" : ""}${timed ? " league-hud--timed" : ""}`} data-timed-flag={timed ? room.flag : undefined} data-red-hold={redHold ? "" : undefined} aria-label="赛事通告">
      <DriverNoticeSpacing />
      {timed && <div className="league-timed" data-timed-session={timed} data-timed-phase={room.timedPhase} role="group" aria-label={sessionName}>
        <strong>{sessionName}</strong>
        <span className="league-timed-clock" role="timer" aria-label="本节剩余时间">{timedClock}</span>
        <span className="league-timed-best"><span>最快有效圈</span><b>{lapLabel(self?.bestLapMs)}</b></span>
        {self?.position != null && self?.bestLapMs != null && self.position > 0 && <span className="league-timed-place">P{self.position}</span>}
      </div>}
      <div role={tone === "black" ? "alert" : "status"} aria-atomic="true" className={vsc ? "sr-only" : physicalStart ? "league-flag league-physical-start" : "league-flag"} data-tone={tone} hidden={!banner}>
        {tone === "black" && <DriverFlagIcon kind="black" />}
        {tone === "double-yellow" && <i className="league-double-yellow-mark" aria-hidden="true" />}
        <strong>{banner}</strong>{message && <span>{message}</span>}
      </div>
      {red && <div className="league-red-delta" data-red-delta data-pit-pause={red.pit ? "" : undefined} data-formation-delta={room.flag === "formation" ? "" : undefined} aria-live="off">
        {red.pit ? <span>维修区限速 · Delta 暂停</span>
          : red.deltaS === null ? <span>Delta 等待同步 · 保持减速</span>
            : <><b>{room.flag === "formation" ? "编队 Delta" : "Delta"} {red.deltaS < 0 ? "−" : "+"}{Math.abs(red.deltaS).toFixed(2)} s</b>
              <span>{red.deltaS < 0 ? "快于参考 · 请减速" : "保持正 Delta"}</span></>}
      </div>}
      {vsc && <div className="league-vsc-delta" data-vsc-delta-strip aria-live="off">
        {ownInPit ? <span>维修区限速 · Delta 暂停</span>
          : typeof self?.vscDeltaS === "number"
            ? <><b>VSC Delta {self.vscDeltaS < 0 ? "−" : "+"}{Math.abs(self.vscDeltaS).toFixed(2)} s</b>
              <span>{self.vscDeltaS < 0 ? "快于参考 · 请减速" : "保持正 Delta"}</span></>
            : <span>VSC · Delta 等待同步</span>}
      </div>}
      {vsc && <div data-vsc-delta="" aria-live="off"><RaceIncidentFeed messages={[]} vsc={vsc} quietVsc /></div>}
      <TrackLimitHud notice={shownTrackNotice} />
      {blue && <div className="league-flag" data-tone="blue" data-driver-blue-flag={blue.role} role="status">
        <strong>{blue.role === "lapping" ? "蓝旗 · 前方慢车" : "蓝旗 · 避让快车"}</strong>
        {blue.role === "lapping" && blue.lappedCarNumber != null && <span>#{blue.lappedCarNumber}</span>}
      </div>}
      {network === "joined" && !room.dq && !self?.retired && !redHold && room.phase === "racing" &&
        <DriverDecision driver={self} log={room.log} host={mp.hostNowMs()} showPenalty={trackNotice?.kind !== "penalty"} />}
      {timed && !!self?.practiceGridDrop && <span className="league-penalty-pill" role="status">方格旗后二次过线 · 正赛罚退 {self.practiceGridDrop} 位</span>}
      {!redHold && room.pitPenalty && <span className="league-penalty-pill">
        {room.pitPenalty.kind === "drive-through" ? "通过维修区 · 保持行驶，禁止停车作业"
          : room.pitPenalty.holdMs > 0 ? `服罚 · 在指定车位静止 ${(room.pitPenalty.holdMs / 1000).toFixed(1)} 秒`
          : "停走罚计时完成 · 直接驶离维修区"}
      </span>}
      {scHeld && scDriver && !ownInPit && scDriver.state !== "pit" && scDriver.state !== "wave-by" &&
        <div className="league-sc-pace" data-sc-pace aria-live="off">
          {scAhead && <b>前车 {scAhead}</b>}
          {scDriver.state === "catch-up" && typeof scDriver.deltaS === "number" ?
            <span>Delta {scDriver.deltaS < 0 ? "−" : "+"}{Math.abs(scDriver.deltaS).toFixed(2)} s</span> :
            typeof scDriver.gapM === "number" && <span>距离 {Math.round(Math.max(0, scDriver.gapM))} m</span>}
        </div>}
      {!physicalStart && standingLights && tone === "grid" && <StartLamps count={lights} />}
      {!physicalStart && warmupStage === "lights" && tone === "grid" && <StartLamps count={lights} label="正式发车灯" />}
      {warmupStage === "lap" && tone === "green" && <WarmupLamp />}
      {manualGear !== null && network === "joined" && !room.dq && !self?.retired && <ManualTouchPedals gear={manualGear} />}
      {setup.redService && service && (service.available || service.busy || service.done) &&
        <RedPitServicePanel key={`${room.raceId}:${room.redAt}`} state={service} apply={setup.redService.apply} />}
    </aside>
  </>);
  const lobby = (
    <aside className={closed ? "league-lobby league-lobby--closed" : nextSession || watching ? "league-lobby league-lobby--next" :
      "league-lobby league-lobby--preflight"} data-scene={scene} aria-labelledby="league-title">
      <header>
      <div><p>{timed ? `${sessionName} · ${event.durationMinutes} 分钟` : `正式多人正赛 · ${event.race.laps} 圈`} · {raceCarName(event.vehicle)}</p><h2 id="league-title">{event.name}</h2></div>
        <a href={exitHref}>退出赛事</a>
      </header>
      <div className="race-lobby-participants">
      {nextSession && href && <a className="league-primary league-next" href={href}>
        进入下一环节 · {nextTitle(nextSession.stage)}
      </a>}
      {watching && watchHref && <a className="league-primary league-next" href={watchHref} onClick={rememberWatching}>观看{nextTitle(watching.stage)}</a>}
      {!joined && !closed && !nextSession && !watching && (numberReady ? (
        <form onSubmit={e => {
          e.preventDefault();
          if (scene !== "ready" || !name.trim()) return;
          join(name.trim());
        }}>
          <div className="league-driver-label">
            <label htmlFor="league-driver">参赛车手名</label>
            {assignedNumber != null && <span className="league-car-number">车号 <strong>#{assignedNumber}</strong></span>}
          </div>
          <div className="league-entry">
            <input ref={nameInput} id="league-driver" value={name} onChange={e => setName(e.target.value)} autoComplete="nickname" maxLength={16} required />
            <button type="submit" className="league-primary" disabled={network === "joining" || scene !== "ready"}>进入候场</button>
          </div>
        </form>
      ) : numberAccount ? (
        <form className="league-number-setup" onSubmit={saveNumber} noValidate>
          <label htmlFor="league-car-number">选择你的车号</label>
          <p id="league-car-number-help">可选 1 至 3 位数字，1 和 17 保留。003、03、3 是三个不同车号。保存后车号固定。</p>
          <div className="league-entry">
            <input ref={numberInput} id="league-car-number" type="text" inputMode="numeric" autoComplete="off"
              maxLength={3} pattern="[0-9]{1,3}" required value={numberDraft} readOnly={savingNumber}
              onChange={e => { setNumberDraft(e.target.value.replace(/[^0-9]/g, "")); setNumberError(""); }}
              aria-invalid={numberError ? true : undefined} aria-describedby="league-car-number-help league-car-number-error" />
            <button type="submit" className="league-primary" disabled={savingNumber}>{savingNumber ? "正在保存…" : "确认车号"}</button>
          </div>
          <p id="league-car-number-error" className="league-number-error" role="status">{numberError}</p>
        </form>
      ) : numberProfile ? (
        <form className="league-number-setup" method="POST" action="/auth/pitwall/driver-start">
          <input type="hidden" name="event" value={event.code} />
          <strong>车手登录</strong><p>使用 PITWALL 通行令牌登录后，即可设置或使用你的固定车号。</p>
          <button type="submit" className="league-primary">使用 PITWALL 通行令牌登录</button>
        </form>
      ) : (
        <div className="league-number-setup">
          <p role="status">{numberLookupFailed ? "暂时无法确认车手登录状态。" : "正在确认车手登录状态…"}</p>
          {numberLookupFailed && <button type="button" className="league-primary" onClick={() => {
            setNumberLookupFailed(false); setNumberCheck(n => n + 1);
          }}>重试</button>}
        </div>
      ))}
      {joined && (
        <>
          <div className="league-grid-head"><strong>候场车阵</strong><a href="/results/" target="_blank" rel="noreferrer">成绩与申诉</a><span>{room.drivers.filter(d => d.connected).length} / {room.maxDrivers}</span></div>
          <ul className="league-drivers">{room.drivers.map(d =>
            <li key={d.id}><span>{isDriverCarNumber(d.carNumber) && <b className="league-car-number">#{d.carNumber}</b>}{d.name}{d.id === room.self ? "（你）" : ""}</span><small>{!d.connected ? "离线" : d.ready ? "已准备" : "准备中"}</small></li>)}</ul>
          <button className="league-primary" type="button"
            disabled={scene !== "ready" || !clock || network !== "joined" || !self}
            onClick={() => { setup.unlockAudio?.(); mp.setReady(!self?.ready); }}>{self?.ready ? "取消准备" : timed ? "准备出站" : "准备发车"}</button>
        </>
      )}
      <p className="league-help" role="status">
        {closed ? (error || "赛事已由裁判强制关闭。") : error || (scene === "failed" ? "赛道或赛车载入失败，请刷新后重试。" :
          network === "joining" || network === "reconnecting" ? "正在连接赛事…" :
          scene !== "ready" ? "请先完成游戏载入。" :
          joined ? (clock ? (timed ? "准备就绪后，等待裁判开放赛道。" : gridPending ? "可先准备。裁判锁定正式发车格后，将另行放行暖胎圈。" : "所有车手准备后，由裁判放行暖胎圈。")
            : timed ? "正在同步场次时钟…" : "正在同步发车时钟…")
            : timed ? "出站圈不计时。越过计时线后开始计时，排名按本节最快有效圈。"
              : gridPending ? "正赛候场已开放，正式发车格待裁判锁定。"
              : event.qualifyingSeries ? "本场使用裁判台锁定的发车表。" : "真人席位按入场顺序排位。")}
      </p>
      {!closed && !nextSession && !watching && <LobbyAudio />}
      </div>
      {!closed && !nextSession && !watching && <LobbyPreflight setup={setup} ready={scene === "ready"} />}
    </aside>
  );
  return closed || nextSession || watching ? lobby : setup.slot ? createPortal(lobby, setup.slot) : null;
}
