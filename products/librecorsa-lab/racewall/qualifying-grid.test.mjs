import assert from "node:assert/strict";
import { test } from "node:test";
import { describeQualifying, editQualifying, loadQualifying, makeGrid, makeQualifying, qualifyingClassification,
  qualifyingEntrant, qualifyingNext, qualifyingPlan, recordPracticeOffence, recordQualifying, validateQualifyingPreset } from "./qualifying-grid.mjs";

const id = "s3riesabcdef_123", trackId = "rwanda_official", vehicle = "lc26";
const config = { name: "赛季测试", trackId, vehicle, capacity: { q1: 8, q2: 5, q3: 3 }, practiceSegments: [] };
const preset = (stage, weather = "clear") => ({
  qualifyingSeries: id, mode: "multiplayer", trackId, vehicle, conditions: { weather },
  sessionType: stage === "race" ? "race" : stage.startsWith("FP") ? "practice" : "qualifying", segment: stage === "race" ? null : stage,
});
const raceId = stage => `${stage}-sealed`.padEnd(16, "0");
const drivers = [..."ABCDEFGHIJKLMN"].map((name, index) => ({
  id: "peer_" + name.repeat(5), key: String(index + 1).padStart(36, "0"), name,
}));
const entrant = name => qualifyingEntrant(drivers.find(driver => driver.name === name), preset("Q1"));
const result = (name, bestLapMs, bestLapAt, attempt, dq = false) =>
  ({ entrantId: entrant(name), name, code: name, bestLapMs, bestLapAt, attempt, dq });
const entry = (stage, rows) => ({
  ...preset(stage), raceId: raceId(stage),
  results: { id: raceId(stage), sessionType: preset(stage).sessionType, segment: stage, rows, final: true },
});
const seal = (state, stage, rows, weather) => recordQualifying(state, entry(stage, rows), preset(stage, weather));
const edit = (state, action, body = {}) => editQualifying(state,
  { action: "qualifying-" + action, qualifyingId: state.id, qualifyingRevision: state.revision, ...body });
const q1 = [
  result("A", 60_000, 75_000, "flying"), result("B", 60_000, 70_000, "flying"),
  result("C", 60_999, 72_000, "flying"), result("D", 61_000, 74_000, "flying"),
  result("E", 61_005, 75_000, "flying"), result("F", 67_000, 76_000, "flying"),
  result("G", null, null, "flying"), result("H", 1, 100_000, "flying", true),
];
const q2 = [
  result("A", 68_000, 71_000, "flying"), result("B", 65_000, 80_000, "flying"),
  result("C", null, null, "flying"), result("D", null, null, "out"),
  // E missed Q2 and must stay in the Q2 eliminated block, behind D.
];
const q3 = [result("A", null, null, "pit"), result("B", 70_000, 88_000, "flying"),
  result("C", null, null, "out")];
const full = () => seal(seal(seal(makeQualifying(config, id), "Q1", q1), "Q2", q2), "Q3", q3);

test("one timed segment creates a starting grid, retaining dry limits and disqualifications", () => {
  const state = seal(makeQualifying({ ...config, qualifyingRounds: 1, capacity: {q1:8} },id),"Q1",q1);
  const exposed = describeQualifying(state);
  assert.deepEqual(exposed.qualifyingStages,["Q1"]);
  assert.equal(exposed.nextStage,"grid");
  assert(exposed.segments.Q1.rows.every(x=>!Object.hasOwn(x,"advanced")));
  assert.deepEqual(exposed.grid.map(r=>r.name),["B","A","C","D","E"]);
  assert.equal(exposed.classification.find(r=>r.name==="F").status,"over-107");
  assert.throws(()=>validateQualifyingPreset(state,preset("Q2")), {status:409});
  assert.deepEqual(loadQualifying(edit(state,"lock")).locked,exposed.grid);
  assert.doesNotThrow(()=>makeQualifying({...config,qualifyingRounds:1,capacity:{q1:2}},id));
});

test("two segments retain Q1 eliminations and use Q2 order for its participants", () => {
  const state = seal(seal(makeQualifying({...config,qualifyingRounds:2,capacity:{q1:8,q2:5}},id),"Q1",q1),"Q2",q2);
  const view=describeQualifying(state);
  assert.equal(view.nextStage,"grid");
  assert.equal(view.canEndAfter,null);
  assert.deepEqual(view.grid.map(r=>[r.name,r.segment]), ["B","A","C","D","E"].map(name=>[name,"Q2"]));
  assert.equal(qualifyingPlan(state,preset("Q3")).complete,true);
  assert.deepEqual(loadQualifying(edit(state,"lock")).locked,view.grid);
});

