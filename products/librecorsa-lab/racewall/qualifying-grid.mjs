import { createHash, randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validCarNumber } from "./driver-numbers.mjs";
import { eventCircuits, supportsManagedAI } from "./race-safety.mjs";

export const qualifyingSegments = ["Q1", "Q2", "Q3"];
const plannedQualifying = state => qualifyingSegments.slice(0, state?.qualifyingRounds ?? 3);
export const finalQualifyingStage = state => plannedQualifying(state).at(-1);
export const meetingPracticeSegments = Object.freeze(["FP1", "FP2", "FP3"]);
export const defaultMeetingPracticeSegments = Object.freeze(["FP1"]);
export const qualifyingCapacity = Object.freeze({ q1: 22, q2: 16, q3: 10 });
const cars = ["lc26", "lc25", "amg-gt3", "bmw-m4-gt3"];
export const qualifyingIdPattern = /^[A-Za-z0-9_-]{16}$/;
const entrantIdPattern = /^[a-f0-9]{64}$/;
const stageKey = stage => stage.toLowerCase();
const copy = structuredClone;
const integer = (n, a, b) => Number.isSafeInteger(n) && n >= a && n <= b;
const clean = (value, max) => typeof value === "string" ? value.trim().replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max) : "";
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const attemptRanks = { flying: 0, out: 1, pit: 2 };
const rank = value => attemptRanks[value] ?? attemptRanks.pit;
export const qualifyingModes = ["multiplayer", "drill", "solo"];
const meetingMode = state => state?.mode ?? "multiplayer";
const managedMeeting = state => meetingMode(state) !== "multiplayer";
function qualifyingAiSeat(id) {
  const value = /^ai_([1-9]|1[0-9]|2[0-4])$/.exec(id ?? "");
  return value ? Number(value[1]) : null;
}

/** The public per-meeting digest uses an authenticated account, or the old independent
 * browser entry for local play and meetings whose slots predate driver Pass. */
export function qualifyingEntrant(driver, preset) {
  if (!qualifyingIdPattern.test(preset?.qualifyingSeries ?? "")) return null;
  if (preset.mode === "drill" || preset.mode === "solo" && preset.managedSolo === true) {
    const seat = qualifyingAiSeat(driver?.id);
    return seat === null ? null : createHash("sha256").update(JSON.stringify([preset.qualifyingSeries, "pitwall-ai-seat", seat])).digest("hex");
  }
  if (driver?.legacyEntrant?.series === preset.qualifyingSeries && entrantIdPattern.test(driver.legacyEntrant.entrant)) {
    return driver.legacyEntrant.entrant;
  }
  if (/^[A-Za-z0-9_-]{43}$/.test(driver?.passIdentity?.subject ?? "")) {
    return createHash("sha256").update(JSON.stringify([preset.qualifyingSeries, "pitwall-pass-driver", driver.passIdentity.subject])).digest("hex");
  }
  if (!/^[\w-]{1,64}$/.test(driver?.id ?? "") || !/^[a-f0-9]{36}$/.test(driver?.key ?? "")) return null;
  return createHash("sha256").update(JSON.stringify([preset.qualifyingSeries, driver.id, driver.key])).digest("hex");
}

function setup(input) {
  const name = clean(input?.name, 60), trackId = input?.trackId, vehicle = input?.vehicle;
  const cap=eventCircuits[trackId]?.grid ?? 24;
  const { q1, q2, q3 } = input?.capacity ?? {...qualifyingCapacity,q1:Math.min(cap,qualifyingCapacity.q1)};
  const mode = input?.mode ?? "multiplayer";
  const qualifyingRounds = input?.qualifyingRounds === undefined ? 3 : input.qualifyingRounds;
  if (!name || !Object.hasOwn(eventCircuits,trackId) || !cars.includes(vehicle) || !qualifyingModes.includes(mode) ||
      (mode !== "multiplayer" && !supportsManagedAI(trackId)) ||
      !integer(qualifyingRounds, 1, 3) || !integer(q1, qualifyingRounds === 1 ? 2 : 3, cap) ||
      (qualifyingRounds >= 2 && !integer(q2, 2, q1 - 1)) || (qualifyingRounds === 3 && !integer(q3, 1, q2 - 1))) {
    fail(400, `请检查排位节数、赛道和车型。各节容量逐节减少，本站最多 ${cap} 人。`);
  }
  const practiceSegments = input?.practiceSegments === undefined ? defaultMeetingPracticeSegments : input.practiceSegments;
  if (!Array.isArray(practiceSegments) || practiceSegments.length > meetingPracticeSegments.length ||
      practiceSegments.some((stage, i) => !meetingPracticeSegments.includes(stage) ||
        i > 0 && meetingPracticeSegments.indexOf(stage) <= meetingPracticeSegments.indexOf(practiceSegments[i - 1]))) {
    fail(400, "请选择按顺序排列、无重复的练习节次。");
  }
  return { name, trackId, vehicle, qualifyingRounds, capacity: { q1, ...(qualifyingRounds >= 2 && { q2 }),
    ...(qualifyingRounds === 3 && { q3 }) }, practiceSegments: [...practiceSegments],
    ...(mode !== "multiplayer" && { mode }) };
}

