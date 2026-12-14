import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { raceHooks } from "./racewall/port-hooks.mjs";
import { redLapHooks } from "./racewall/red-lap-port.mjs";
import { redServiceHooks } from "./racewall/red-service-port.mjs";
import { officialAiContactHooks } from "./racewall/official-ai-contact-port.mjs";
import { timedAiPitHooks } from "./racewall/timed-ai-pit-port.mjs";
import { aiPitPenaltyHooks } from "./racewall/ai-pit-penalty-port.mjs";
import { practiceAiLaunchHooks } from "./racewall/practice-ai-launch-port.mjs";
import { powerFidelitySourcePatch } from "./physics-ab/fidelity/power-hook.mjs";
import { ersDeploymentSourcePatch } from "./physics-ab/fidelity/ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch, riseErsTimedSessionSourcePatch } from "./physics-ab/fidelity/rise-ers-geography-hook.mjs";
import { sepangAeroSourcePatch, sepangStraightModeSourcePatch } from "./physics-ab/fidelity/sepang-ers-geography-hook.mjs";
import { pitEntryCaptureSourcePatch } from "./racewall/sepang-pit-entry-hook.mjs";

const [upstream, stage] = process.argv.slice(2).map(p => path.resolve(p));
const pitPaint = process.argv.includes("--pit-paint");
const scGround = process.argv.includes("--safety-car-ground");
const useColliders = pitPaint || scGround || process.argv.includes("--colliders");
const method = process.argv.includes("--standing") ? "standing" : "rolling";
const retryGrid = process.argv.includes("--retry-grid");
const standingFullGrid = process.argv.includes("--standing-full-grid");
const aeroLock = process.argv.includes("--aero-lock");
const redLapClock = process.argv.includes("--red-lap-clock");
const officialAiContact = process.argv.includes("--official-ai-contact");
const timedAiDocking = process.argv.includes("--timed-ai-docking");
const timedPitQueueDrift = process.argv.includes("--timed-pit-queue-drift");
const timedLayout = process.argv.find(v => v.startsWith("--layout="))?.slice("--layout=".length);
const requiredStops = process.argv.includes("--required-stops");
const aiRedService = process.argv.includes("--ai-red-service");
const aiPitPenalties = process.argv.includes("--ai-pit-penalties");
const practiceAi = process.argv.includes("--practice-ai-launch");
const aiCount = Number(process.argv.find(arg=>arg.startsWith("--ai-count="))?.split("=")[1] ??
  (process.argv.includes("--full-field") ? 24 : 3));
