import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { OFFICIAL_PIT_LIMIT_KMH } from "./racewall/official-grid.mjs";
import { verifiedCockpitWheel } from "./racewall/verify-broadcast-browser-motion.mjs";

const product = import.meta.dirname;
const root = path.resolve(product, "../..");
const output = path.resolve(process.argv[2] || "");
assert([path.join(root, "outputs"), path.join(root, "work", "librecorsa-releases")].includes(path.dirname(output)) &&
  /^librecorsa-lab-racewall-[0-9]{8}(?:-[a-z0-9]+)*$/.test(path.basename(output)));
const prepareOnly = process.argv[3] === "--prepare";
const prepared = process.argv[3]?.startsWith("--prepared=") ? process.argv[3].slice(11) : null;
const archive = path.join(output, "PITWALL-Race-local-preview.zip");
const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
if (!prepareOnly) {
const checked = JSON.parse(readFileSync(path.join(output, "racewall-local/result.json"), "utf8"));
assert(checked.ok && checked.receivedActualSpeed > 25 && checked.fullField?.opponents === 5 &&
  checked.fullField.driverHighlight && checked.sizes.some(s => s.width === 1280 && s.visible === 6),
  "Prove both browser roles, full AI field and dense desktop layout before deploying");
const league = JSON.parse(readFileSync(path.join(output, "league-browser-result.json"), "utf8"));
assert(league.ok && league.isolatedBrowsers === 2 && league.sharedStart && league.redKeepsCarsDrivable &&
  league.sanctionedOnlyIntendedDriver && league.savedClassification, "Verify the live race in two independent driver sessions");
const wire = JSON.parse(readFileSync(path.join(output, "race-wire-result.json"), "utf8"));
assert(wire.ok && ["server penalty changes rank", "rolling restart at timing line", "read-only broadcast with independent seats"]
  .every(name => wire.rules.includes(name)) && wire.localFlags?.ordinarySlowClear && wire.localFlags?.nextPanelWrap &&
  wire.localFlags?.sameFramesOnOfficialDriverAndSpectator &&
  wire.localFlags?.incidentPreservedAt25Hz &&
  wire.localFlags?.clearsOnRecoveredMotionMs === 350 && wire.localFlags?.expired && wire.vsc?.fullGreenHoldMs === 30000 &&
  wire.restartPanels?.rsFromResumeThroughLeaderLine && wire.restartPanels?.ssFromResumeThroughLightsOut &&
  wire.restartPanels?.ssSurvivesCancelledLights, "Verify classification, marshal and restart signals, and spectator isolation");
const scBrowser = JSON.parse(readFileSync(path.join(output, "safety-car-browser-result.json"), "utf8"));
const drillPath = path.join(output, "ai-drill-24-browser-result.json");
// The full safety-car scenario also runs the complete 24-car browser fixture.
const drill = existsSync(drillPath) ? JSON.parse(readFileSync(drillPath, "utf8")) : scBrowser;
const slots = Array.from({ length: 24 }, (_, i) => i + 1);
assert(drill.ok && drill.allAiCars === 24 && drill.nativeDistinctGridPositions === 24 &&
  drill.aiReturnsUnderRed && drill.directedPenalty && drill.separateResults && drill.archivedCars === 24 &&
  drill.broadcastFollowedId === "ai_24" && drill.broadcastCameras === 5 && drill.towerLastRowReached,
  "Verify the full 24-car broadcast, race control and isolated drill results");
assert(drill.runnerTvCamera?.haloHidesInFirstPerson && drill.runnerTvCamera?.wheelHidesOnTvPod &&
  drill.runnerTvCamera?.wheelHidesOnChase && verifiedCockpitWheel(drill.runnerTvCamera?.firstPersonWheel, "ai_3") &&
  verifiedCockpitWheel(drill.watchFirstPersonWheel?.wheel, "ai_24") && drill.watchFirstPersonWheel?.wheelHidesOnTvPod &&
  drill.watchFirstPersonWheel?.wheelHidesOnChase,
  "Verify the selected native steering wheel inside both spectator cockpits, with its dedicated rig removed in TV pod and chase");
assert.deepEqual(drill.launchedGridSlots, slots, "Every AI car must launch from its grid spot");
assert.deepEqual(new Set(drill.relayTelemetryDrivers), new Set(slots.map(n => "ai_" + n)), "Every AI car must reach the relay");
assert.deepEqual(drill.drillPitBoxes, slots.map(grid => ({ grid, index: grid - 1 })), "Each AI car has its own pit bay");
const rehearsal = JSON.parse(readFileSync(path.join(output, "drill-field-wire-result.json"), "utf8"));
assert(rehearsal.ok && rehearsal.timingCars === 24 && rehearsal.redQueueCars === 24 &&
  rehearsal.aiBlue?.carNumber === "102" && rehearsal.aiBlue?.sameNumberOnRunnerAndWatch,
"Verify the AI rehearsal uses official numbered blue lights and retains its full field");
const pitLayouts = JSON.parse(readFileSync(path.join(output, "pit-paint-collider-result.json"), "utf8"));
const timedNative = JSON.parse(readFileSync(path.join(output, "timed-native-browser-result.json"), "utf8"));
assert(pitLayouts.length === 2 && [["sepang_practice", 24, 33], ["spa_francorchamps_practice", 20, 20]].every(
  ([id, grid, boxes]) => pitLayouts.some(layout => layout.id === id && layout.nativeGateVerified && layout.slots === grid && layout.bays === boxes)) &&
  timedNative.ok && timedNative.practice?.pitLimiterKmh === OFFICIAL_PIT_LIMIT_KMH &&
  timedNative.qualifying?.nativePitBays === 33 && timedNative.qualifying?.pitBox.number === 24,
  "Verify native pit surfaces and the last driver's assigned marker before release");
const scWire = JSON.parse(readFileSync(path.join(output, "safety-car-wire-result.json"), "utf8"));
assert(scWire.ok && scWire.cases?.scopedCommands && scWire.cases?.lastLap && scWire.cases?.release?.greenPanelWindow?.holdMs === 30000 &&
  scWire.cases?.release?.greenPanelWindow?.independentlyTimed && scBrowser.ok && scBrowser.safetyCar?.rendered?.model &&
  scBrowser.safetyCar.rendered.vehicle === "amg-gt3" && scBrowser.safetyCar.rendered.classifiedDrivers === 24 &&
  scBrowser.safetyCar.rendered.ground?.groundedWheels === 4 &&
  scBrowser.safetyCar.queue?.queued === 24 && scBrowser.safetyCar.recallNoPass?.checks >= 3 &&
  scBrowser.safetyCar.recallNoPass.maxLeaderAheadM <= 5 && scBrowser.safetyCar.release?.complete && scBrowser.safetyCar.redPreempts,
  "Verify the deployed AMG, all 24 native cars in queue, individual timing-line release and red precedence");
const ground = JSON.parse(readFileSync(path.join(output, "safety-car-ground-physics-result.json"), "utf8"));
assert(ground.ok && ground.layouts?.length === 2 && ground.layouts.every(layout => layout.routes?.length === 3 &&
  layout.routes.every(route => route.full / route.total > .98 && route.actualSmallest >= 0 &&
    route.actualHighest <= .085)), "Verify the rendered AMG tyres against the real track and both pit routes");
const neutral = JSON.parse(readFileSync(path.join(output, "neutral-pace-wire-result.json"), "utf8"));
const cadence = JSON.parse(readFileSync(path.join(output, "realtime-cadence-wire-result.json"), "utf8"));
const near25 = hz => hz >= 18 && hz <= 29;
assert(neutral.ok && neutral.archiveSha256 === digest && neutral.formation?.privateLiveDelta &&
  near25(neutral.formation.rates.driverHz) && neutral.formation.pitLimitKmh === OFFICIAL_PIT_LIMIT_KMH &&
  cadence.ok && cadence.archiveSha256 === digest && cadence.formation?.sameAuthoritativeDelta &&
  ["runner", "watch", "timing"].every(key => near25(cadence.formation.ratesHz[key])) &&
  scWire.archiveSha256 === digest && scWire.cases?.catchUpDelta?.catchUpOnly &&
  ["runner", "watch"].every(key => near25(scWire.cases.catchUpDelta.ratesHz[key])),
  "Verify high-frequency Delta and identical authority through human, rehearsal and read-only channels");
const marshal = JSON.parse(readFileSync(path.join(output, "marshal-panels-browser-result.json"), "utf8"));
assert(marshal.ok && marshal.archiveSha256 === digest && marshal.cases?.length === 4, "Verify the packed guardrail panels in Drive and Watch");
for (const [trackId, count, flashFlags] of [["sepang_practice", 19, ["double", "yellow", "blue", "red", "rs", "ss"]],
  ["spa_francorchamps_practice", 21, ["sc", "vsc", "green"]]]) {
  for (const role of ["driver", "watch"]) {
    const proof = marshal.cases.find(test => test.trackId === trackId && test.role === role);
    assert(proof?.geometry?.displayed?.length === count && proof.screenshots?.length && !proof.errors?.length &&
      ["clearAfterWireFrame", "staleClearsWhileTransportOpen", "disconnectClears"]
        .every(name => proof.transitions.some(row => row[name] === true)) &&
      flashFlags.every(flag => proof.transitions.some(row => row.flashing === flag && row.phases?.join() === "0,1" &&
        row.heartbeats >= 2 && row.dropped === 0)),
    `Verify both optical phases on the mounted panels and stale fail-dark on ${trackId} (${role})`);
  }
}
}
const installer = path.join(product, "racewall/install-site.py");
const config = JSON.parse(readFileSync(path.join(root, ".sites-runtime/self-host-deploy.json"), "utf8"));
assert(config.host === "43.142.109.208" && /^[a-z_][a-z0-9_-]*$/.test(config.user), "Unexpected server");
const common = ["-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","StrictHostKeyChecking=yes",
  "-o","KexAlgorithms=curve25519-sha256","-o","HostKeyAlgorithms=ssh-ed25519","-o","ConnectTimeout=8",
  "-o","UserKnownHostsFile=" + config.knownHostsFile,"-i",config.identityFile];