test("shortening honors selected last stage and can still apply its cooldown penalties", () => {
  const state=seal(makeQualifying(config,id),"Q1",q1);
  assert.equal(describeQualifying(state).canEndAfter,"Q1");
  assert.throws(()=>edit(state,"shorten",{segment:"Q2"}),{status:409});
  const shortened=edit(state,"shorten",{segment:"Q1"});
  const locked=edit(shortened,"lock");
  const penalized=recordPracticeOffence(locked,preset("Q1"),{raceId:raceId("Q1"),entrantId:entrant("B"),at:42});
  assert.equal(penalized.locked.find(r=>r.name==="B").gridDrop,5);
  assert.equal(loadQualifying(penalized).qualifyingRounds,1);
  assert.deepEqual(Object.keys(penalized.segments),["Q1"]);
  const old=full(); delete old.qualifyingRounds;
  assert.equal(loadQualifying(old).qualifyingRounds,3);
});

test("browser entry uses the original credential, not nickname or display code", () => {
  const driver = drivers[0], original = entrant("A");
  assert.equal(qualifyingEntrant({ ...driver, name: "New name", code: "AAA" }, preset("Q2")), original);
  assert.notEqual(qualifyingEntrant({ ...drivers[1], name: driver.name }, preset("Q1")), original);
  assert.notEqual(qualifyingEntrant(driver, { qualifyingSeries: "AnotherMeeting00" }), original);
  assert.equal(qualifyingEntrant({ ...driver, key: "not-secret" }, preset("Q1")), null);
});

test("new stage whitelist and capacity come only from the scoped preceding official result", () => {
  let state = makeQualifying(config, id);
  assert.deepEqual(qualifyingPlan(state, preset("Q1")), { stage: "Q1", entrants: null, capacity: 8, complete: false });
  assert.equal(qualifyingPlan(state, { ...preset("Q1"), qualifyingSeries: null }), null);
  assert.throws(() => validateQualifyingPreset(state, preset("Q2")), /节次/);
  assert.throws(() => seal(state, "Q2", q2), /节次/);
  assert.throws(() => validateQualifyingPreset(state, { ...preset("Q1"), trackId: "rwanda_official_short" }), /赛道/);
  assert.throws(() => seal(state, "Q1", [q1[0], q1[0]]), /重复/);
  const pre = entry("Q1", q1);
  assert.equal(recordQualifying(state, { ...pre, results: { ...pre.results, final: false } }, preset("Q1")), state);
  state = seal(state, "Q1", q1);
  assert.equal(seal(state, "Q1", q1), state, "sealed result is idempotent");
  assert.equal(qualifyingPlan(state, preset("Q1")).complete, true);
  const stage2 = qualifyingPlan(state, preset("Q2"));
  assert.deepEqual(stage2.entrants, [..."BACDE"].map(entrant));
  assert.equal(stage2.capacity, 5);
  assert.throws(() => seal(state, "Q2", [result("F", 55_000, 70_000, "flying")]), /未晋级/);
  state = seal(state, "Q2", q2);
  assert.deepEqual(qualifyingPlan(state, preset("Q3")).entrants, [..."BAC"].map(entrant));
  assert.equal(describeQualifying(state).segments.Q2.rows.at(-1).name, "E");
  assert.equal(describeQualifying(state).segments.Q2.rows.at(-1).attempt, "pit");
});

