import { mountLiveTiming, openTimingFeed, safetyCarLabel } from "./race-timing.mjs";
import { createFiaControls, tyreRuleText, tyreUseText } from "./fia-controls.mjs";
import { mountChampionship } from "./championship-ui.mjs";

const by = id => document.getElementById(id);
const form = by("race-form");
const status = by("control-result");
let current = null, busy = false, outdated = false, draftDirty = false;
const league = mountChampionship(() => current?.csrf, action => logNames[action] || "裁判操作");
let previousAiMode = null;
const opponentDrafts = { solo: null, drill: null };
const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const write = (id, content) => setText(by(id), content);
function writeFeedback(node, text, error) {
  node.textContent = text;
  node.toggleAttribute("data-error", error);
  if (error) node.focus();
}
const feedback = (text, error = false) => writeFeedback(status, text, error);
const liveFeedback = (text, error = false) => writeFeedback(by("live-result"), text, error);
const value = name => form.elements[name].value;
const numeric = name => Number(value(name));
const room = () => current?.live;
const sessionNames = { race: "正赛", practice: "练习赛", qualifying: "排位赛" };
const rounds = { practice: ["FP1", "FP2", "FP3"], qualifying: ["Q1", "Q2", "Q3"] };
const standardMinutes = { FP1: 30, FP2: 30, FP3: 30, Q1: 18, Q2: 15, Q3: 12 };
const isTimed = session => Object.hasOwn(rounds, session?.sessionType);
const sessionText = session => isTimed(session) ? sessionNames[session.sessionType] + " · " + session.segment : sessionNames.race;
const vehicleField = by("vehicle");
const vehicleTitle = vehicle => [...vehicleField.options].find(option => option.value === vehicle)?.label ?? vehicleField.options[0].label;
const flagNames = { green: "绿旗", sc: "实体安全车（SC）", vsc: "虚拟安全车（VSC）", red: "红旗 · 返回维修区", formation: "滚动重启 · 编队圈" };
function marshalZoneText(zone) {
  const mini = Number.isInteger(zone.minisector) && zone.minisector > 0;
  const parent = Number.isInteger(zone.sector) && zone.sector > 0 ? `S${zone.sector}` : "";
  const name = mini ? `MS${String(zone.minisector).padStart(2, "0")}` : parent || `S${zone.id}`;
  const flag = zone.flag === "double" ? "双黄旗" : zone.flag === "yellow" || mini ? "单黄旗" : "区段黄旗";
  const cause = zone.cause === "incident" ? "事故" : zone.cause === "slow" ? "慢车" : "";
  const context = [mini && parent, cause].filter(Boolean).join(" · ");
  return `${name} ${flag}${context ? `（${context}）` : ""}`;
}
const logNames = { ...flagNames, start: "同步发车", finish: "结算赛果", plus5: "+5 秒", plus10: "+10 秒", dq: "取消资格",
  "drive-through": "通过维修区判罚", "stop-go": "10 秒停车罚", "restart-lineup": "确认重启顺序",
  "practice-extra-crossing": "练习方格旗后二次过线", "qualifying-extra-crossing": "排位方格旗后二次过线",
  "pit-stop-missed": "强制进站未完成",
  "auto-reset": "救援已派出", "recovery-complete": "已送回本人车位", "track-limits": "赛道限制",
  "black-white": "黑白旗", "black-orange": "黑底橙圆旗", "repair-cleared": "维修已核验",
  yellow: "全场黄旗", vsc: "部署虚拟安全车", "vsc-ending": "虚拟安全车即将结束", "vsc-green": "虚拟安全车结束 · 绿旗",
  "sc-deploy": "部署安全车", "sc-in-this-lap": "安全车本圈进站", "sc-cancel-in": "撤销安全车进站",
  "sc-wave-by": "允许夹车通过安全车", "sc-unlap": "批准被套圈车辆解套", "sc-green": "安全车退场 · 绿旗", "sc-finish": "安全车带领完赛",
  "sc-suspected-pass": "疑似违规超车 · 待核验", "sc-leader-reassigned": "重启领跑交接",
  "investigation-bulletin": "公布调查通告", "investigation-bulletin-clear": "撤下调查通告",
  retire: "确认退赛", "restart-release": "放行编队", "restart-arm": "安排过线绿旗", "restart-lights": "启动静止发车灯",
  "restart-green-held": "继续保持滚动重启编队",
  "restart-lights-abort": "取消重启发车灯", "restart-green": "滚动重启完成", "warmup-release": "放行暖胎圈",
  "warmup-lights": "启动正式发车灯", "warmup-lights-abort": "取消正式发车灯", "warmup-green": "暖胎圈绿灯", "warmup-start": "正式比赛发车" };
const row = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const errorCopy = (error, fallback) => typeof error?.message === "string" && /\p{Script=Han}/u.test(error.message)
  ? error.message : fallback;
const scDriverStatus = { "catch-up": "追赶车阵", follow: "跟随安全车队列", "wave-by": "获准通过安全车", hold: "保持位置",
  "unlap-pass": "获准解套 · 通过安全车", "unlap-return": "解套后归队",
  clear: "已恢复比赛", pit: "在维修区", stale: "等待状态同步" };
const scNotes = { deployed: "安全车正在驶出维修区。汇入赛道后可安排进站。", collecting: "车阵正在集结。裁判可自行决定安全车何时进站。",
  queued: "车阵已集结。安全车进站时机由裁判决定。",
  "in-this-lap": "安全车将驶回维修区。原位置跟随，等待重启信号。",
  restart: "领跑车带队。各车按重启信号和计时线依次恢复比赛。", finish: "车阵在安全车程序下完成比赛。" };
const scFeedback = { deploy: "安全车已部署。", "in-this-lap": "已通知安全车本圈进站。", "cancel-in": "已撤销本圈进站。", "wave-by": "已通知夹在安全车和领跑车之间的车辆通过。", unlap: "已通知符合条件的被套圈车手解套。" };
const serviceTyres = new Map(Object.entries({ supersoft: "超软胎", soft: "软胎", medium: "中性胎", hard: "硬胎", intermediate: "半雨胎", wet: "全雨胎" }));
const gridPrefix = driver => `P${driver.grid} · `;
const parking = { position: "调整车位", heading: "调整车头方向", stop: "等待停车", telemetry: "等待车辆同步" };
const signedDelta = seconds => `${seconds >= 0 ? "+" : ""}${seconds.toFixed(2)}`;
const redServiceQueue = live => !isTimed(live) && live?.phase === "racing" && !!live.restart &&
  (live.mode === "drill" || (live.mode === "multiplayer" && live.flag === "red" && ["return", "countdown"].includes(live.restart.stage)));
