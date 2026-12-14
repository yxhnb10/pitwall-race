import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { raceHooks } from "../racewall/port-hooks.mjs";
import { powerFidelitySourcePatch } from "./fidelity/power-hook.mjs";
import { ersDeploymentSourcePatch } from "./fidelity/ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch, riseErsTimedSessionSourcePatch } from "./fidelity/rise-ers-geography-hook.mjs";
import { sepangStraightModeSourcePatch, sepangAeroSourcePatch } from "./fidelity/sepang-ers-geography-hook.mjs";
import { pitEntryCaptureSourcePatch } from "../racewall/sepang-pit-entry-hook.mjs";

const here = import.meta.dirname;
const argv = process.argv.slice(2);
const [releaseDir, sourceDir] = argv.filter(arg => !arg.startsWith("--"));
assert(releaseDir, "Usage: node generate-delta-ai60-reference.mjs <release> [upstream-port] [--check] [--case=track:car] [--out=path]");
const release = path.resolve(releaseDir);
const upstream = path.resolve(sourceDir ?? path.join(here, "../../../.sites-runtime/librecorsa-study-20261127/port"));
const web = path.join(release, "web");
const sha = b => createHash("sha256").update(b).digest("hex");
const { physicsFidelity, revision } = JSON.parse(await readFile(path.join(release, "build.json"), "utf8"));
assert.equal(physicsFidelity, "combined", "The production reference uses the combined LC26 physics");
const one = (text, from, to) => {
  assert.equal(text.split(from).length, 2, from);
  return text.replace(from, to);
};
const hook = raceHooks(one);
const energySession = riseErsTimedSessionSourcePatch(one);
const transforms = {
  "ai-opponents.ts": hook.ai,
  "race-session.ts": hook.results,
  "F12026CarSim.ts": text => sepangAeroSourcePatch(energySession.car(hook.recovery(text)), one),
  "VehiclePhysics.ts": text => powerFidelitySourcePatch(hook.aero(text)),
  "ers-2026.ts": ersDeploymentSourcePatch,
  "f1-energy-circuits.ts": riseErsGeographySourcePatch,
  "straight-mode-zones.ts": sepangStraightModeSourcePatch,
  "pit-lane.ts": pitEntryCaptureSourcePatch,
  "vsc.ts": hook.vsc,
  "track-data.ts": text => text.replaceAll("rwanda_official_short", "sepang_practice"),
  "Lc26Sim.ts": text => one(one(text, "import type { BuiltTrackData }",
    'import { fidelityProfile } from "@lc26-ab/profile";\nimport type { BuiltTrackData }'),
    "export function createLc26Sim(track: BuiltTrackData, root?: THREE.Object3D | null, profile: CarSimProfile = LC26_SIM_PROFILE)",
    'const PRODUCTION = fidelityProfile(LC26_SIM_PROFILE, "combined");\n' +
    "export function createLc26Sim(track: BuiltTrackData, root?: THREE.Object3D | null, profile: CarSimProfile = PRODUCTION)"),
  "lc26-engine.ts": () => "export function setLc26OnRigidBody() {}\nexport function lc26OnRigidBody() {return true}",
};
const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
const { outputFiles: [cjs] } = await build({
  stdin: { resolveDir: upstream, loader: "ts", contents: `
import { getTrackData, setActiveTrack } from "@/lib/track-data";
import { AiOpponentField, aiDriversFor } from "@/lib/sim/ai-opponents";
import { parseRaceSetup, startAiRace } from "@/lib/sim/race-setup";
import { createVehicleSim } from "@/lib/cars/vehicle-models";
import { anyCarById, type CarId } from "@/lib/cars/car-registry";
import { loadGlbGeometry } from "@lc26-ab/glb";

const SAMPLES = 256, DT = 1 / 60;
const round = (n: number, scale: number) => Math.round(n * scale) / scale;
const wrapHalf = (d: number, L: number) => (d + 1.5 * L) % L - L / 2;
type Lap = { startM: number; startS: number; n: number; elapsedS: number[]; kmh: number[];
  offTrackS: number; discontinuities: number; minKmh: number };

export function mesh(file: string) { return loadGlbGeometry(file); }
export function generate(trackId: string, raw: object, assetId: CarId, root: ReturnType<typeof mesh>, seed: number) {
  setActiveTrack(trackId, raw);
  const track = getTrackData(), L = track.totalLengthM;
  const definition = anyCarById(assetId);
  if (!definition) throw Error('Missing authored car ' + assetId);
  const own = createVehicleSim(definition.physics, track, root, definition.bodyPlan, definition.simProfile);
  if (!own.onTrackColliders) throw Error('Missing native track collider on ' + assetId);
  const field = new AiOpponentField(track, own, aiDriversFor(1), undefined,
    { spectate: true, skill: 60, seed, localPlanner: true, learning: false, persistLearning: false });
  startAiRace(field, parseRaceSetup({ laps: 6, damage: 'off', opponents: 1, grid: 'front' }), null, true, true);
  const car = field.aiSims()[0];
  if (!car.onTrackColliders || car.vehicleId !== definition.physics || field.skill !== 60)
    throw Error('Reference has a mismatched native physics engine, collider or AI setting');
  let priorS = car.sMeters, dist = priorS > L / 2 ? priorS - L : priorS, crossings = 0;
  let prevSpeed = car.telemetry.speedKmh, lap: Lap | null = null;
  const rejected: unknown[] = [];
  for (let step = 1; step <= 60 * 940; step++) {
    field.update(DT);
    const rawS = car.sMeters, speed = car.telemetry.speedKmh;
    const ds = wrapHalf(rawS - priorS, L), nextDist = dist + ds;
    priorS = rawS;
    if (lap) {
      lap.minKmh = Math.min(lap.minKmh, speed);
      if (car.telemetry.offTrack) lap.offTrackS += DT;
      if (Math.abs(ds) > 6 || car.telemetry.pitLane) lap.discontinuities++;
    }
    if (ds > 0 && ds <= 6) {
      const prevT = (step - 1) * DT;
      const sample = (s: number) => {
        const share = (s - dist) / ds;
        return [prevT + share * DT, prevSpeed + share * (speed - prevSpeed)];
      };
      if (lap) while (lap.n <= SAMPLES && nextDist >= lap.startM + lap.n * L / SAMPLES) {
        const at = lap.startM + lap.n * L / SAMPLES;
        const [t, k] = sample(at);
        lap.elapsedS.push(round(t - lap.startS, 1e5));
        if (lap.n < SAMPLES) lap.kmh.push(round(k, 10));
        lap.n++;
      }
      if (Math.floor(nextDist / L) > Math.floor(dist / L)) {
        const s = Math.floor(nextDist / L) * L;
        if (lap && lap.n === SAMPLES + 1) {
          const lapS = lap.elapsedS[SAMPLES];
          const diagnostics = { flyingLap: crossings - 1, seed, offTrackS: round(lap.offTrackS, 1000),
            jumpsOrPitSamples: lap.discontinuities, minimumKmh: round(lap.minKmh, 10) };
          if (lapS > 55 && lapS < 220 && lap.minKmh > 32 && lap.discontinuities === 0 && lap.offTrackS <= .33 &&
              lap.elapsedS.every((value, i, values) => i === 0 || value > values[i - 1])) {
            return { lapS, elapsedS: lap.elapsedS, kmh: lap.kmh, evidence: 'native-trace', physics: definition.physics, ...diagnostics };
          }
          rejected.push({ lapS, ...diagnostics });
        }
        crossings++;
        // Cross the line once from the launch and once after the first lap, then take a flying trace without grid traffic.
        const [t, k] = sample(s);
        if (crossings >= 2) lap = { startM: s, startS: t, n: 1, elapsedS: [0], kmh: [round(k, 10)],
          offTrackS: 0, discontinuities: 0, minKmh: k };
      }
    }
    dist = nextDist;
    prevSpeed = speed;
    if (crossings >= 7 || (field as any).phase === 'finished') break;
  }
  throw Error(assetId + ' on ' + trackId + ' no complete reliable flying lap: ' + JSON.stringify({ seed, crossings, dist, rejected }));
}
` }, absWorkingDir: upstream, tsconfig: path.join(upstream, "tsconfig.json"), bundle: true, platform: "node",
  target: "node22", format: "cjs", write: false, logLevel: "error",
  plugins: [{ name: "production-physics", setup(b) {
    b.onResolve({ filter: /^@lc26-ab\/glb$/ }, () => ({ path: path.join(upstream, "scripts/lib/glb-geometry.ts") }));
    b.onResolve({ filter: /^@lc26-ab\/(profile|power)$/ }, ({ path: pkg }) => ({ path: path.join(here, "fidelity", pkg.split("/")[1] + ".ts") }));
    b.onResolve({ filter: /^@pitwall\/race-room$/ }, () => ({path:path.join(here, "../racewall/room-protocol.ts")}));
    b.onResolve({ filter: /sepang_practice\/track_data\.json$/ }, () => ({path:path.join(web, "tracks/sepang_practice/track_data.json")}));
    b.onLoad({ filter: /[\\/](?:ai-opponents|race-session|F12026CarSim|VehiclePhysics|ers-2026|f1-energy-circuits|straight-mode-zones|pit-lane|vsc|track-data|Lc26Sim|lc26-engine)\.ts$/ }, async ({ path: file }) => ({
      contents: transforms[path.basename(file)]((await readFile(file, "utf8")).replaceAll("\r\n", "\n")),
      loader: "ts", resolveDir: path.dirname(file),
    }));
  } }],
});
const mod = { exports: {} };
new Function("__dirname", "require", "module", "exports", cjs.text)(path.join(upstream,"scripts/lib"),createRequire(path.join(upstream, "package.json")), mod, mod.exports);
const trackIds = ["sepang_practice", "spa_francorchamps_practice"];
const carIds = ["lc26", "lc25", "amg-gt3", "bmw-m4-gt3"];
const single = argv.find(arg => arg.startsWith("--case="))?.slice(7).split(":");
const output = argv.find(arg => arg.startsWith("--out="))?.slice(6) ?? path.join(here, "../racewall/delta-ai60-reference.json");
const result = { version: 1, skill: 60, sourceRevision: revision, physicsFidelity, tracks: {} };
for (const id of trackIds.filter(id => !single || id === single[0])) {
    const meshFile = path.join(web, "tracks", id, id + ".glb");
    const meshBytes = await readFile(meshFile);
    const mesh = mod.exports.mesh(meshFile);
    const geometry = await readFile(path.join(web, "tracks", id, "track_data.json"));
    const raw = JSON.parse(geometry);
    const { lengthMeters: lengthM } = raw.metadata;
    const layout = result.tracks[id] = { lengthM, colliderSha256: sha(meshBytes), geometrySha256: sha(geometry), samples: 256, cars: {} };
    for (const car of carIds.filter(car => !single || car === single[1])) {
      let last;
      for (const seed of [20261204, 20261205, 20261206]) {
        try {
          layout.cars[car] = mod.exports.generate(id, raw, car, mesh, seed);
          break;
        } catch (error) { last = error; console.warn(error.message); }
      }
      if (!layout.cars[car]) throw last;
      const { lapS, offTrackS, flyingLap } = layout.cars[car];
      console.log(JSON.stringify({ layout: id, car, lapS, offTrackS, flyingLap }));
    }
  }
  assert(Object.values(result.tracks).some(track => Object.keys(track.cars).length), "No requested track/car pair was generated");
  const serialized = JSON.stringify(result) + "\n";
  if (argv.includes("--check")) {
    assert(!single, "--check requires all authored car/layout pairs");
    assert.equal((await readFile(output, "utf8")).replaceAll("\r\n", "\n"), serialized, "Stored reference differs from native trace");
  } else if (!single || argv.some(arg => arg.startsWith("--out="))) await writeFile(output, serialized);
