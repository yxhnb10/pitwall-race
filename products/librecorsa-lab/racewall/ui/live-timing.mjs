const messages = {
  connecting: "正在连接计时",
  connected: "实时更新",
  disconnected: "连接中断 · 保留最近一帧",
  closed: "赛事已关闭",
};
const colors = { best: "全场最快", personal: "个人最快", normal: "已完成", neutral: "中立阶段" };
const headers = ["车手", "圈", "距首", "区间", "上一圈", "最佳圈", "S1", "S2", "S3", "小段"];
const timedHeaders = ["车手", "有效圈", "最佳圈", "慢于榜首", "上一圈", "慢于前位", "S1", "S2", "S3", "小段"];
const maxDrivers = 24;
const timedNames = { waiting: "待开始", open: "计时中", chequered: "方格旗 · 完成本圈", finished: "已结算" };
const safetyCarPhases = {
  deployed: "安全车已部署", collecting: "安全车 · 集结车阵", queued: "安全车 · 车阵已集结",
  "in-this-lap": "安全车本圈进站", restart: "安全车已熄灯 · 等待重启", finish: "安全车带领完赛",
};
export function safetyCarLabel(safetyCar, flag) {
  if (flag === "red" || !Object.hasOwn(safetyCarPhases, safetyCar?.phase)) return "";
  return flag === "green" && safetyCar.phase === "restart" ? "绿旗 · 车阵依次恢复比赛" : safetyCarPhases[safetyCar.phase];
}
const safeLayout = value => Array.isArray(value) && value.length === 3 &&
  value.every((s, i) => s?.sector === i + 1 && Number.isInteger(s.count) && s.count > 0 && s.count <= 60)
  ? value.map(s => s.count) : null;
const safeText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const time = ms => Number.isFinite(ms) && ms > 0
  ? Math.floor(ms / 60000) + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0") : "—";
