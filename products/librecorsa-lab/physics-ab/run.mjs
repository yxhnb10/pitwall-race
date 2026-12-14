import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cases as scripted } from "./cases.mjs";
import { makeControllerReplay } from "./controller-replay.mjs";
import { prepareLC26 } from "./lc26.mjs";
import { runSkidpad } from "./skidpad.mjs";

const repo = path.resolve(import.meta.dirname, "../../..");
const upstream = path.resolve(process.env.PITWALL_LC26_PORT ||
  path.join(repo, ".sites-runtime/librecorsa-study-20261127/port"));
const trackFile = path.join(upstream, "public/tracks/rwanda_official_short/track_data.json");
const workDir = path.resolve(process.env.PITWALL_PHYSICS_AB_WORK || path.join(repo, "work/physics-ab"));
const out = path.resolve(process.argv[2] || path.join(workDir, new Date().toISOString().replace(/[:.]/g, "-")));
const controllerPath = process.argv[3] && path.resolve(process.argv[3]);
const controller = controllerPath ? JSON.parse(await readFile(controllerPath, "utf8")) : null;
const controllerCase = controller && makeControllerReplay(controller);
if (controller && !controllerCase) throw Error("No usable change in the physical controller trace");
const cases = controllerCase ? [...scripted, controllerCase] : scripted;
const rawTrack = await readFile(trackFile);
const track = JSON.parse(rawTrack);
assert.equal(track.metadata.lengthMeters, 5340);
const sha = data => createHash("sha256").update(data).digest("hex");
const options = { trackFile, upstream, workDir, cases };
const prepared = await prepareLC26(options);
const lc = await prepared.run(cases);
function commandAt(input, t, key) {
  const i = input.findIndex(x => x.t > t);
  if (i < 1) return input.at(i < 0 ? -1 : 0)[key];
  const a = input[i - 1], b = input[i];
  return a[key] + (b[key] - a[key]) * (t - a.t) / (b.t - a.t);
}
const lockRad = (prepared.vehicle.lockDeg ?? prepared.vehicle.maxRoadWheelDeg ?? 19.2857) * Math.PI / 180;
const alignedCases = scripted.map(spec => {
  const measured = lc.cases.find(x => x.id === spec.id).frames;
  const steer = measured.map(f => ({ t: f.t, steer: Math.max(-1, Math.min(1, f.steerAngleRad / lockRad)) }));
  assert(steer.every(x => Number.isFinite(x.steer)));
  const times = [...new Set([...spec.inputs.map(x => x.t), ...measured.map(x => x.t)])].sort((a, b) => a - b);
  return { ...spec, id: spec.id + "-aligned", inputs: times.map(t => ({ t, steer: commandAt(steer, t, "steer"),
    throttle: commandAt(spec.inputs, t, "throttle"), brake: commandAt(spec.inputs, t, "brake") })) };
});
const candidate = await runSkidpad({ ...options, cases: [...cases, ...alignedCases], vehicle: prepared.vehicle,
  terrain: prepared.terrain, trackLocator: prepared.track });
const skid = { ...candidate, cases: candidate.cases.filter(x => !x.id.endsWith("-aligned")) };
const aligned = { ...candidate, cases: candidate.cases.filter(x => x.id.endsWith("-aligned")).map(x => ({
  ...x, id: x.id.replace(/-aligned$/, ""),
})) };
const names = ["LC26", "Skidpad 原映射", "Skidpad 对齐轮角"];
const engines = [lc, skid, aligned];
const metrics = ["speedMps", "accelLatMps2", "accelLongMps2", "yawRateRadS", "upMps", "rollRad"];
const fmt = (x, digits = 1) => Number.isFinite(x) ? x.toFixed(digits) : "—";
const mean = values => values.reduce((sum, n) => sum + n, 0) / values.length;
const stat = (rows, key, fn = values => Math.max(...values.map(Math.abs))) => {
  const values = rows.map(r => r[key]).filter(Number.isFinite);
  return values.length ? fn(values) : null;
};
const dps = v => Number.isFinite(v) ? v * 180 / Math.PI : null;
const surfaces = r => r.wheelSurfaces ?? r.wheelSurface;
const surfaceContains = (r, name) =>
  (Array.isArray(surfaces(r)) && surfaces(r).some(s => String(s).toLowerCase().includes(name))) ||
  (name === "kerb" && (r.kerb === true || r.onKerb === true)) ||
  (typeof r.surface === "string" && r.surface.toLowerCase().includes(name));
