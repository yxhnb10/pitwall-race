import { exchange, parseInvite, radio, states } from "./protocol.mjs";
import { mountLiveTiming, openTimingFeed } from "./live-timing.mjs";

const dom = id => document.getElementById(id);
const txt = (id, value) => { const node = dom(id); if (node.textContent !== value) node.textContent = value; };
const show = (id, visible) => { const node = dom(id); if (node.hasAttribute("hidden") === visible) node.toggleAttribute("hidden", !visible); };
const number = v => Number.isFinite(v);
const fixed = (v, digits = 0) => number(v) ? v.toFixed(digits) : "—";
const shortTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const sessionKey = "pitwall-race-engineer-seat";
const extension = location.protocol === "chrome-extension:";
if (extension) document.documentElement.dataset.extension = "";
const home = extension ? "https://race.pitwallf1.tech" : location.origin;
const modes = { practice: "练习", "ai-race": "AI 测试赛", multiplayer: "多人正赛", qualifying: "排位", "time-trial": "计时圈" };
const compounds = { supersoft: "超软胎", soft: "软胎", medium: "中性胎", hard: "硬胎", intermediate: "半雨胎", wet: "全雨胎" };
const pitStages = { approach: "准备进站", lane: "维修通道", box: "正在入位", servicing: "车组服务中", released: "已放行" };
const cached = new Map();
const fieldDots = new Map();
const svgNS = "http://www.w3.org/2000/svg";
let session = null;
let network = null;
let nextPoll = 0;
let last = null;
let projection = null;
let sendBusy = false;
let officialCode = null, subscribedTimingCode = null, stopTiming = null, timingView = null;

function syncOfficialTiming() {
  const detail = dom("official-timing");
  show("official-timing", Boolean(officialCode));
  const next = detail.open && !document.hidden ? officialCode : null;
  if (subscribedTimingCode === next) return;
  stopTiming?.();
  stopTiming = null;
  timingView?.dispose();
  timingView = null;
  subscribedTimingCode = next;
  if (next) {
    timingView = mountLiveTiming(dom("engineer-live-timing"));
    stopTiming = openTimingFeed(next, timingView.update, timingView.status);
  }
}
dom("official-timing").addEventListener("toggle", syncOfficialTiming);
document.addEventListener("visibilitychange", syncOfficialTiming);