export function makeQualifying(input, id) {
  if (!qualifyingIdPattern.test(id ?? "")) throw new TypeError("Invalid meeting identifier");
  const configuration = setup(input);
  const mixedSkill = integer(input?.aiSkill, 0, 100) ? input.aiSkill : 95;
  return { version: 1, id, revision: 1, ...configuration, ...(managedMeeting(configuration) && {
    drillSkills: Array.from({ length: configuration.capacity.q1 }, (_, i) =>
      configuration.mode === "solo" ? i === 0 ? 90 : mixedSkill : randomInt(80, 101)),
  }), practices: {}, practiceOffences: [],
    segments: {}, adjustments: {}, locked: null,
    raceId: null, raceArchive: null, abandoned: false };
}

export function qualifyingNext(state) {
  if (!state || state.abandoned || state.raceId) return "complete";
  return state.practiceSegments.find(stage => !state.practices[stage]) ??
    plannedQualifying(state).find(stage => !state.segments[stage]) ?? (state.locked ? "race" : "grid");
}

export function shortQualifyingStage(state) {
  const next = qualifyingNext(state);
  const index = qualifyingSegments.indexOf(next);
  return index > 0 && state.segments[qualifyingSegments[index - 1]] &&
    !state.practiceOffences.some(o => o.segment === next) ? qualifyingSegments[index - 1] : null;
}

function baseRow(row, order) {
  const id = row?.entrantId, name = clean(row?.name, 25), code = clean(row?.code, 10);
  if (!entrantIdPattern.test(id ?? "") || !name || !code) fail(400, "排位赛结果中存在无效的车手身份。");
  const dq = row.dq === true;
  const bestLapMs = !dq && integer(row.bestLapMs, 1, 10_800_000) ? row.bestLapMs : null;
  const bestLapAt = bestLapMs !== null && Number.isFinite(row.bestLapAt) && row.bestLapAt >= 0 ? row.bestLapAt : null;
  return { id, name, code, ...(validCarNumber(row.carNumber) && { carNumber: row.carNumber }), bestLapMs, bestLapAt, dq, attempt: Object.hasOwn(attemptRanks, row.attempt) ? row.attempt : "pit",
    order };
}

const compareTime = (a, b) => a.bestLapMs - b.bestLapMs ||
  (a.bestLapAt ?? Infinity) - (b.bestLapAt ?? Infinity) || a.order - b.order;

function stageResult(stage, entry, prior) {
  if (entry.results?.final !== true || entry.results?.sessionType !== entry.sessionType || entry.results?.segment !== stage ||
      entry.results?.id !== entry.raceId || !Array.isArray(entry.results?.rows) || !qualifyingIdPattern.test(entry.raceId ?? "")) {
    fail(409, "没有可用于本节的正式结算。");
  }
  const results = entry.results.rows.map(baseRow), unique = new Map(results.map(row => [row.id, row]));
  if (unique.size !== results.length || results.length > 24) fail(409, "本节排位结果中有重复车手或超过容量。");
  const previous = new Map(prior?.map((row, index) => [row.id, index]) ?? []);
  if (prior && results.some(row => !previous.has(row.id))) fail(409, "本节排位结果包含未晋级的车手。");
  // An eligible but absent driver stays in their original eliminated block, behind those who left the pits.
  for (const row of prior ?? []) if (!unique.has(row.id)) {
    results.push({ id: row.id, name: row.name, code: row.code, ...(validCarNumber(row.carNumber) && { carNumber: row.carNumber }), bestLapMs: null, bestLapAt: null, dq: false,
      attempt: "pit", order: results.length });
  }
  results.sort((a, b) => Number(a.dq) - Number(b.dq) ||
    Number(a.bestLapMs === null) - Number(b.bestLapMs === null) ||
    (a.bestLapMs !== null && b.bestLapMs !== null ? compareTime(a, b) :
      rank(a.attempt) - rank(b.attempt) || (previous.get(a.id) ?? a.order) - (previous.get(b.id) ?? b.order)));
  return results;
}

