import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { prepareLC26 } from "../lc26.mjs";
import { prepareReference, selectWindows, quantiles } from "./reference-extract.mjs";

const sessionKey = 11392; // Austin qualifying, 2026
const drivers = [3, 12, 16, 63];
const topLaps = 3;
const output = path.resolve(process.argv.find((v, i) => i > 1 && !v.startsWith("--")) ?? "work/physics-ab/lc26-track-validation");
const cache = path.join(output, "source.json.gz");
const round = (n, digits = 3) => Number(n.toFixed(digits));
const sha256 = data => createHash("sha256").update(data).digest("hex");
const base = "https://api.openf1.org/v1/";

async function fromOpenF1(resource, filters = {}) {
  const url = new URL(resource, base);
  url.searchParams.set("session_key", sessionKey);
  for (const [key, value] of Object.entries(filters)) url.searchParams.set(key, value);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  assert(res.ok, "OpenF1: " + res.status + " " + url.pathname);
  const body = await res.json();
  assert(Array.isArray(body) && body.length > 0, "OpenF1 returned no data for " + url.pathname);
  return { url: String(url), body };
}

await mkdir(output, { recursive: true });
const snapshot = process.argv.includes("--offline") ? await readFile(cache) : null;
let source = snapshot ? JSON.parse(gunzipSync(snapshot)) : undefined;
if (!source) {
  source = { fetchedAt: new Date().toISOString(), sessions: await fromOpenF1("sessions"),
    weather: await fromOpenF1("weather"), drivers: await fromOpenF1("drivers"), entry: {} };
  for (const driver of drivers) {
    const laps = await fromOpenF1("laps", { driver_number: driver });
    const pick = laps.body.filter(l => l.is_pit_out_lap === false && typeof l.lap_duration === "number" && l.lap_duration > 60 &&
      l.lap_duration < 110 && Number.isFinite(Date.parse(l.date_start)))
      .toSorted((a, b) => a.lap_duration - b.lap_duration).slice(0, topLaps);
    assert.equal(pick.length, topLaps, "Fast timed laps: " + driver);
    const start = Math.min(...pick.map(l => Date.parse(l.date_start)));
    const end = Math.max(...pick.map(l => Date.parse(l.date_start) + l.lap_duration * 1000));
    // Pull only the time span covering the selected laps, not the entire event archive.
    const dateFilters = new URLSearchParams({ session_key: sessionKey, driver_number: driver });
    const url = new URL("car_data?" + dateFilters + "&date%3E=" + encodeURIComponent(new Date(start).toISOString()) +
      "&date%3C=" + encodeURIComponent(new Date(end).toISOString()), base);
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    assert(res.ok, "OpenF1 car_data: " + res.status + " " + driver);
    const body = await res.json();
    assert(Array.isArray(body) && body.length >= 200, "Sparse car telemetry: " + driver);
    source.entry[driver] = { laps: { url: laps.url, body: pick }, car: { url: String(url), body } };
  }
}
const raw = snapshot ?? gzipSync(JSON.stringify(source));
if (!snapshot) await writeFile(cache, raw);
const session = source.sessions.body[0];
assert.equal(session.session_key, sessionKey);
assert.equal(session.circuit_short_name, "Austin");
assert.equal(session.session_name, "Qualifying");
assert.equal(session.year, 2026);
assert(source.weather.body.length >= 25 && source.weather.body.every(v => v.rainfall === 0), "Session dry coverage");
const windows = [];
const lapSet = [];
for (const driver of drivers) {
  const record = source.entry[driver];
  const identity = source.drivers.body.find(d => d.driver_number === driver);
  assert(identity?.name_acronym);
  const trace = prepareReference(record.car.body, driver, sessionKey);
  for (const lap of record.laps.body) {
    assert.equal(lap.driver_number, driver);
    const list = selectWindows(trace, lap);
    assert(list.length > 0, "Lap lacks usable samples: " + driver + "/" + lap.lap_number);
    lapSet.push({ driver, code: identity.name_acronym, team: identity.team_name, lap: lap.lap_number, timeS: lap.lap_duration,
      usableBrake: list.filter(s => s.type === "brake").length, usableExit: list.filter(s => s.type === "exit").length });
    windows.push(...list);
  }
}