test("eliminated blocks use own stage times, with no-time categories, dry 107%, and DSQ separated", () => {
  const state = full();
  assert.equal(qualifyingNext(state), "grid");
  assert.deepEqual(qualifyingClassification(state).map(row => [row.name, row.segment, row.bestLapMs, row.status]), [
    ["B", "Q3", 70_000, "classified"], ["C", "Q3", null, "classified"], ["A", "Q3", null, "classified"],
    ["D", "Q2", null, "classified"], ["E", "Q2", null, "classified"],
    ["F", "Q1", 67_000, "over-107"], ["G", "Q1", null, "no-time"], ["H", "Q1", null, "dq"],
  ]);
  assert.deepEqual(qualifyingClassification(seal(makeQualifying(config, id), "Q1", q1, "light_rain")).map(row => row.status),
    ["classified", "classified", "classified", "classified", "classified", "classified", "no-time", "dq"]);
  const noAdvancementForDQ = seal(seal(makeQualifying(config, id), "Q1", q1), "Q2",
    [...q2.slice(0, 1), result("B", 65_000, 80_000, "flying", true), ...q2.slice(2)]);
  assert(!qualifyingPlan(noAdvancementForDQ, preset("Q3")).entrants.includes(entrant("B")));
  assert.equal(qualifyingClassification(noAdvancementForDQ).at(-1).status, "dq");
});