function admits(state, stage) {
  if (stage === "Q1") return null;
  const prior = state.segments[qualifyingSegments[qualifyingSegments.indexOf(stage) - 1]];
  const candidates = prior?.rows.filter(row => !row.dq && (prior.segment !== "Q1" || row.bestLapMs !== null)) ?? [];
  return candidates.slice(0, state.capacity[stageKey(stage)]);
}

function timedScope(state, stage) {
  if (!state) return null;
  const practice = state.practiceSegments.includes(stage);
  if (!practice && !plannedQualifying(state).includes(stage)) return null;
  const key = practice ? "practices" : "segments";
  return { key, seriesType: practice ? "practice" : "qualifying",
    capacity: state.capacity[practice ? "q1" : stageKey(stage)], sealed: state[key][stage] };
}

export function qualifyingPlan(state, preset) {
  const id = preset?.qualifyingSeries;
  if (!id) return null;
  if (!state || state.id !== id || state.trackId !== preset.trackId || state.vehicle !== preset.vehicle || state.abandoned ||
      meetingMode(state) !== (preset.mode ?? "multiplayer") || meetingMode(state) === "solo" && !preset.managedSolo) {
    return { stage: "closed", entrants: [], capacity: 0, complete: true };
  }
  const withDrillSeats = plan => {
    if (!managedMeeting(state)) return plan;
    const seats = Array.from({ length: state.capacity.q1 }, (_, i) => i + 1);
    const byEntry = new Map(seats.map(seat => [qualifyingEntrant({ id: `ai_${seat}` }, preset), seat]));
    return { ...plan, drillSkills: state.drillSkills,
      drillSeats: plan.entrants ? plan.entrants.map(id => byEntry.get(id)).filter(Number.isInteger) : seats };
  };
  if (preset.sessionType === "race") {
    const locked = Boolean(state.locked), available = Boolean(state.segments[finalQualifyingStage(state)]);
    const grid = available ? (state.locked ?? makeGrid(qualifyingClassification(state))) : [];
    return withDrillSeats({ stage: "race", entrants: grid.map(row => row.id), capacity: grid.length, locked,
      complete: Boolean(state.raceId) || !available });
  }
  if (preset.sessionType === "practice" && state.practiceSegments.includes(preset.segment)) {
    return withDrillSeats({ stage: preset.segment, entrants: null, capacity: state.capacity.q1,
      complete: Boolean(state.practices[preset.segment]) || qualifyingNext(state) !== preset.segment });
  }
  if (preset.sessionType !== "qualifying" || !plannedQualifying(state).includes(preset.segment)) {
    return { stage: "closed", entrants: [], capacity: 0, complete: true };
  }
  const stage = preset.segment, entrants = admits(state, stage)?.map(row => row.id) ?? null;
  return withDrillSeats({ stage, entrants, capacity: stage === "Q1" ? state.capacity.q1 : entrants.length,
    complete: Boolean(state.segments[stage]) || qualifyingNext(state) !== stage });
}

export function validateQualifyingPreset(state, preset, { allowProvisionalRace = false } = {}) {
  if (!preset.qualifyingSeries) return;
  const requested = preset.sessionType === "race" ? "race" : preset.segment;
  const next = qualifyingNext(state);
  const provisional = allowProvisionalRace && preset.sessionType === "race" && next === "grid";
  if (!state || state.id !== preset.qualifyingSeries || state.trackId !== preset.trackId ||
      state.vehicle !== preset.vehicle || (next !== requested && !provisional) ||
      (requested !== "race" && !["practice", "qualifying"].includes(preset.sessionType)) ||
      qualifyingPlan(state, preset)?.complete) fail(409, "排位赛事、赛道、赛车或节次已变更。请刷新后发布下一节。");
}

