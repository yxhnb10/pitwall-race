import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { raceAudioHooks } from "./racewall/audio-port.mjs";
import { shiftAudioHooks } from "./racewall/shift-audio-port.mjs";

const upstream = path.resolve(process.argv[2] ?? ".sites-runtime/librecorsa-study-20261127/port");
const { transformSync } = createRequire(path.join(upstream, "package.json"))("esbuild");
const sim = path.join(upstream, "src/lib/sim");
function once(source, before, after) {
  const position = source.indexOf(before);
  assert(position >= 0 && source.indexOf(before, position + before.length) < 0,
    "expected one confirmed upstream anchor " + before);
  return source.slice(0, position) + after + source.slice(position + before.length);
}
const shift = shiftAudioHooks(once), broadcast = raceAudioHooks(once);
const [player, spectator] = await Promise.all(["lc26-audio.ts", "opponent-audio.ts"]
  .map(async file => (await readFile(path.join(sim, file), "utf8")).replaceAll("\r\n", "\n")));
const driver = shift.driver(player), opponent = shift.opponent(broadcast.opponent(spectator));
for (const code of [driver, opponent]) transformSync(code, { loader: "ts" });
assert(driver.includes("this.sequentialPulse.step(this.sequentialShift, dt)"));
assert(opponent.includes("this.sequentialPulse.step(bank.sequentialShift, dt)"));
assert(driver.includes("direct || sequentialFrame ? 0.006"));
assert(opponent.includes("direct || sequentialFrame ? 0.006"));

const source = driver.slice(driver.indexOf("export type SequentialShiftProfile"), driver.indexOf("/**\n * A 1-D grid"));
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { SequentialShiftPulse, readSequentialShift } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
const authorship = { style: "sequential", cutS: .028, sequentialEnvelope: { onFloor: .76, offFloor: .88 } };
const profile = readSequentialShift(authorship);
assert.deepEqual(profile, { seconds: .028, onFloor: .76, offFloor: .88 });
for (const bad of [undefined, {}, { ...authorship, throttleCut: true }, { ...authorship, style: "manual" },
  { ...authorship, cutS: Infinity }, { ...authorship, cutS: .0002 },
  { ...authorship, sequentialEnvelope: { onFloor: 0, offFloor: .8 } }]) assert.equal(readSequentialShift(bad), null);

const framesAt = fps => {
  const pulse = new SequentialShiftPulse();
  assert.equal(pulse.step(profile, 1 / fps), null);
  pulse.trigger(profile);
  const frames = [];
  for (let t = 0; t <= 6; t++) {
    const gain = pulse.step(profile, 1 / fps);
    if (gain === null) break;
    frames.push({ ms: +(t * 1000 / fps).toFixed(1), ...gain });
  }
  assert.equal(frames[0].on, .76, "first observed shift frame must carry the cut");
  assert.equal(frames[0].off, .88);
  assert.deepEqual({ on: frames.at(-1).on, off: frames.at(-1).off }, { on: 1, off: 1 });
  assert(frames.every((f, i) => !i || f.on >= frames[i - 1].on && f.off >= frames[i - 1].off));
  assert(frames.at(-1).ms <= (profile.seconds + 1 / fps) * 1000);
  pulse.trigger(profile);
  pulse.reset();
  assert.equal(pulse.step(profile, 1 / fps), null, "downshift or resync clears the optional cut");
  return frames;
};

const result = { ok: true, driverPortApplies: true, broadcastPortApplies: true, profile,
  rejectedLegacyOrMalformedProfiles: true, gainTargets: Object.fromEntries([24, 30, 60, 120].map(fps => [fps, framesAt(fps)])) };
if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result));