const individualFlags = { "black-white": "黑白旗", "black-orange": "黑橙旗", black: "黑旗" };
const repairStates = { due: "等待进站维修", entered: "已进站 · 等待验证维修", repaired: "已核验维修", missed: "超出进站维修期限" };
function trackLimitLine(status) {
  if (!status || !Number.isInteger(status.strikes)) return "";
  const flag = Object.hasOwn(individualFlags, status.flag) ? individualFlags[status.flag] : "";
  const repair = Object.hasOwn(repairStates, status.repairStatus) ? repairStates[status.repairStatus] : "";
  const deadline = status.repairStatus === "due" && Number.isInteger(status.remainingLaps)
    ? status.remainingLaps === 0 ? "本圈进站" : `剩余 ${status.remainingLaps} 圈` : "";
  return [flag, status.strikes > 0 ? `赛道限制 ${status.strikes} 次` : "", repair, deadline,
    typeof status.last === "string" && status.last.length <= 160 ? status.last : ""].filter(Boolean).join(" · ");
}
function serviceCopy(entry, connected) {
  const job = entry.service;
  const tyre = serviceTyres.get(job?.compound);
  if (job?.state === "pending") return { tone: "active", text: "已下达服务 · 等待车辆确认" };
  if (job?.state === "active" && !connected) return { tone: "unknown", text: "服务状态未知" };
  if (job?.state === "active") {
    const operation = job.compound && job.repair ? "换胎＋维修中" : job.compound ? "换胎中" : job.repair ? "维修中" : "服务中";
    return { tone: "active", text: tyre ? `${operation}（${tyre}）` : operation };
  }
  if (job?.state === "done" || job?.state === "cancelled") {
    const text = job.state === "done" ? "已完成" : "已取消";
    const swap = job.compound ? tyre ? job.state === "done" ? `换上${tyre}` : `换胎（${tyre}）` : "换胎" : "";
    const operations = [swap, job.repair ? "维修" : ""].filter(Boolean).join("＋");
    return { tone: job.state, text: operations ? `${text} · ${operations}` : text };
  }
  return connected && entry.parked ? { tone: "unknown", text: "暂无服务上报" } : null;
}
let rosterKey = "", optionsKey = "", resultKey = "", logKey = "", archiveKey = "";
let rosterRows = new Map();
let timingView = null, timingCode = null, disconnectTiming = null;
let latestTiming = null, timingReceivedAt = 0, timingPaint = 0, timingExpiry = 0, timingStale = false;
const timingFreshMs = 1500;
let releaseRedAt = null;
let redServiceStale = false, redServiceFreshnessTimer = 0;
let redAiOptionKey = "", redAiEpoch = null;
let clockLive, clockReceivedAt = 0;
const formatRemaining = ms => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};
function renderClock() {
  if (!isTimed(clockLive) || document.hidden) return;
  const { timedPhase, flag, remainingMs, durationMinutes } = clockLive;
  const ms = Number.isFinite(remainingMs) ? remainingMs : Number.isFinite(durationMinutes) ? durationMinutes * 60_000 : null;
  const age = performance.now() - clockReceivedAt;
  // Smooth between authoritative polls. Freeze the last displayed value on connection loss.
  const advancing = timedPhase === "open" && flag !== "red" && !outdated;
  if (advancing && age > 5000) {
    write("live-clock-label", "等待同步");
    return;
  }
  write("live-clock-label", flag === "red" && timedPhase === "open" ? "计时暂停" : "剩余");
  write("live-time", ms === null ? "—" : formatRemaining(ms - (advancing ? age : 0)));
}
setInterval(renderClock, 250);
const restartMethod = () => by("live-restart-method").value === "standing" ? "standing" : "rolling";
const releaseLabel = () => write("live-restart", restartMethod() === "standing" ? "放行前往发车格" : "放行编队");
function clearTimingFrame(stale = false) {
  latestTiming = null;
  timingStale = stale;
  cancelAnimationFrame(timingPaint);
  clearTimeout(timingExpiry);
  timingPaint = timingExpiry = 0;
  renderRosterDeltas(room());
}
function expireTimingFrame() {
  const remaining = timingFreshMs - (performance.now() - timingReceivedAt);
  if (remaining > 0) timingExpiry = setTimeout(expireTimingFrame, remaining);
  else {
    clearTimingFrame(true);
    timingView?.status("disconnected");
  }
}
function receiveTimingFrame(frame) {
  const raceId = room()?.raceId;
  if (raceId && frame.raceId !== raceId) return false;
  latestTiming = frame;
  timingReceivedAt = performance.now();
  timingStale = false;
  if (!timingExpiry) timingExpiry = setTimeout(expireTimingFrame, timingFreshMs);
  if (!timingPaint) timingPaint = requestAnimationFrame(() => {
    timingPaint = 0;
    if (!latestTiming) return;
    if (by("live-timing-detail").open) timingView?.update(latestTiming);
    renderRosterDeltas(room());
  });
}
function syncTiming() {
  const detail = by("live-timing-detail");
  const code = current?.event?.active && !outdated ? current.watchCode || null : null;
  const live = room();
  detail.hidden = code === null;
  if (timingCode !== code) {
    timingCode = code;
    disconnectTiming?.();
    disconnectTiming = null;
    clearTimingFrame();
    timingView?.dispose();
    timingView = null;
  }
  const raceRunning = live?.raceId && (live.phase === "racing" || isTimed(live) && live.phase === "finished" && live.flag === "red");
  if (!code || document.hidden || (!detail.open && !raceRunning)) {
    if (disconnectTiming) {
      disconnectTiming();
      disconnectTiming = null;
      clearTimingFrame();
    }
    return;
  }
  if (detail.open && !timingView) {
    timingView = mountLiveTiming(by("live-timing"));
    if (latestTiming) timingView.update(latestTiming);
    else if (timingStale) timingView.status("disconnected");
  }
  if (!disconnectTiming) disconnectTiming = openTimingFeed(code, receiveTimingFrame, connection => {
    timingView?.status(connection);
    if (connection === "disconnected" || connection === "closed") clearTimingFrame(true);
  });
}
by("live-timing-detail").addEventListener("toggle", syncTiming);
document.addEventListener("visibilitychange", () => {
  syncTiming();
  if (!document.hidden) void refreshLive();
});
function rosterDeltaMode(phase, flag, stage, timed) {
  return phase === "racing" && flag === "formation" && stage === "formation" ? "formation"
    : flag === "red" && (phase === "racing" || timed && phase === "finished") && stage !== "countdown" ? "return"
    : phase === "racing" && flag === "vsc" ? "vsc" : null;
}
function renderRosterDeltas(live) {
  if (!live) return;
  const currentStage = live.restart?.stage ?? null;
  const frame = latestTiming && latestTiming.raceId === live.raceId && (latestTiming.serverTime >= live.serverTime ||
    (latestTiming.phase === live.phase && latestTiming.flag === live.flag && latestTiming.restartStage === currentStage)) ? latestTiming : null;
  const { phase, flag, safetyCar } = frame ?? live;
  const timed = isTimed(live);
  const mode = rosterDeltaMode(phase, flag, frame ? frame.restartStage : currentStage, timed);
  const scEnabled = !timed && safetyCarLabel(safetyCar, flag);
  const scById = new Map((scEnabled ? safetyCar.drivers ?? [] : []).map(d => [d.id, d]));
  const fastDrivers = frame ? new Map(frame.drivers.map(d => [d.id, d])) : null;
  for (const d of live.drivers) {
    const delta = rosterRows.get(d.id)?.delta;
    if (!delta) continue;
    const telemetry = fastDrivers ? fastDrivers.get(d.id) : d;
    const sc = scById.get(d.id);
    let text = "", state;
    if (d.connected && !d.dq && !d.retired && !telemetry?.dq && !telemetry?.retired) {
      if (sc && scDriverStatus[sc.state] && !["clear", "pit", "stale"].includes(sc.state)) {
        const gap = Number.isFinite(sc.gapM) && sc.gapM >= 0 ? `距前车 ${Math.round(sc.gapM)} 米` : "";
        const pace = Number.isFinite(sc.targetKmh) ? `参考 ${Math.round(sc.targetKmh)} km/h` : "";
        const haveDelta = Number.isFinite(sc.deltaS) && sc.state === "catch-up";
        text = timingStale ? "安全车数据待同步" : [gap, haveDelta ? `Delta ${signedDelta(sc.deltaS)} 秒` : "", pace].filter(Boolean).join(" · ");
        if (haveDelta && !timingStale) state = sc.deltaS < 0 ? "negative" : "positive";
      } else if (mode && (d.grid || timed)) {
        const label = mode === "formation" ? "编队 Delta" : mode === "return" ? "返站 Delta" : "Delta";
        const useRed = mode !== "vsc";
        const deltaS = useRed ? telemetry?.redDeltaS : telemetry?.vscDeltaS;
        const pit = useRed ? telemetry?.redPit : telemetry?.vscPit;
        if (timingStale || (!pit && !Number.isFinite(deltaS))) {
          state = "missing";
          text = label + " 待同步";
        } else if (pit) {
          state = "pit";
          text = "维修区 · " + label + " 暂停";
        } else {
          const target = useRed && Number.isFinite(telemetry?.redTargetKmh) ? ` · 参考 ${Math.round(telemetry.redTargetKmh)} km/h` : "";
          state = deltaS < 0 ? "negative" : "positive";
          text = `${label} ${signedDelta(deltaS)} 秒${target}`;
        }
      }
    }
    if (delta.hidden !== !text) delta.hidden = !text;
    if (state === undefined) {
      if (delta.dataset.vscState !== undefined) delete delta.dataset.vscState;
    } else if (delta.dataset.vscState !== state) delta.dataset.vscState = state;
    setText(delta, text);
  }
}
function renderRoster(live, warmup, restart, standing, safetyCar) {
  const timed = isTimed(live);
  const serviceQueue = redServiceQueue(live);
  const key = JSON.stringify(live.drivers.map(d => d.id));
  if (rosterKey !== key) {
    rosterKey = key;
    rosterRows = new Map(live.drivers.map(d => {
      const item = row("li", ""), name = row("strong", ""), status = row("span", ""), penalty = row("small", "");
      const detail = row("div", ""), delta = row("small", ""), stops = row("small", ""), service = row("small", ""), tyre = row("small", ""), practice = row("small", "");
      const track = row("small", "");
      detail.className = "stewards-roster-detail";
      delta.className = "stewards-delta";
      service.className = "stewards-service";
      tyre.className = "stewards-tyre";
      practice.className = "fia-practice-drop";
      track.className = "stewards-track-limits";
      detail.append(status, track, service, stops, tyre, practice, delta);
      item.append(name, detail, penalty);
      return [d.id, { item, name, status, penalty, delta, stops, service, tyre, practice, track }];
    }));
    const roster = by("live-roster");
    roster.replaceChildren(...(rosterRows.size ? [...rosterRows.values()].map(r => r.item) : [row("li", "等待车手进入候场")]));
    roster.toggleAttribute("data-long", rosterRows.size > 8);
    if (rosterRows.size > 8) roster.tabIndex = 0;
    else roster.removeAttribute("tabindex");
  }
  const scDrivers = new Map((safetyCar?.drivers ?? []).map(d => [d.id, d]));
  const restartDrivers = new Map((restart?.drivers ?? []).map(d => [d.id, d]));
  for (const d of live.drivers) {
    const { name, status, penalty, stops, service, tyre, practice, track } = rosterRows.get(d.id);
    const entry = restartDrivers.get(d.id);
    const sc = scDrivers.get(d.id);
    const warmupEntry = warmup?.drivers.find(p => p.id === d.id);
    const warmupStatus = warmupEntry && (warmup.stage === "lap" ? `发车格 P${warmupEntry.order} · ${warmupEntry.gridReady ? "已就位" : parking[warmupEntry.gridStatus] ?? "暖胎圈"}`
      : `发车格 P${warmupEntry.order} · ${warmup.stage === "hold" ? "等待放行" : "等待熄灯"}`);
    const inQueue = entry && (restart.stage === "lights" ? `发车格 P${entry.order} · 等待熄灯`
      : restart.stage === "formation" ? (standing ? `发车格 P${entry.order} · ${entry.gridReady ? "已就位" : "前往车位"}` : entry.formed ? "编队中" : "驶出维修区")
      : serviceQueue && entry.parked ? `已停稳 · 排队位 ${entry.order}`
      : serviceQueue && Number.isFinite(entry.pit) && Number.isFinite(entry.target)
        ? `前往排队位 ${entry.order} · ${Math.round(Math.abs(entry.target - entry.pit))} 米`
        : entry.parked ? `已归队 · 第 ${entry.order} 位` : entry.pit !== null ? "在维修区 · 正在排队" : "返回维修区");
    setText(name, (!timed && d.grid ? gridPrefix(d) : "") + (d.carNumber != null ? `#${d.carNumber} ` : "") + d.name +
      (live.mode === "drill" && Number.isInteger(d.aiSkill) ? ` · 难度 ${d.aiSkill}` : ""));
    const speed = Number.isFinite(d.speed) ? " · " + Math.round(d.speed) + " km/h" : "";
    const driving = timed ? (d.lap > 0 ? `第 ${d.lap} 圈` : "待完成出站圈") + speed : `第 ${d.lap ?? 1} 圈${speed}`;
    const scStatus = sc && scDriverStatus[sc.state] ? (d.id === safetyCar.leader && sc.state === "follow" ? "领跑 · 跟随安全车" : scDriverStatus[sc.state]) : "";
    const timedBay = timed && d.timedPit && Number.isInteger(d.timedPit.box) ?
      `${d.timedPit.state === "parked" ? "已停入" : d.timedPit.state === "in-pit" ? "维修区内 · 前往" : "返回"} ${d.timedPit.box} 号车位` : "";
    const returnStatus = timed && d.grid && Number.isInteger(live.awaitingPitCount) && (live.phase === "finished" || d.runComplete)
      ? d.returnedToPit ? (d.connected ? "已停入指定车位" : "已停稳 · 离线") : (d.connected ? "等待回到指定车位" : "离线 · 未确认回站") : "";
    const recovery = d.autoReset ? "救援中" : d.recoveryAt && d.recoveryAt > live.serverTime
      ? `救援倒计时 ${Math.ceil((d.recoveryAt - live.serverTime) / 1000)} 秒` : "";
    setText(status, d.dq ? "DSQ" : d.retired ? "DNF" : (d.connected && timedBay) || returnStatus || (!d.connected ? "离线" : warmupStatus || inQueue || scStatus || recovery
      || (d.grid && (!timed || live.phase === "racing") ? driving : d.ready ? "已准备" : "准备中")));
    const trackCopy = trackLimitLine(d.trackLimits);
    track.hidden = !trackCopy;
    if (trackCopy && d.trackLimits.flag) track.dataset.individualFlag = d.trackLimits.flag;
    else delete track.dataset.individualFlag;
    setText(track, trackCopy);
    const job = serviceQueue && entry && !d.dq && !d.retired ? serviceCopy(entry, d.connected) : null;
    service.hidden = !job;
    if (job) service.dataset.serviceState = job.tone;
    else delete service.dataset.serviceState;
    setText(service, job?.text ?? "");
    setText(penalty, d.penaltyS ? "+" + d.penaltyS + " 秒" : "");
    stops.hidden = !live.requiredPitStops || !d.grid;
    setText(stops, stops.hidden ? "" : `进站 ${d.completedPitStops ?? 0}/${live.requiredPitStops}`);
    const tyres = tyreUseText(d.tyreUse);
    tyre.hidden = !tyres;
    if (tyres) tyre.dataset.status = d.tyreUse.status;
    else delete tyre.dataset.status;
    setText(tyre, tyres);
    const postChequeredDrop = timed && Number.isInteger(d.practiceGridDrop) && d.practiceGridDrop > 0;
    practice.hidden = !postChequeredDrop;
    setText(practice, postChequeredDrop ? `${current?.event?.preset.qualifyingSeries ? "正赛自动罚退" : "待转录正赛罚退"} ${d.practiceGridDrop} 位` : "");
  }
  renderRosterDeltas(live);
}
function renderSafetyCar(live, sc, locked, timed, out, drill) {
  const canAct = !locked && !timed && out && (!drill || live.runnerOnline);
  const deploy = by("live-sc-deploy");
  deploy.hidden = timed;
  deploy.disabled = !canAct || live.flag !== "green" || Boolean(live.safetyCar || live.restart || live.vsc);
  const panel = by("live-sc-panel");
  panel.hidden = !sc;
  if (!sc) return;
  panel.dataset.scPhase = sc.phase;
  panel.dataset.scFlag = live.flag;
  const leader = live.drivers.find(d => d.id === sc.leader)?.name;
  const collecting = sc.phase === "deployed" || sc.phase === "collecting" || sc.phase === "queued";
  const queue = collecting && Number.isInteger(sc.queued) && Number.isInteger(sc.total) && sc.total > 0
    ? `已集结 ${sc.queued} / ${sc.total}${sc.queuedFresh < sc.queued ? "（部分遥测待确认）" : ""}` : "";
  const lights = sc.lights === "amber" ? "车顶黄灯亮" : sc.lights === "off" ? "车顶灯熄灭" : "";
  const waveBy = Array.isArray(sc.waveBy) && sc.waveBy.length ? `夹车放行 ${sc.waveBy.length} 辆` : "";
  const unlapping = Array.isArray(sc.unlap) ? sc.unlap : [];
  const lapped = Array.isArray(sc.unlapComplete) ? sc.unlapComplete : [];
  const unlap = unlapping.length || lapped.length ? `解套圈 ${unlapping.length} 辆进行中 · 已完成 ${lapped.length} 辆` : "";
  write("live-sc-status", [queue, leader && `领跑 ${leader}`, lights, waveBy, unlap].filter(Boolean).join(" · "));
  by("live-sc-in").disabled = !canAct || sc.canCallIn !== true;
  const cancel = by("live-sc-cancel-in");
  cancel.hidden = sc.phase !== "in-this-lap" && sc.canCancelIn !== true;
  cancel.disabled = !canAct || sc.canCancelIn !== true;
  by("live-sc-wave-by").disabled = !canAct || sc.canWaveBy !== true;
  by("live-sc-unlap").hidden = !Object.hasOwn(sc,"canUnlap");
  by("live-sc-unlap").disabled = !canAct || sc.canUnlap !== true;
}
function renderRedServiceSummary(live) {
  const serviceCount = by("live-red-service-count"), serviceQueue = redServiceQueue(live);
  serviceCount.hidden = !serviceQueue;
  serviceCount.toggleAttribute("data-stale", serviceQueue && redServiceStale);
  if (!serviceQueue) { setText(serviceCount, ""); return; }
  const online = new Set(live.drivers.filter(d => d.connected && !d.dq && !d.retired).map(d => d.id));
  const active = live.restart.drivers.filter(d => online.has(d.id) && d.service?.state === "active").length;
  serviceCount.toggleAttribute("data-active", active > 0);
  const jobs = live.mode === "drill" ? live.restart.drivers.filter(d => d.service).map(d => d.service.state) : [];
  const pending = jobs.filter(state => state === "pending").length, done = jobs.filter(state => state === "done").length;
  const text = [`${active} 台服务中`, pending && `${pending} 台待确认`, done && `${done} 台已完成`].filter(Boolean).join(" · ");
  setText(serviceCount, redServiceStale ? `上次上报 ${text} · 状态待更新` : text);
}
function renderAiRedService(live, locked) {
  const panel = by("live-ai-red-service"), active = live?.mode === "drill" && redServiceQueue(live) && live.restart.stage === "return";
  panel.hidden = !active;
  if (!active) return;
  const drivers = new Map(live.drivers.map(d => [d.id, d]));
  const candidates = live.restart.drivers.filter(d => d.serviceReady && drivers.has(d.id));
  const select = by("live-ai-red-driver"), tyre = by("live-ai-red-tyre"), repair = by("live-ai-red-repair");
  const epoch = live.raceId + ":" + live.restart.serviceAt;
  if (redAiEpoch !== epoch) { redAiEpoch = epoch; select.value = tyre.value = ""; repair.checked = false; }
  const key = JSON.stringify(candidates.map(d => [d.id, drivers.get(d.id).name]));
  if (key !== redAiOptionKey) {
    const before = select.value;
    redAiOptionKey = key;
    select.replaceChildren(new Option("选择车辆", ""), ...candidates.map(d => new Option(drivers.get(d.id).name, d.id)));
    select.value = candidates.some(d => d.id === before) ? before : "";
  }
  const d = candidates.find(row => row.id === select.value);
  select.disabled = Boolean(locked || redServiceStale || !candidates.length);
  tyre.disabled = select.disabled || !d;
  repair.disabled = tyre.disabled || d?.repairAvailable !== true;
  if (d?.repairAvailable !== true) repair.checked = false;
  by("live-ai-red-submit").disabled = tyre.disabled || !(tyre.value || repair.checked);
}
function flagRedServiceStale() {
  if (redServiceStale || !redServiceQueue(room())) return;
  redServiceStale = true;
  renderRedServiceSummary(room());
  renderAiRedService(room(), busy);
}
function markRedServiceSample() {
  clearTimeout(redServiceFreshnessTimer);
  redServiceStale = false;
  if (redServiceQueue(room())) redServiceFreshnessTimer = setTimeout(flagRedServiceStale, 3500);
}
function renderLive() {
  const live = room(), section = by("race-live");
  section.hidden = !live;
  if (clockLive !== live) { clockLive = live; clockReceivedAt = performance.now(); }
  if (!live) return;
  const online = live.drivers.filter(d => d.connected), ready = online.filter(d => d.ready).length;
  const drill = live.mode === "drill";
  const drillWarmup = drill && current?.event?.preset?.race?.aiStart === "warmup";
  const out = live.phase === "racing", finished = live.phase === "finished", locked = busy || outdated;
  const redRules = fia.renderRed(live, locked);
  const timed = isTimed(live), chequered = timed && live.timedPhase === "chequered";
  const gridPending = !timed && !drill && live.phase === "lobby" && live.gridPending === true;
  const redReturn = timed && finished && live.flag === "red";
  const minReady = timed && !drill ? 1 : 2;
  const warmup = timed ? null : live.warmup;
  const onGrid = warmup?.drivers.filter(d => d.gridReady).length ?? 0;
  const warmupLabel = warmup?.stage === "hold" ? "暖胎圈 · 等待放行" : warmup?.stage === "lap" ? "暖胎圈 · 绿灯" : "正式发车 · 等待熄灯";
  const warmupNote = warmup?.runnerVisibility === "hidden" ? "AI 演练运行窗口在后台。请切回运行窗口，等车阵就位。"
    : warmup?.runnerVisibility === "stale" ? "正在等 AI 演练运行窗口发送新的车辆遥测。请保持运行窗口在前台。"
    : warmup?.stage === "hold" ? "车手在发车格等候绿灯。"
    : warmup?.stage === "lap" ? `车阵完成一整圈后回到各自发车格。已就位 ${onGrid} / ${warmup.drivers.length}。`
    : "五盏红灯依次亮起。统一熄灯后开始计时与比赛。";
  const restart = out && !timed ? live.restart : null;
  const vsc = out && !timed && live.flag === "vsc";
  const vscEnding = vsc && live.vsc?.phase === "ending";
  const scLabel = !timed && safetyCarLabel(live.safetyCar, live.flag);
  const sc = scLabel ? live.safetyCar : null;
  const standing = restart?.method === "standing";
  const rollingBlocked = restart?.rollingWaiting;
  const parked = restart?.drivers.filter(d => d.parked).length ?? 0;
  const gridReady = restart?.drivers.filter(d => d.gridReady).length ?? 0;
  const restartNote = restart?.stage === "return" ? `按动态 Delta 返回维修区快车道，进站后遵守维修区限速。已归队 ${parked} / ${restart.drivers.length}。`
    : restart?.stage === "countdown" ? (standing ? "倒计时结束后依次出站，到指定发车格停车。" : "发出放行信号后按顺序出站。若有人离队，倒计时会撤销。")
    : restart?.stage === "lights" ? "五盏红灯依次亮起。统一熄灯后恢复比赛。"
    : standing ? `全车阵依次停入指定发车格。已就位 ${gridReady} / ${restart.drivers.length}。`
    : restart?.armed ? (rollingBlocked ? `绿旗已安排。${rollingBlocked}，在下一次确认安全过线时放行。`
      : `绿旗已安排。领跑车下一次安全过计时线时恢复比赛。${restart.rollingHeld ? `上一次待放行原因：${restart.rollingHeld.reason}。` : ""}`)
    : "领跑车驶出维修区后可提前安排绿旗，编队确认安全后过线放行。";
  const zones = out && !restart && live.flag !== "red" ? live.zones ?? [] : [];
  by("live-zones").hidden = !zones.length;
  write("live-zones", zones.map(marshalZoneText).join("、"));
  const tone = redReturn ? "red" : chequered || timed && finished ? "chequered" : out ? live.flag : "green";
  by("live-phase").dataset.flag = tone;
  write("stewards-title", timed ? sessionText(live) : "赛中指挥");
  by("live-clock").hidden = !timed;
  renderClock();
  write("live-phase", redReturn ? "红旗 · 成绩已锁定" : finished ? scLabel || "已结算" : chequered ? "方格旗" : warmup ? warmupLabel : out ? (live.resumeAt ? "出站倒计时" : standing && live.flag === "formation"
    ? restart.stage === "lights" ? "静止重启 · 发车灯" : "静止重启 · 前往发车格" : scLabel || (vscEnding ? "虚拟安全车即将结束" : flagNames[live.flag] || flagNames.green))
    : live.phase === "grid" ? timed ? "等待绿旗" : "发车程序" : gridPending ? "候场 · 待锁发车格" : "候场");
  const timedCrossingRule = !drill && timed;
  const dropText = current?.event?.preset.qualifyingSeries ? "自动罚退正赛发车位 5 位。" : "被记录为罚退正赛发车位 5 位，由裁判转录。";
  const crossingNote = `方格旗后第二次越过控制线将${dropText}`;
  const timedNote = redReturn ? "成绩已归档。按动态 Delta 返回维修区。"
    : chequered ? timedCrossingRule ? `可完成已经开始的计时圈，随后驶回维修区。${crossingNote}`
      : "已到时。正在计时的车手可完成当前圈，其他车手返回维修区。"
    : finished ? timedCrossingRule ? `成绩已归档。请驶回维修区。${crossingNote}`
      : (drill ? "演练成绩已另行保存。" : "成绩已归档。")
    : out ? live.flag === "red" ? "计时已暂停。按动态 Delta 返回维修区，等待恢复绿旗。" : "按本场最快有效圈排名。"
    : live.phase === "grid" ? "即将统一显示绿旗。"
    : drill ? (ready ? `${ready} 辆 AI 赛车已准备。` : "打开 AI 演练窗口，等待 AI 车阵准备。")
    : `${ready} / ${online.length} 位在线车手已准备 · 绿旗开放赛道`;
  write("live-summary", outdated ? "赛事配置有更新，请刷新裁判台。" : timed ? timedNote : warmup ? warmupNote :
    out ? (restart ? restartNote : vsc ? (vscEnding ? "等待统一绿旗 · 保持正 Delta · 禁止超车" : "保持正 Delta · 禁止超车")
      : sc ? scNotes[sc.phase] : drill ? "全 AI 演练进行中。" : "正赛进行中。") :
    finished ? (drill ? "演练赛果已另行保存。" : "最终赛果已保存。") : live.phase === "grid" ? "全车阵共用同一套发车灯。" :
    drill ? (ready ? `${ready} 辆 AI 赛车已准备，可以${drillWarmup ? "放行暖胎圈" : "同步发车"}。` : "打开观赛窗口、启用车阵后即可开始。") :
    `${ready} / ${online.length} 位在线车手已准备${gridPending ? " · 发车格待裁判确认" : " · 至少两人才能发车"}`);
  const linkedAiTimed = drill && timed && Boolean(current?.event?.preset.qualifyingSeries);
  const emptyAiRound = linkedAiTimed && live.sessionType === "qualifying" && live.drivers.length === 0;
  by("live-start").disabled = locked || gridPending || live.phase !== "lobby" ||
    (!emptyAiRound && (ready < (linkedAiTimed ? 1 : minReady) || ready !== online.length || (drill && !live.runnerOnline)));
  by("live-start").hidden = timed ? live.phase !== "lobby" : Boolean(warmup);
  write("live-start", emptyAiRound ? "无晋级车手 · 归档本节" : timed ? "开放赛道 · 绿旗" : drill && !drillWarmup ? "同步发车" : "放行暖胎圈");
  by("live-warmup-lights").hidden = warmup?.stage !== "lap";
  by("live-warmup-lights").disabled = locked || warmup?.stage !== "lap" || !warmup.canStart;
  by("live-vsc").hidden = timed;
  by("live-vsc").disabled = timed || locked || !out || live.flag !== "green" || Boolean(live.safetyCar);
  renderSafetyCar(live, sc, locked, timed, out, drill);
  by("live-red").disabled = locked || !out || live.flag === "red";
  by("live-green").disabled = locked || !(out || redReturn) || (timed ? live.flag !== "red" : restart ?
    !(standing ? restart.canGreen : restart.canArm ?? restart.canGreen) || restart.armed : !vsc || vscEnding) ||
    (drill && !live.runnerOnline);
  write("live-green", redReturn ? "解除红旗" : timed ? "恢复绿旗与计时" : restart ? (standing ? "启动静止发车灯"
    : restart.armed ? "已安排过线绿旗" : "安排过线绿旗")
    : vscEnding ? "等待恢复绿旗" : vsc ? "结束虚拟安全车" : "恢复绿旗");
  if (restart?.stage === "return" && releaseRedAt !== live.redAt) {
    releaseRedAt = live.redAt;
    by("live-restart-method").value = "rolling";
  }
  by("live-restart-form").hidden = restart?.stage !== "return";
  by("live-restart-method").disabled = locked;
  by("live-restart").disabled = locked || !restart?.canRelease || redRules.requireLineup || (drill && !live.runnerOnline);
  releaseLabel();
  renderRedServiceSummary(live);
  renderAiRedService(live, locked);
  by("live-finish").disabled = locked || !out || redRules.blockFinish;
  write("live-finish", timed ? "立即结算成绩" : "结束并结算");
  by("live-reset").hidden = !finished;
  by("live-reset").disabled = locked;
  renderRoster(live, warmup, restart, standing, sc);
  const candidates = live.drivers.filter(d => d.grid && !d.dq && !d.retired);
  const choice = by("penalty-driver"), opts = JSON.stringify([timed, candidates.map(d => [d.id, d.name, d.grid])]);
  if (optionsKey !== opts) {
    optionsKey = opts;
    const before = choice.value;
    choice.replaceChildren(new Option("选择车手", ""), ...candidates.map(d => new Option(timed ? d.name : gridPrefix(d) + d.name, d.id)));
    choice.value = candidates.some(d => d.id === before) ? before : "";
  }
  for (const id of ["penalty-driver", "penalty-kind", "penalty-reason", "live-penalty"]) by(id).disabled = locked || !out || !candidates.length;
  const kind = by("penalty-kind"), serving = live.canServePenalties === true;
  for (const opt of kind.querySelectorAll("[data-race-penalty]")) {
    opt.hidden = opt.disabled = timed || (opt.hasAttribute("data-serve-penalty") && !serving);
  }
  if (timed && !["dq", "retire"].includes(kind.value)) kind.value = "dq";
  else if (!timed && (!kind.value || kind.selectedOptions[0]?.disabled)) kind.value = "plus5";
  fia.renderPenalties(live);
  fia.renderCases(live);
  const result = live.results;
  by("live-results-panel").hidden = !result;
  const resultStamp = JSON.stringify([live.sessionType, live.segment, drill, result]);
  if (resultKey !== resultStamp) {
    resultKey = resultStamp;
    write("live-results-title", timed ? live.segment + (result?.final ? " · 最终成绩" : " · 实时排名")
      : result?.final ? (drill ? "演练赛果" : "最终赛果") : "暂定赛果");
    write("live-result-laps", timed ? "有效圈" : "完成");
    write("live-result-time", timed ? "最快圈" : "成绩");
    by("live-result-penalty").hidden = timed;
    resultRows(by("live-results"), result, timed);
  }
  by("live-log-panel").hidden = !live.log.length;
  const stamp = JSON.stringify(live.log);
  if (stamp !== logKey) {
    logKey = stamp;
    by("live-log").replaceChildren(...live.log.slice().reverse().map(e => row("li", [
      new Date(e.at).toLocaleTimeString("zh-CN"), e.restartMethod === "standing" && e.action === "restart-release" ? "放行前往发车格"
        : e.restartMethod === "standing" && e.action === "restart-green" ? "静止重启完成" : logNames[e.action] || "裁判操作", e.name, e.reason, e.actor,
    ].filter(Boolean).join(" · "))));
  }
}
function time(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const ms = Math.round(seconds * 1000);
  return Math.floor(ms / 60_000) + ":" + ((ms % 60_000) / 1000).toFixed(3).padStart(6, "0");
}
function resultRows(body, result, timed) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  if (!rows.length && result) {
    const empty = row("td", timed ? "尚无有效圈成绩" : "暂无赛果");
    empty.colSpan = timed ? 4 : 5;
    const tr = row("tr", "");
    tr.append(empty);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...rows.map(r => {
    const item = row("tr", "");
    const place = r.dq ? "DSQ" : r.dnf && (!timed || r.position == null) ? "DNF" : r.position ?? "—";
    const driver = row("th", (r.carNumber != null ? `#${r.carNumber} ` : "") + (r.name || r.code || "车手") + (timed && r.dnf && r.position != null ? " · 退赛" : ""));
    driver.scope = "row";
    if (timed && Number.isInteger(r.practiceGridDrop) && r.practiceGridDrop > 0) {
      driver.append(document.createElement("br"),row("small",`正赛罚退 ${r.practiceGridDrop} 位`));
    }
    item.append(row("td", place), driver, row("td", Number.isInteger(r.laps) ? r.laps + " 圈" : "—"));
    if (!timed) {
      const penalty = row("td", r.penaltyS ? "+" + r.penaltyS + " s" : "—");
      if (r.requiredPitStops) penalty.append(document.createElement("br"), row("small", `进站 ${r.completedPitStops}/${r.requiredPitStops}`));
      const tyres = tyreUseText(r.tyreUse);
      if (tyres) penalty.append(document.createElement("br"), row("small", tyres));
      item.append(penalty);
    }
    const resultTime = timed && Number.isFinite(r.bestLapMs) ? r.bestLapMs / 1000 : r.timeS;
    item.append(row("td", timed && r.dq ? "—" : time(resultTime)));
    return item;
  }));
}
function archiveEntries() {
  return Object.entries(current?.sessionArchives || {}).filter(([key, entry]) => /^(multiplayer|drill|solo)-(FP[1-3]|Q[1-3])(?:-(lc25|amg-gt3|bmw-m4-gt3))?$/.test(key) &&
    isTimed(entry) && rounds[entry.sessionType].includes(entry.segment) && Array.isArray(entry.results?.rows) && Number.isFinite(entry.at))
    .sort((a, b) => b[1].at - a[1].at);
}
function renderArchive() {
  const entries = archiveEntries(), panel = by("session-archives"), picker = by("session-archive-round");
  panel.hidden = !entries.length;
  const stamp = JSON.stringify([entries, picker.value]);
  if (!entries.length || archiveKey === stamp) return;
  const selected = entries.find(([key]) => key === picker.value) ?? entries[0];
  if (JSON.stringify([...picker.options].map(o => o.value)) !== JSON.stringify(entries.map(([key]) => key))) {
    picker.replaceChildren(...entries.map(([key, entry]) => new Option(sessionText(entry) +
      (key.startsWith("solo-") ? " · 自己驾驶 · " : key.startsWith("drill-") ? " · AI 演练 · " : " · 正式 · ") + vehicleTitle(entry.vehicle), key)));
  }
  picker.value = selected[0];
  const [, data] = selected;
  write("session-archive-info", vehicleTitle(data.vehicle) + " · 最近结算 " + new Date(data.at).toLocaleString("zh-CN"));
  resultRows(by("session-archive-rows"), data.results, true);
  archiveKey = JSON.stringify([entries, picker.value]);
}
by("session-archive-round").addEventListener("change", renderArchive);