export function recordQualifying(state, entry, preset) {
  if (!state || state.abandoned || entry.qualifyingSeries !== state.id || entry.trackId !== state.trackId ||
      entry.vehicle !== state.vehicle || entry.mode !== meetingMode(state) || preset.qualifyingSeries !== state.id ||
      preset.mode !== meetingMode(state) || meetingMode(state) === "solo" && !preset.managedSolo) {
    fail(409, "此场次与当前排位赛事不一致。");
  }
  if (entry.results?.final !== true) return state;
  if (!["practice", "qualifying"].includes(entry.sessionType)) {
    if (state.raceId && state.raceId === entry.raceId) return state;
    if (qualifyingNext(state) !== "race" || preset.sessionType !== "race" || !qualifyingIdPattern.test(entry.raceId ?? "") ||
        entry.results.id !== entry.raceId) fail(409, "本届正赛的赛果与发车表不符。");
    return { ...state, raceId: entry.raceId, raceArchive: copy(entry), revision: state.revision + 1 };
  }
  const stage = entry.segment, scope = timedScope(state, stage);
  if (scope?.sealed && scope.sealed.raceId === entry.raceId) return state;
  if (!scope || qualifyingNext(state) !== stage || preset.segment !== stage ||
      preset.sessionType !== entry.sessionType || entry.sessionType !== scope.seriesType) {
    fail(409, "当前赛事的节次顺序已变化。");
  }
  const rows = stageResult(stage, entry, scope.seriesType === "practice" ? null : admits(state, stage));
  if (rows.length > scope.capacity) fail(409, "该节成绩超出设置容量。");
  const wet = ["light_rain", "heavy_rain", "drying"].includes(preset.conditions?.weather);
  const archive = copy(entry);
  for (const row of archive.results.rows) {
    if (state.practiceOffences.some(offence => offence.raceId === entry.raceId && offence.entrantId === row.entrantId)) {
      row.practiceGridDrop = 5;
    }
  }
  return { ...state, revision: state.revision + 1, [scope.key]: { ...state[scope.key],
    [stage]: { raceId: entry.raceId, segment: stage, rows, wet, archive } },
    practiceOffences: state.practiceOffences.filter(offence => offence.segment !== stage ||
      offence.raceId === entry.raceId && archive.results.rows.some(row => row.entrantId === offence.entrantId)) };
}

const countsForGrid = (state, offence) => timedScope(state, offence.segment)?.sealed?.raceId === offence.raceId;

/** Retain the original practice-only API name and list key for existing deployments and stored ledgers. */
export function recordPracticeOffence(state, preset, input = {}) {
  const stage = preset?.segment, { raceId, entrantId, at } = input;
  const scope = timedScope(state, stage), sealed = scope?.sealed;
  const archivedDriver = sealed?.archive.results.rows.some(row => row.entrantId === entrantId);
  if (!scope || state.abandoned || state.raceId || (state.locked && stage !== finalQualifyingStage(state)) ||
      preset?.sessionType !== scope.seriesType || preset.mode !== meetingMode(state) || meetingMode(state) === "solo" && !preset.managedSolo ||
      state.id !== preset.qualifyingSeries || state.trackId !== preset.trackId || state.vehicle !== preset.vehicle ||
      !qualifyingIdPattern.test(raceId ?? "") ||
      !entrantIdPattern.test(entrantId ?? "") || !Number.isFinite(at) || at < 0 ||
      (sealed ? sealed.raceId !== raceId || !archivedDriver : qualifyingNext(state) !== stage)) {
    fail(409, "计时场次追加罚退与当前赛事或车手不符。");
  }
  const existing = state.practiceOffences.filter(offence => offence.segment !== stage || offence.raceId === raceId);
  if (existing.some(offence => offence.raceId === raceId && offence.entrantId === entrantId)) return state;
  if (existing.filter(offence => offence.raceId === raceId).length >= scope.capacity) fail(409, "本节罚退人数超出容量。");
  const next = { ...state, revision: state.revision + 1, practiceOffences: [...existing, {
    raceId, segment: stage, entrantId, at, places: 5, name: clean(input.name, 25), code: clean(input.code, 10),
  }] };
  if (sealed) {
    const archive = copy(sealed.archive);
    archive.results.rows.find(row => row.entrantId === entrantId).practiceGridDrop = 5;
    if (input.audit) archive.log = [...(archive.log ?? []), copy(input.audit)].slice(-96);
    next[scope.key] = { ...state[scope.key], [stage]: { ...sealed, archive } };
  }
  if (next.locked) next.locked = makeGrid(qualifyingClassification(next));
  return next;
}