function avgAt(rows, key, t, window = .06) {
  return stat(rows.filter(f => Math.abs(f.t - t) < window), key, mean);
}
function measure(spec, frames) {
  const rows = frames.filter(f => f.t >= spec.measureAfterS);
  const first = frames[0], last = frames.at(-1);
  const before = avgAt(frames, "speedMps", spec.id === "brake-turn" ? .25 : .4);
  const after = avgAt(frames, "speedMps", spec.id === "brake-turn" ? 1.55 : spec.durationS - .04);
  const kerbRows = rows.filter(row => surfaceContains(row, "kerb"));
  const rearSlip = rows.filter(f => !f.offTrack && !surfaceContains(f, "kerb") && f.throttle >= .2)
    .flatMap(f => (f.wheelSlipRatios ?? f.wheelSlipRatio ?? []).slice(2, 4))
    .filter(Number.isFinite);
  return {
    sampleCount: frames.length,
    startSpeedKmh: first.speedMps * 3.6,
    endSpeedKmh: last.speedMps * 3.6,
    deltaSpeedKmh: Number.isFinite(before) && Number.isFinite(after) ? (after - before) * 3.6 : null,
    latG: stat(rows, "accelLatMps2", values => Math.max(...values.map(Math.abs)) / 9.80665),
    yawDegS: dps(stat(rows, "yawRateRadS")),
    upMps: stat(rows, "upMps"),
    rollDeg: dps(stat(rows, "rollRad")),
    kerbFrames: rows.some(r => Array.isArray(surfaces(r)) || typeof r.onKerb === "boolean" || typeof r.kerb === "boolean")
      ? kerbRows.length : null,
    offTrackFrames: rows.some(r => typeof r.offTrack === "boolean") ? rows.filter(r => r.offTrack === true).length : null,
    measuredRoadWheelDeg: dps(stat(rows, "actualSteerRad") ?? stat(rows, "steerAngleRad")),
    rearDriveSlipPeakPct: rearSlip.length ? 100 * Math.max(0, ...rearSlip) : null,
  };
}
const results = {};
for (const spec of cases) {
  results[spec.id] = engines.slice(0, spec.id === "actual-gamepad" ? 2 : 3).map((e, i) => {
    const record = e.cases.find(v => v.id === spec.id);
    assert(record?.frames.length >= 40, names[i] + " missing " + spec.id + " telemetry");
    const frames = record.frames;
    assert(frames.every((p, at) => Number.isFinite(p.t) && (at === 0 || p.t > frames[at - 1].t)), "nonmonotonic capture");
    assert(Math.abs(frames.at(-1).t - spec.durationS) < .075, "unexpected finish time " + spec.id);
    assert(Math.abs(frames[0].speedMps - spec.speedMps) < .65, names[i] + " start speed mismatch " + spec.id);
    for (const key of metrics) {
      assert(frames.every(f => f[key] === null || f[key] === undefined || Number.isFinite(f[key])), "invalid " + key);
    }
    return { engine: names[i], ...measure(spec, frames) };
  });
}