function showRecoveryOptions() {
  const local = value("mode") === "solo" && !by("managedSolo").checked;
  for (const field of form.querySelectorAll("[data-recovery]")) {
    const input = field.querySelector("input,select");
    field.hidden = input.disabled = local || (input.id !== "recoveryEnabled" && value("recoveryEnabled") === "off");
  }
}
by("recoveryEnabled").addEventListener("change", showRecoveryOptions);
function modeChanged({ preferredSegment, preferredDuration, preferredOpponents } = {}) {
  showRecoveryOptions();
  const mode = value("mode"), solo = mode === "solo", drill = mode === "drill";
  const managedSolo = by("managedSolo"), pilot = solo && managedSolo.checked, localOnly = solo && !pilot;
  by("managed-solo-field").hidden = managedSolo.disabled = !solo;
  const choice = by("session-choices");
  choice.hidden = localOnly;
  choice.disabled = localOnly;
  if (localOnly) form.elements.sessionType.value = "race";
  const type = value("sessionType"), list = rounds[type];
  if (list) {
    const segment = by("segment"), duration = by("durationMinutes");
    if (segment.dataset.sessionType !== type) {
      segment.dataset.sessionType = type;
      segment.replaceChildren(...list.map(round => new Option(round, round)));
      duration.value = standardMinutes[list[0]];
    }
    if (list.includes(preferredSegment)) segment.value = preferredSegment;
    if (Number.isInteger(preferredDuration) && preferredDuration >= 1 && preferredDuration <= 90) duration.value = preferredDuration;
  }
  for (const control of form.querySelectorAll("[data-race-only],[data-timed-only]")) {
    control.hidden = control.hasAttribute("data-race-only") ? Boolean(list) : !list;
    const field = control.querySelector("input,select");
    if (field) field.disabled = control.hidden;
  }
  for (const label of form.querySelectorAll("[data-solo-only]")) {
    const field = label.querySelector("input,select");
    label.hidden = field.disabled = !(solo && (field.id === "aiSkill" || localOnly));
  }
  const stopField = by("pitStops"), stopLabel = stopField.closest("[data-pit-stops]");
  stopLabel.hidden = stopField.disabled = Boolean(list);
  syncPitStopLimit();
  for (const label of form.querySelectorAll("[data-ai-input]")) {
    label.hidden = !(solo || drill);
    label.querySelector("input").disabled = !(solo || drill);
  }
  const aiStart = by("aiStart");
  aiStart.closest("[data-ai-race-only]").hidden = aiStart.disabled = !(drill || pilot) || Boolean(list);
  write("ai-count-label", drill ? "AI 车手数量" : "AI 对手数量");
  const input = form.elements.opponents;
  const option=by("trackId").selectedOptions[0];
  const trackCap=Number(option?.dataset.grid)||24;
  const limits = m => m === "drill" ? {
    min: 2, max: current?.defaults?.maxDrillOpponents ?? 24, initial: current?.defaults?.drillOpponents ?? 24,
  } : { min: 1, max: pilot ? Math.min(trackCap, current?.defaults?.maxDrillOpponents ?? 24) - 1 : 11, initial: current?.defaults?.race.opponents ?? 5 };
  const valid = (n, { min, max }) => Number.isInteger(n) && n >= min && n <= max;
  if (previousAiMode !== mode && preferredOpponents === undefined && Object.hasOwn(opponentDrafts, previousAiMode) &&
      valid(input.valueAsNumber, limits(previousAiMode))) opponentDrafts[previousAiMode] = input.valueAsNumber;
  const limit = limits(mode);
  input.min = String(limit.min);
  input.max = String(limit.max);
  if ((solo || drill) && (previousAiMode !== mode || preferredOpponents !== undefined)) {
    const prior = valid(preferredOpponents, limit) ? preferredOpponents : opponentDrafts[mode];
    input.value = String(valid(prior, limit) ? prior : limit.initial);
    opponentDrafts[mode] = input.valueAsNumber;
  }
  if (pilot && input.valueAsNumber > limit.max) input.value = String(limit.max);
  previousAiMode = mode;
  by("laps").max=Number(option?.dataset.laps)||50;
  const capacity = room()?.trackId===option?.value && room()?.mode === "multiplayer" ? room().maxDrivers : trackCap;
  write("mode-info", pilot ? `你驾驶一辆车，另有 ${limit.min}–${limit.max} 辆 AI 对手。裁判台管理各节放行、旗号和判罚。` :
    localOnly ? "本机使用 AI 测试。裁判台不参与这场自由赛。" :
    drill ? `全车阵由 AI 驾驶，默认 ${limit.initial} 辆，可设置 ${limit.min}–${limit.max} 辆。每辆车独立抽取 80–100 的难度，演练成绩单独保存。` : list
      ? `最多 ${capacity} 位真人，在线车手准备后即可开放赛道。`
      : `2–${capacity} 位真人，按入场顺序列阵，暖胎一圈后静止发车。`);
  write("session-info", type === "qualifying" ? "每段按本段最快有效圈排名。选择连续排位安排后，由系统管理晋级和发车格。" : "绿旗开始计时，按最快有效圈排名。");
}
const state = () => {
  const selected = current?.event;
  const preset = selected?.preset || current?.defaults;
  const opened = Boolean(selected?.active);
  const running = ["grid", "racing"].includes(room()?.phase);
  const formLocked = busy || !current || running || outdated;
  by("publish").disabled = formLocked;
  by("close-event").disabled = busy || !opened || running || outdated;
  by("force-close-event").hidden = !opened || !running;
  by("force-close-event").disabled = busy || !opened || !running || outdated;
  by("basics").disabled = formLocked;
  by("rules").disabled = formLocked;
  renderLive();
  syncTiming();
  renderArchive();
  fia.renderMeeting(busy || outdated, running);
  fia.draftRefresh();
  if (busy || !preset) return;
  write("active-state", opened ? "已开放" : selected ? "已关闭" : "尚未发布");
  write("active-title", selected?.preset.name || "还没有已发布的赛事");
  const tyreRule = tyreRuleText(preset.race.tyreRule);
  write("active-detail", selected
    ? (isTimed(preset) ? `${sessionText(preset)} · ${preset.durationMinutes} 分钟 · ` : "") +
      vehicleTitle(preset.vehicle) + (preset.race.pitStops > 0 ? ` · 强制进站 ${preset.race.pitStops} 次` : "") +
      (tyreRule ? " · " + tyreRule : "") +
      " · 第 " + selected.revision + " 版 · " + new Date(selected.updatedAt).toLocaleString("zh-CN")
    : "发布配置后生成车手链接。");
  by("active-actions").hidden = !opened || !current.driverOrigin;
  if (opened && current.driverOrigin) by("event-link").value = new URL("/drive/?event=" + selected.code, current.driverOrigin).href;
  const pilot = selected?.preset.mode === "solo" && selected.preset.managedSolo === true;
  by("open-drill-line").hidden = !opened || (selected?.preset.mode !== "drill" && !pilot);
  if (!by("open-drill-line").hidden) {
    by("open-drill").href = by("event-link").value;
    write("open-drill", pilot ? "打开 AI 测试赛驾驶窗口" : "打开 AI 演练运行窗口");
  }
  by("watch-panel").hidden = !opened || !current.watchCode || !current.driverOrigin;
  if (!by("watch-panel").hidden) {
    const url = new URL("/watch/?code=" + current.watchCode, current.driverOrigin).href;
    by("watch-link").value = by("open-watch").href = url;
  }
};
function fill() {
  const p = current.event?.preset || current.defaults;
  by("recoveryEnabled").value = p.autoReset?.enabled === false ? "off" : "on";
  by("recoveryHold").value = p.autoReset?.holdS ?? 20;
  by("recoveryDamage").value = Math.round(100 * (p.autoReset?.damageMax ?? .55));
  by("managedSolo").checked = p.mode !== "solo" || p.managedSolo === true;
  const fields = { name: p.name, mode: p.mode || "solo", trackId: p.trackId, vehicle: p.vehicle ?? "lc26", aiSkill: p.aiSkill, ...p.race, ...p.conditions };
  for (const [name, v] of Object.entries(fields)) if (form.elements[name]) form.elements[name].value = v;
  by("aiStart").value = p.race.aiStart ?? (p.mode === "drill" && !isTimed(p) ? "direct" : current.defaults.drillStart ?? "warmup");
  form.elements.sessionType.value = isTimed(p) ? p.sessionType : "race";
  by("new-link").checked = false;
  modeChanged({ preferredSegment: p.segment, preferredDuration: p.durationMinutes, preferredOpponents: p.race.opponents });
  fia.draftRefresh();
  by("qualifyingSeries").value = p.qualifyingSeries ?? "";
  by("mandatoryCompound").value = p.race.tyreRule?.mandatoryCompound ?? "";
  fia.draftRefresh();
  draftDirty = false;
}
async function send(action, data = {}) {
  if (busy || !current) return;
  const live = action.startsWith("live-");
  const qualifying = action.startsWith("qualifying-");
  const note = live ? liveFeedback : qualifying ? (text, error = false) => writeFeedback(by("qualifying-result"), text, error) : feedback;
  busy = true;
  state();
  note("正在保存…");
  try {
    const response = await fetch("/api/racecontrol", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Race-Control-Token": current.csrf },
      body: JSON.stringify({ action, revision: current.event?.revision || 0, ...data }),
    });
    const payload = await response.json();
    if (response.status === 401) { locked(payload.error); return; }
    if (!response.ok) throw Error(payload.error);
    current = payload;
    markRedServiceSample();
    if (!live && !qualifying) fill();
    note(live ? ({
      "live-start": isTimed(payload.live) ? "绿旗已同步，赛道将开放。" : payload.live?.warmup ? "暖胎圈放行信号已同步。" : "发车程序已同步到全部车手。",
      "live-warmup-lights": "正式发车灯已同步。全车阵在熄灯时发车。", "live-finish": isTimed(payload.live) ? "本场最终成绩已归档。" : "最终赛果已保存。",
      "live-flag": data.flag === "vsc" ? "虚拟安全车已部署。" : payload.live?.vsc?.phase === "ending" ? "结束信号已发出，等待统一绿旗。"
        : data.flag === "green" && payload.live?.restart?.method === "rolling" && payload.live.restart.armed
          ? "已安排过线绿旗，赛车继续保持编队。" : "旗号已同步。",
      "live-safety-car": scFeedback[data.mode],
      "live-penalty": "已下达判罚并更新赛果。", "live-reset": "候场已重新开放。", "live-ai-red-service": "已向车辆下达服务。",
      "live-bulletin": "调查通告已显示。", "live-bulletin-clear": "调查通告已撤下。",
      "live-restart-lineup": "已确认正式重启顺序。",
      "live-restart": data.restartMethod === "standing" ? "已发出出站通知，车手将依次前往指定发车格。" : "已发出出站通知，车手将在 10 秒后开始编队。",
    })[action] : qualifying ? ({ "qualifying-create":"完整赛周已建立。", "qualifying-penalty":"已更新手动罚退。", "qualifying-allow":"已更新特别发车资格。", "qualifying-lock":"正式发车格已确认。", "qualifying-shorten":"排位已结算，请确认发车格。", "qualifying-abandon":"此赛周的后续场次已取消。" })[action]
      : action === "force-close" ? "赛事已强制关闭。车手及观众链接已失效，本轮未结算。"
      : action === "close" ? "赛事已关闭。旧链接现在不能载入。" : "赛事已发布。可以把车手链接发出去。");
    return true;
  } catch (error) { note(errorCopy(error, "裁判台暂时无法连接，请稍后重试。"), true); }
  finally { busy = false; state(); }
}
for (const [button, input, label] of [["copy-link", "event-link", "车手"], ["copy-watch", "watch-link", "观众"]]) {
  by(button).addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(by(input).value); feedback(`已复制${label}链接。`); }
    catch { by(input).select(); feedback(`请手动复制选中的${label}链接。`); }
  });
}
by("open-drill").addEventListener("click", e => {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const url = by("open-drill").href;
  if (!url) return;
  const viewer = window.open("about:blank", "", "popup,width=1080,height=760");
  if (!viewer) return;
  e.preventDefault();
  viewer.opener = null;
  viewer.location.replace(url);
});
function syncPitStopLimit() {
  const stops = by("pitStops"), laps = numeric("laps");
  stops.max = String(Number.isInteger(laps) ? Math.max(0, Math.min(3, laps - 1)) : 3);
  stops.setCustomValidity("");
}
form.addEventListener("input", syncPitStopLimit);
form.addEventListener("input", () => { draftDirty = true; });
form.addEventListener("change", () => { draftDirty = true; });
by("mode").addEventListener("change", modeChanged);
by("trackId").addEventListener("change", () => {
  const max=Number(by("trackId").selectedOptions[0]?.dataset.grid)||24;
  const q1=by("capacity-q1");
  if(q1){
    q1.max=max;
    if(q1.valueAsNumber>max)q1.value=max;
  }
  modeChanged();
});
by("managedSolo").addEventListener("change", () => {
  modeChanged({ preferredOpponents: numeric("opponents") });
  fia.draftRefresh();
});
vehicleField.addEventListener("change", () => {
  const gt3 = ["amg-gt3", "bmw-m4-gt3"].includes(value("vehicle"));
  if (value("rulePreset") === (gt3 ? "open_wheel" : "endurance_sprint")) by("rulePreset").value = "auto";
});
by("session-choices").addEventListener("change", modeChanged);
by("segment").addEventListener("change", () => { by("durationMinutes").value = standardMinutes[value("segment")]; });
form.addEventListener("submit", event => {
  event.preventDefault();
  const sessionType = value("sessionType"), timed = Object.hasOwn(rounds, sessionType);
  const qualifyingSeries = by("qualifyingSeries").disabled ? "" : value("qualifyingSeries");
  const mandatoryCompound = by("mandatoryCompound");
  const draft = {
    newLink: by("new-link").checked,
    ...(qualifyingSeries ? { qualifyingRevision: (current?.qualifyingByMode?.[value("mode")] ?? current?.qualifying)?.revision } : {}),
    preset: { name: value("name"), mode: value("mode"), trackId: value("trackId"), vehicle: value("vehicle"), aiSkill: numeric("aiSkill"), sessionType,
      ...(!by("recoveryEnabled").disabled && { autoReset: value("recoveryEnabled") === "on"
        ? { enabled: true, holdS: numeric("recoveryHold"), damageMax: numeric("recoveryDamage") / 100 } : { enabled: false } }),
      ...(value("mode") === "solo" && by("managedSolo").checked && { managedSolo: true }),
      ...(qualifyingSeries ? { qualifyingSeries } : {}),
      ...(timed ? { segment: value("segment"), durationMinutes: numeric("durationMinutes") } : {}), race: {
      laps: timed ? 1 : numeric("laps"), opponents: numeric("opponents"), grid: value("grid"), startMode: value("startMode"),
      ...(!by("aiStart").disabled && { aiStart: value("aiStart") }),
      qualifying: numeric("qualifying"), pitStops: by("pitStops").disabled ? 0 : numeric("pitStops"), damage: value("damage"), trackLimits: value("trackLimits"), rulePreset: value("rulePreset"),
      ...(!mandatoryCompound.disabled ? { tyreRule: mandatoryCompound.value ? { mandatoryCompound: mandatoryCompound.value } : null } : {}),
    }, conditions: { weather: value("weather"), timeOfDay: value("timeOfDay") } },
  };
  const returning = room()?.awaitingPitCount ?? 0;
  if (returning > 0 && qualifyingSeries && qualifyingSeries === current?.event?.preset.qualifyingSeries) {
    confirmOperation(`还有 ${returning} 位车手未在自己的车位停稳。提前切换将结束当前场次的回站流程。`,
      "publish", { ...draft, confirmPendingPitReturn: true }, "确认提前切换", "提前切换");
  } else void send("publish", draft);
});
by("close-event").addEventListener("click", () => void send("close"));
const liveSend = (action, data = {}) => {
  const live = room();
  if (!live) return Promise.resolve(false);
  const scope = action === "live-safety-car" || (action === "live-flag" && data.flag === "red" && live.safetyCar);
  return send(action, { liveRevision: live.revision, raceId: live.raceId,
    ...(scope && Number.isSafeInteger(live.safetyCarEpoch) ? { safetyCarEpoch: live.safetyCarEpoch } : {}), ...data });
};
by("live-start").addEventListener("click", () => void liveSend("live-start"));
by("live-warmup-lights").addEventListener("click", () => void liveSend("live-warmup-lights"));
by("live-reset").addEventListener("click", () => void liveSend("live-reset"));
by("live-restart-method").addEventListener("change", releaseLabel);
by("live-restart-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!by("live-restart").disabled) void liveSend("live-restart", { restartMethod: restartMethod() });
});
by("live-ai-red-service").addEventListener("change", () => renderAiRedService(room(), busy));
by("live-ai-red-service").addEventListener("submit", event => {
  event.preventDefault();
  const live = room();
  if (by("live-ai-red-submit").disabled || live?.restart?.stage !== "return") return;
  void liveSend("live-ai-red-service", {
    driver: by("live-ai-red-driver").value, compound: by("live-ai-red-tyre").value || null,
    repair: by("live-ai-red-repair").checked, redAt: live.restart.serviceAt,
  });
});
for (const flag of ["vsc", "red", "green"]) by("live-" + flag).addEventListener("click", () => void liveSend("live-flag", { flag }));
for (const [id, mode] of [["deploy", "deploy"], ["in", "in-this-lap"], ["cancel-in", "cancel-in"], ["wave-by", "wave-by"], ["unlap", "unlap"]]) {
  by("live-sc-" + id).addEventListener("click", e => {
    if (!e.currentTarget.disabled) void liveSend("live-safety-car", { mode });
  });
}
const dialog = by("stewards-confirm");
let pending = null;
function confirmOperation(text, action, data, title = "确认裁判操作", confirm = "确认执行") {
  pending = { action, data };
  write("stewards-confirm-title", title);
  write("stewards-confirm-detail", text);
  write("stewards-confirm-commit", confirm);
  dialog.returnValue = "";
  dialog.showModal();
}
function confirmLive(text, action, data = {}) {
  const live = room();
  if (live) confirmOperation(text, action, { ...data, liveRevision: live.revision, raceId: live.raceId });
}
function prepareStage(meeting, stage = meeting?.nextStage) {
  if (!meeting) return;
  const event = current?.event, preset = event?.preset;
  const staging = isTimed(preset) ? preset.segment : "race";
  if (event?.active && Number.isInteger(event.automaticFromRevision) && room()?.phase === "lobby" &&
      preset?.qualifyingSeries === meeting.id && staging === stage) {
    const draftStage = isTimed({ sessionType: value("sessionType") }) ? value("segment") : "race";
    if (draftStage !== stage || value("qualifyingSeries") !== meeting.id) fill();
    by("publish").focus();
    return;
  }
  const type = stage === "race" ? "race" : rounds.practice.includes(stage) ? "practice" : rounds.qualifying.includes(stage) ? "qualifying" : null;
  if (!type) return;
  form.elements.mode.value = meeting.mode ?? "multiplayer";
  if (meeting.mode === "solo") by("managedSolo").checked = true;
  form.elements.sessionType.value = type;
  form.elements.trackId.value = meeting.trackId;
  form.elements.vehicle.value = meeting.vehicle;
  form.elements.name.value = `${meeting.name} · ${stage === "race" ? "正赛" : stage}`.slice(0,form.elements.name.maxLength);
  modeChanged({ preferredSegment: stage,
    ...(meeting.mode && { preferredOpponents: meeting.capacity.q1 - Number(meeting.mode === "solo") }) });
  if (type !== "race") by("durationMinutes").value = standardMinutes[stage];
  by("new-link").checked = false;
  fia.draftRefresh();
  by("qualifyingSeries").value = meeting.id;
  fia.draftRefresh();
  draftDirty = true;
  by("publish").focus();
}
const fia = createFiaControls({ snapshot: () => current, form, vehicleTitle, send, confirmLive, confirmOperation, prepareStage });
dialog.addEventListener("close", async () => {
  const op = pending;
  const confirmed = dialog.returnValue === "confirm";
  dialog.returnValue = "";
  pending = null;
  if (!confirmed || !op) return;
  if (await send(op.action, op.data) && op.action === "live-penalty") by("penalty-reason").value = "";
});
by("live-finish").addEventListener("click", () => {
  const live = room(), countback = live?.flag === "red" ? live.restart?.countback : null;
  confirmLive(isTimed(live) ? "立即归档已完成的有效圈。车手正在跑的计时圈将停止计入成绩。"
    : countback?.available && countback.lap != null ? `在红旗下结算，采用第 ${countback.lap} 圈成绩。`
    : "结算后，尚未冲线的车手将记为 DNF，已取消资格的车手记为 DSQ。", "live-finish");
});
by("force-close-event").addEventListener("click", () => {
  const event = current?.event, live = room();
  if (!event?.active || !live || by("force-close-event").disabled) return;
  confirmOperation(`立即中止「${event.preset.name}」并断开车手与观众。旧链接将失效，本轮不结算，已保存的赛果会保留。`,
    "force-close", { revision: event.revision, raceId: live.raceId }, "强制关闭赛事？", "确认强制关闭");
});
by("penalty-form").addEventListener("submit", async e => {
  e.preventDefault();
  const driver = by("penalty-driver").value, kind = by("penalty-kind").value, reason = by("penalty-reason").value.trim();
  if (!reason) { liveFeedback("请填写判罚原因。", true); return; }
  const info = { driver, kind, reason };
  if (kind === "dq" || kind === "retire") {
    const name = room()?.drivers.find(d => d.id === driver)?.name;
    confirmLive(kind === "retire" ? `确认 ${name || "所选车手"} 退赛，不再计入归队人数，赛果记为 DNF。`
      : `取消 ${name || "所选车手"} 的资格。车手将停止参赛，赛果标记为 DSQ。`, "live-penalty", info);
  } else if (await liveSend("live-penalty", info)) by("penalty-reason").value = "";
});
function locked(message = "请使用有管理员权限的 PITWALL 账号登录。") {
  current = null;
  league.clear();
  syncTiming();
  by("owner-content").hidden = true;
  by("owner-login").hidden = false;
  by("sign-out").hidden = true;
  by("owner-name").hidden = true;
  by("pass-start").hidden = false;
  write("owner-info", message);
}
by("sign-out").addEventListener("click", async () => {
  if (!current?.web) return;
  try {
    const response = await fetch("/api/racecontrol/sign-out", {
      method: "POST", headers: { "X-Race-Control-Token": current.csrf }, cache: "no-store",
    });
    if (!response.ok && response.status !== 401) throw Error("暂时无法退出登录，请重试。");
    locked("你已退出裁判台。主站登录不受影响。");
  } catch (error) { feedback(errorCopy(error, "暂时无法退出登录，请重试。"), true); }
});
try {
  const passStatus = new URLSearchParams(location.search).get("pass");
  if (passStatus) history.replaceState(null, "", location.pathname);
  const response = await fetch("/api/racecontrol", { cache: "no-store" });
  if (response.status === 401) locked(passStatus === "busy" ? "登录请求较多，请稍后重试。"
    : passStatus === "expired" ? "授权未完成或已过期，请重新使用通行令牌登录。" : undefined);
  else {
    if (!response.ok) throw Error((await response.json().catch(() => null))?.error || "裁判台连接失败。");
    current = await response.json();
    markRedServiceSample();
    by("owner-login").hidden = true;
    by("owner-content").hidden = false;
    league.notify(current);
    by("sign-out").hidden = !current.web;
    by("owner-name").hidden = !current.name;
    write("owner-name", current.name || "");
    fill();
    state();
  }
} catch (error) { locked(errorCopy(error, "裁判台暂时不可用。")); }