function normalized(row, state, segment, status, position) {
  const adjustment = state.adjustments[row.id];
  const manualGridDrop = adjustment?.places ?? 0;
  const automaticGridDrop = state.practiceOffences
    .filter(offence => offence.entrantId === row.id && countsForGrid(state, offence))
    .reduce((sum, offence) => sum + offence.places, 0);
  return { id: row.id, name: row.name, code: row.code, ...(validCarNumber(row.carNumber) && { carNumber: row.carNumber }), position, bestLapMs: row.bestLapMs, status, segment,
    manualGridDrop, automaticGridDrop, gridDrop: manualGridDrop + automaticGridDrop,
    allowed: status === "classified" || adjustment?.allowed === true };
}

export function qualifyingClassification(state) {
  if (!state?.segments.Q1) return [];
  const q1 = state.segments.Q1, quickest = q1.rows.find(row => row.bestLapMs !== null)?.bestLapMs ?? null;
  const stages = plannedQualifying(state);
  const transferred = new Set(stages.includes("Q2") ? admits(state, "Q2").map(row => row.id) : []);
  const excluded = new Map();
  for (const stage of stages) {
    for (const row of state.segments[stage]?.rows ?? []) {
      if (row.dq) excluded.set(row.id, { status: "dq", segment: stage });
    }
  }
  const seen = new Set(), listed = [];
  for (const stage of [...stages].reverse()) {
    for (const row of state.segments[stage]?.rows ?? []) {
      if (seen.has(row.id) || excluded.has(row.id)) continue;
      seen.add(row.id);
      if (stage === "Q1" && row.bestLapMs === null) {
        excluded.set(row.id, { status: "no-time", segment: stage });
      } else if (stage === "Q1" && !transferred.has(row.id) && !q1.wet && quickest !== null &&
          row.bestLapMs * 100 > quickest * 107) {
        excluded.set(row.id, { status: "over-107", segment: stage });
      } else listed.push(normalized(row, state, stage, "classified", listed.length + 1));
    }
  }
  const excludedRows = q1.rows.filter(row => excluded.has(row.id));
  const groups = [excludedRows.filter(row => excluded.get(row.id).status !== "dq"),
    excludedRows.filter(row => excluded.get(row.id).status === "dq")];
  const latestPractice = [...state.practiceSegments].reverse().map(stage => state.practices[stage]?.rows)
    .filter(Boolean).map(rows => new Map(rows.map((row, index) => [row.id, index])));
  // Use the last shared timed practice. If none was available, the corresponding Q1 order stays deterministic.
  const unclassified = groups.flatMap(rows => {
    const common = latestPractice.find(order => rows.every(row => order.has(row.id)));
    return common ? rows.sort((a, b) => common.get(a.id) - common.get(b.id)) : rows;
  })
    .map(row => {
      const { status, segment } = excluded.get(row.id);
      const result = state.segments[segment].rows.find(driver => driver.id === row.id);
      return normalized(result ?? row, state, segment, status, null);
    });
  return [...listed, ...unclassified];
}

/** B2.5.4 temporary positions, gaps occupied by unpenalised drivers, then the back-of-grid groups. */
export function makeGrid(classification) {
  const temporary = new Map(), classified = classification.filter(row => row.status === "classified");
  const dropped = classified.filter(row => row.gridDrop > 0 && row.gridDrop <= 15)
    .map(row => ({ row, intended: row.position + row.gridDrop }))
    .sort((a, b) => b.intended - a.intended || b.row.position - a.row.position);
  for (const { row, intended } of dropped) {
    let place = intended;
    while (temporary.has(place)) place--;
    temporary.set(place, row);
  }
  let next = 1;
  for (const row of classified.filter(row => !row.gridDrop)) {
    while (temporary.has(next)) next++;
    temporary.set(next, row);
  }
  return [...[...temporary].sort(([a], [b]) => a - b).map(([, row]) => row),
    ...classified.filter(row => row.gridDrop > 15),
    ...classification.filter(row => row.status !== "classified" && row.allowed)]
    .map((row, index) => ({ ...row, gridPosition: index + 1 }));
}