await mkdir(out, { recursive: true });
const report = {
  format: "pitwall-physics-ab-v1", track: { name: track.metadata.name, length: 5340, dataSha256: sha(rawTrack) },
  lane: "isolated", input: "identical gamepad axes; no force feedback measurement",
  cases, alignedCases, engines, results,
  ...(controller && { physicalController: { ...controller.summary, replay: controllerCase.evidence, sourceSha256: sha(await readFile(controllerPath)) } }),
};
await writeFile(path.join(out, "telemetry.json"), JSON.stringify(report, null, 2) + "\n");
const header = [
  "# PITWALL 赛车物理 A/B",
  "",
  "RISE 短布局 · 每个引擎使用相同起点、入场速度和手柄输入",
  "",
  "| 工况 | 引擎 | 指定时段速度变化 km/h | 峰值横向 g | 峰值偏航 °/s | 峰值轮角 ° | 峰值垂向速度 m/s | 路肩接触采样 | 离道采样 |",
  "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
];
for (const spec of cases) for (const m of results[spec.id]) {
  header.push("| " + [spec.name, m.engine, fmt(m.deltaSpeedKmh), fmt(m.latG, 2),
    fmt(m.yawDegS), fmt(m.measuredRoadWheelDeg, 2), fmt(m.upMps, 2), m.kerbFrames ?? "—", m.offTrackFrames ?? "—"].join(" | ") + " |");
}
const [bLc, bSkid, bAligned] = results["brake-turn"];
const [eLc, , eAligned] = results["corner-exit"];
header.push("", "## 结论", "",
  "T2 同一段摇杆下，LC26 峰值轮角 " + fmt(bLc.measuredRoadWheelDeg, 2) + "°，Skidpad 原映射 " +
  fmt(bSkid.measuredRoadWheelDeg, 2) + "°。对齐轮角后，Skidpad 峰值偏航从 " + fmt(bSkid.yawDegS) +
  "°/s 收敛到 " + fmt(bAligned.yawDegS) + "°/s，LC26 为 " + fmt(bLc.yawDegS) + "°/s。",
  "T4 对齐轮角后，结束速度仍分别为 " + fmt(eLc.endSpeedKmh) + " 和 " + fmt(eAligned.endSpeedKmh) +
  " km/h。这个差异需要继续对齐动力、齿比及驱动轮抓地参数，现有数据无法判断哪边更符合真车。",
  "建议正式服暂时沿用 LC26。拿 Skidpad 做后续调校对照，先分别校准转向与出弯动力。");
const perf = engines.map((e, i) => {
  const v = e.vehicle ?? {};
  return "- " + names[i] + " · 质量 " + fmt(v.massKg) + " kg，轴距 " + fmt(v.wheelbaseM, 2) + " m。" +
    (typeof e.road === "string" ? " " + e.road : "");
});
if (controller) {
  const native = controller.summary;
  header.push("", "## 实体手柄", "",
    "Windows XInput 读取了 " + native.samples + " 组实际输入。左摇杆 X 轴范围 " +
    fmt(native.lxMin, 3) + " 至 " + fmt(native.lxMax, 3) + "，LT 和 RT 的峰值为 " +
    fmt(native.ltMax, 3) + " 和 " + fmt(native.rtMax, 3) + "。",
    "取其中一段有明显输入变化的 1.5 秒送入两套物理，作为输入验收。遥测中的虚拟转向力不等于手柄震动，本轮未驱动实体震动马达。");
}
header.push("", "## 测试边界", "", ...perf,
  "- Skidpad 使用原版四轮 WASM 核心，固定版本 " + candidate.sourceCommit + "。为了满足其车轮与底盘惯量校验，横滚总惯量增加 " +
  fmt(candidate.vehicle.rollInertiaAdjustmentKgM2, 2) + " kg·m²。动力传递和轮胎热模型未做等价调校。",
  "- 带刹入弯的速度变化按 0.25–1.55 秒取值。出弯按 0.40 秒至工况结束取值。路肩工况的速度变化是 0.40 秒至工况结束的附带观测。",
  "- 操作时序先在现有 LC26 上开到目标弯角附近，再冻结给两套引擎使用。相同摇杆与扳机输入可能因转向映射、悬架、轮胎和驱动参数不同而产生不同响应，偏离赛道也不能直接当成引擎谁更差。",
  "- 第二轮保留两个扳机的曲线，把 LC26 计算出的轮角作为 Skidpad 的转向目标，减少手柄映射差异。仍需观察实际轮角，因两套转向机构也可能不同。",
  "- 路肩列为轮胎实际接触路肩的采样数。垂向速度也包含两车所在位置的赛道坡度，不适合作为独立的路肩冲击评分。",
  "- 没有同车的测功台或实车遥测作为真值，本轮用于找差异和决定下一轮标定项目。",
  "- 实际输入重放只验证读取的摇杆和扳机信号可驱动车辆。脚本输入与软件输出均不能证明手感。",
  "", "原始数据保存在 telemetry.json。正式比赛服没有改动。", "");
await writeFile(path.join(out, "report.md"), header.join("\n"), "utf8");
console.log(JSON.stringify({ out, results, labels: engines.map(e => e.engine) }, null, 2));
