// Reproduce the approved visual-only survey from the two-layout guardrail browser proof.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { trackMiniLayout } from "./live-timing.mjs";

const cwd = path.resolve(process.argv[2] || ".sites-runtime/librecorsa-study-20261127/port");
const evidence = path.resolve(process.argv[3] || "work/librecorsa-qa/minisector-panels-preview/proof.json");
const { build } = createRequire(path.join(cwd, "package.json"))("esbuild");
const { outputFiles: [file] } = await build({
  absWorkingDir: cwd,
  tsconfig: path.join(cwd, "tsconfig.json"),
  stdin: { contents: 'export { getActiveTrackData, setActiveTrack } from "@/lib/track-data";', resolveDir: cwd },
  platform: "node", format: "esm", minify: true, bundle: true, write: false,
});
const { getActiveTrackData, setActiveTrack } = await import(`data:text/javascript;base64,${Buffer.from(file.contents).toString("base64")}`);
const approved = JSON.parse(await readFile(evidence, "utf8"));
assert.deepEqual(approved.errors, []);
const base = path.join(cwd, "public", "tracks");
const mesh = await readFile(path.join(base, "rwanda_official", "rwanda_official.glb"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const layouts = {};
const toArray = point => point.toArray();
for (const [id, count] of Object.entries({ rwanda_official: 27, rwanda_official_short: 25 })) {
  const support = approved.layouts[id];
  assert.equal(support.length, count, id);
  const trackBytes = await readFile(path.join(base, id, "track_data.json"));
  const raw = JSON.parse(trackBytes);
  const expected = trackMiniLayout({ length: raw.metadata.lengthMeters, sectors: raw.sectors });
  assert.equal(expected.edgesM.length, count + 1);
  setActiveTrack(id, raw);
  const track = getActiveTrackData();
  const sample = v => track.getSampleAtDistance((v + track.totalLengthM) % track.totalLengthM);
  const stations = support.map(({ s, p, rail, margin, pitDist, after }, i) => {
    assert.equal(s, expected.edgesM[i + 1]);
    assert(margin > .6 && pitDist > 8.5 && after > 0 && after <= 12);
    assert(Math.abs(Math.hypot(p[0] - rail.x, p[2] - rail.z) - .36) < 1e-6);
    const toward = sample(s - 55).position;
    const yaw = Math.atan2(toward.x - p[0], toward.z - p[2]);
    const driver = sample(s - 20).position.clone();
    driver.y += 1.02;
    const target = sample(s).position.clone();
    target.y += 1.15;
    target.x += (p[0] - target.x) * .28;
    target.y += (p[1] + 1.11 - target.y) * .28;
    target.z += (p[2] - target.z) * .28;
    const close = sample(s - 5.9).position.clone();
    close.x += (p[0] - close.x) * .64;
    close.y = p[1] + 1.22;
    close.z += (p[2] - close.z) * .64;
    const closeTarget = sample(s).position;
    return [s, ...p, yaw, rail.x, rail.z, rail.dx, rail.dz, ...toArray(driver), ...toArray(target), ...toArray(close),
      p[0] + (closeTarget.x - p[0]) * .045, p[1] + .71 + (closeTarget.y + 1.2 - p[1] - .71) * .045, p[2] + (closeTarget.z - p[2]) * .045];
  });
  layouts[id] = { trackSha256: sha(trackBytes), stations };
}
const columns = "stationDistance,x,y,z,yaw,railX,railZ,railDX,railDZ,driverPosXYZ,driverTargetXYZ,closePosXYZ,closeTargetXYZ";
const line = JSON.stringify({ version: 1, sourceGlbSha256: sha(mesh), columns, layouts }, null, 2)
  .replace(/\[\n\s+-?\d[\s\S]*?\n\s*\]/g, array => array.replace(/\s+/g, ""));
const outfile = path.join(import.meta.dirname, "guardrail-panel-sites.json");
await writeFile(outfile, line + "\n", "utf8");
console.log(JSON.stringify({ file: outfile, counts: Object.fromEntries(Object.entries(layouts).map(([id, layout]) => [id, layout.stations.length])) }));