export function editQualifying(state, input) {
  if (!state || state.id !== input.qualifyingId || state.revision !== input.qualifyingRevision) {
    fail(409, "排位赛事已变化，请刷新后再试。");
  }
  if (input.action === "qualifying-abandon" && !state.abandoned && !state.raceId) {
    return { ...state, abandoned: true, revision: state.revision + 1 };
  }
  if (input.action === "qualifying-shorten") {
    const last = shortQualifyingStage(state);
    if (!last || input.segment !== last) fail(409, "请在本节结算后、下一节开始前结束排位。");
    const qualifyingRounds = qualifyingSegments.indexOf(last) + 1;
    const capacity = Object.fromEntries(qualifyingSegments.slice(0, qualifyingRounds).map(stage =>
      [stageKey(stage), state.capacity[stageKey(stage)]]));
    return { ...state, qualifyingRounds, capacity, revision: state.revision + 1 };
  }
  if (qualifyingNext(state) !== "grid") fail(409, "排位结算后、发车表锁定前可调整发车顺位。");
  const classification = qualifyingClassification(state);
  if (input.action === "qualifying-lock") {
    const grid = makeGrid(classification);
    if (grid.length < 2) fail(400, "发车表至少需要两位可参赛车手。");
    return { ...state, locked: grid, revision: state.revision + 1 };
  }
  const row = classification.find(row => row.id === input.entrantId);
  if (!row) fail(400, "请选择本届排位赛事中的车手。");
  const adjustment = { ...state.adjustments[row.id] };
  if (input.action === "qualifying-penalty" && row.status === "classified" && integer(input.places, 0, 99)) {
    adjustment.places = input.places;
  } else if (input.action === "qualifying-allow" && row.status !== "classified" && typeof input.allowed === "boolean") {
    adjustment.allowed = input.allowed;
  } else fail(400, "发车罚退仅适用于已分类车手。未分类车手须由裁判决定是否准许发车。");
  return { ...state, revision: state.revision + 1, adjustments: { ...state.adjustments, [row.id]: adjustment } };
}

export function describeQualifying(state) {
  if (!state) return null;
  const classification = qualifyingClassification(state);
  const planned = plannedQualifying(state), last = planned.at(-1);
  const stages = (entries, qualification) => Object.fromEntries(Object.entries(entries).map(([stage, value]) => [stage, {
    raceId: value.raceId, segment: stage,
    rows: value.rows.map((row, i) => ({ ...normalized(row, state, stage,
      row.dq ? "dq" : row.bestLapMs === null ? "no-time" : "classified", row.dq ? null : i + 1),
      attempt: row.attempt, ...(qualification && stage !== last && {
        advanced: admits(state, qualifyingSegments[qualifyingSegments.indexOf(stage) + 1] ?? "Q1")?.some(d => d.id === row.id) ?? false,
      }) })),
  }]));
  const practiceOffences = state.practiceOffences.map(offence => {
    const scope = timedScope(state, offence.segment);
    const classified = scope?.sealed?.rows.find(row => row.id === offence.entrantId);
    return { ...offence, name: classified?.name ?? offence.name, code: classified?.code ?? offence.code,
      sessionType: scope.seriesType, applied: countsForGrid(state, offence) };
  });
  return { id: state.id, revision: state.revision, name: state.name, trackId: state.trackId, vehicle: state.vehicle,
    ...(managedMeeting(state) && { mode: state.mode }),
    capacity: { ...state.capacity }, qualifyingStages: planned, canEndAfter: shortQualifyingStage(state),
    nextStage: qualifyingNext(state), practiceSegments: [...state.practiceSegments], practiceOffences,
    practices: stages(state.practices, false), segments: stages(state.segments, true), classification,
    raceId: state.raceId, abandoned: state.abandoned,
    grid: state.locked ? copy(state.locked) : state.segments[last] ? makeGrid(classification) : [], locked: Boolean(state.locked) };
}