// Both midrange SOCs gave identical responses. Probe near-empty and full limits as distinct operating states.
const states = { exit: [.01, .25, .8].map(charge => ({ brake: 0, charge })),
  brake: [.45, .70, 1].flatMap(brake => [.25, 1].map(charge => ({ brake, charge }))) };
const common = { startS: 90, offsetM: 0, steeringMode: "matched-rack", assistPreset: "pro", detail: true };
const variants = ["stock", "combined"];
const referenceCases = windows.flatMap((sample, i) => variants.flatMap(variant => states[sample.type].map((state, j) => ({
  ...common, id: "reference/" + i + "/" + variant + "/" + j, variant, ...state,
  speedMps: sample.speedKmh / 3.6, durationS: sample.durationS, initialGear: sample.gear,
  autoGearbox: sample.type === "brake", inputs: [{ t: 0, brake: state.brake, throttle: sample.type === "exit" ? 1 : 0, steer: 0 }],
}))));
const lc = await prepareLC26({});
for (const type of ["exit", "brake"]) {
  assert(windows.filter(s => s.type === type).length >= 10 &&
    new Set(windows.filter(s => s.type === type).map(s => s.driver)).size >= 3, "Insufficient " + type + " sample coverage");
}

const sims = lc.run(referenceCases);
const safetyFail = r => Object.values(r.safety).some(v => v > 0);
const fitted = new Map();
for (const r of sims.cases) {
  const [, i, variant, state] = r.id.split("/");
  const f0 = r.frames[0];
  const f1 = r.frames.at(-1);
  const ref = windows[+i];
  // The native fixture places the car along the road tangent; speedMps projects onto the horizontal plane.
  const initialMatch = Math.abs(f0.speedMps * 3.6 - ref.speedKmh) <= .25 && f0.gear === ref.gear;
  const intendedGear = (ref.type === "brake" || r.frames.every(f => f.gear === ref.gear));
  assert(initialMatch && intendedGear, "Native fixture did not hold initial condition: " + r.id);
  const g = (f1.speedMps - f0.speedMps) / f1.t / 9.80665;
  const scenarios = fitted.get(+i) ?? {};
  const byVariant = scenarios[variant] ?? [];
  byVariant.push({ ...states[ref.type][+state], deltaSpeedKmh: round((f1.speedMps - f0.speedMps) * 3.6),
    meanG: round(g), endGear: f1.gear, endRpm: round(f1.detail.rpm),
    peakDriveShaftKw: round(Math.max(0, ...r.frames.map(f => f.detail.mguKPowerW)) / 1000),
    peakRegenShaftKw: round(Math.max(0, ...r.frames.map(f => -f.detail.mguKPowerW)) / 1000),
    usable: !safetyFail(r), safety: r.safety });
  scenarios[variant] = byVariant;
  fitted.set(+i, scenarios);
}
const observations = windows.map((ref, i) => ({ ...ref, native: fitted.get(i) }));
const aggregate = Object.fromEntries(["exit", "brake"].map(type => {
  const rows = observations.filter(s => s.type === type);
  return [type, { windows: rows.length, observedDeltaKmh: quantiles(rows.map(r => r.deltaSpeedKmh)),
    observedMeanG: quantiles(rows.map(r => r.observedMeanG)),
    byGear: Object.fromEntries([...new Set(rows.map(r => r.gear))].sort().map(gear =>
      [gear, quantiles(rows.filter(r => r.gear === gear).map(r => r.deltaSpeedKmh))])),
    native: Object.fromEntries(variants.map(variant => {
      const available = rows.map(r => ({ observed: r.deltaSpeedKmh, runs: r.native[variant].filter(s => s.usable) }))
        .filter(r => r.runs.length === states[type].length);
      assert(available.length >= 10, "Too few safe native fixtures: " + type + "/" + variant);
      return [variant, { usableWindows: available.length,
        atEachControlState: states[type].map((state, i) => ({ ...state,
          deltaKmh: quantiles(available.map(r => r.runs[i].deltaSpeedKmh)),
          errorKmh: quantiles(available.map(r => r.runs[i].deltaSpeedKmh - r.observed)) })),
        withinBracketingStatesCount: available.filter(r => {
          const d = r.runs.map(s => s.deltaSpeedKmh);
          // Allow one km/h for the source's whole-km/h input and output quantization.
          return Math.min(...d) - 1 <= r.observed && r.observed <= Math.max(...d) + 1;
        }).length }];
    })) }];
}));

