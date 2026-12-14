import assert from "node:assert/strict";
import path from "node:path";
import { prepareLC26 } from "../lc26.mjs";

const upstream = process.env.PITWALL_LC26_PORT ?? path.resolve(import.meta.dirname, "../../../..", ".sites-runtime/librecorsa-study-20261127/port");
const common = {
  variant: "combined", offsetM: 0, speedMps: 65, durationS: 1.3, charge: .95, initialGear: 5,
  assistPreset: "pro", steeringMode: "matched-rack", detail: true,
  inputs: [{ t: 0, throttle: 1, brake: 0, steer: 0 }],
  weather: [{ t: 0, waterMm: 0, wetness: 0, ambientC: 22, rain: 0, lowGrip: false }],
};
const results = {};
for (const [layout, outsideStartM] of [["rwanda_official", 565], ["rwanda_official_short", 2980]]) {
  const sim = await prepareLC26({ upstream, trackFile: path.join(upstream, "public/tracks", layout, "track_data.json") });
  const energy = { mode: "RAC", brakeAheadM: 900, race: "earned", overtake: true };
  const run = sim.run([
    { ...common, id: "main", startS: 80, energy },
    { ...common, id: "alt", startS: outsideStartM, energy },
    { ...common, id: "timed", startS: outsideStartM, energy: { ...energy, timedNonRace: true } },
    { ...common, id: "practice", startS: outsideStartM, energy: { mode: "RAC", brakeAheadM: 900 } },
  ]);
  const summary = Object.fromEntries(run.cases.map(({ id, frames }) => {
    const held = frames.filter(f => f.t >= 1.06);
    assert(held.every(f => !f.offTrack && !f.detail.wall && f.detail.energy.overtakeActive), layout + "/" + id);
    assert(held.every(f => !f.detail.aeroFlapsOpen), "power zones are independent of an opened flap");
    const maxW = rows => Math.max(...rows.map(f => f.detail.energy.dcDeployW));
    return [id, {
      beforeKw: +((maxW(frames.filter(f => f.t > .45 && f.t < .95))) / 1e3).toFixed(2),
      heldKw: +(maxW(held) / 1e3).toFixed(2),
      heldStartM: Math.round(held[0].s), heldEndM: Math.round(held.at(-1).s),
    }];
  }));
  if (!process.argv.includes("--observe")) {
    assert(summary.alt.beforeKw > 252, JSON.stringify(summary));
    assert(summary.alt.heldKw > 220 && summary.alt.heldKw <= 250.01, JSON.stringify(summary));
    for (const id of ["main", "timed", "practice"]) assert(summary[id].heldKw > 252, JSON.stringify(summary));
  }
  results[layout] = summary;
}
console.log(JSON.stringify(results));
