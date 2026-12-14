import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

// The permanent ledger contains only compact classifications. Position samples stay
// in individual files and are read on demand by an authenticated steward.
export const defaultPoints = Object.freeze([25, 18, 15, 12, 10, 8, 6, 4, 2, 1]);
const idOf = subject => typeof subject === "string" && /^[\w-]{43}$/.test(subject)
  ? createHash("sha256").update("race-entrant\0" + subject).digest("base64url") : null;
const fail = (message, status = 400) => { throw Object.assign(Error(message), { status }); };
const label = (value, length, optional = false) => {
  const text = typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim() : "";
  if (text.length > length || !optional && !text) fail("请检查名称或说明的长度。");
  return text;
};
const empty = () => ({ version: 1, revision: 0, history: [], rounds: [], reviews: [], audit: [] });
const yearOf = at => new Date(at + 8 * 3600000).getUTCFullYear();
function pendingReviews(state) {
  const last = new Map();
  for (const entry of state.reviews) last.set(entry.race + ":" + entry.row, entry);
  return [...last.values()].filter(v => v.status === "pending" || v.status === "reviewing");
}
const official = item => item.mode === "multiplayer" && item.session === "race" && item.rows.length &&
  item.rows.every(row => row.entrant) && new Set(item.rows.map(r => r.entrant)).size === item.rows.length &&
  item.rows.some(row => row.classified);
const total = (map, id, info, points, win) => {
  const prev = map.get(id);
  map.set(id, { ...info, starts: (prev?.starts ?? 0) + 1, points: (prev?.points ?? 0) + points,
    wins: (prev?.wins ?? 0) + Number(win) });
};
const ranked = map => [...map.values()].sort((a,b) => b.points - a.points || b.wins - a.wins ||
  a.name.localeCompare(b.name, "zh-CN"));

export function standings(state, year) {
  const drivers = new Map(), teams = new Map();
  const races = new Map(state.history.map(item => [item.id, item]));
  for (const round of state.rounds) {
    const race = races.get(round.race);
    if (yearOf(round.at) !== year || !race || !official(race)) continue;
    const constructors = new Map();
    for (const [i,row] of race.rows.entries()) {
      const team = round.teams[i] || "";
      const points = row.classified ? (round.points[row.position - 1] ?? 0) + (round.adjustments[i] ?? 0) : 0;
      const won = row.classified && row.position === 1;
      total(drivers, row.entrant, { name: row.name, number: row.number, team }, points, won);
      if (team) total(constructors, team, { name: team }, points, won);
    }
    for (const [team,row] of constructors) total(teams, team, { name: team }, row.points, row.wins > 0);
  }
  return { drivers: ranked(drivers), teams: ranked(teams) };
}