function fmtLap(ms) {
  if (!number(ms)) return "—";
  const t = Math.round(ms);
  return Math.floor(t / 60000) + ":" + String(Math.floor(t / 1000) % 60).padStart(2, "0") + "." + String(t % 1000).padStart(3, "0");
}
function setStatus(state, label) {
  dom("link-state").dataset.state = state;
  txt("link-label", label);
}
function setNotice(value) {
  txt("join-alert", value);
  show("join-alert", Boolean(value));
}
function logRow(label, detail, at, state = "") {
  const row = document.createElement("li");
  const title = document.createElement("b");
  const status = document.createElement("span");
  const time = document.createElement("time");
  title.textContent = label;
  status.textContent = detail;
  time.textContent = shortTime.format(at);
  time.dateTime = new Date(at).toISOString();
  row.append(title, status, time);
  row.dataset.state = state;
  return row;
}
function rows(id, records, draw, empty) {
  const mark = JSON.stringify(records);
  if (cached.get(id) === mark) return;
  cached.set(id, mark);
  dom(id).replaceChildren(...(records.length ? records.map(draw) : empty ? [empty()] : []));
}
function lapRow(lap) {
  const row = document.createElement("tr");
  for (const value of [String(lap.lap), fmtLap(lap.ms), lap.valid === true ? "有效" : lap.valid === false ? "无效" : "未判定"]) {
    row.insertCell().textContent = value;
  }
  return row;
}
function noLaps() {
  const row = document.createElement("tr"), cell = row.insertCell();
  cell.colSpan = 3;
  cell.textContent = "尚无完整计时圈";
  return row;
}
function dot(id, xy) {
  show(id, Boolean(xy));
  if (!xy) return;
  for (const [j, key] of ["cx", "cy"].entries()) {
    const value = xy[j].toFixed(2);
    if (dom(id).getAttribute(key) !== value) dom(id).setAttribute(key, value);
  }
}
function drawField(cars, onTrack) {
  const active = new Set();
  for (const car of projection ? cars : []) {
    if (!car.location?.every(number)) continue;
    active.add(car.id);
    let marker = fieldDots.get(car.id);
    if (!marker) {
      marker = document.createElementNS(svgNS, "g");
      const bubble = document.createElementNS(svgNS, "circle");
      const name = document.createElementNS(svgNS, "title");
      bubble.setAttribute("r", "5");
      marker.append(name, bubble);
      dom("field-dots").append(marker);
      fieldDots.set(car.id, marker);
    }
    const title = [car.rank ? "P" + car.rank : "", car.name || car.code, car.pit ? "维修区" : "", car.retired ? "退赛" : ""].filter(Boolean).join(" · ");
    if (marker.firstChild.textContent !== title) marker.firstChild.textContent = title;
    marker.setAttribute("transform", "translate(" + projection(car.location).map(p => p.toFixed(2)).join(" ") + ")");
    marker.classList.toggle("in-pit", Boolean(car.pit));
    marker.classList.toggle("retired", Boolean(car.retired));
  }
  for (const [id, marker] of fieldDots) if (!active.has(id)) { marker.remove(); fieldDots.delete(id); }
  const count = active.size + (onTrack ? 1 : 0);
  txt("field-count", count ? `${count} 辆车` : "—");
  show("field-legend", active.size > 0);
}
function drawGap(side, split) {
  const id = "gap-" + side;
  txt(id + "-code", split?.code || "");
  txt(id, split ? (split.estimated ? "≈ " : "") + split.gap.toFixed(3) + " s" : "—");
  if (split?.estimated) dom(id).title = "模拟器估算，尚未取得对应位置的计时";
  else dom(id).removeAttribute("title");
}
function setMap(track) {
  projection = null;
  const line = track?.line || [];
  const pits = track?.pitLine || [];
  if (line.length >= 20) {
    const points = [...line, ...pits];
    const xs = points.map(p => p[0]), zs = points.map(p => p[1]);
    const minX = Math.min(...xs), minZ = Math.min(...zs);
    const w = Math.max(...xs) - minX, h = Math.max(...zs) - minZ;
    const scale = Math.min(518 / Math.max(w, 1), 228 / Math.max(h, 1));
    projection = ([x,z]) => [(580 - w * scale) / 2 + (x - minX) * scale, (286 - h * scale) / 2 + (z - minZ) * scale];
  }
  const path = points => points.map((p, i) => (i ? "L" : "M") + projection(p).map(v => v.toFixed(2)).join(" ")).join(" ");
  const contour = projection ? path(line) + " Z" : "";
  dom("track-outline").setAttribute("d", contour);
  dom("track-line").setAttribute("d", contour);
  dom("pit-line").setAttribute("d", projection && pits.length ? path(pits) : "");
  show("pit-legend", Boolean(projection && pits.length));
  dot("start-dot", projection ? projection(line[0]) : null);
  show("map-hint", !projection);
  dom("track-map").setAttribute("aria-label", projection ? track.name + " " + track.layout + "赛道图" : "尚无赛道和车位");
}
function meter(id, value) {
  dom(id).value = number(value) ? value : 0;
  show(id, number(value));
  txt(id + "-val", number(value) ? fixed(value * 100) + "%" : "—");
}
function disableCalls() {
  dom("calls").disabled = Boolean(sendBusy || !last?.live || last.closed || last.frame?.phase !== "driving" || !last.frame.manual);
}
function render(data) {
  const frame = data?.frame;
  const timingCode = !extension && session?.origin === location.origin && !data?.closed && data?.live ? frame?.timingCode ?? null : null;
  if (officialCode !== timingCode) {
    if (timingCode && !officialCode) dom("official-timing").open = true;
    officialCode = timingCode;
    syncOfficialTiming();
  }
  const title = frame?.phase === "title" || frame?.phase === "loading";
  const t = title ? null : frame;
  const circuit = data?.circuit;
  const label = data?.closed ? "车手已结束" : !frame ? "等待第一帧" : !data?.live ? "遥测已中断"
    : frame.phase === "paused" ? "驾驶已暂停" : frame.phase === "replay" ? "车手正在回放" : title ? "等待车手上赛道"
    : !frame.manual ? "自动驾驶中" : "遥测在线";
  setStatus(!data ? "idle" : !data.live || data.closed ? "stale" : label === "遥测在线" ? "live" : "idle", data ? label : "未连接");
  txt("seat-driver", data?.driver || (session ? "正在连接车手" : "连接车手"));
  txt("seat-mode", "· " + (t ? modes[t.mode] || "车手端" : "工程师席位"));
  txt("seat-track", circuit ? `${circuit.name} · ${circuit.layout} · ${(circuit.lengthM / 1000).toFixed(3)} km${data.sampleAt ? " · 更新 " + shortTime.format(data.sampleAt) : ""}`
    : session ? "正在读取席位…" : "在车手端开启席位，使用对方发来的邀请。");
  if (number(t?.s) && circuit) txt("track-progress", fixed(t.s / circuit.lengthM * 100, 1) + "%");
  else txt("track-progress", "—");
  txt("map-position", t ? (t.pit ? "维修通道" : t.racePosition && ["ai-race", "multiplayer"].includes(t.mode) ? "P" + t.racePosition : "第 " + (t.sector ?? "—") + " 段") : "—");
  const point = projection && t?.location?.every(number) ? projection(t.location) : null;
  drawField(t?.field || [], Boolean(point));
  dot("player-dot", point); dot("player-glow", point);
  show("player-glow", Boolean(point && data?.live && t?.phase === "driving"));
  drawGap("ahead", t?.ahead); drawGap("behind", t?.behind);
  txt("clock-current", t?.outLap ? "出站圈" : fmtLap(t?.lapMs));
  txt("lap-label", t?.outLap ? "尚未开始计时" : number(t?.lap) ? `第 ${Math.max(1, t.lap)} 圈${t.valid === false ? " · 本圈无效" : ""}` : "等待遥测");
  txt("clock-last", fmtLap(t?.lastMs));
  txt("last-valid", !number(t?.lastMs) ? "—" : t.lastValid === true ? "有效圈" : t.lastValid === false ? "无效圈" : "未判定");
  dom("clock-last").dataset.valid = number(t?.lastMs) && t?.lastValid !== null ? String(t.lastValid) : "";
  txt("clock-best", fmtLap(t?.bestMs));
  for (let i = 0; i < 3; i++) txt("sector-" + (i + 1), number(t?.sectors[i]) ? (t.sectors[i] / 1000).toFixed(3) : "—");
  txt("car-speed", fixed(t?.speed));
  txt("car-gear", !number(t?.gear) ? "—" : t.gear === -1 ? "R" : t.gear === 0 ? "N" : String(t.gear));
  txt("car-fuel", fixed(t?.fuel, 1));
  txt("car-energy", number(t?.energy) ? fixed(t.energy) + "%" : "—");
  txt("pit-state", !t ? "—" : pitStages[t.pitPhase] || (t.pit ? "在维修区" : "在赛道上"));
  const pitInfo = t ? [
    number(t.pitLimit) ? "限速 " + t.pitLimit + " km/h" : "",
    typeof t.limiter === "boolean" ? "限速器" + (t.limiter ? "已开" : "已关") : "",
    t.inLimitZone ? "限速区内" : "",
    t.pitPhase === "servicing" && number(t.serviceLeft) ? "还需 " + fixed(t.serviceLeft, 1) + " 秒" : "",
    number(t.stops) ? "已停 " + t.stops + " 次" : "",
  ].filter(Boolean).join(" · ") : "";
  txt("pit-details", pitInfo || (t ? "暂无限速信息" : "等待车手遥测"));
  txt("tyre-compound", compounds[t?.compound] || "—");
  for (let i = 0; i < 4; i++) {
    txt("temp-" + i, fixed(t?.temps[i]));
    txt("wear-" + i, fixed(t?.wear[i], 1));
    txt("pressure-" + i, fixed(t?.pressures?.[i], 1));
  }
  meter("throttle", t?.throttle); meter("brake", t?.brake);
  txt("car-aero", t?.aero === "X_MODE" ? "低阻" : t?.aero === "Z_MODE" ? "高下压力" : "—");
  txt("radio-tag", data?.live && t?.phase === "driving" && t.manual ? "可发送" : session ? "不可发送" : "未连线");
  if (data?.live && t?.phase === "driving" && dom("radio-message").textContent === "车手开始驾驶后可发指令。") txt("radio-message", "");
  rows("radio-log", data?.calls?.slice(0, 4) || [], c => logRow(radio[c.kind]?.label || "车队指令", states[c.state], c.at, c.state));
  rows("laps-body", data?.recentLaps?.slice(0, 4) || [], lapRow, noLaps);
  const trackEvents = { pitIn: "进站", pitOut: "出站", restart: "开始新的驾驶", closed: "车手关闭席位" };
  rows("pit-log", data?.events?.slice(0, 4) || [], e => logRow(trackEvents[e.event] || "驾驶事件", number(e.lap) ? "第 " + Math.max(1, e.lap) + " 圈" : "", e.at));
  disableCalls();
}

