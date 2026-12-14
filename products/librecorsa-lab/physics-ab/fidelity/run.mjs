import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { prepareLC26 } from "../lc26.mjs";
import { shortCases, longCases } from "./cases.mjs";

const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const end = row => row.frames.at(-1);
const speedKmh = row => end(row).speedMps * 3.6;
const rearSlip = row => Math.max(...row.frames.flatMap(f => f.wheelSlipRatios.slice(2).map(Math.abs)));
const peakK = row => Math.max(0, ...row.frames.map(f => -f.detail.mguKPowerW / 1000));
const wearPct = row => 100 * mean(end(row).detail.tyreWear);

export function summarizeFidelity(short, long = [], tyreBench = null) {
  const byId = Object.fromEntries(short.cases.map(row => [row.id, row]));
  const row = (group, id, variant) => {
    const result = byId[[group, id, variant].join("/")];
    assert(result, `${group}/${id}/${variant}`);
    return result;
  };
  const numeric = value => typeof value === "number" ? Number.isFinite(value)
    : Array.isArray(value) ? value.every(numeric)
      : value && typeof value === "object" ? Object.values(value).every(numeric) : true;
  for (const r of [...short.cases, ...long]) {
    assert(r.frames.every(numeric), `${r.id}: non-finite telemetry`);
    assert.equal(r.safety.strandedFrames, 0, `${r.id}: stranded`);
    assert.equal(r.safety.wallContactFrames, 0, `${r.id}: wall contact`);
    assert.equal(r.safety.offTrackFrames, 0, `${r.id}: off track`);
    // The TC2 number sets cut depth only when TC1 is active. Both aids must be off here.
    if (r.aiPace === null) assert(r.assistDials.tc === 0 && r.assistDials.abs === 0, `${r.id}: driving aids`);
    for (const f of r.frames) {
      assert(f.detail.batteryJ >= 0 && f.detail.batteryJ <= f.detail.batteryMaxJ + 1e-6, `${r.id}: battery bounds`);
      assert(f.detail.plankWearMm.every(w => w >= 0 && w <= 1), `${r.id}: simulated plank-wear range`);
      assert(f.detail.tyreWear.every(w => w >= 0 && w <= 1), `${r.id}: tyre-wear range`);
    }
  }
  const aero = Object.fromEntries(["stock", "aero", "combined"].map(variant => {
    const open = row(variant === "combined" ? "combined" : "aero", "straight-open", variant);
    const control = row(variant === "combined" ? "combined" : "aero", "straight-standard", variant);
    assert(open.frames.filter(f => f.detail.aeroFlapsOpen).length >= 40, `${variant}: flaps did not open in the zone`);
    assert(control.frames.every(f => !f.detail.aeroFlapsOpen), `${variant}: closed comparison`);
    assert(end(open).dragN < end(control).dragN * 0.85, `${variant}: straight mode did not meaningfully reduce drag`);
    const kerb = row(variant === "combined" ? "combined" : "aero", "kerb", variant);
    assert(kerb.frames.filter(f => f.onKerb).length >= 20, `${variant}: missed kerb`);
    const wear = Math.max(...end(kerb).detail.plankWearMm);
    assert(variant === "stock" ? wear === 0 : wear > 0, `${variant}: sliding plank response`);
    return [variant, { flapOpenFrames: open.frames.filter(f => f.detail.aeroFlapsOpen).length,
      closedEndDragN: end(control).dragN, openEndDragN: end(open).dragN,
      maxKerbPlankWearMm: wear, kerbContactFrames: kerb.frames.filter(f => f.onKerb).length,
      kerbPeakVerticalG: Math.max(...kerb.frames.map(f => f.chassisVerticalG)) }];
  }));
  const power = Object.fromEntries(["stock", "power"].map(variant => {
    const get = id => row("power", id, variant);
    const consume = id => ({ endKmh: speedKmh(get(id)), peakRegenKwMechanical: peakK(get(id)),
      recoveredKj: (end(get(id)).detail.batteryJ - get(id).frames[0].detail.batteryJ) / 1000 });
    return [variant, { rollOns: [25, 32, 46].map((speed, i) => {
      const r = get(`roll-on-${speed}mps`);
      assert(r.frames.every(f => f.gear === i + 1), `${r.id}: did not hold gear ${i + 1}`);
      return { gear: i + 1, endKmh: speedKmh(r), peakAbsRearSlipRatio: rearSlip(r) };
    }), brakingRoom: consume("harvest-room"), brakingNearFull: consume("harvest-near-full"),
    brakingFull: consume("harvest-full"), crawl: consume("crawl-stop") }];
  }));
  const gap = p => Math.abs(p.brakingFull.endKmh - p.brakingRoom.endKmh);
  assert(gap(power.power) < gap(power.stock), "Battery state still changes braking by as much as stock");
  assert(power.power.brakingRoom.recoveredKj > 200 && power.power.brakingFull.recoveredKj < 1e-6);
  assert(power.power.brakingRoom.peakRegenKwMechanical > power.power.brakingNearFull.peakRegenKwMechanical * 5);
  assert(power.power.rollOns[0].peakAbsRearSlipRatio < power.stock.rollOns[0].peakAbsRearSlipRatio);
  const compounds = ["soft", "medium", "hard"];
  const braking = Object.fromEntries(["stock", "tyres"].map(variant => [variant, compounds.map(compound => {
    const cold = end(row("tyres", `brake-${compound}-32c`, variant));
    const warm = end(row("tyres", `brake-${compound}-108c`, variant));
    return { compound, coldGripTempMultiplier: mean(cold.detail.tyreGripByTemp), warmGripTempMultiplier: mean(warm.detail.tyreGripByTemp),
      coldMaxFlatSpot: Math.max(...cold.detail.flatSpot), warmMaxFlatSpot: Math.max(...warm.detail.flatSpot) };
  })]));
  const stints = long.map(r => {
    const start = r.frames[0];
    const last = end(r);
    const completedLaps = last.detail.lap - start.detail.lap;
    assert(completedLaps >= 3, `${r.id}: fewer than 3 complete laps at the scheduled pace`);
    return { variant: r.variant, compound: r.compound, durationS: last.t, completedLaps,
      endTrackDistanceM: last.s, wearPct: wearPct(r), startMeanCoreC: mean(start.detail.coreTempC),
      endMeanCoreC: mean(last.detail.coreTempC), endMeanPsi: mean(last.detail.pressurePsi), safety: r.safety };
  });
  if (long.length) {
    const [s, m, h] = compounds.map(compound => stints.find(r => r.compound === compound && r.variant === "tyres").wearPct);
    assert(s > m && m > h, "The 3 on-track compounds did not separate in the expected order");
  }
  const combined = ["brake-turn", "corner-exit", "kerb", "straight-open", "harvest-near-full"].map(id => ({
    id, stockEndKmh: speedKmh(row("combined", id, "stock")), variantEndKmh: speedKmh(row("combined", id, "combined")),
  }));
  return { engine: short.engine, track: short.track, provenance: short.provenance, shortCases: short.cases.length,
    aero, power, tyreBench, braking, stints, combined };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const output = path.resolve(args.find(a => !a.startsWith("--")) ?? "work/physics-ab/lc26-fidelity");
  const lc = await prepareLC26({});
  const before = lc.run(shortCases);
  const tyreBench = lc.probeTyres();
  const stints = args.includes("--short") ? [] : lc.run(longCases).cases;
  assert.deepEqual(before, lc.run(shortCases), "Variant returned different short traces on repeat run");
  assert.deepEqual(tyreBench, lc.probeTyres(), "Tyre bench not repeatable");
  const summary = summarizeFidelity(before, stints, tyreBench);
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, "comparison.json"), JSON.stringify(summary, null, 2) + "\n");
  await writeFile(path.join(output, "telemetry.json.gz"), gzipSync(JSON.stringify({ ...before, stints })));
  console.log(`LC26 fidelity pass: ${before.cases.length} scripted comparisons, ${stints.length} circuit stints. ${output}`);
}