const stintCases = ["soft", "medium", "hard"].map(compound => ({
  ...common, id: "stint/" + compound, variant: "combined", startS: 0, speedMps: 32, durationS: 690,
  aiPace: .75, sampleEvery: 50, compound, tyreStartC: 68, inputs: [{ t: 0, brake: 0, throttle: 0, steer: 0 }],
}));
const stints = lc.run(stintCases).cases.map(r => {
  assert(!safetyFail(r), r.id + ": fixture left the track");
  const start = r.frames[0];
  const end = r.frames.at(-1);
  const avg = a => round(a.reduce((n, x) => n + x, 0) / a.length);
  const laps = end.detail.lap - start.detail.lap;
  assert(laps >= 5, r.id + ": needs at least five complete laps");
  assert(r.frames.every(f => f.detail.tyreWear.every((wear, i) => wear >= start.detail.tyreWear[i] && wear <= 1)));
  return { compound: r.compound, durationS: end.t, laps,
    lapEnds: r.frames.filter((f, i) => i && f.detail.lap > r.frames[i - 1].detail.lap).map(f => ({
      atS: f.t, wearPct: round(avg(f.detail.tyreWear) * 100), coreC: avg(f.detail.coreTempC),
    })),
    endWearPct: round(avg(end.detail.tyreWear) * 100), endCoreC: avg(end.detail.coreTempC), safety: r.safety };
});
assert(stints[0].endWearPct > stints[1].endWearPct && stints[1].endWearPct > stints[2].endWearPct,
  "Dry compound wear order across extended stints");

const wakeCases = [null, ...[10, 20, 40, 160].flatMap(gapM => [0, 3].map(offsetM => ({ gapM, offsetM })))].map(wake => ({
  ...common, wake, id: wake ? "wake/" + wake.gapM + "/" + wake.offsetM : "wake/clean",
  variant: "combined", speedMps: 60, durationS: .6, inputs: [{ t: 0, brake: 0, throttle: .62, steer: 0 }],
}));
const wake = lc.run(wakeCases).cases.map((r, i) => {
  assert(!safetyFail(r), r.id + ": fixture left the track");
  const f = r.frames.at(-1);
  const dynamicScale = .5 * f.speedMps ** 2;
  return { id: r.id, gapM: wakeCases[i].wake?.gapM ?? null, lateralM: wakeCases[i].wake?.offsetM ?? null,
    endSpeedKmh: round(f.speedMps * 3.6), dragNormalized: round(f.dragN / dynamicScale, 5),
    downforceNormalized: round(f.downforceN / dynamicScale, 5),
    frontSharePct: round(100 * f.detail.aeroFrontN / f.downforceN) };
});
const w = (gapM, lateralM = 0) => wake.find(r => r.gapM === gapM && r.lateralM === lateralM);
assert(w(10).dragNormalized < w(20).dragNormalized && w(20).dragNormalized < w(40).dragNormalized);
assert(w(10).downforceNormalized < w(10, 3).downforceNormalized);
assert(w(10).frontSharePct < wake[0].frontSharePct);
for (const field of ["dragNormalized", "downforceNormalized", "frontSharePct", "endSpeedKmh"]) {
  assert.equal(w(160)[field], wake[0][field], "Outside wake range: " + field);
}