export function loadQualifying(value) {
  if (!value || value.version !== 1 || !qualifyingIdPattern.test(value.id ?? "") ||
      !integer(value.revision, 1, Number.MAX_SAFE_INTEGER) || typeof value.abandoned !== "boolean" ||
      !value.segments || !value.adjustments) throw Error("Invalid saved qualifying series");
  value = { practiceSegments: [], practices: {}, practiceOffences: [], ...value };
  const configuration = setup(value);
  value.qualifyingRounds = configuration.qualifyingRounds;
  if (managedMeeting(value) && (!Array.isArray(value.drillSkills) || value.drillSkills.length !== value.capacity.q1 ||
      value.drillSkills.some(n => !integer(n, value.mode === "solo" ? 0 : 80, 100)))) throw Error("Invalid saved AI driver skills");
  const planned = plannedQualifying(value);
  if (Object.keys(value.segments).some(stage => !planned.includes(stage))) throw Error("Invalid saved qualifying stage");
  const maxOffences = value.capacity.q1 * value.practiceSegments.length +
    planned.reduce((sum, stage) => sum + value.capacity[stageKey(stage)], 0);
  if (!value.practices || typeof value.practices !== "object" ||
      Object.keys(value.practices).some(stage => !value.practiceSegments.includes(stage)) ||
      !Array.isArray(value.practiceOffences) || value.practiceOffences.length > maxOffences ||
      new Set(value.practiceOffences.map(row => row.segment + ":" + row.raceId + ":" + row.entrantId)).size !== value.practiceOffences.length ||
      value.practiceOffences.some(row => {
        const scope = timedScope(value, row.segment), sealed = scope?.sealed;
        return !scope || !qualifyingIdPattern.test(row.raceId ?? "") || !entrantIdPattern.test(row.entrantId ?? "") ||
          !Number.isFinite(row.at) || row.at < 0 || row.places !== 5 || typeof row.name !== "string" || typeof row.code !== "string" ||
          (sealed && (sealed.raceId !== row.raceId || !sealed.archive.results.rows.some(driver => driver.entrantId === row.entrantId)));
      })) {
    throw Error("Invalid saved timed-session records");
  }
  let priorMissing = false;
  for (const stage of [...value.practiceSegments, ...planned]) {
    const practice = value.practiceSegments.includes(stage);
    const segment = value[practice ? "practices" : "segments"][stage];
    if (!segment) { priorMissing = true; continue; }
    const ids = new Set(segment.rows?.map?.(row => row.id));
    const eligible = practice ? null : admits(value, stage);
    if (priorMissing || segment.segment !== stage || !qualifyingIdPattern.test(segment.raceId ?? "") ||
        !Array.isArray(segment.rows) || segment.rows.length > value.capacity[practice ? "q1" : stageKey(stage)] || typeof segment.wet !== "boolean" ||
        ids.size !== segment.rows.length || (eligible && (eligible.length !== ids.size || eligible.some(row => !ids.has(row.id)))) ||
        segment.rows.some(row => !entrantIdPattern.test(row.id ?? "") || !clean(row.name, 25) || !clean(row.code, 10) ||
          !(row.bestLapMs === null || integer(row.bestLapMs, 1, 10_800_000)) ||
          !(row.bestLapAt === null || Number.isFinite(row.bestLapAt) && row.bestLapAt >= 0) ||
          typeof row.dq !== "boolean" || !Object.hasOwn(attemptRanks, row.attempt) || !integer(row.order, 0, 23)) ||
        segment.archive?.raceId !== segment.raceId || segment.archive?.qualifyingSeries !== value.id) {
      throw Error("Invalid saved qualifying segment");
    }
  }
  if (value.locked !== null) {
    if (!value.segments[finalQualifyingStage(value)] || !Array.isArray(value.locked)) throw Error("Invalid saved starting grid");
    const previousGrid = value.locked.map(row => Object.hasOwn(row, "manualGridDrop") ? row :
      { ...row, manualGridDrop: row.gridDrop, automaticGridDrop: 0 });
    value.locked = makeGrid(qualifyingClassification(value));
    if (!isDeepStrictEqual(value.locked, previousGrid)) throw Error("Invalid saved starting grid");
  }
  if (value.raceId !== null && (!value.locked || !qualifyingIdPattern.test(value.raceId ?? "") ||
      value.raceArchive?.raceId !== value.raceId || value.raceArchive?.qualifyingSeries !== value.id)) {
    throw Error("Invalid saved race classification");
  }
  return value;
}
