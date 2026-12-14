import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { raceHooks } from "../racewall/port-hooks.mjs";
import { powerFidelitySourcePatch } from "./fidelity/power-hook.mjs";
import { ersDeploymentSourcePatch } from "./fidelity/ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch, riseErsTimedSessionSourcePatch } from "./fidelity/rise-ers-geography-hook.mjs";
import { overtakeRuleSourcePatch, sepangAeroSourcePatch, sepangStraightModeSourcePatch } from "./fidelity/sepang-ers-geography-hook.mjs";
import { pitEntryCaptureSourcePatch } from "../racewall/sepang-pit-entry-hook.mjs";

const invoke = promisify(execFile);
const require = createRequire(import.meta.url);
const hash = data => createHash("sha256").update(data).digest("hex");
const once = (source, from, to) => {
  assert.equal(source.split(from).length, 2, from.slice(0, 120));
  return source.replace(from, to);
};
const hooks = raceHooks(once);
const energySession = riseErsTimedSessionSourcePatch(once);
let memo;

async function buildAdapter(upstream, dir) {
  const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
  const file = path.join(dir, "adapter.cjs");
  const trackData = path.join(upstream, "src/lib/track-data.ts");
  const car = path.join(upstream, "src/lib/sim/f12026-car/F12026CarSim.ts");
  const vehicle = path.join(upstream, "src/lib/sim/f12026-car/VehiclePhysics.ts");
  const energy = path.join(upstream, "src/lib/sim/f12026-car/ers-2026.ts");
  const energyCircuits = path.join(upstream, "src/lib/sim/f1-energy-circuits.ts");
  await build({
    entryPoints: [path.join(import.meta.dirname, "lc26-runner.ts")],
    outfile: file,
    absWorkingDir: upstream,
    tsconfig: path.join(upstream, "tsconfig.json"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: ["node22"],
    plugins: [{
      name: "pinned-lc26-benchmark",
      setup(builder) {
        builder.onResolve({ filter: /^@lc26-ab\/glb$/ }, () => ({
          path: path.join(upstream, "scripts/lib/glb-geometry.ts"),
        }));
        builder.onResolve({ filter: /^@lc26-ab\/power$/ }, () => ({
          path: path.join(import.meta.dirname, "fidelity/power.ts"),
        }));
        builder.onLoad({ filter: /(?:track-data|F12026CarSim|VehiclePhysics|ers-2026|f1-energy-circuits|straight-mode-zones|overtaking-rules|pit-lane)\.ts$/ }, async ({ path: filename }) => {
          const src = path.resolve(filename);
          const base = path.basename(src);
          const source = (await readFile(src, "utf8")).replaceAll("\r\n", "\n");
          return {
            contents: src === trackData ? source.replaceAll("rwanda_official_short", "rwanda_official")
              : src === car ? sepangAeroSourcePatch(energySession.car(hooks.recovery(source)), once) : src === energy ? ersDeploymentSourcePatch(source)
              : src === energyCircuits ? riseErsGeographySourcePatch(source)
              : base === "straight-mode-zones.ts" ? sepangStraightModeSourcePatch(source)
              : base === "overtaking-rules.ts" ? overtakeRuleSourcePatch(energySession.rules(source),once)
              : base === "pit-lane.ts" ? pitEntryCaptureSourcePatch(source)
              : src === vehicle ? powerFidelitySourcePatch(hooks.aero(source)) : source,
            loader: "ts",
            resolveDir: path.dirname(src),
          };
        });
      },
    }],
  });
  try {
    return require(file);
  } finally {
    delete require.cache[file];
    await unlink(file);
  }
}

export async function prepareLC26({ trackFile, upstream, meshFile }) {
  const project = path.resolve(import.meta.dirname, "../../..");
  upstream = path.resolve(upstream ?? path.join(project, ".sites-runtime/librecorsa-study-20261127/port"));
  trackFile = path.resolve(trackFile ?? path.join(upstream, "public/tracks/rwanda_official_short/track_data.json"));
  const bytes = await readFile(trackFile);
  const raw = JSON.parse(bytes);
  assert(raw.metadata?.mesh?.url && raw.samples?.length, "Missing RISE track data or collider reference");
  meshFile = path.resolve(meshFile ?? path.join(upstream, "public", raw.metadata.mesh.url.replace(/^\/+/, "")));
  const k = { upstream, trackFile, meshFile, trackHash: hash(bytes) };
  if (memo && Object.keys(k).every(key => memo.key[key] === k[key])) return memo.work;
  const work = (async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pitwall-lc26-ab-"));
    let glbTemp;
    try {
      const [loadedAdapter, loadedMesh] = await Promise.allSettled([buildAdapter(upstream, dir), readFile(meshFile)]);
      if (loadedAdapter.status === "rejected") throw loadedAdapter.reason;
      if (loadedMesh.status === "rejected") throw loadedMesh.reason;
      const adapter = loadedAdapter.value;
      const glb = loadedMesh.value;
      assert(glb.length >= 20 && glb.toString("ascii", 0, 4) === "glTF", "Expected pinned RISE binary GLB");
      const metadata = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8"));
      if (metadata.extensionsUsed?.includes("EXT_meshopt_compression")) {
        glbTemp = path.join(dir, "track-decoded.glb");
        await invoke(process.execPath, [path.join(upstream, "scripts/lib/decode-meshopt-glb.mjs"), meshFile, glbTemp], {
          cwd: upstream, windowsHide: true, timeout: 30000,
        });
      }
      const runtime = adapter.prepare(raw, glbTemp ?? meshFile, path.basename(path.dirname(trackFile)));
      const provenance = { trackHashSha256: k.trackHash, colliderHashSha256: hash(glb) };
      const run = cases => ({ ...runtime.run(cases), provenance });
      return { ...runtime, provenance, run, probeTyres: adapter.probeTyres };
    } finally {
      await unlink(path.join(dir, "adapter.cjs")).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (glbTemp) await unlink(glbTemp).catch(error => { if (error.code !== "ENOENT") throw error; });
      await rmdir(dir);
    }
  })();
  memo = { key: k, work };
  try {
    return await work;
  } catch (error) {
    if (memo?.work === work) memo = undefined;
    throw error;
  }
}

export async function runLC26({ cases, ...options }) {
  return (await prepareLC26(options)).run(cases);
}