export function createChampionship({ file, now, saveFile }) {
  const ledger = file ? file + ".league.json" : null;
  const evidenceFile = id => file + ".evidence-" + id + ".json";
  const local = new Map();
  let state = empty(), blocked = false, warning = "";
  if (ledger) {
    try {
      const raw = JSON.parse(readFileSync(ledger, "utf8"));
      if (raw.version !== 1 || !Number.isSafeInteger(raw.revision) ||
          !["history", "rounds", "reviews", "audit"].every(key => Array.isArray(raw[key])) ||
          raw.history.some(h => !/^[\w-]{16}$/.test(h.id) || !Array.isArray(h.rows))) throw Error();
      state = raw;
    } catch (error) { if (error.code !== "ENOENT") blocked = true; }
  }
  let pending = pendingReviews(state);
  function check(revision) {
    if (blocked) fail("联赛档案读取失败，已保留原文件。请检查存储。", 503);
    if (revision !== state.revision) fail("成绩或申诉已更新，请刷新后再试。", 409);
  }
  function commit(changes, action) {
    check(state.revision);
    const next = { ...state, ...changes, revision: state.revision + 1 };
    if (action) next.audit = [...state.audit, { ...action, at: now() }];
    saveFile(ledger, next);
    state = next;
    if (changes.reviews) pending = pendingReviews(state);
  }
  function capture(entry, preset, participants) {
    const id = entry.raceId, result = entry.results;
    if (!result?.final || result.id !== id || !/^[\w-]{16}$/.test(id)) return;
    check(state.revision);
    const previous = state.history.find(item => item.id === id);
    if (previous) {
      // A driver can still re-cross or leave the pits after the timed results are final.
      // Only append the subsequent grid decision. Do not rewrite the original classification.
      if (!["practice", "qualifying"].includes(previous.session)) return;
      const extra = entry.log.filter(e => e.action === previous.session + "-extra-crossing" && e.reason &&
        previous.rows.some(row => row.peer === e.driver && !row.notices.some(n => e.at === n.at && n.reason === e.reason)));
      if (!extra.length) return;
      const evidence = file ? JSON.parse(readFileSync(evidenceFile(id), "utf8")) : local.get(id);
      const log = [...evidence.log];
      for (const e of extra) if (!log.some(n => n.at === e.at && n.driver === e.driver && n.action === e.action)) log.push(e);
      const updated = { ...previous, rows: previous.rows.map(row => ({ ...row, notices: [
        ...row.notices, ...extra.filter(e => e.driver === row.peer).map(({ at, reason }) => ({ at, reason })),
      ] })) };
      if (file) saveFile(evidenceFile(id), { ...evidence, log });
      else local.set(id, structuredClone({ ...evidence, log }));
      commit({ history: state.history.map(item => item === previous ? updated : item) });
      return;
    }
    const rows = result.rows.map(row => ({
      entrant: entry.mode === "multiplayer" ? idOf(participants.get(row.peer)?.passIdentity?.subject) : null,
      peer: row.peer, name: row.name || row.code, number: row.carNumber ?? "", position: row.position ?? null,
      classified: !row.dnf && !row.dq && Number.isInteger(row.position) && row.position > 0 && Number.isFinite(row.timeS),
      dq: Boolean(row.dq), dnf: Boolean(row.dnf), laps: row.laps, timeS: row.timeS, bestLapMs: row.bestLapMs, penaltyS: row.penaltyS ?? 0,
      strikes: row.trackLimits?.strikes ?? 0,
      notices: entry.log.filter(e => e.driver === row.peer && e.reason)
        .map(({ at, reason, s }) => ({ at, reason, ...(Number.isFinite(s) && { s }) })),
    }));
    const record = { id, name: preset.name, at: entry.at, mode: entry.mode, track: preset.trackId, vehicle: entry.vehicle,
      session: preset.sessionType ?? "race", segment: preset.segment, basis: result.classificationBasis, rows };
    const data = { log: entry.log, cases: entry.cases ?? [], penalties: entry.penalties ?? [] };
    if (file) saveFile(evidenceFile(id), data);
    else local.set(id, structuredClone(data));
    commit({ history: [record, ...state.history] });
  }
  const summary = ({ rows, ...race }) => ({ ...race, size: rows.length, canScore: Boolean(official({ ...race, rows })) });
  function read(id) {
    check(state.revision);
    const item = state.history.find(h => h.id === id);
    const base = { revision: state.revision, warning, defaultPoints, history: state.history.map(summary),
      rounds: state.rounds, reviews: pending,
      audit: state.audit.slice(-20).reverse(), year: yearOf(now()) };
    const seasons = new Set(state.rounds.map(r => yearOf(r.at)));
    base.standings = Object.fromEntries([...seasons].map(year => [year, standings(state, year)]));
    if (id && !item) fail("这场比赛没有归档。", 404);
    if (item) {
      let data;
      try { data = file ? JSON.parse(readFileSync(evidenceFile(id), "utf8")) : local.get(id); }
      catch { data = { log: [], cases: [], penalties: [], unavailable: true }; }
      base.detail = { ...summary(item), ...data, rows: item.rows.map(({ entrant, ...row }) => row),
        reviews: state.reviews.filter(r => r.race === id) };
    }
    return base;
  }
  function mine(subject) {
    check(state.revision);
    const entrant = idOf(subject);
    if (!entrant) fail("请重新登录车手账号。", 401);
    const entries = [];
    for (const race of state.history) {
      const i = race.rows.findIndex(r => r.entrant === entrant);
      if (i < 0) continue;
      const { peer, entrant: privateKey, ...row } = race.rows[i];
      const round = state.rounds.find(r => r.race === race.id);
      const points = round && row.classified ? (round.points[row.position-1] ?? 0) + (round.adjustments[i] ?? 0) : null;
      entries.push({ ...summary(race), row, points, team: round?.teams[i] ?? "",
        reviews: state.reviews.filter(r => r.race === race.id && r.row === i)
          .map(({ at, status, text, adjustment }) => ({ at, status, text, adjustment })) });
    }
    const seasons = new Set(state.rounds.map(r => yearOf(r.at)));
    return { entries, year: yearOf(now()), rounds: state.rounds.map(({ name, at, race }) => ({ name, at, scored: Boolean(race) })),
      standings: Object.fromEntries([...seasons].map(year => [year, standings(state, year)])) };
  }
  function appeal(subject, input) {
    const entrant = idOf(subject);
    const race = state.history.find(h => h.id === input?.race);
    const row = entrant && race ? race.rows.findIndex(r => r.entrant === entrant) : -1;
    if (row < 0) fail("请使用本场参赛账号提交。", 403);
    if (state.reviews.some(r => r.race === race.id && r.row === row && r.status === "pending"))
      fail("本场已有申诉，请查看处理进度。", 409);
    const entry = { race: race.id, row, name: race.rows[row].name, status: "pending", text: label(input.text, 500), at: now() };
    commit({ reviews: [...state.reviews, entry] });
    return mine(subject);
  }
  function change(input, actor) {
    check(input.leagueRevision);
    const race = state.history.find(h => h.id === input.race);
    const round = state.rounds.find(r => r.id === input.round);
    const audit = { actor, action: input.action, name: round?.name ?? race?.name };
    const replace = updated => [...state.rounds.filter(r => r !== round), updated].sort((a,b) => a.at - b.at);
    if (input.action === "league-schedule") {
      const name = label(input.name, 64), at = input.at;
      if (!Number.isSafeInteger(at) || at < Date.UTC(2020,0) || at > Date.UTC(2100,0) ||
          (input.round && !round) || round?.race) fail("请确认分站名称、比赛时间及计分状态。");
      const value = { id: round?.id ?? randomBytes(12).toString("base64url"), at, name };
      commit({ rounds: replace(value) }, { ...audit, name, scheduled: at, previous: round });
    } else if (input.action === "league-cancel") {
      if (!round || round.race) fail("请选择尚未计分的分站。");
      commit({ rounds: state.rounds.filter(r => r !== round) }, { ...audit, previous: round });
    } else if (input.action === "league-score") {
      if (!race || !official(race) || !round || round.race || state.rounds.some(r => r.race === race.id))
        fail("只有已核验身份的真人正赛可以计分。每场、每站仅可计入一次。");
      const { teams, points } = input;
      if (!Array.isArray(points) || !points.length || points.length > 24 || !points.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000))
        fail("按名次输入 1 至 24 个整数，每项 0 至 1000 分。");
      if (!Array.isArray(teams) || teams.length !== race.rows.length || !teams.every(v => typeof v === "string")) fail("请核对各车手的车队。");
      const value = { ...round, race: race.id, teams: teams.map(v => label(v, 32, true)), points, adjustments: {} };
      commit({ rounds: replace(value) }, { ...audit, race: race.name, settings: value });
    } else if (input.action === "league-unscore") {
      if (!round?.race || round.race !== race?.id) fail("这场比赛尚未计分。");
      commit({ rounds: replace({ id: round.id, name: round.name, at: round.at }) },
        { ...audit, reason: label(input.text, 300), previous: round });
    } else if (input.action === "league-review") {
      const { row, status, adjustment = 0 } = input;
      if (!race || !Number.isInteger(row) || !race.rows[row] || !["upheld", "amended", "reviewing"].includes(status))
        fail("请选择参赛车手及处理结论。");
      if (!Number.isInteger(adjustment) || Math.abs(adjustment)>1000 ||
          (adjustment && (status !== "amended" || !race.rows[row].classified || round?.race !== race.id)))
        fail("只有计分分站的有效成绩可以调整积分。");
      const review = { actor, race: race.id, name: race.rows[row].name, row, text: label(input.text, 500), at: now(), status, adjustment };
      const changes = { reviews: [...state.reviews, review] };
      if (adjustment) {
        const total = (round.adjustments[row] ?? 0) + adjustment;
        changes.rounds = replace({ ...round, adjustments: { ...round.adjustments, [row]: total } });
      }
      commit(changes, { ...audit, driver: review.name, reason: review.text, adjustment });
    } else fail("无法识别联赛操作。");
    return read(race?.id);
  }
  return {
    read, change, mine, appeal,
    get pending() { return pending.length; },
    get warning() { return blocked ? "联赛档案读取失败，请检查存储。" : warning; },
    record(entry, preset, participants) {
      // A disk problem in the secondary archive must not roll back the race or move the grid.
      try { capture(entry, preset, participants); }
      catch { warning = "有场次未写入联赛档案，请保留本节原始成绩并检查存储。"; }
    },
  };
}