const warmupFifteen = process.argv.includes("--warmup-fifteen");
const engineerTiming = process.argv.includes("--ai-engineer-timing");
const { build } = createRequire(path.join(upstream, "package.json"))("esbuild");
const once = (source, from, to) => {
  assert.equal(source.split(from).length, 2, from.slice(0, 100));
  return source.replace(from, to);
};
const hooks = raceHooks(once);
const energySession = riseErsTimedSessionSourcePatch(once);
const redLaps = redLapHooks(once);
const aiContact = officialAiContactHooks(once);
const redService = redServiceHooks(once);
const timedAiPit = timedAiPitHooks(once);
const aiPitPenalty = aiPitPenaltyHooks(once);
const practiceAiLaunch = practiceAiLaunchHooks(once);
const { physicsFidelity = "stock" } = JSON.parse(readFileSync(path.join(stage, "build.json"), "utf8"));
assert(["stock", "aero", "power", "tyres", "combined"].includes(physicsFidelity));
const powerFidelity = physicsFidelity === "power" || physicsFidelity === "combined";
const transforms = new Map([
  ["ai-opponents.ts", source => practiceAiLaunch(aiPitPenalty.ai(timedAiPit.ai(redService.ai(aiContact.ai(redLaps.ai(hooks.ai(source)))))))],
  ["ai-pit.ts", source => aiPitPenalty.pit(timedAiPit.pit(aiContact.pit(source)))],
  ["car-damage.ts", redService.damage],
  ["race-session.ts", source => redLaps.results(hooks.results(source))],
  ["F12026CarSim.ts", powerFidelity ? source => sepangAeroSourcePatch(energySession.car(hooks.recovery(source)), once) : hooks.recovery],
  ["vsc.ts", hooks.vsc],
  ["VehiclePhysics.ts", powerFidelity
    ? source => powerFidelitySourcePatch(hooks.aero(source)) : hooks.aero],
  ["ers-2026.ts", powerFidelity ? ersDeploymentSourcePatch : source => source],
  ["f1-energy-circuits.ts", powerFidelity ? riseErsGeographySourcePatch : source => source],
  ["straight-mode-zones.ts", powerFidelity ? sepangStraightModeSourcePatch : source => source],
  ["pit-lane.ts", pitEntryCaptureSourcePatch],
]);
const bundle = await build({
  entryPoints: [path.join(import.meta.dirname, aiRedService ? "racewall/verify-ai-red-service-native.ts"
    : aiPitPenalties ? "racewall/verify-ai-pit-penalties-native.ts" : practiceAi || warmupFifteen || engineerTiming ? "racewall/verify-practice-ai-native.ts" : "racewall/verify-restart-fixture.ts")],
  absWorkingDir: upstream, tsconfig: path.join(upstream, "tsconfig.json"),
  nodePaths: [path.join(upstream, "node_modules")],
  bundle: true, platform: "node", format: "esm", target: ["node22"], write: false,
  plugins: [{ name: "pinned-race-test", setup(builder) {
    builder.onResolve({ filter: /^@lc26-ab\/power$/ }, () => ({ path: path.join(import.meta.dirname, "physics-ab/fidelity/power.ts") }));
    builder.onResolve({ filter: /^@lc26-ab\/glb$/ }, () => ({ path: path.join(upstream, "scripts/lib/glb-geometry.ts") }));
    builder.onResolve({ filter: /^@pitwall\/sc-motion$/ }, () => ({ path: path.join(import.meta.dirname, "racewall/safety-car-motion.ts") }));
    builder.onResolve({ filter: /^@pitwall\/red-service$/ }, () => ({ path: path.join(import.meta.dirname, "racewall/red-service.ts") }));
    builder.onResolve({ filter: /^@pitwall\/race-room$/ }, () => ({ path: path.join(import.meta.dirname, "racewall/room-protocol.ts") }));
    builder.onLoad({ filter: /[\\/](?:ai-opponents|ai-pit|car-damage|race-session|F12026CarSim|VehiclePhysics|ers-2026|f1-energy-circuits|straight-mode-zones|pit-lane|vsc)\.ts$/ }, ({ path: file }) => ({
      contents: transforms.get(path.basename(file))(readFileSync(file, "utf8").replaceAll("\r\n", "\n")),
      loader: "ts", resolveDir: path.dirname(file),
    }));
  } }],
});
let scratch;
let decoded;
try {
  const { verify, verifyTimedAiDocking, verifyTimedPitQueueDrift, verifyStandingFullGrid, verifyWarmupAero, verifyPitPaint, verifyRedLapClock, verifyOfficialAiContact, verifyAiRequiredStops, verifySafetyCarGround, verifyAiRedService, verifyAiPitPenalties, verifyNativePracticeLaunch, verifyNaturalWarmupFifteen, verifyNativeEngineerTiming } =
    await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const web = path.join(stage, "web");
  let mesh;
  if (useColliders) {
    const meshId = (practiceAi || timedAiDocking || timedPitQueueDrift || engineerTiming) && timedLayout &&
      /^[a-z0-9_]+$/.test(timedLayout) ? timedLayout : "sepang_practice";
    mesh = path.join(web, "tracks", meshId, meshId + ".glb");
    const glb = readFileSync(mesh);
    const head = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8"));
    if (head.extensionsUsed?.includes("EXT_meshopt_compression")) {
      scratch = mkdtempSync(path.join(tmpdir(), "pitwall-restart-"));
      decoded = path.join(scratch, "decoded.glb");
      execFileSync(process.execPath, [path.join(upstream, "scripts/lib/decode-meshopt-glb.mjs"), mesh, decoded],
        { cwd: upstream, timeout: 30000, windowsHide: true });
      mesh = decoded;
    }
  }
  if (pitPaint || scGround) {
    const spa = "spa_francorchamps_practice";
    scratch = mkdtempSync(path.join(tmpdir(), "pitwall-spa-"));
    decoded = path.join(scratch, "spa.glb");
    execFileSync(process.execPath, [path.join(upstream, "scripts/lib/decode-meshopt-glb.mjs"),
      path.join(web, "tracks", spa, spa + ".glb"), decoded], { cwd: upstream, timeout: 30000, windowsHide: true });
    mesh = { sepang_practice: mesh, [spa]: decoded };
  }
  const result = engineerTiming ? verifyNativeEngineerTiming(web, physicsFidelity, mesh, timedLayout)
    : practiceAi ? verifyNativePracticeLaunch(web, physicsFidelity, mesh, timedLayout, aiCount)
    : warmupFifteen ? verifyNaturalWarmupFifteen(web, physicsFidelity, mesh,
        Number(process.argv.find(arg => arg.startsWith("--variation="))?.slice(12) ?? 0))
    : aiRedService ? verifyAiRedService(web, physicsFidelity, mesh)
    : aiPitPenalties ? verifyAiPitPenalties(web, physicsFidelity, mesh)
    : timedPitQueueDrift ? verifyTimedPitQueueDrift(web, physicsFidelity, mesh)
    : timedAiDocking ? verifyTimedAiDocking(web, physicsFidelity, mesh, process.argv.includes("--full-field") ? 24 : 2, process.argv.includes("--natural-entry"), timedLayout)
    : standingFullGrid ? verifyStandingFullGrid(web, physicsFidelity, mesh)
    : officialAiContact ? verifyOfficialAiContact(web, physicsFidelity, mesh)
    : scGround ? verifySafetyCarGround(web, mesh)
    : requiredStops ? verifyAiRequiredStops(web, physicsFidelity, mesh)
    : redLapClock ? verifyRedLapClock() : pitPaint ? verifyPitPaint(web, mesh)
    : aeroLock ? verifyWarmupAero(web, physicsFidelity, mesh) : verify(web, physicsFidelity, mesh, method, retryGrid, process.argv.includes("--full-field") ? 24 : 2);
  const name = engineerTiming ? "ai-engineer-timing-native-result.json"
    : practiceAi ? "ai-practice-launch-native-result.json" : warmupFifteen ? "ai-warmup-fifteen-native-result.json"
    : aiRedService ? "ai-red-service-physics-result.json"
    : aiPitPenalties ? "ai-pit-penalties-physics-result.json"
    : timedPitQueueDrift ? "timed-pit-queue-drift-result.json"
    : timedAiDocking ? "timed-ai-docking-physics-result.json"
    : standingFullGrid ? "race-standing-full-grid-result.json" : officialAiContact ? "official-ai-contact-physics-result.json"
    : scGround ? "safety-car-ground-physics-result.json"
    : requiredStops ? "ai-required-stops-physics-result.json"
    : redLapClock ? "red-lap-clock-result.json" : pitPaint ? "pit-paint-collider-result.json" : aeroLock ? "warmup-aero-lock-result.json"
    : `race-${method === "standing" ? "standing-" : ""}restart${retryGrid ? "-retry" : ""}${process.argv.includes("--full-field") ? "-24" : ""}-${useColliders ? "collider" : "physics"}-result.json`;
  const output = process.argv.find(v => v.startsWith("--report="))?.slice("--report=".length) || path.join(stage, name);
  writeFileSync(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.code ?? error.name, error.message);
  process.exitCode = 1;
} finally {
  if (decoded) rmSync(decoded, { force: true });
  if (scratch) rmdirSync(scratch);
}