function stop(why = "") {
  network?.abort(); clearTimeout(nextPoll);
  session = null; network = null; last = null; sendBusy = false;
  try { sessionStorage.removeItem(sessionKey); } catch {}
  show("join-form", true);
  show("disconnect", false);
  show("radio-jump", false);
  dom("invite").value = "";
  txt("radio-message", "车手开始驾驶后可发指令。");
  setMap(null); render(null); setNotice(why);
}
async function poll(which, ctrl) {
  let interval = document.hidden ? 1400 : 450;
  try {
    const body = await exchange(which.origin, "/view", { id: which.id, key: which.key, signal: ctrl.signal, withMap: !last?.circuit });
    if (ctrl.signal.aborted) return;
    if (body.circuit) setMap(body.circuit);
    last = { ...body, circuit: body.circuit || last?.circuit };
    render(last);
    setNotice("");
    if (body.closed) return;
  } catch (error) {
    if (ctrl.signal.aborted) return;
    if ([401, 410].includes(error.status)) { stop(error.message); return; }
    if (last) { last.live = false; render(last); }
    else setStatus("stale", "无法连接");
    setNotice("工程台连接中断，正在重试。");
    interval = 1300;
  }
  nextPoll = setTimeout(() => void poll(which, ctrl), interval);
}
function connect(raw) {
  let parsed;
  try { parsed = parseInvite(raw, home, extension); }
  catch { setNotice("请粘贴车手从游戏发来的工程台邀请。"); return; }
  stop();
  session = parsed;
  network = new AbortController();
  if (!extension) try { sessionStorage.setItem(sessionKey, parsed.id + "." + parsed.key); } catch {}
  show("join-form", false); show("disconnect", true);
  show("radio-jump", true);
  setStatus("idle", "正在连接"); txt("seat-driver", "正在连接车手");
  txt("seat-track", "正在读取席位…");
  void poll(parsed, network);
}
dom("join-form").addEventListener("submit", event => { event.preventDefault(); connect(dom("invite").value); });
dom("disconnect").addEventListener("click", () => { stop(); dom("invite").focus(); });
dom("calls").addEventListener("click", async event => {
  const button = event.target.closest("button[data-call]");
  if (!button || !session || dom("calls").disabled) return;
  const which = session;
  const kind = button.dataset.call;
  sendBusy = true;
  disableCalls();
  try {
    await exchange(which.origin, "/call", { id: which.id, key: which.key, data: { kind }, signal: network.signal });
    if (session === which) txt("radio-message", "");
  } catch (error) {
    if (session === which) txt("radio-message", error.status ? error.message : "未确认指令是否送出，请查看指令记录。");
  } finally {
    if (session === which) { sendBusy = false; disableCalls(); }
  }
});
dom("launch-driver").href = home + "/drive/";
dom("source-link").href = home + "/about/";
if (extension) dom("source-link").target = "_blank";
function useHash() {
  if (extension || !location.hash || location.hash === "#desk" || location.hash === "#radio-panel") return false;
  const raw = location.href;
  history.replaceState(null, "", location.pathname + location.search);
  connect(raw);
  return true;
}
window.addEventListener("hashchange", useHash);
if (!useHash() && !extension) try {
  const previous = sessionStorage.getItem(sessionKey);
  if (previous) connect(previous);
} catch {}