test("grid penalties, approvals, and durable lock cannot alter the original classification", () => {
  let state = full();
  state = edit(state, "penalty", { entrantId: entrant("B"), places: 3 });
  state = edit(state, "penalty", { entrantId: entrant("C"), places: 2 });
  state = edit(state, "penalty", { entrantId: entrant("E"), places: 16 });
  state = edit(state, "allow", { entrantId: entrant("G"), allowed: true });
  assert.throws(() => edit(state, "penalty", { entrantId: entrant("F"), places: 10 }), /已分类/);
  assert.throws(() => edit(state, "lock", { qualifyingRevision: state.revision - 1 }), /刷新/);
  assert.deepEqual(makeGrid(qualifyingClassification(state)).map(row => row.name), [..."ADBCEG"]);
  assert.deepEqual(describeQualifying(state).classification.map(row => row.name), [..."BCA DEFGH"].filter(n => n !== " "));
  state = edit(state, "lock");
  assert( describeQualifying(state).locked);
  assert.deepEqual(qualifyingPlan(state, preset("race")).entrants, [..."ADBCEG"].map(entrant));
  assert.throws(() => edit(state, "allow", { entrantId: entrant("F"), allowed: true }), /锁定/);
  const loaded = loadQualifying(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(describeQualifying(loaded), describeQualifying(state));
  assert.throws(() => loadQualifying({ ...state, locked: [{ ...state.locked[0], gridPosition: 2 }, ...state.locked.slice(1)] }), /Invalid saved starting grid/);
  state = seal(loaded, "race", []);
  assert.equal(qualifyingNext(state), "complete");
  assert.equal(qualifyingPlan(state, preset("race")).complete, true);
  assert.equal(state.raceArchive.raceId, raceId("race"));
});

test("opt-in capacity defaults, including support for a 24-driver field", () => {
  const factory = makeQualifying({ name: config.name, trackId, vehicle }, id);
  assert.deepEqual(factory.capacity, { q1: 22, q2: 16, q3: 10 });
  assert.deepEqual(factory.practiceSegments, ["FP1"]);
  assert.throws(() => makeQualifying({ ...config, practiceSegments: ["FP2", "FP1"] }, id), /顺序/);
  assert.throws(() => makeQualifying({ ...config, practiceSegments: ["FP1", "FP1"] }, id), /重复/);
  assert.deepEqual(makeQualifying({ ...config, capacity: { q1: 24, q2: 18, q3: 10 } }, id).capacity, { q1: 24, q2: 18, q3: 10 });
  assert.throws(() => makeQualifying({ ...config, capacity: { q1: 24, q2: 9, q3: 12 } }, id), /容量/);
});

test("FP penalties deduplicate per driver per physical session, remain scoped, and stack with manual penalties", () => {
  let state = makeQualifying({ ...config, practiceSegments: ["FP1", "FP3"] }, id);
  assert.equal(qualifyingNext(state), "FP1");
  assert.deepEqual(qualifyingPlan(state, preset("FP1")), { stage: "FP1", entrants: null, capacity: 8, complete: false });
  assert.throws(() => validateQualifyingPreset(state, preset("Q1")), /节次/);
  const offence = (stage, name, override = {}) => ({ raceId: raceId(stage), entrantId: entrant(name), name,
    code: name, at: 42, ...override });
  const insert = (stage, name, override) => recordPracticeOffence(state, preset(stage), offence(stage, name, override));
  assert.throws(() => insert("FP3", "B"), /不符/);
  state = insert("FP1", "B");
  assert.equal(insert("FP1", "B", { at: 43 }), state);
  assert.equal(describeQualifying(state).practiceOffences[0].applied, false);
  const practice = [result("B", 62_000, 90_000, "flying"), result("G", 66_000, 92_000, "flying"),
    result("F", 68_000, 95_000, "flying")];
  state = seal(state, "FP1", practice);
  assert.equal(describeQualifying(state).practiceOffences[0].applied, true);
  assert.equal(qualifyingNext(state), "FP3");
  state = insert("FP1", "G");
  assert.equal(describeQualifying(state).practiceOffences.at(-1).applied, true, "cooldown after seal can still record a first offence");
  assert.throws(() => insert("FP1", "E"), /不符/);
  assert.throws(() => insert("FP1", "G", { raceId: "stale_race_abcde" }), /不符/);
  state = insert("FP3", "B");
  // An unsealed rebuild of the same FP stage must not attach an earlier attempt to the replacement archive.
  state = insert("FP3", "B", { raceId: "reset_race_abcde" });
  state = seal(state, "FP3", [practice[0]]);
  assert.equal(qualifyingNext(state), "Q1");
  assert.equal(describeQualifying(state).practiceOffences.length, 2);
  assert.deepEqual(Object.keys(describeQualifying(state).practices), ["FP1", "FP3"]);
  state = seal(seal(seal(state, "Q1", q1), "Q2", q2), "Q3", q3);
  assert.deepEqual(qualifyingClassification(state).slice(-3).map(row => row.name), ["G", "F", "H"],
    "latest shared practice ranks unclassified drivers in the same group");
  state = edit(state, "penalty", { entrantId: entrant("B"), places: 3 });
  let driver = qualifyingClassification(state).find(row => row.name === "B");
  assert.deepEqual([driver.manualGridDrop, driver.automaticGridDrop, driver.gridDrop], [3, 5, 8]);
  state = edit(state, "lock");
  assert.throws(() => insert("FP1", "F"), /不符/);
  state = loadQualifying(JSON.parse(JSON.stringify(state)));
  driver = describeQualifying(state).grid.find(row => row.name === "B");
  assert.equal(driver.gridDrop, 8);
});

test("pre-FP meeting archives retain their locked grid and stay Q1-first", () => {
  const state = edit(full(), "lock");
  for (const prop of ["practiceSegments", "practices", "practiceOffences"]) delete state[prop];
  for (const row of state.locked) {
    delete row.manualGridDrop;
    delete row.automaticGridDrop;
  }
  const restored = loadQualifying(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored.practiceSegments, []);
  assert.equal(qualifyingNext(restored), "race");
  assert.deepEqual(restored.locked.map(row => row.name), [..."BCADE"]);
});

test("Q1–Q3 crossings each earn five places once, added to practice and manual placements", () => {
  let state = makeQualifying({ ...config, practiceSegments: ["FP1"] }, id);
  const impose = (stage, name = "B", override = {}) => recordPracticeOffence(state, preset(stage),
    { raceId: raceId(stage), entrantId: entrant(name), at: 100, ...override });
  state = impose("FP1");
  state = seal(state, "FP1", [q1[1]]);
  assert.throws(() => impose("Q2"), /不符/);
  state = impose("Q1");
  assert.equal(impose("Q1", "B", { at: 105 }), state);
  assert.equal(describeQualifying(state).practiceOffences.at(-1).applied, false);
  assert.equal(describeQualifying(state).practiceOffences.at(-1).sessionType, "qualifying");
  state = seal(state, "Q1", q1);
  assert.equal(describeQualifying(state).practiceOffences.at(-1).applied, true);
  assert.equal(state.segments.Q1.archive.results.rows.find(driver => driver.name === "B").practiceGridDrop, 5);
  state = seal(state, "Q2", q2);
  assert.throws(() => impose("Q2", "E"), /不符/, "an absent qualified entry has no observed crossing");
  assert.throws(() => impose("Q2", "B", { raceId: "wrong_race_abcde" }), /不符/);
  state = impose("Q2");
  assert.equal(impose("Q2"), state);
  state = seal(state, "Q3", q3);
  state = impose("Q3");
  state = edit(state, "penalty", { entrantId: entrant("B"), places: 3 });
  state = edit(state, "lock");
  const dto = describeQualifying(loadQualifying(JSON.parse(JSON.stringify(state))));
  assert.deepEqual(dto.practiceOffences.map(row => [row.segment, row.sessionType, row.places]), [
    ["FP1", "practice", 5], ["Q1", "qualifying", 5], ["Q2", "qualifying", 5], ["Q3", "qualifying", 5],
  ]);
  const driver = dto.grid.find(row => row.name === "B");
  assert.deepEqual([driver.manualGridDrop, driver.automaticGridDrop, driver.gridDrop], [3, 20, 23]);
  assert.equal(dto.classification[0].name, "B", "grid penalty cannot alter qualifying classification");
});

test("a real Q3 cooldown penalty refreshes an already locked grid and preserves it across restarts", () => {
  let state = edit(full(), "lock");
  const original = state;
  const impose = stage => recordPracticeOffence(state, preset(stage), { raceId: raceId(stage), entrantId: entrant("B"), at: 100 });
  assert.throws(() => impose("Q2"), /不符/);
  state = impose("Q3");
  assert.equal(impose("Q3"), state);
  assert.deepEqual(original.locked.map(row => row.name), [..."BCADE"]);
  assert.deepEqual(state.locked.map(row => row.name), [..."CADEB"]);
  const restored = loadQualifying(JSON.parse(JSON.stringify(state)));
  assert.equal(describeQualifying(restored).locked, true);
  assert.deepEqual(qualifyingPlan(restored, preset("race")).entrants, [..."CADEB"].map(entrant));
  state = seal(restored, "race", []);
  assert.throws(() => impose("Q3"), /不符/, "finished race grid is historical");
});

test("automatic race lobby admits provisional qualifiers without locking the grid", () => {
  const rule = { allowProvisionalRace: true }, race = preset("race");
  const beforeQ3 = seal(seal(makeQualifying(config, id), "Q1", q1), "Q2", q2);
  assert.deepEqual(qualifyingPlan(beforeQ3, race), { stage: "race", entrants: [], capacity: 0, locked: false, complete: true });
  assert.throws(() => validateQualifyingPreset(beforeQ3, race, rule), /节次/);

  const afterQ3 = seal(beforeQ3, "Q3", q3);
  const provisional = qualifyingPlan(afterQ3, race);
  assert.equal(qualifyingNext(afterQ3), "grid");
  assert.deepEqual(provisional, { stage: "race", entrants: [..."BCADE"].map(entrant), capacity: 5, locked: false, complete: false });
  assert.doesNotThrow(() => validateQualifyingPreset(afterQ3, race, rule));
  assert.throws(() => validateQualifyingPreset(afterQ3, race), /节次/, "manual publishing still needs a locked grid");
  assert.throws(() => validateQualifyingPreset(afterQ3, { ...race, vehicle: "lc25" }, rule), /赛车/);

  let reviewed = edit(afterQ3, "penalty", { entrantId: entrant("A"), places: 3 });
  reviewed = edit(reviewed, "allow", { entrantId: entrant("F"), allowed: true });
  assert.deepEqual(qualifyingPlan(reviewed, race).entrants, [..."BCDEAF"].map(entrant));
  reviewed = edit(reviewed, "allow", { entrantId: entrant("F"), allowed: false });
  assert.deepEqual(qualifyingPlan(reviewed, race).entrants, [..."BCDEA"].map(entrant));
  assert.deepEqual(provisional.entrants, [..."BCADE"].map(entrant), "already returned plans are unchanged");
  const locked = edit(reviewed, "lock");
  assert.equal(qualifyingNext(locked), "race");
  assert.deepEqual(qualifyingPlan(locked, race), {
    stage: "race", entrants: [..."BCDEA"].map(entrant), capacity: 5, locked: true, complete: false,
  });
  assert.doesNotThrow(() => validateQualifyingPreset(locked, race));
});

test("empty provisional race lobby stays available for steward review without a lockable grid", () => {
  const state = ["Q1", "Q2", "Q3"].reduce((last, stage) => seal(last, stage, []), makeQualifying(config, id));
  const plan = qualifyingPlan(state, preset("race"));
  assert.deepEqual(plan, { stage: "race", entrants: [], capacity: 0, locked: false, complete: false });
  assert.doesNotThrow(() => validateQualifyingPreset(state, preset("race"), { allowProvisionalRace: true }));
  assert.throws(() => edit(state, "lock"), /至少需要两位/);
});
