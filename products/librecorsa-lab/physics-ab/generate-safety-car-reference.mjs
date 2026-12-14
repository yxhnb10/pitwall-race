import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const source = path.resolve(args.find(arg => !arg.startsWith("--")) ??
  path.join(here, "../../../.sites-runtime/librecorsa-study-20261127/port"));
const { outputFiles: [bundle] } = await build({
  stdin: { resolveDir: source, loader: "ts", contents: `
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTrackData, setActiveTrack, planCheckFor } from "@/lib/track-data";
import { aiTrackFor, sampleGrid } from "@/lib/sim/ai/ai-track";
import { carLimitsFor } from "@/lib/sim/ai/ggv";
import { makeDrivePlan } from "@/lib/sim/ai/drive-plan";
import { aiLineOffsetM } from "@/lib/sim/speed-profile";
import { aiSkillModifiers, resolveAiTuning } from "@/lib/sim/ai-tuning";
import { AI_TUNING_LIBRARY } from "@/lib/sim/ai-tuning-data";

export function profiles(root) {
  return ["rwanda_official", "rwanda_official_short"].map(id => {
    const raw = JSON.parse(readFileSync(path.join(root, "public/tracks", id, "track_data.json"), "utf8"));
    setActiveTrack(id, raw);
    const track = getTrackData(), ai = aiTrackFor(track);
    const skill = aiSkillModifiers(100), check = planCheckFor("amg-gt3", "gt3");
    const tune = resolveAiTuning({ classId: "gt3", vehicleId: "amg-gt3", trackId: id }, AI_TUNING_LIBRARY);
    // Representative 0.975 driver, dry flying lap, no tyre/grip changes, traffic or random errors.
    // Same skill calculation and checked grip ceiling as AiOpponentField.refreshPlan.
    const pace = Math.min(1.035, (1 - (1 - .975) * skill.spread) * skill.paceMult * tune.params.pace);
    const ceiling = Math.max(.97, check?.maxGrip === undefined ? 1 : check.maxGrip - .04);
    const safeGrip = check?.maxGrip === undefined ? Infinity : Math.max(.85, check.maxGrip - .01);
    const grip = Math.round(Math.min(ceiling * pace ** 2, safeGrip) * 200) / 200;
    const limits = carLimitsFor("amg-gt3", grip);
    const offsets = Float64Array.from({length: ai.n}, (_, i) => aiLineOffsetM(track.getSampleAtDistance(i * ai.ds), "gt3"));
    const race = makeDrivePlan(ai, offsets, limits), center = makeDrivePlan(ai, new Float64Array(ai.n), limits);
    const n = Math.round(ai.lengthM / 16);
    const kmh = Array.from({ length: n }, (_, i) => {
      const s = i * ai.lengthM / n;
      return Math.round(3.6 * Math.min(sampleGrid(race.vExpected, s, ai.ds), sampleGrid(center.v, s, ai.ds)));
    });
    return { lengthM: ai.lengthM, grip, kmh, title: id.endsWith("_short") ? "Short" : "Full" };
  });
}
` }, tsconfig: path.join(source, "tsconfig.json"), platform: "node", target: "node20",
  format: "cjs", bundle: true, write: false,
});

const module = { exports: {} };
new Function("require", "module", "exports", bundle.text)(createRequire(import.meta.url), module, module.exports);
const lines = [];
for (const { lengthM, grip, kmh, title } of module.exports.profiles(source)) {
  lines.push(`  ${lengthM}: [ // ${title} layout, dry skill 100, planner grip ${grip.toFixed(2)}.`);
  for (let i = 0; i < kmh.length; i += 22) lines.push(`    ${kmh.slice(i, i + 22).join(", ")},`);
  lines.push("  ],");
}
const expected = lines.join("\n");
if (args.includes("--check")) {
  const src = await readFile(path.join(here, "../racewall/safety-car.mjs"), "utf8");
  const actual = src.replace(/\r\n/g, "\n").match(/BEGIN generated dry AMG GT3 profile\n([\s\S]*?)\n  \/\/ END generated dry AMG GT3 profile/)?.[1];
  if (actual !== expected) throw Error("Committed safety car reference differs from the native AMG GT3 planner output");
  console.log("Safety car curves match both native AMG GT3 references");
} else console.log(expected);