const target = config.user + "@" + config.host;
const incomingBase = "/home/" + config.user + "/pitwall-race-incoming-" + digest.slice(0, 16) + "-";
if (prepared !== null) assert(/^\d{13}$/.test(prepared), "Invalid release staging identifier");
const label = prepared ?? String(Date.now());
const incoming = incomingBase + label;
function run(cmd, args, timeout = 50_000) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout, windowsHide: true });
  if (r.status !== 0) throw Error(cmd + " failed: " + String(r.stderr || r.stdout || r.error).slice(-2000));
  return r.stdout.trim();
}
if (prepared === null) {
  run("ssh", [...common, target, "mkdir -m 700 " + incoming], 15_000);
  run("scp", [...common, archive, installer, target + ":" + incoming + "/"], 180_000);
}
if (prepareOnly) {
  writeFileSync(path.join(output, "shanghai-staging.json"), JSON.stringify({ label, sha256: digest }));
  console.log(JSON.stringify({ staged: true, label, sha256: digest }));
  process.exit(0);
}
const result = JSON.parse(run("ssh", [...common, target, "sudo -n /usr/bin/python3 " + incoming + "/install-site.py " + incoming + "/" + path.basename(archive) + " " + digest + (process.argv.includes("--resume-maintenance") ? " --resume-maintenance" : "")], 55_000));
assert(result.ok && result.race?.release === digest.slice(0, 16) && result.origin === "https://race.pitwallf1.tech");
writeFileSync(path.join(output, "shanghai-deployment.json"), JSON.stringify({ ...result, sha256: digest, uploaded: new Date().toISOString() }, null, 2));
console.log(JSON.stringify(result));