function automaticHandoff(before, next) {
  const old = before.event, event = next.event, a = old?.preset, b = event?.preset;
  return event?.active === true && event.revision > old?.revision && event.automaticFromRevision === old.revision &&
    event.code === old.code && isTimed(a) && Boolean(a.qualifyingSeries) && a.qualifyingSeries === b?.qualifyingSeries &&
    (a.sessionType !== b.sessionType || a.segment !== b.segment);
}
async function refreshLive() {
  if (!current?.event?.active || busy || outdated || document.hidden) return;
  const before = current;
  try {
    const response = await fetch("/api/racecontrol", { cache: "no-store", signal: AbortSignal.timeout(3500) });
    if (before !== current || busy) return;
    if (response.status === 401) { locked(); return; }
    if (!response.ok) { flagRedServiceStale(); return; }
    const next = await response.json();
    if (before !== current || busy) return;
    league.notify(next);
    if (automaticHandoff(before, next)) {
      current = next;
      if (!draftDirty) fill();
      const preset = next.event.preset;
      feedback(`已自动开放${isTimed(preset) ? preset.segment : "正赛"}候场。${draftDirty ? "正在编辑的赛事配置已保留。" : ""}`);
      markRedServiceSample();
    } else if (next.event?.revision !== before.event?.revision) { outdated = true; flagRedServiceStale(); }
    else {
      current = { ...before, live: next.live, watchCode: next.watchCode, sessionArchives: next.sessionArchives,
        ...(Object.hasOwn(next, "qualifying") ? { qualifying: next.qualifying, qualifyingByMode: next.qualifyingByMode } : {}), automaticNext: next.automaticNext };
      markRedServiceSample();
    }
    state();
  } catch { flagRedServiceStale(); /* Retain the last rows until a fresh authenticated sample arrives. */ }
}
// One GET at a time. Only the authenticated official red queue needs a quicker turnaround.
function scheduleLiveRefresh() {
  setTimeout(async () => {
    await refreshLive();
    scheduleLiveRefresh();
  }, current?.web && redServiceQueue(room()) ? 900 : 2200);
}
scheduleLiveRefresh();
