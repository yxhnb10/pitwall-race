import { randomBytes, randomInt } from "node:crypto";
import { createChampionship } from "./championship.mjs";
import { defaultRecovery, recoveryRules } from "./recovery.mjs";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRaceRelay, MAX_DRILL_DRIVERS, raceArchiveKey, raceArchiveKeys } from "./multiplayer.mjs";
import { broadcastApi, broadcastInfo, canWatch, isManagedAi, isMixedAi, raceCars, raceVehicle, watchCode } from "./broadcast-feed.mjs";
import { eventCircuits, supportsManagedAI } from "./race-safety.mjs";
import { defaultMeetingPracticeSegments, describeQualifying, editQualifying, finalQualifyingStage, loadQualifying, makeQualifying, qualifyingCapacity,
  qualifyingEntrant, qualifyingIdPattern, qualifyingModes, qualifyingNext, qualifyingPlan, recordQualifying,
  recordPracticeOffence, validateQualifyingPreset } from "./qualifying-grid.mjs";

const publicPath = "/api/race-event";
const controlPath = "/api/racecontrol";
const signOutPath = controlPath + "/sign-out";
const codePattern = /^[\w-]{16}$/;
const token = () => randomBytes(12).toString("base64url");
const text = (v, max) => typeof v === "string" ? v.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, max) : "";
const error = (status, message) => Object.assign(Error(message), { status });
const integer = (value, lo, hi) => Number.isSafeInteger(value) && value >= lo && value <= hi;
const weekendMinutes = Object.freeze({ FP1: 30, FP2: 30, FP3: 30, Q1: 18, Q2: 15, Q3: 12 });

const retiredTrack = id => /^rwanda_official(?:_short)?$/.test(id);

export const defaults = {
  name: "", mode: "multiplayer", trackId: "sepang_practice", vehicle: "lc26", aiSkill: 95,
  sessionType: "race", segment: null, durationMinutes: null,
  autoReset: defaultRecovery,
  drillOpponents: MAX_DRILL_DRIVERS, maxDrillOpponents: MAX_DRILL_DRIVERS, drillStart: "warmup",
  qualifyingCapacity, practiceSegments: defaultMeetingPracticeSegments,
  race: { laps: 5, opponents: 5, grid: "middle", startMode: "standing", qualifying: 0, pitStops: 0, tyreRule: null,
    damage: "reduced", trackLimits: "auto", rulePreset: "open_wheel" },
  conditions: { weather: "clear", timeOfDay: "afternoon" },
};

