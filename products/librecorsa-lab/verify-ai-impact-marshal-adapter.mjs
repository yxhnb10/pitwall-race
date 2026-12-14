import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { raceHooks } from "./racewall/port-hooks.mjs";
import { raceAudioHooks } from "./racewall/audio-port.mjs";
import { redLapHooks } from "./racewall/red-lap-port.mjs";
import { officialAiContactHooks } from "./racewall/official-ai-contact-port.mjs";
import { redServiceHooks } from "./racewall/red-service-port.mjs";
import { timedAiPitHooks } from "./racewall/timed-ai-pit-port.mjs";
import { aiPitPenaltyHooks } from "./racewall/ai-pit-penalty-port.mjs";
import { practiceAiLaunchHooks } from "./racewall/practice-ai-launch-port.mjs";
import { mixedAiHooks } from "./racewall/mixed-ai-port.mjs";

const upstream = new URL("../../.sites-runtime/librecorsa-study-20261127/port/", import.meta.url);
const { transform } = createRequire(new URL("package.json", upstream))("esbuild");
const original = readFileSync(new URL("src/lib/sim/ai-opponents.ts", upstream), "utf8").replaceAll("\r\n", "\n");
const once = (source, before, after) => {
  assert(source.includes(before) && source.indexOf(before) === source.lastIndexOf(before), before.slice(0, 100));
  return source.replace(before, () => after);
};
const patched = [raceHooks(once).ai, raceAudioHooks(once).drill, redLapHooks(once).ai,
  officialAiContactHooks(once).ai, redServiceHooks(once).ai, timedAiPitHooks(once).ai,
  aiPitPenaltyHooks(once).ai, practiceAiLaunchHooks(once), mixedAiHooks(once).ai,
].reduce((source, hook) => hook(source), original);
await transform(patched, { loader: "ts" });
assert.match(patched, /afterContact\(car: FieldCar[^\n]+\n    this\.pitwallRecordMarshalImpact\(car, impactMs\)/);
assert.match(patched, /if \(wall && wall\.atMs !== car\.lastWallDamageMs\) \{\n      car\.lastWallDamageMs = wall\.atMs;\n      this\.pitwallRecordMarshalImpact\(car, wall\.speedMs\);/);
assert.match(patched, /\.\.\.this\.pitwallMarshalSample\(c\)/);

const start = patched.indexOf("  private readonly pitwallImpact = ");
const end = patched.indexOf("  public pitwallCockpit(", start);
assert(start >= 0 && end > start);
const probe = await transform(`let now = 100; const performance = { now: () => now };
  export const setTime = value => { now = value; };
  export class Proof { pitwallManaged = true; raceTimeS = 3;
    ${patched.slice(start, end)}
  }`, { loader: "ts", format: "esm" });
const { Proof, setTime } = await import("data:text/javascript;base64," + Buffer.from(probe.code).toString("base64"));
const field = new Proof();
const driver = { sim: { telemetry: { offTrack: false } } };
const other = { sim: { telemetry: { offTrack: false } }, control: { mode: "spinning" } };
assert.deepEqual(field.pitwallMarshalSample(driver), { removed: false, hazard: false });
field.pitwallRecordMarshalImpact(driver, 4.5);
assert.deepEqual(field.pitwallMarshalSample(driver), { removed: false, hazard: false });
field.pitwallRecordMarshalImpact(driver, 7.2);
field.pitwallRecordMarshalImpact(driver, 10.4);
assert.deepEqual(field.pitwallMarshalSample(driver), { removed: false, hazard: false, impactSeq: 1, impactMs: 10.4 });
assert.deepEqual(field.pitwallMarshalSample(other), { removed: false, hazard: true });
setTime(300);
field.raceTimeS += .04;
field.pitwallRecordMarshalImpact(driver, 14);
assert.equal(field.pitwallMarshalSample(driver).impactSeq, 2);
driver.removed = true;
assert.deepEqual(field.pitwallMarshalSample(driver), { removed: true, hazard: false });
driver.removed = false;
setTime(901);
assert.deepEqual(field.pitwallMarshalSample(driver), { removed: false, hazard: false });
const isolated = new Proof();
assert.deepEqual(isolated.pitwallMarshalSample(driver), { removed: false, hazard: false });
console.log(JSON.stringify({ ok: true, pinnedNativePatchCompiles: true, ignoresMinorContact: true, isolatedSeat: true,
  oneSequencePerStep: true, expirationAndRemoval: true }));