const result = {
  source: { manufacturerData: false, provider: "OpenF1", session: source.sessions.url, drivers: source.drivers.url,
    weather: source.weather.url, fetchedAt: source.fetchedAt, rawSha256: sha256(raw),
    rows: Object.fromEntries(drivers.map(d => [d, { lapUrl: source.entry[d].laps.url, carUrl: source.entry[d].car.url,
      retrievedSamples: source.entry[d].car.body.length }])), timeZone: "UTC" },
  limitations: ["The reference brake channel is binary.", "The throttle channel cannot reveal requested engine torque.",
    "Real gear and initial speed are matched. Tire temperature, usable battery energy, aero flap position, steering, mass, and brake pressures are unobserved.",
    "The RISE straight test cannot recreate cornering load, track slope, or driver inputs on Austin. These are envelopes for future tuning, not a calibration verdict.",
    "The dry stint and wake readings are from the game model, not real tire wear or real CFD."],
  lapSet, nativeCaseCount: referenceCases.length, track: sims.track, provenance: sims.provenance, aggregate,
  observations, stints, wake,
};
await writeFile(path.join(output, "validation.json"), JSON.stringify(result, null, 2) + "\n");
const fmt = (a, unit = "") => [a.p10, a.median, a.p90].map(v => v.toFixed(2)).join(" / ") + unit;
const table = [
  "# LC26 实车对照与赛道回归", "",
  "以 2026 美国站排位赛干地遥测为参考，取 4 名车手各 3 个最快完整计时圈。对齐初速和挡位，用 0.5 秒固定挡位窗口考察低速回油门后加速，用 0.6 秒窗口考察高速刹车。",
  "实车信号由 [OpenF1](https://openf1.org/docs/#car-data) 提供。选择区间采用油门、刹车、挡位和速度信号，未识别具体弯号。",
  "回放对照在 RISE 短版同一处直道进行，使用原版 LC26 与现版组合物理。", "",
  "| 阶段 | 实车窗口 | 实车速度变化 P10 / 中位 / P90 | 原版落入筛选区间 | 组合版落入筛选区间 |",
  "|---|---:|---:|---:|---:|",
  ...Object.entries(aggregate).map(([type, r]) => "| " + (type === "exit" ? "低速出弯回油门" : "高速刹车") +
    " | " + r.windows + " | " + fmt(r.observedDeltaKmh, " km/h") + " | " +
    r.native.stock.withinBracketingStatesCount + "/" + r.native.stock.usableWindows + " | " +
    r.native.combined.withinBracketingStatesCount + "/" + r.native.combined.usableWindows + " |"),
  "", "筛选区间按该模型用多组电量、刹车压力试跑得到的最小和最大响应并加 ±1 km/h 量化余量计算。加速对照 1%、25%、80% 的仿真荷电量，制动对照 25% 和 100% 荷电量的 45%、70%、100% 踏板需求。区间覆盖率仅用于识别需继续调查的片段。油门通道不能给出驱动扭矩，刹车是开关量。充电状态、转向、车身载荷及主动气动状态也无法观测。RISE 直道与 Austin 弯道的载荷有差异，不能依据这些结果直接改扭矩和制动力。",
  "", "## 加长干胎跑和尾流探针", "",
  "| 干胎 | 用时 | 完整圈 | 结束平均磨损 | 结束平均胎芯温度 |", "|---|---:|---:|---:|---:|",
  ...stints.map(r => "| " + r.compound + " | " + r.durationS + " 秒 | " + r.laps + " | " + r.endWearPct + "% | " + r.endCoreC + " °C |"),
  "", "尾流探针以 216 km/h 进入路线，测试车距 10、20、40、160 米及 3 米横向偏移。10 米正后方的阻力指标为 " +
    ((1 - w(10).dragNormalized / wake[0].dragNormalized) * 100).toFixed(1) + "% 降幅，前轴下压力占比从 " +
    wake[0].frontSharePct.toFixed(1) + "% 到 " + w(10).frontSharePct.toFixed(1) + "%。偏移后损失收窄，超出 130 米后恢复至净空。",
  "", "长段与尾流验证的是模型稳定性、胎种区分和定性响应。湿地制动另有独立模拟探针（wet-braking.mjs）。湿胎和侧风实车标定、方向盘实机仍未验证。",
  "", "逐窗口数据、实车来源摘要、原版与组合版的各档对照见同目录 validation.json。", "",
];
await writeFile(path.join(output, "report.md"), table.join("\n"));
console.log("LC26 track validation: " + JSON.stringify({ reference: Object.fromEntries(
  Object.entries(aggregate).map(([k, v]) => [k, [v.windows, v.observedDeltaKmh.median, v.native.combined.withinBracketingStatesCount]])),
  nativeCases: referenceCases.length, stints, wake }, null, 2));