function validate(raw, existingDrillSkills = null) {
  const r = raw?.race, c = raw?.conditions, name = text(raw?.name, 60);
  const mode = raw?.mode ?? "solo"; // Published invitations without a mode remain AI test events.
  const mixed = isMixedAi(raw), aiManaged = isManagedAi(raw);
  const autoReset = recoveryRules(raw?.autoReset);
  if (!autoReset) throw error(400, "请检查自动救援设置，停车时长应为 5–120 秒，车损上限应在 0–100% 之间。");
  if (raw?.managedSolo != null && (!mixed || raw.managedSolo !== true)) throw error(400, "请选择适用的 AI 测试赛模式。");
  const opponents = mode === "drill" && r?.opponents === undefined ? defaults.drillOpponents : r?.opponents;
  const vehicle = raw?.vehicle === undefined ? "lc26" : raw.vehicle;
  if (typeof vehicle !== "string" || !Object.hasOwn(raceCars, vehicle)) throw error(400, "请选择受支持的赛车。");
  const sessionType = raw?.sessionType ?? "race", timed = sessionType !== "race";
  const circuit=Object.hasOwn(eventCircuits,raw?.trackId) ? eventCircuits[raw.trackId] : null;
  if (aiManaged && !supportsManagedAI(raw?.trackId)) {
    throw error(400, "裁判台 AI 测试请使用雪邦。斯帕支持真人联机和单人邀请。");
  }
  const aiStart = aiManaged && !timed ? r?.aiStart ?? "direct" : null;
  const pitStops = timed || r?.pitStops === undefined ? 0 : r.pitStops;
  const pick = (value, set) => set.includes(value);
  const segments = sessionType === "practice" ? ["FP1", "FP2", "FP3"] : ["Q1", "Q2", "Q3"];
  if (!pick(sessionType, ["race", "practice", "qualifying"]) || (timed &&
      ((mode !== "multiplayer" && !aiManaged) || !segments.includes(raw.segment) || !integer(raw.durationMinutes, 1, 90)))) {
    throw error(400, "请选择练习赛或排位赛的节次和 1–90 分钟的计时长度。");
  }
  const qualifyingSeries = raw?.qualifyingSeries;
  if (qualifyingSeries != null && (typeof qualifyingSeries !== "string" || !qualifyingIdPattern.test(qualifyingSeries) ||
      mode !== "multiplayer" && !aiManaged)) throw error(400, "仅赛控管理的赛事可关联完整赛周。");
  const tyreRule = r?.tyreRule;
  if (tyreRule != null && (timed || (mode !== "multiplayer" && !aiManaged) || !["lc25", "lc26"].includes(vehicle) ||
      typeof tyreRule !== "object" || Object.keys(tyreRule).length !== 1 ||
      !["soft", "medium", "hard", "supersoft"].includes(tyreRule.mandatoryCompound))) {
    throw error(400, "指定正赛干胎适用于裁判台管理的方程式正赛。");
  }
  if (mode === "drill" && !integer(opponents, 2, MAX_DRILL_DRIVERS)) {
    throw error(400, `全 AI 演练须设置 2–${MAX_DRILL_DRIVERS} 辆赛车。`);
  }
  if (mixed && !integer(opponents, 1, MAX_DRILL_DRIVERS - 1)) {
    throw error(400, `自己驾驶的 AI 测试可设置 1–${MAX_DRILL_DRIVERS - 1} 辆 AI 对手。`);
  }
  if (!name || !pick(mode, ["solo", "multiplayer", "drill"]) || !circuit ||
      (!timed && !integer(r?.laps, 1, circuit.raceLaps)) || (mode === "solo" && !integer(raw.aiSkill, 0, 100)) ||
      (aiStart !== null && !pick(aiStart, ["warmup", "direct"])) ||
      (!timed && (!integer(pitStops, 0, 3) || pitStops >= r.laps)) ||
      (mode === "solo" && !mixed && (
        !integer(opponents, 1, 11) || !pick(r?.qualifying, [0, 5, 10, 15]) ||
        !pick(r?.grid, ["front", "middle", "back", "random"]) || !pick(r?.startMode, ["standing", "rolling"])
      )) ||
      !pick(r?.damage, ["off", "reduced", "full"]) || !pick(r?.trackLimits, ["auto", "off"]) ||
      !pick(r?.rulePreset, ["auto", "open_wheel", "endurance_sprint"]) ||
      !pick(c?.weather, ["clear", "overcast", "light_rain", "heavy_rain", "drying"]) ||
      !pick(c?.timeOfDay, ["dawn", "morning", "noon", "afternoon", "golden_hour", "dusk", "night"])) {
    throw error(400, "请检查赛程和赛况设置。必停次数必须小于正赛圈数。");
  }
  const field = mode === "solo" && !mixed ? { opponents, grid: r.grid, startMode: r.startMode,
    qualifying: r.qualifying } : {
    opponents: aiManaged ? opponents : 0, grid: "front", startMode: "standing", qualifying: 0,
  };
  return { name, mode, trackId: raw.trackId, vehicle, aiSkill: mode === "solo" ? raw.aiSkill : mode === "drill" ? 90 : 0,
    ...((aiManaged || mode === "multiplayer") && { autoReset }),
    ...(mixed && { managedSolo: true, drillSkills: [90, ...Array(opponents).fill(raw.aiSkill)] }),
    ...(mode === "drill" && { drillSkills: Array.from({ length: opponents }, (_, i) =>
      integer(existingDrillSkills?.[i], 80, 100) ? existingDrillSkills[i] : randomInt(80, 101)) }),
    sessionType, segment: timed ? raw.segment : null, durationMinutes: timed ? raw.durationMinutes : null,
    ...(qualifyingSeries != null && { qualifyingSeries }),
    race: { laps: timed ? 50 : r.laps, ...field, pitStops, damage: r.damage, trackLimits: r.trackLimits, rulePreset: r.rulePreset,
      ...(aiStart !== null && { aiStart }),
      ...(tyreRule != null && { tyreRule: { mandatoryCompound: tyreRule.mandatoryCompound } }) },
    conditions: { weather: c.weather, timeOfDay: c.timeOfDay } };
}
async function json(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw error(415, "需要 JSON 请求。");
  const chunks = [];
  let count = 0;
  for await (const chunk of req) {
    count += chunk.length;
    if (count > 7500) throw error(413, "比赛配置过大。");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw error(400, "比赛配置格式错误。"); }
}
const stateReply = (res, status, data, headers) => res.writeHead(status, {
  "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
  ...headers,
}).end(JSON.stringify(data));
function saveFile(file, data) {
  if (!file) return;
  const stage = file + "." + token();
  try {
    writeFileSync(stage, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(stage, file);
  } finally { try { unlinkSync(stage); } catch (error) { if (error.code !== "ENOENT") throw error; } }
}

/** The website's authority comes only from PITWALL Pass. Local demo configuration stays loopback-only. */
export function createRaceControl({ file = null, publicOrigin = null, now = Date.now, pass = null, relayWebSocket = null } = {}) {
  let event = null;
  const league = createChampionship({ file, now, saveFile });
  const meetings = new Map();
  const qualifyingFile = mode => file ? file + (mode === "multiplayer" ? ".qualifying.json" : `.${mode}.qualifying.json`) : null;
  const meetingFor = preset => preset?.qualifyingSeries ? meetings.get(preset.mode) : null;
  const publishedPreset = preset => {
    const meeting = meetingFor(preset), plan = qualifyingPlan(meeting, preset);
    if (!plan?.drillSeats) return preset;
    return { ...preset, drillEntries: plan.drillSeats, drillSkills: meeting.drillSkills,
      race: { ...preset.race, opponents: plan.drillSeats.length - Number(isMixedAi(preset) && plan.drillSeats.includes(1)) } };
  };
  if (file) {
    try {
      const item = JSON.parse(readFileSync(file, "utf8"));
      if (!codePattern.test(item.code) || !integer(item.revision, 1, Number.MAX_SAFE_INTEGER) ||
          !Number.isFinite(item.updatedAt) || typeof item.active !== "boolean") throw Error("Invalid persisted event");
      // Retired invitations cannot be resumed on a different track. Leave the archived results untouched.
      if (!retiredTrack(item.preset?.trackId)) event = { ...item, preset: validate(item.preset, item.preset.drillSkills) };
      if (event?.preset.mode === "drill" && event.preset.drillSkills.some((skill, i) => skill !== item.preset.drillSkills?.[i])) saveFile(file, event);
    } catch (cause) {
      if (cause?.code !== "ENOENT") throw Error("Race Control: could not load the stored event", { cause });
    }
  }
  if (file) for (const mode of qualifyingModes) {
    try {
      const stored = JSON.parse(readFileSync(qualifyingFile(mode), "utf8"));
      if (retiredTrack(stored?.trackId)) continue;
      const saved = loadQualifying(stored);
      if ((saved.mode ?? "multiplayer") !== mode) throw Error("Stored qualifying mode does not match its ledger");
      meetings.set(mode, saved);
    } catch (cause) {
      if (cause?.code !== "ENOENT") throw Error("Race Control: could not load the qualifying series", { cause });
    }
  }
  const csrf = token();
  let relay;
  const resultsFile = key => file && raceArchiveKeys.includes(key)
    ? file + (key === "drill" ? ".drill.json" : key === "multiplayer" ? ".series.json" : "." + key + ".json") : null;
  const commit = next => {
    saveFile(file, next);
    event = next;
  };
  const commitQualifying = next => {
    const mode = next.mode ?? "multiplayer";
    if (next === meetings.get(mode)) return;
    saveFile(qualifyingFile(mode), next);
    meetings.set(mode, next);
  };
  const gridPending = () => Boolean(event?.active && event.preset.qualifyingSeries &&
    event.preset.sessionType === "race" && meetingFor(event.preset)?.id === event.preset.qualifyingSeries && !meetingFor(event.preset).locked);
  function nextWeekendStage(current) {
    const preset = current?.preset, qualifying = meetingFor(preset);
    if (!current?.active || !preset.qualifyingSeries || qualifying?.id !== preset.qualifyingSeries ||
        preset.sessionType === "race" || !qualifying[preset.sessionType === "practice" ? "practices" : "segments"][preset.segment]) return null;
    const stage = qualifyingNext(qualifying);
    return stage === "grid" ? "race" : stage === "race" || Object.hasOwn(weekendMinutes, stage) ? stage : null;
  }
  function openNextLobby(current, raceId) {
    if (event !== current) return false;
    const stage = nextWeekendStage(current), preset = current.preset, qualifying = meetingFor(preset);
    const sealed = qualifying?.[preset.sessionType === "practice" ? "practices" : "segments"]?.[preset.segment];
    if (!stage || sealed?.raceId !== raceId) return false;
    commitNextLobby(current, stage, qualifying);
    return true;
  }
  function commitNextLobby(current, stage, qualifying) {
    const preset = current.preset;
    const sessionType = stage === "race" ? "race" : stage.startsWith("FP") ? "practice" : "qualifying";
    const nextPreset = validate({ ...preset, name: `${qualifying.name.slice(0, 55)} · ${stage === "race" ? "正赛" : stage}`,
      sessionType, segment: stage, durationMinutes: weekendMinutes[stage], race: { ...defaults.race,
        ...(isManagedAi(preset) && { opponents: qualifying.capacity.q1 - Number(isMixedAi(preset)), aiStart: defaults.drillStart }),
        damage: preset.race.damage, trackLimits: preset.race.trackLimits, rulePreset: preset.race.rulePreset } }, preset.drillSkills);
    validateQualifyingPreset(qualifying, nextPreset, { allowProvisionalRace: true });
    commit({ code: current.code, revision: current.revision + 1, updatedAt: now(), active: true, preset: nextPreset,
      automaticFromRevision: current.revision });
  }
  function automaticNext(live) {
    const stage = nextWeekendStage(event);
    if (!stage || live?.phase !== "finished") return null;
    const remaining = live.awaitingPitCount;
    return { stage, remaining, status: remaining > 0 ? "awaiting-pit" : live.autoAdvanceFailed ? "error" : "pending" };
  }
  return {
    attachRelay(wire, layouts) {
      if (relay) return relay;
      if (!wire) return null;
      const saved = {};
      for (const key of raceArchiveKeys) {
        const archive = resultsFile(key);
        if (!archive) continue;
        try { saved[key] = JSON.parse(readFileSync(archive, "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw Error("Race Control: could not load the stored classification", { cause: error }); }
      }
      relay = createRaceRelay(wire, { event: () => event, now, saved, layouts,
        qualifying: {
          plan: preset => qualifyingPlan(meetingFor(preset), preset),
          openNextLobby,
          entrant: qualifyingEntrant,
          archives: () => [...meetings.values()].flatMap(qualifying =>
            [...Object.values(qualifying.practices), ...Object.values(qualifying.segments)].map(session => session.archive).concat(qualifying.raceArchive)).filter(Boolean),
          practiceOffence: (preset, detail) => {
            if (!event?.active || event.preset !== preset) throw error(409, "计时场次已经关闭或更换。");
            const qualifying = meetingFor(preset);
            const next = recordPracticeOffence(qualifying, preset, detail);
            const recorded = next !== qualifying;
            commitQualifying(next);
            return recorded;
          },
        },
        persist: (entry, participants) => {
          if (entry.qualifyingSeries) commitQualifying(recordQualifying(meetingFor(event?.preset), entry, event?.preset));
          else saveFile(resultsFile(raceArchiveKey(entry)), entry);
          if (entry.raceId && entry.results?.final && entry.results.id === entry.raceId)
            league.record(entry, event.preset, participants);
        },
      });
      return relay;
    },
    public(req, res, url) {
      if (url.pathname === broadcastApi) {
        const code = url.searchParams.get("code") || "";
        if (req.method !== "GET") stateReply(res, 405, { error: "观赛入口只提供转播数据。" });
        else if (url.searchParams.size !== 1 || !codePattern.test(code) || !relay || !canWatch(event) || watchCode(event) !== code) {
          stateReply(res, 404, { error: "观赛链接已失效或赛事未开放。" });
        } else stateReply(res, 200, { ...broadcastInfo(event), ...(relayWebSocket && { relayWebSocket }) });
        return true;
      }
      if (url.pathname !== publicPath) return false;
      const code = url.searchParams.get("code") || "";
      if (req.method !== "GET") stateReply(res, 405, { error: "此入口仅用于载入赛事配置。" });
      else if (!codePattern.test(code) || !event?.active || code !== event.code) stateReply(res, 404, { error: "该赛事邀请不可用，可能已关闭或换了链接。" });
      else stateReply(res, 200, { code: event.code, revision: event.revision, ...publishedPreset(event.preset), ...(gridPending() && { gridPending: true }) });
      return true;
    },
    async manage(req, res, url, { web = false } = {}) {
      if (web && url.pathname === "/api/race/my-results") {
        try {
          if (!publicOrigin || new URL(publicOrigin).host !== req.headers.host ||
              (req.headers.origin && req.headers.origin !== publicOrigin)) throw error(403, "请在比赛服内查看成绩。");
          if (req.method !== "GET" && (req.method !== "POST" || req.headers.origin !== publicOrigin))
            throw error(403, "请在比赛服内提交申诉。");
          const driver = await pass?.authenticatedDriver(req);
          if (!driver) throw error(401, "请先用车手通行令牌登录。");
          const data = req.method === "GET" ? league.mine(driver.subject) : league.appeal(driver.subject, await json(req));
          stateReply(res, 200, data);
        } catch (e) { stateReply(res, e.status || 500, { error: e.status ? e.message : "暂时无法读取或保存赛后记录。" }); }
        return true;
      }
      if (url.pathname !== controlPath && (!web || url.pathname !== signOutPath)) return false;
      try {
        const origin = web ? publicOrigin : "http://" + req.headers.host;
        if (web && (!publicOrigin || new URL(publicOrigin).host !== req.headers.host)) throw error(404, "未启用在线裁判台。");
        if (req.headers.origin && req.headers.origin !== origin) throw error(403, "只接受裁判台发出的操作。");
        const session = web ? pass?.lookup(req) : { csrf };
        if (!session) throw error(401, "请使用 PITWALL 通行令牌登录。");
        const verifyPost = () => {
          if (req.method !== "POST" || req.headers.origin !== origin || req.headers["x-race-control-token"] !== session.csrf) {
            throw error(403, "裁判台会话已失效，请刷新。");
          }
        };
        if (web && url.pathname === signOutPath) {
          verifyPost();
          stateReply(res, 200, { ok: true }, { "set-cookie": pass.clear(req) });
          return true;
        }
        const checkAuthority = async () => {
          if (web && !await pass.authorized(session)) {
            stateReply(res, 401, { error: "PITWALL 登录已失效，或该账号已没有裁判权限。" }, { "set-cookie": pass.clear(req) });
            return false;
          }
          return true;
        };
        const result = () => {
          const live = relay?.inspect() ?? null;
          return { event: event ? { ...event, preset: publishedPreset(event.preset) } : null,
            defaults, vehicles: raceCars, csrf: session.csrf, driverOrigin: publicOrigin, web,
            watchCode: relay && canWatch(event) ? watchCode(event) : null,
            sessionArchives: relay?.inspectSessionArchives() ?? {},
            ...(league.warning && { leagueWarning: league.warning }),
            ...(league.pending && { leaguePending: league.pending }),
            qualifying: describeQualifying(meetings.get("multiplayer")),
            qualifyingByMode: Object.fromEntries(qualifyingModes.map(mode => [mode, describeQualifying(meetings.get(mode))])),
            live, automaticNext: automaticNext(live), ...(web && { name: session.name }) };
        };
        if (req.method === "GET") {
          if (await checkAuthority()) stateReply(res, 200, url.searchParams.has("league")
            ? league.read(url.searchParams.get("league")) : result());
          return true;
        }
        verifyPost();
        const input = await json(req);
        if (!await checkAuthority()) return true;
        if (typeof input?.action === "string" && input.action.startsWith("league-")) {
          stateReply(res, 200, league.change(input, session.name || "本地裁判"));
          return true;
        }
        if ((event?.revision ?? 0) !== input?.revision) throw error(409, "配置已被更新。刷新裁判台后再发布。");
        if (typeof input.action === "string" && input.action.startsWith("qualifying-")) {
          if (relay?.running()) throw error(409, "请先结算当前场次。");
          const mode = input.action === "qualifying-create" ? input.mode ?? "multiplayer" :
            [...meetings].find(([, state]) => state.id === input.qualifyingId)?.[0] ?? "multiplayer";
          if (!qualifyingModes.includes(mode)) throw error(400, "请选择正式赛或 AI 测试赛。");
          const qualifying = meetings.get(mode);
          if (input.action === "qualifying-create") {
            if ((qualifying?.revision ?? 0) !== input.qualifyingRevision || qualifyingNext(qualifying) !== "complete" ||
                (qualifying && event?.active && event.preset.qualifyingSeries === qualifying.id)) {
              throw error(409, "请刷新，关闭上届赛事或放弃当前排位后再创建。");
            }
            commitQualifying(makeQualifying(input, token()));
          } else {
            if (!["qualifying-penalty", "qualifying-allow", "qualifying-lock", "qualifying-abandon", "qualifying-shorten"].includes(input.action)) {
              throw error(400, "未知排位赛事指令。");
            }
            if (input.action === "qualifying-abandon" && event?.active && event.preset.qualifyingSeries === qualifying?.id) {
              throw error(409, "请先在裁判台关闭当前排位场次。");
            }
            const next = editQualifying(qualifying, input);
            const replaceLobby = input.action === "qualifying-shorten" && event?.active &&
              event.preset.qualifyingSeries === qualifying.id && event.preset.sessionType === "qualifying" &&
              event.preset.segment === qualifyingNext(qualifying);
            if (replaceLobby && relay?.forceCloseTarget()?.raceId) throw error(409, "下一节已开赛，请先结算该节。");
            commitQualifying(next);
            if (replaceLobby) commitNextLobby(event, "race", next);
            relay?.refreshGrid();
          }
          stateReply(res, 200, result());
          return true;
        }
        if (input.action === "force-close") {
          if (!event?.active) throw error(400, "没有可以关闭的比赛配置。");
          const target = relay?.forceCloseTarget();
          if ((input.raceId ?? null) !== (target?.raceId ?? null)) {
            throw error(409, "当前场次已变化，请刷新裁判台后重新确认。");
          }
          if (target?.finished) throw error(409, "当前场次已结算，请使用「关闭赛事」。");
          // Persist the invitation state before disconnecting anyone. This path never seals the result book.
          commit({ ...event, active: false, revision: event.revision + 1, updatedAt: now() });
          relay?.forceClose();
          stateReply(res, 200, result());
          return true;
        }
        if (typeof input.action === "string" && input.action.startsWith("live-")) {
          if (!relay) throw error(503, "联机服务暂未启用。");
          relay.command(input, session.name || "本机裁判");
          if (input.action === "live-reset" && isManagedAi(event?.preset) && !event.preset.qualifyingSeries) {
            commit({ ...event, preset: validate(event.preset), revision: event.revision + 1, updatedAt: now() });
          }
          stateReply(res, 200, result());
          return true;
        }
        if (relay?.running()) throw error(409, "比赛正在进行，请先结算或在裁判台强制关闭赛事。");
        const revision = input.revision + 1, updatedAt = now();
        if (input.action === "close" && event?.active) commit({ ...event, active: false, revision, updatedAt });
        else if (input.action === "publish") {
          const preset = validate(input.preset), qualifying = meetingFor(preset);
          if (preset.qualifyingSeries && [...meetings].some(([mode, state]) => mode !== preset.mode && state.id === preset.qualifyingSeries)) {
            throw error(400, "请使用建立此赛周时的赛事模式。");
          }
          if ((preset.mode !== "solo" || isMixedAi(preset)) && !relay) throw error(503, "联机服务暂未启用。");
          if (preset.qualifyingSeries && input.qualifyingRevision !== qualifying?.revision) {
            throw error(409, "排位赛事已有更新，请刷新再发布。");
          }
          const provisional = preset.qualifyingSeries && preset.qualifyingSeries === event?.preset.qualifyingSeries &&
            (event.preset.segment === finalQualifyingStage(qualifying) || event.preset.sessionType === "race");
          validateQualifyingPreset(qualifying, preset, { allowProvisionalRace: Boolean(provisional) });
          if (preset.qualifyingSeries && preset.qualifyingSeries === event?.preset.qualifyingSeries && input.confirmPendingPitReturn !== true) {
            const returning = relay?.awaitingPitCount() ?? 0;
            if (returning > 0) throw error(409, `还有 ${returning} 位车手在回站。请等待停车确认，或确认提前切换。`);
          }
          const sameLobby = event?.active && event.preset.qualifyingSeries && preset.qualifyingSeries === event.preset.qualifyingSeries &&
            preset.sessionType === event.preset.sessionType && preset.segment === event.preset.segment && input.newLink !== true;
          commit({ code: !event || event.preset.mode !== preset.mode || isMixedAi(event.preset) !== isMixedAi(preset) || raceVehicle(event.preset.vehicle) !== preset.vehicle ||
            input.newLink === true ? token() : event.code,
            active: true, revision, updatedAt, preset,
            ...(sameLobby && event.automaticFromRevision && { automaticFromRevision: event.automaticFromRevision }) });
        } else throw error(400, "没有可以关闭的比赛配置。");
        stateReply(res, 200, result());
      } catch (e) {
        stateReply(res, e.status || 500, { error: e.status ? e.message : "没能保存赛事配置，请重试。" });
      }
      return true;
    },
  };
}