const sectorTime = ms => Number.isFinite(ms) && ms > 0 ? (ms / 1000).toFixed(3) : "—";
const gapTime = (sec, approx = false) => Number.isFinite(sec) && sec >= 0 ? (approx ? "≈" : "+") + sec.toFixed(2) : "—";
const deltaTime = sec => Number.isFinite(sec) && sec >= 0 ? "+" + sec.toFixed(3) : "—";
const clockText = ms => {
  if (!Number.isFinite(ms) || ms < 0) return "—:—";
  const s = Math.ceil(ms / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
};
const setHidden = (node, value) => { if (node.hidden !== value) node.hidden = value; };
const el = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
const driverKey = d => typeof d?.id === "string" && !!d.id;
const isPublicBulletin = bulletin => bulletin == null ||
  (bulletin.kind === "investigation" && typeof bulletin.id === "string" && bulletin.id.length <= 32 &&
    typeof bulletin.text === "string" && bulletin.text.length <= 200 &&
    Number.isFinite(bulletin.startedAt) && Number.isFinite(bulletin.expiresAt) &&
    bulletin.expiresAt > bulletin.startedAt && bulletin.expiresAt - bulletin.startedAt <= 12_000);
const isTimingFrame = frame => frame?.type === "timing" && Array.isArray(frame.drivers) &&
  frame.drivers.length <= maxDrivers && Number.isFinite(frame.serverTime) && isPublicBulletin(frame.bulletin);

// Keep a separate baseline per connection so a delayed patch can never alter a
// newer race or a connection that has already recovered from a dropped frame.
export function createTimingDecoder() {
  let last = null;
  return frame => {
    if (isTimingFrame(frame)) {
      if (last && frame.serverTime < last.serverTime) return null;
      last = frame;
      return frame;
    }
    if (!last || frame?.type !== "timing-delta" || !Number.isSafeInteger(frame.base) ||
        frame.base !== last.timingSeq || frame.timingSeq !== frame.base + 1 ||
        !frame.changes || typeof frame.changes !== "object" || Array.isArray(frame.changes) ||
        !Array.isArray(frame.rows) || frame.rows.length > last.drivers.length) return null;

    let drivers = last.drivers;
    if (frame.rows.length || frame.order !== undefined) {
      const byId = new Map(drivers.map(driver => [driver.id, driver]));
      const updated = new Set();
      for (const row of frame.rows) {
        const old = byId.get(row?.id);
        if (!old || updated.has(row.id)) return null;
        updated.add(row.id);
        byId.set(row.id, { ...old, ...row });
      }
      if (frame.order === undefined) drivers = drivers.map(driver => byId.get(driver.id));
      else {
        if (!Array.isArray(frame.order) || frame.order.length !== drivers.length ||
            new Set(frame.order).size !== drivers.length || frame.order.some(id => !byId.has(id))) return null;
        drivers = frame.order.map(id => byId.get(id));
      }
    }

    const next = { ...last, ...frame.changes, type: "timing", timingSeq: frame.timingSeq, drivers };
    if (!isTimingFrame(next) || next.raceId !== last.raceId || next.serverTime < last.serverTime) return null;
    last = next;
    return next;
  };
}

// Shared by all three timing surfaces. Keep the table and cell identities stable
// so high-rate frames cannot reset focus, scroll, or screen-reader position.
export function mountLiveTiming(container) {
  const doc = container.ownerDocument;
  const panel = el(doc, "div", "race-live-timing");
  const info = el(doc, "div", "race-timing-info");
  const signal = el(doc, "span", "race-timing-signal", messages.connecting);
  signal.setAttribute("role", "status");
  signal.dataset.state = "connecting";
  const legend = el(doc, "ul", "race-timing-legend");
  legend.setAttribute("aria-label", "小段颜色");
  for (const [color, label] of Object.entries(colors)) {
    const item = el(doc, "li", "", label);
    item.dataset.color = color;
    legend.append(item);
  }
  legend.hidden = true;
  info.append(signal, legend);
  const timedHeading = el(doc, "div", "race-timing-session");
  const segment = el(doc, "strong", "race-timing-segment");
  const countdown = el(doc, "span", "race-timing-countdown");
  countdown.setAttribute("aria-label", "场次剩余时间");
  const timedState = el(doc, "span", "race-timing-session-state");
  timedState.setAttribute("role", "status");
  timedHeading.append(segment, countdown, timedState);
  timedHeading.hidden = true;
  const safetyCar = el(doc, "div", "race-timing-sc");
  const scLabel = el(doc, "strong", "race-timing-sc-label");
  scLabel.setAttribute("role", "status");
  const scQueue = el(doc, "span", "race-timing-sc-queue");
  safetyCar.append(scLabel, scQueue);

  const scroll = el(doc, "div", "race-timing-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "计时数据，可横向滚动");
  const table = el(doc, "table", "race-timing-table");
  const caption = el(doc, "caption", "race-timing-caption", "实时计时，单圈与小段时间单位为秒");
  const top = el(doc, "thead");
  const header = el(doc, "tr");
  for (const label of headers) {
    const th = el(doc, "th", "", label);
    th.scope = "col";
    header.append(th);
  }
  top.append(header);
  const body = el(doc, "tbody");
  const empty = el(doc, "tr");
  const blank = el(doc, "td", "race-timing-empty", "等待车手数据");
  blank.colSpan = headers.length;
  empty.append(blank);
  body.append(empty);
  table.append(caption, top, body);
  scroll.append(table);
  panel.append(timedHeading, info, safetyCar, scroll);
  container.replaceChildren(panel);

  const rows = new Map();
  let layout = null, layoutKey = "", miniCount = 0, order = "", raceId, serverTime = -Infinity, staleTimer = null, wasTimed = false;
  function emptyRows() {
    rows.clear();
    order = "";
    body.replaceChildren(empty);
  }
  function updateSafetyCar(sc, flag) {
    const label = safetyCarLabel(sc, flag);
    if (label) {
      if (safetyCar.dataset.scPhase !== sc.phase) safetyCar.dataset.scPhase = sc.phase;
      if (safetyCar.dataset.scFlag !== flag) safetyCar.dataset.scFlag = flag;
    } else {
      delete safetyCar.dataset.scPhase;
      delete safetyCar.dataset.scFlag;
    }
    safeText(scLabel, label);
    const hasQueue = label && Number.isInteger(sc.queued) && Number.isInteger(sc.total) && sc.total > 0 &&
      sc.total <= maxDrivers && sc.queued >= 0 && sc.queued <= sc.total;
    safeText(scQueue, hasQueue && !["restart", "finish"].includes(sc.phase) ? `已集结 ${sc.queued} / ${sc.total}` : "");
  }
  function connection(state) {
    if (!(state in messages) || signal.dataset.state === state) return;
    signal.dataset.state = state;
    safeText(signal, messages[state]);
    if (state !== "connected") clearTimeout(staleTimer);
    if (state === "closed") {
      emptyRows();
      legend.hidden = true;
      timedHeading.hidden = true;
      updateSafetyCar(null);
    }
  }
  function createRow() {
    const tr = el(doc, "tr");
    const identity = el(doc, "th", "race-timing-driver");
    identity.scope = "row";
    const rank = el(doc, "span", "race-timing-rank");
    const name = el(doc, "span", "race-timing-name");
    const driverState = el(doc, "span", "race-timing-driver-state");
    identity.append(rank, name, driverState);
    const values = headers.slice(1, -1).map(() => el(doc, "td", "race-timing-number"));
    const graphCell = el(doc, "td", "race-timing-mini-cell");
    const graph = el(doc, "div", "race-timing-mini");
    graph.setAttribute("role", "img");
    const noMini = el(doc, "span", "race-timing-no-mini", "—");
    graphCell.append(graph, noMini);
    tr.append(identity, ...values, graphCell);
    return { tr, rank, name, driverState, values, graph, noMini, marks: [], completed: [], graphLap: null };
  }
  function buildGraph(row) {
    row.marks = [];
    row.completed = [];
    row.graphLap = null;
    row.graph.replaceChildren(...(layout ?? []).map((count, sector) => {
      const group = el(doc, "div", "race-timing-mini-group");
      group.style.setProperty("--count", String(count));
      const marks = Array.from({ length: count }, (_, i) => {
        const node = el(doc, "span", "race-timing-mini-mark");
        node.setAttribute("aria-hidden", "true");
        return { node, segment: "S" + (sector + 1) + "." + (i + 1), ms: undefined, type: undefined, valid: false };
      });
      row.marks.push(marks);
      group.append(...marks.map(m => m.node));
      return group;
    }));
  }
  function fillGraph(row, mini) {
    const cells = miniCount && Number.isInteger(mini?.lap) && mini.lap > 0 && Array.isArray(mini.cells) && mini.cells.length === miniCount
      ? mini.cells : null;
    setHidden(row.graph, !cells);
    setHidden(row.noMini, Boolean(cells));
    if (!cells) return;
    let index = 0;
    let labelChanged = row.graphLap !== mini.lap;
    for (const [sector, marks] of row.marks.entries()) {
      let complete = 0;
      for (const mark of marks) {
        const value = cells[index++];
        const ms = Array.isArray(value) ? value[0] ?? null : null;
        const type = Array.isArray(value) ? value[1] ?? null : null;
        if (mark.ms !== ms || mark.type !== type) {
          mark.ms = ms;
          mark.type = type;
          mark.valid = Number.isFinite(ms) && ms > 0 && Object.hasOwn(colors, type);
          const color = mark.valid ? type : "";
          const title = mark.valid ? `${mark.segment} · ${sectorTime(ms)} 秒 · ${colors[color]}` : `${mark.segment} · 待完成`;
          if (mark.node.dataset.color !== color) mark.node.dataset.color = color;
          if (mark.node.title !== title) mark.node.title = title;
        }
        if (mark.valid) complete++;
      }
      if (row.completed[sector] !== complete) {
        row.completed[sector] = complete;
        labelChanged = true;
      }
    }
    if (labelChanged) {
      row.graphLap = mini.lap;
      const sectors = row.completed.map((complete, i) => `S${i + 1} 完成 ${complete}/${row.marks[i].length}`);
      row.graph.setAttribute("aria-label", `第 ${mini.lap} 圈 · ${sectors.join(" · ")}`);
    }
  }
  function update(frame) {
    if (!isTimingFrame(frame)) return false;
    const list = frame.drivers.filter(driverKey);
    const ids = list.map(d => d.id);
    if (new Set(ids).size !== ids.length) return false;
    const nextRace = typeof frame.raceId === "string" ? frame.raceId : null;
    const nextLayout = safeLayout(frame.miniLayout);
    const unsupportedLayout = frame.miniLayout != null && !(Array.isArray(frame.miniLayout) && frame.miniLayout.length === 0) && !nextLayout;
    if (unsupportedLayout || frame.serverTime < serverTime) return false;
    if (nextRace !== raceId) {
      raceId = nextRace;
      emptyRows();
    }
    serverTime = frame.serverTime;
    const timed = frame.sessionType === "practice" || frame.sessionType === "qualifying";
    if (timed !== wasTimed) {
      wasTimed = timed;
      (timed ? timedHeaders : headers).forEach((label, i) => safeText(header.cells[i], label));
      safeText(caption, timed ? "计时阶段成绩，按最快有效圈排序" : "实时计时，单圈与小段时间单位为秒");
    }
    setHidden(timedHeading, !timed);
    if (timed) {
      safeText(segment, /^(FP|Q)[123]$/.test(frame.segment) ? frame.segment : frame.sessionType === "practice" ? "练习赛" : "排位赛");
      safeText(countdown, clockText(frame.remainingMs));
      safeText(timedState, frame.flag === "red" && frame.timedPhase === "open" ? "红旗暂停" : (timedNames[frame.timedPhase] ?? "等待计时"));
    }
    updateSafetyCar(timed ? null : frame.safetyCar, frame.flag);
    const nextLayoutKey = nextLayout?.join(",") ?? "";
    const changed = nextLayoutKey !== layoutKey;
    layoutKey = nextLayoutKey;
    layout = nextLayout;
    if (changed) miniCount = layout?.reduce((sum, n) => sum + n, 0) ?? 0;
    setHidden(legend, !layout);

    for (const d of list) {
      let row = rows.get(d.id);
      if (!row) {
        row = createRow();
        rows.set(d.id, row);
        buildGraph(row);
      } else if (changed) buildGraph(row);
      safeText(row.rank, Number.isInteger(d.position) && d.position > 0 ? String(d.position) : "—");
      const title = (typeof d.name === "string" && d.name) || (typeof d.code === "string" && d.code) || "车手";
      safeText(row.name, typeof d.carNumber === "string" ? `#${d.carNumber} ${title}` : title);
      if (row.name.title !== title) row.name.title = title;
      const mini = d.mini;
      safeText(row.driverState, d.dq ? "DSQ" : d.retired ? (timed ? "退出" : "DNF") : d.finished
        ? (timed && !d.classified ? "无有效圈" : "完赛") : d.pit ? "维修区" : timed && mini?.invalidLap ? "本圈无效" : "");
      const sectors = Array.isArray(mini?.sectorMs) && mini.sectorMs.length === 3 ? mini.sectorMs : [];
      const values = timed ? [
        Number.isInteger(mini?.validLaps) ? String(mini.validLaps) : "—", time(d.dq ? null : mini?.bestLapMs),
        d.position === 1 ? "最快" : deltaTime(d.gap), time(mini?.lastLapMs), deltaTime(d.interval),
      ] : [
        Number.isInteger(d.lap) && d.lap > 0 ? String(d.lap) : "—",
        d.position === 1 ? "领跑" : Number.isInteger(d.lapDiff) && d.lapDiff > 0 ? "+" + d.lapDiff + " 圈" : gapTime(d.gap, d.liveGap === true),
        gapTime(d.interval, d.intervalLiveGap === true),
        time(mini?.lastLapMs), time(mini?.bestLapMs),
      ];
      values.push(...Array.from({ length: 3 }, (_, i) => sectorTime(sectors[i])));
      values.forEach((v, i) => safeText(row.values[i], v));
      fillGraph(row, mini);
    }
    const nextOrder = JSON.stringify(ids);
    if (nextOrder !== order) {
      order = nextOrder;
      for (const [id, row] of rows) if (!ids.includes(id)) { row.tr.remove(); rows.delete(id); }
      if (!list.length) body.append(empty);
      else {
        empty.remove();
        let cursor = body.firstElementChild;
        for (const d of list) {
          const tr = rows.get(d.id).tr;
          if (tr === cursor) cursor = cursor.nextElementSibling;
          else if (tr.parentNode === body && typeof body.moveBefore === "function") body.moveBefore(tr, cursor);
          else body.insertBefore(tr, cursor);
        }
      }
    }
    connection("connected");
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => connection("disconnected"), 3500);
    return true;
  }

  return { update, status: connection, dispose: () => { clearTimeout(staleTimer); panel.remove(); } };
}

// A half-open socket can keep sending poses while the timing baseline is lost.
// Only a decoded, accepted timing frame renews the deadline. Use one timer even at 25 Hz.
export function watchTimingSilence(expire, firstMs = 7000) {
  let deadline = performance.now() + firstMs;
  const check = () => {
    const ms = deadline - performance.now();
    if (ms > 0) timer = window.setTimeout(check, ms);
    else expire();
  };
  let timer = window.setTimeout(check, Math.min(firstMs, 4500));
  return { heard() { deadline = performance.now() + 4500; }, stop() { window.clearTimeout(timer); } };
}

// The timing feed never opts into pose/3D binary frames. The browser follows
// authoritative server state, including green after an undisclosed VSC ending.
export function openTimingFeed(code, onFrame, onState = () => {}) {
  let socket = null, timer = null, disposed = false, retries = 0, seenAt = -Infinity;
  let compact = true, timeout = null;
  if (!/^[\w-]{16}$/.test(code ?? "")) {
    onState("closed");
    return () => {};
  }
  function dispose() {
    disposed = true;
    timeout?.stop();
    window.clearTimeout(timer);
    const previous = socket;
    socket = null;
    previous?.close();
  }
  function closed() {
    if (disposed) return;
    dispose();
    onState("closed");
  }
  function connect() {
    if (disposed) return;
    const url = new URL("/api/race-broadcast", location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams({ code, timing: "1", ...(compact && { compact: "1" }) }).toString();
    const next = new WebSocket(url);
    socket = next;
    const decode = createTimingDecoder();
    let seenTiming = false;
    timeout = watchTimingSilence(() => {
      if (disposed || socket !== next) return;
      // Do not wait for a broken network to acknowledge the close handshake.
      disconnect(0);
      next.close();
    });
    next.onmessage = event => {
      if (disposed || socket !== next || typeof event.data !== "string" || event.data.length > 96_000) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame?.type === "closed") { closed(); return; }
      frame = decode(frame);
      if (!frame) return;
      if (frame.serverTime < seenAt || onFrame(frame) === false) return;
      timeout.heard();
      seenTiming = true;
      seenAt = frame.serverTime;
      retries = 0;
      onState("connected");
    };
    function disconnect(code) {
      if (disposed || socket !== next) return;
      timeout.stop();
      if (code === 4009) { closed(); return; }
      socket = null;
      if (!seenTiming) compact = false;
      onState("disconnected");
      timer = window.setTimeout(connect, ++retries <= 7 ? Math.min(5200, retries * 850) : 15000);
    }
    next.onclose = event => disconnect(event.code);
  }
  onState("connecting");
  connect();
  return dispose;
}
