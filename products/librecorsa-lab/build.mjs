import { sepangLightingPort } from "./racewall/sepang-lighting-port.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { raceHooks } from "./racewall/port-hooks.mjs";
import { spectatorCockpitHooks } from "./racewall/spectator-cockpit-port.mjs";
import { driverHaloHooks } from "./racewall/driver-halo-port.mjs";
import { phoneLayoutHooks } from "./racewall/phone-layout-port.mjs";

import { driverViewPort } from "./racewall/driver-view-port.mjs";
import { drillRenderPort } from "./racewall/drill-render-port.mjs";
import { startGoBannerPort } from "./racewall/start-go-banner-port.mjs";
import { raceAudioHooks } from "./racewall/audio-port.mjs";
import { shiftAudioHooks } from "./racewall/shift-audio-port.mjs";
import { phaseMapHooks } from "./racewall/phase-map-port.mjs";
import { redLapHooks } from "./racewall/red-lap-port.mjs";
import { redServiceHooks } from "./racewall/red-service-port.mjs";
import { officialAiContactHooks } from "./racewall/official-ai-contact-port.mjs";
import { timedAiPitHooks } from "./racewall/timed-ai-pit-port.mjs";
import { aiPitPenaltyHooks } from "./racewall/ai-pit-penalty-port.mjs";
import { practiceAiLaunchHooks } from "./racewall/practice-ai-launch-port.mjs";
import { mixedAiHooks } from "./racewall/mixed-ai-port.mjs";
import { broadcastHaloHooks } from "./racewall/broadcast-halo-port.mjs";
import { pilotFlagHooks } from "./racewall/pilot-flag-port.mjs";
import { formationStartOverlayHooks } from "./racewall/formation-start-overlay-port.mjs";
import { trackLimitHudHook } from "./racewall/track-limit-hud-port.mjs";
import { gpuStatusHooks } from "./racewall/gpu-status-port.mjs";
import { localizationHooks, simplifiedChinesePath } from "./localization/port.mjs";
import { powerFidelitySourcePatch } from "./physics-ab/fidelity/power-hook.mjs";
import { ersDeploymentSourcePatch } from "./physics-ab/fidelity/ers-deployment-hook.mjs";
import { riseErsGeographySourcePatch, riseErsTimedSessionSourcePatch } from "./physics-ab/fidelity/rise-ers-geography-hook.mjs";
import { overtakeRuleSourcePatch, sepangAeroSourcePatch, sepangStraightModeSourcePatch } from "./physics-ab/fidelity/sepang-ers-geography-hook.mjs";
import { pitEntryCaptureSourcePatch } from "./racewall/sepang-pit-entry-hook.mjs";

import { eventCircuitIds, customEventCircuit } from "./racewall/race-safety.mjs";
import { whiteLineProfile } from "./racewall/white-line-judge.mjs";
import { whiteLinePaintHooks } from "./racewall/white-line-port.mjs";
import { guardrailPanelDriverHook } from "./racewall/guardrail-panel-port.mjs";

const here = import.meta.dirname;
const root = path.resolve(here, "../..");
const revision = "0f7d2d68dc87df2175b15112b744fedc395a8b74";
const upstream = path.resolve(process.argv[2] || path.join(root, ".sites-runtime/librecorsa-study-20261127/port"));
const outputName = process.argv[3] || "librecorsa-lab";
assert(/^librecorsa-lab(?:-[a-z0-9]+)*$/.test(outputName), "Invalid LibreCorsa build directory name");
const localOutput = process.argv[4] === "--workspace-output";
const fidelityFlag = process.argv.slice(4).find(arg => arg.startsWith("--physics-fidelity="));
const fidelity = fidelityFlag?.slice("--physics-fidelity=".length) ?? "combined";
if (fidelityFlag) {
  assert(["stock", "aero", "power", "tyres", "combined"].includes(fidelity), "Invalid physics candidate");
  assert(localOutput && outputName.startsWith("librecorsa-lab-ab-"), "Build physics candidates in the dedicated local A/B directory");
}
const useFidelity = fidelity !== "stock";
const outputBase = localOutput ? path.join(root, "work", "librecorsa-releases") : path.join(root, "outputs");
const output = path.join(outputBase, outputName);
const dist = path.join(output, "web");
assert.equal(path.dirname(dist), output);
assert.equal(path.basename(dist), "web");
const require = createRequire(path.join(upstream, "package.json"));
const { build } = require("esbuild");
const postcss = require("postcss");
const tailwind = require("@tailwindcss/postcss");

// Fail early if the port ever loses the actual model or driveable track.
const digests = {
  "public/cars/f12026/model/f12026.glb": "3c16e69f6b2947c02b54766d0486340ae28fa465",
};
for (const [name, expected] of Object.entries(digests)) {
  const data = readFileSync(path.join(upstream, name));
  const digest = createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
  assert.equal(digest, expected, name);
}

// Public practice assets are reviewed and pinned separately from official race layouts.
const practiceRoot = path.join(here, "practice-circuits");
const practice = JSON.parse(readFileSync(path.join(practiceRoot, "manifest.json"), "utf8"));
const practiceTrackIds = practice.map(({ index }) => index.id);
const reviewedPracticeLicenses = new Map([
  ["spa_francorchamps_practice", /^CC BY 4\.0\b/],
  ["sepang_practice", /\b(?:Free Art License|LGPL-3\.0|ODbL|CC BY 4\.0)\b/],
]);
assert(practiceTrackIds.includes("spa_francorchamps_practice"));
assert.equal(new Set(practiceTrackIds).size, practiceTrackIds.length);
for (const { index, hashes } of practice) {
  assert.equal(index.dataUrl, `/tracks/${index.id}/track_data.json`);
  assert(reviewedPracticeLicenses.get(index.id)?.test(index.credit.license), `Missing reviewed redistribution terms for ${index.id}`);
  assert(hashes["track_data.json"] && hashes[`${index.id}.glb`] && hashes["NOTICE.txt"]);
  if (customEventCircuit(index.id)) {
    const { metadata } = JSON.parse(readFileSync(path.join(practiceRoot, index.id, "track_data.json"), "utf8"));
    const lines = whiteLineProfile(index.id, metadata.lengthMeters, hashes["track_data.json"]);
    assert(lines?.meshSha256 === hashes[`${index.id}.glb`], `Rebuild visible event white lines for ${index.id}`);
  }
  for (const [relative, expected] of Object.entries(hashes)) {
    assert(/^(?:source\/)?[\w.-]+$/.test(relative) && !relative.split("/").some(p => p === ".." || p === "."));
    const file = path.join(practiceRoot, index.id, relative);
    assert(lstatSync(file).isFile(), `Invalid practice asset: ${file}`);
    assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), expected, file);
  }
}

const once = (source, before, after) => {
  assert.equal(source.split(before).length, 2, before.slice(0, 90));
  return source.replace(before, after);
};
// The port has no soundtrack catalogue. Keep the car/spotter audio gesture
// and the pre-race show's silent clock, without constructing music decks.
function withoutSoundtrack(source) {
  const replace = (pattern, replacement = "") => {
    const matches = [...source.matchAll(pattern)];
    assert.equal(matches.length, 1, String(pattern));
    source = once(source, matches[0][0], replacement);
  };
  replace(/^import \{ sharedMusic, type NowPlaying \}(.*)\nimport \{ MusicDirector \} .*\n/gm,
    'import type { NowPlaying } from "@/lib/audio/bgm-controller";\n');
  replace(/^    \/\*\*\n     \* The music: one player for the page[\s\S]*?^    this\.nextTrack = \(\) => music\.playNextInPool\(\);\n/gm,
    "    this.nextTrack = () => {};\n");
  replace(/^      \/\/ The music unlocks on the same press[\s\S]*?^      \}\n(?=      \/\/ Called inside the press)/gm);
  replace(/^      nowPlaying: sharedMusic\(\)\.current,$/gm, "      nowPlaying: null,");
  replace(/^        applyMusicSettings\(next\);\n/gm);
  replace(/^      \/\/ A press moved the show on:[^\n]*\n      \(showTimeS\) => music\.jumpShow[^\n]*\n/gm);
  replace(/^        const musicPos = music\.showPositionS\(\);\n        const musicFromS = [^\n]*\n/gm);
  replace(/^          musicS: musicPos .*?\n          musicExpected: music\.canPlay\("show"\),$/gm,
    "          musicS: null,\n          musicExpected: false,");
  replace(/^      \/\/ The music follows where the player is:[^\n]*\n      if \(music\.unlocked\) \{[\s\S]*?^      \}\n/gm);
  replace(/^      \/\/ The music plays on into the next circuit[^\n]*\n      stopNowPlaying\(\);\n/gm);
  return source;
}
const league = raceHooks(once);
const spectatorCockpit = spectatorCockpitHooks(once);
const driverHalo = driverHaloHooks(once);
const audio = raceAudioHooks(once);
const shiftAudio = shiftAudioHooks(once);
const phaseMap = phaseMapHooks(once);
const redLaps = redLapHooks(once);
const redService = redServiceHooks(once);
const aiContact = officialAiContactHooks(once);
const timedAiPit = timedAiPitHooks(once);
const aiPitPenalty = aiPitPenaltyHooks(once);
const practiceAiLaunch = practiceAiLaunchHooks(once);
const mixedAi = mixedAiHooks(once);
const halo = broadcastHaloHooks(once);
const pilotFlags = pilotFlagHooks(once);
const stockRoot = path.join(here, "stock-assets");
const stockManifest = JSON.parse(readFileSync(path.join(stockRoot, "manifest.json"), "utf8")).files;
const stockFiles = new Map();
for (const { path: file, sha256 } of stockManifest) {
  assert(/^(?:cars\/(?:lc25|amg-gt3-evo|bmw-m4-gt3|f12026|pitwall-f1-field|pitwall-lc26-recorded)\/(?:model|audio|thumbs)\/|gt3\/audio\/|cars\/(?:lc25|amg-gt3|amg-gt3-evo|bmw-m4-gt3)\/|lc26\/(?:thumbs\/)?)[\w.-]+$/.test(file), file);
  assert(!file.split("/").some(p => p === ".." || p === ".") && !stockFiles.has(file), file);
  const local = path.join(stockRoot, file);
  assert.equal(createHash("sha256").update(readFileSync(local)).digest("hex"), sha256, file);
  stockFiles.set(file, local);
}
for (const file of ["cars/lc25/model/lc25.glb", "cars/amg-gt3-evo/model/amg-gt3-evo.glb", "cars/bmw-m4-gt3/model/bmw-m4-gt3.glb"])
  assert(stockFiles.has(file), file);
const soundBanks = JSON.stringify([...stockFiles.keys()].filter(f => f.endsWith("/audio/manifest.json")).map(f => "/" + f.slice(0, -"manifest.json".length)));
const liveryThumbnails = JSON.stringify([...stockFiles.keys()].filter(f => f.includes("/thumbs/") && f.endsWith(".webp")).map(f => "/" + f));
const edits = {
  ...localizationHooks(once),
  ...gpuStatusHooks(once),
  "lib/sim/multiplayer-sync.ts": league.manager,
  "lib/sim/f12026-car/F12026CarSim.ts": league.recovery,
  "lib/sim/f12026-car/VehiclePhysics.ts": league.aero,
  "lib/sim/simulator-car.ts": source => once(source, "export interface SimulatorCar {",
    "export interface SimulatorCar {\n  pitwallNoRecovery?: boolean;\n  readonly pitwallStranded?: boolean;"),
  "lib/sim/ai-opponents.ts": league.ai,
  "lib/render/pit-box-visual.ts": league.pitBox,
  "lib/render/corner-rig.ts": spectatorCockpit.wheel,
  "lib/lc26-car-model.ts": spectatorCockpit.formula,
  "lib/ported-car-model.ts": spectatorCockpit.ported,
  "lib/sim/pit/pit-stop.ts": league.pitStop,
  "components/hud/PitStopOverlay.tsx": source => once(once(source,
    "      role={role}\n      className={`mt-1 flex min-w-60", "      role={role}\n      data-pitwall-pit-hud={pit.phase}\n      className={`mt-1 flex min-w-60"),
    '        role="status"\n        className={`mt-1 flex min-w-64', '        role="status"\n        data-pitwall-pit-hud={pit.phase}\n        className={`mt-1 flex min-w-64'),
  "lib/sim/pit/pit-lane.ts": pitEntryCaptureSourcePatch,
  "lib/settings/player-settings.ts": source => once(source,
    '    quality: touch ? "medium" : DEFAULT_GRAPHICS_SETTINGS.quality,\n    autoQuality: touch,\n    sharpen: touch,',
    '    quality: touch ? "low" : "medium",\n    renderScale: touch ? .85 : 1,\n    autoQuality: true,\n    sharpen: false,'),
  "lib/sim/vsc.ts": league.vsc,
  "lib/cars/car-registry.ts": source => once(once(once(source, "    skins: AMG_GT3_SKINS,", "    // Standalone ships the licensed, embedded default livery only."),
    "    skins: BMW_M4_GT3_SKINS,", "    // Standalone ships the licensed, embedded default livery only."),
    "export const carLiveryThumbUrl = (id: CarId, liveryId: string): string => `${carThumbDir(id)}/thumbs/${liveryId}.webp`;",
    "const bundledLiveryThumbs = new Set(" + liveryThumbnails + ");\n" +
    "export const carLiveryThumbUrl = (id: CarId, liveryId: string): string => {\n" +
    "  const file = `${carThumbDir(id)}/thumbs/${liveryId}.webp`;\n  return bundledLiveryThumbs.has(file) ? file : carThumbUrl(id);\n};"),
  "lib/sim/visual-fx.ts": source => [
    ["import * as THREE from 'three';", "import * as THREE from 'three';\nimport { displayedPeerCar, isBmwSpec } from '@pitwall/spec-car';"],
    ["  return peer.isAiPeer && peer.peerId.startsWith('ai_') ? peer.peerId.slice(3) : peer.driverCode;",
     "  return peer.pitwallPaintKey ?? (peer.isAiPeer && peer.peerId.startsWith('ai_') ? peer.peerId.slice(3) : peer.driverCode);"],
    ["        entry.rig.setLivery(this.liveryOf(peer));", "        entry.rig.setLivery(this.liveryOf(peer));\n        entry.rig.setSkin?.(opponentSkin(peer.vehicle, liveryCodeOf(peer)));"],
    ["      const carRig = entry.rig;\n      // A late model load", "      const carRig = entry.rig;\n      carRig.root.userData.pitwallPaint = ghost ? null : (opponentCarSkin(peer.vehicle, liveryCodeOf(peer))?.id ?? liveryKey);\n      // A late model load"],
    ["  'amg-gt3': { url: '/cars/amg-gt3-evo/model/amg-gt3-evo.glb', config: AMG_GT3_CONFIG, lockDeg: CAR_WHEEL_LOCKS_DEG['amg-gt3'] },",
     "  'amg-gt3': { url: '/cars/amg-gt3-evo/model/amg-gt3-evo.glb', config: AMG_GT3_CONFIG, lockDeg: CAR_WHEEL_LOCKS_DEG['amg-gt3'] },\n  'bmw-m4-gt3': { url: '/cars/bmw-m4-gt3/model/bmw-m4-gt3.glb', config: AMG_GT3_CONFIG, lockDeg: CAR_WHEEL_LOCKS_DEG['amg-gt3'] },"],
    ["satisfies Partial<Record<VehicleModelId, { url: string; config: unknown; lockDeg: number }>>;",
     "satisfies Partial<Record<VehicleModelId | 'bmw-m4-gt3', { url: string; config: unknown; lockDeg: number }>>;"],
    ["vehicle is PortedKind =>", "vehicle is Extract<PortedKind, VehicleModelId> =>"],
    ["  vehicle === 'lc25' ? 'lc25' : isPortedKind(vehicle) ? vehicle : 'f1';", "  isBmwSpec(vehicle) ? 'bmw-m4-gt3' : vehicle === 'lc25' ? 'lc25' : isPortedKind(vehicle) ? vehicle : 'f1';"],
    ["peer.vehicle ? carForVehicle(peer.vehicle).id : 'lc26'", "peer.vehicle ? displayedPeerCar(peer.vehicle).id : 'lc26'"],
    ["vehicle ? carForVehicle(vehicle).id : 'lc26'", "vehicle ? displayedPeerCar(vehicle).id : 'lc26'"],
    ["portedSkinFor(carForVehicle(vehicle).id, opponentCarSkin(vehicle, driverCode))", "portedSkinFor(displayedPeerCar(vehicle).id, opponentCarSkin(vehicle, driverCode))"],
    ["const car = carForVehicle(vehicle);", "const car = displayedPeerCar(vehicle);"],
  ].reduce((code, [from, to]) => once(code, from, to), source),
  "lib/net/wire.ts": league.wire,
  "lib/net/state-codec.ts": source => once(source, "export const PROTOCOL_VERSION = 3;",
    "export const PROTOCOL_VERSION = 5; // Standalone fixed-car official sessions."),
  "components/hud/styles/BladeOrder.tsx": league.blade,
  "components/hud/styles/EnduranceHud.tsx": league.endurance,
  "components/hud/styles/PitWallHud.tsx": league.pitwall,
  "components/hud/styles/RacingLineHud.tsx": league.racingLine,
  "components/hud/styles/F1LikeHud.tsx": league.f1Like,
  "components/hud/styles/BlocksHud.tsx": league.blocks,
  "components/hud/styles/TracksideHud.tsx": league.trackside,
  "components/F1TelemetryHud.tsx": source => once(league.telemetryHud(source),
    '        className={`absolute left-1/2 w-max max-w-[calc(100cqw-2rem)]',
    '        data-driver-native-notices=""\n        className={`absolute left-1/2 w-max max-w-[calc(100cqw-2rem)]'),
  "components/hud/styles/GrandPrixHud.tsx": league.grandPrix,
  "components/hud/RaceIncidentFeed.tsx": league.vscFeed,
  "lib/render/gltf-loader.ts": source => once(source,
    "  const loader = new GLTFLoader().setMeshoptDecoder",
    "  const loader = new RetryGltfLoader().setMeshoptDecoder"
  ).replace(/^(export function createGltfLoader\(\): GLTFLoader \{)/m,
    readFileSync(path.join(here, "racewall/asset-retry.txt"), "utf8") + "\n$1"
  ),
  "components/menu/LoadingScreen.tsx": source => once(source,
    '{progress.anyFailed ? (',
    '{progress.tasks.some(task => task.id !== "shaders" && task.status === "failed") ? ('
  ),
  "lib/sim/opponent-audio.ts": source => once(source,
    "    const res = await fetch(withBasePath(`${assetDir}manifest.json`));",
    "    if (!" + soundBanks + ".includes(assetDir)) throw new Error('No local sample bank for this car');\n    const res = await fetch(withBasePath(`${assetDir}manifest.json`));"),
  "lib/base-path.ts": source=>once(source,
    "const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\\/+$/, '');",
    "const BASE_PATH = typeof document !== 'undefined' ? new URL('.', document.baseURI).pathname.replace(/\\/+$/, '') : '';"),
  "lib/hosted-content.ts": source => once(
    once(source,'new Set(["lc26", "lc25"])','new Set(["lc26", "lc25", "amg-gt3", "bmw-m4-gt3"])'),
    'new Set(["rwanda_official_short", "rwanda_official"])',
    `new Set(${JSON.stringify(practiceTrackIds)})`
  ),
  "lib/net/wire.ts": source => source.replaceAll("rwanda_official_short", "sepang_practice"),
  "lib/render/tyre-wrap.ts": source => source
    .replaceAll("pirelli-2025-ps-", "pitwall-")
    .replace("pirelli-2025-wet-nuzzi", "pitwall-wet")
    .replace(" || !HOSTED_CONTENT", ""),
  "components/ui/LibreCorsaLogo.tsx": () => readFileSync(path.join(here,"racewall/brand.tsx"),"utf8"),
  "lib/track-data.ts": source => source.replaceAll("rwanda_official_short", "sepang_practice"),
  "lib/sim/race-setup.ts": source => once(source,"laps: int(r.laps, 1, 50, d.laps)","laps: int(r.laps, 1, 56, d.laps)"),
  "lib/track-registry.ts": source => once(
    once(source, 'import { text as tx } from "@/lib/text";', 'import { text as tx, textLocale } from "@/lib/text";'),
    'export const TRACKS: TrackInfo[] = (trackIndex as TrackInfo[]).filter((t) => trackListed(t.id));',
    `export const TRACKS: TrackInfo[] = (trackIndex as TrackInfo[]).filter((t) => trackListed(t.id)).map((track) => ({
  ...track,
  get layout() {
    if (/^zh/i.test(textLocale())) {
      if (track.id === "sepang_practice") return "大奖赛布局";
      if (${JSON.stringify(practiceTrackIds)}.includes(track.id)) return "自由练习";
    }
    return track.layout;
  },
}));`
  ),
  "lib/sim/runtime/worker-sim-host.ts": source => once(source,
    'new URL("./sim-worker.ts", import.meta.url)',
    'new URL("./assets/sim-worker.js", document.baseURI)'
  ),
  "lib/render/car-lod.ts": source => once(source,
    'new URL("./car-lod-worker.ts", import.meta.url)',
    'new URL("./assets/car-lod-worker.js", document.baseURI)'
  ),
  "lib/sim/CarAudio.ts": source => [
    ["id: 'f12026', assetDir: '/cars/f12026/audio/'", "id: 'f12026', assetDir: '/cars/pitwall-lc26-recorded/audio/'"],
    ["    const bank = new Lc26SoundBank(", "    let bank = new Lc26SoundBank("],
    ["    const ok = await bank.load(CAMERA_MODES[this.cameraMode].interiorAudio ? 'int' : 'ext');",
      "    const view = CAMERA_MODES[this.cameraMode].interiorAudio ? 'int' : 'ext';\n" +
      "    let ok = " + soundBanks + ".includes(this.sound.assetDir) && await bank.load(view);\n" +
      "    if (!ok && loadId === this.bankLoadId && this.ctx === ctx && this.sound.id === 'lc25') {\n" +
      "      bank.dispose();\n      bank = new Lc26SoundBank(ctx, this.bankDestination ?? this.masterGain ?? ctx.destination, '/cars/lc25/audio/', this.sound.popTuning);\n" +
      "      ok = await bank.load(view);\n    }"],
  ].reduce((code,[from,to])=>once(code,from,to),source),
  "lib/sim/f12025-car/Lc25Sim.ts": source => once(source,
    "assetDir: HOSTED_CONTENT ? '/cars/lc25-v6/audio/' : '/cars/lc25/audio/',",
    "assetDir: '/cars/pitwall-f1-field/audio/',"),
  "lib/sim/lc26-audio.ts": source => once(source,
    "export function prefetchSoundBank(assetDir: string): void {\n  if (typeof window === 'undefined') return;",
    "export function prefetchSoundBank(assetDir: string): void {\n  if (typeof window === 'undefined' || !" + soundBanks + ".includes(assetDir)) return;"
  ),
  "lib/audio/music-catalog.ts": source => {
    // The optional menu soundtrack isn't in this local package. Leave car audio intact.
    const catalogue = source.match(/export const MUSIC_TRACKS: readonly MusicTrack\[\] = \[\n[\s\S]*?\n\];/);
    assert(catalogue);
    return once(source, catalogue[0], "export const MUSIC_TRACKS: readonly MusicTrack[] = [];");
  },
  "lib/mods/launcher-imports.ts": source => {
    const probe = source.match(/async function askLauncher\(\): Promise<LauncherPresence> \{\n[\s\S]*?\n\}/);
    assert(probe);
    return once(source, probe[0], 'async function askLauncher(): Promise<LauncherPresence> { return "none"; }');
  },
  "components/settings/panes/AudioPane.tsx": source => once(source,
    '      <SettingsCard title={tx("music")} rows={[musicOn, menuMusic, raceMusicOn, raceMusic, replayMusic]} />\n' +
    '      {POOLS.map((pool) => (\n' +
    '        <SettingsCard key={pool} title={tx(POOL_TITLE[pool])} rows={TRACK_ROWS[pool]} />\n' +
    '      ))}\n',
    ''
  ),
  "components/hud/TouchControls.tsx": source => once(source,
    '`calc(env(safe-area-inset-${side}, 0px) + ${px}px)`',
    '`calc(max(env(safe-area-inset-${side}, 0px), var(--host-${side}, 0px)) + ${px}px)`'
  ),
  "lib/drive-session.ts": source => league.session(once([
    ['import { carById, carForVehicle, carOvertakingRules, portedSkinFor, type CarId } from "@/lib/cars/car-registry";',
     'import { carById, carOvertakingRules, portedSkinFor, type CarId } from "@/lib/cars/car-registry";\nimport { displayedPeerCar } from "@pitwall/spec-car";'],
  ].reduce((code,[from,to])=>once(code,from,to),source).replaceAll("carForVehicle(","displayedPeerCar("), "    let physics = createCar(vehicleNow, null);",
    readFileSync(path.join(here, "racewall/capture.txt"), "utf8") + "\n" +
    '    Object.assign(window, { __lcRaceRoomScene: () => {\n' +
    '      if (disposed || this.snapshot.gpuLost) return "loading";\n' +
    '      if (!this.snapshot.assetsReady) return "loading";\n' +
    '      if (!builtCircuit.sceneGroup.getObjectByName("CircuitTrack") || builtCircuit.sceneGroup.getObjectByName("FallbackProceduralGroup")?.visible || !(carRig.getLc26Body() || carRig.chassisGroup.getObjectByName("PORTED_BODY"))) return "failed";\n' +
    '      return appPhaseNow === "title" ? "ready" : appPhaseNow === "driving" ? "driving" : "loading";\n' +
    '    }});\n' +
    '    if (location.hostname === "127.0.0.1" && new URLSearchParams(location.search).has("proof")) {\n' +
    '      Object.assign(window, { __labWarmupAutomation: (action: "guide" | "park", offset?: { ahead: number; across: number }) => {\n' +
    '        const room = multiplayerSync.pitwallRoom;\n' +
    '        if (room?.warmup?.stage !== "lap") return false;\n' +
    '        const pilot = physics as typeof physics & { aiAutopilot?: boolean; aiPaceScale?: number; aiSpeedCapMs?: number;\n' +
    '          pitwallDriveRestartGrid?: (x: number, z: number, yaw: number, speed: number) => void; pitwallReleaseRestartGrid?: () => void };\n' +
    '        if (action === "guide") { pilot.aiAutopilot = true; pilot.aiPaceScale = .75; pilot.aiSpeedCapMs = 28; return true; }\n' +
    '        const own = room.warmup.drivers.find(d => d.id === room.self);\n' +
    '        const target = own?.gridTarget;\n' +
    '        if (!target || own?.progress == null || own.progress < target.progress - 8 ||\n' +
    '            Math.hypot(target.x - physics.worldPosition.x, target.z - physics.worldPosition.z) > 9 ||\n' +
    '            !pilot.pitwallDriveRestartGrid || !pilot.pitwallReleaseRestartGrid) return false;\n' +
    '        const ahead = offset?.ahead ?? 0, across = offset?.across ?? 0;\n' +
    '        if (!Number.isFinite(ahead) || !Number.isFinite(across) || Math.hypot(ahead, across) > 4) return false;\n' +
    '        const sin = Math.sin(target.yawRad), cos = Math.cos(target.yawRad);\n' +
    '        pilot.aiAutopilot = false;\n' +
    '        pilot.pitwallDriveRestartGrid(target.x + ahead * sin + across * cos, target.z + ahead * cos - across * sin, target.yawRad, 0);\n' +
    '        pilot.pitwallReleaseRestartGrid();\n' +
    '        return true;\n' +
    '      }, __labDrivingState: () => ({\n' +
    '        phase: appPhaseNow, paused: this.snapshot.paused, assetsReady: this.snapshot.assetsReady, position: physics.worldPosition.toArray(),\n' +
    '        carId: carIdNow, vehicleModel: vehicleNow,\n' +
    '        playerCamera: cameraOverride ?? settings.camera ?? DEFAULT_DRIVING_CAMERA,\n' +
    '        right: new THREE.Vector3(-1, 0, 0).applyQuaternion(physics.worldQuaternion).toArray(),\n' +
    '        speed: physics.vxMs, steer: physics.steerAngleNorm, yaw: physics.yawRateRadS, s: physics.sMeters,\n' +
    '        trackId, pitLane: Boolean(track.pitLane), lastLapTimeMs: physics.telemetry.lastLapTimeMs,\n' +
    '        pitBox: (() => {\n' +
    '          const lane = track.pitLane, official = multiplayerSync.inPitwallRace, race = mpRaceOf(raceNow());\n' +
    '          const box = official && race ? lane?.boxes[race.gridSlot] : null;\n' +
    '          const marker = pitBoxVisual?.group;\n' +
    '          const read = (b: NonNullable<typeof box>) => ({ index: b.index, number: b.index + 1, x: b.x, z: b.z, laneM: b.laneM });\n' +
    '          return { assignment: box ? read(box) : null, marked: marker ? { index: marker.userData.boxIndex, visible: marker.visible } : null,\n' +
    '            visibleMarkers: scene.children.filter(o => o.name === "player-pit-box" && o.visible).length,\n' +
    '            boxes: lane?.boxes.map(read) ?? [], pitLaneM: physics.telemetry.pitLane?.laneM ?? null };\n' +
    '        })(),\n' +
    '        drillPitBoxes: (aiFieldOf(raceNow()) as AiOpponentField | null)?.pitwallPitBoxes?.() ?? [],\n' +
    '        safetyCarRender: safetyCarView?.proof() ?? null,\n' +
    '        paints: Object.fromEntries([...latestRemotePeers, ...(aiFieldOf(raceNow())?.peers() ?? [])].flatMap(peer => {\n' +
    '          const rig = visualFx.getOpponentRig(peer.peerId);\n' +
    '          return rig?.root.userData.pitwallPaint ? [[peer.driverCode, rig.root.userData.pitwallPaint]] : [];\n' +
    '        })),\n' +
    '        contact: { shared: multiplayerSync.pitwallServerContact, count: multiplayerSync.pitwallAppliedContacts, last: multiplayerSync.pitwallLastContact, peers: latestRemotePeers.map(p => ({ id: p.peerId, stale: p.stale === true, desync: p.desync === true, passThrough: p.passThrough === true })) },\n' +
    '        raceSetup: this.raceSetup?.(), conditions: settings.conditions, aiSkill: settings.aiSkill,\n' +
    '        observerCockpit: (() => {\n' +
    '          const id = visualFx.pitwallCockpitPeer;\n' +
    '          const rig = id ? visualFx.getOpponentRig(id) : null;\n' +
    '          if (!id || !rig) return null;\n' +
    '          const wheel = rig.getLc26Body()?.getObjectByName("STEER_BASE") ?? rig.chassisGroup.getObjectByName("STEER");\n' +
    '          let meshes = 0;\n' +
    '          if (rig.root.visible) wheel?.traverseVisible(obj => { if ((obj as THREE.Mesh).isMesh) meshes++; });\n' +
    '          const center = wheel && meshes ? new THREE.Box3().setFromObject(wheel).getCenter(new THREE.Vector3()).project(camera).toArray() : null;\n' +
    '          return { id: raceView.enabled ? id : drill.viewedDriverId ?? id, rigId: id, wheel: wheel?.name ?? null, meshes, center };\n' +
    '        })(),\n' +
    '        room: multiplayerSync.pitwallRoom, race: physics.telemetry.race,\n' +
    '        drill: drill.sample?.(), drillRoom: drill.room, drillView: { driver: drill.viewedDriverId, camera: drill.camera },\n' +
    '        broadcast: { camera: raceView.camera, target: raceView.target, rendered: raceView.rendered, position: raceView.cameraPosition, motion: raceView.motion },\n' +
    '        noOffTrackReturn: physics.pitwallNoRecovery === true,\n' +
    '        hostRaceTime: multiplayerSync.hostNowMs(), roomOnline: multiplayerSync.pitwallOnline, limiterMs: physics.speedLimiterMs,\n' +
    (useFidelity ? '        physicsFidelity: (() => {\n' +
      '          const c = (physics as unknown as { vehicle?: { config?: any } }).vehicle?.config;\n' +
      '          return { aero: !!c?.aero?.rhMap && !!c?.aero?.plankPhysics, power: c?.pitwallPowerFidelity === true, tyres: c?.tyreCompounds?.[c?.compoundSlots?.soft]?.wear?.loadScaled === true };\n' +
      '        })(),\n' : '') +
    '        assetStatus: { ...Object.fromEntries(assetProgress.get().tasks.map(task => [task.id, task.status])),\n' +
    '          originalTrack: Boolean(builtCircuit.sceneGroup.getObjectByName("CircuitTrack")) && !builtCircuit.sceneGroup.getObjectByName("FallbackProceduralGroup")?.visible,\n' +
    '          originalCar: Boolean(carRig.getLc26Body() || carRig.chassisGroup.getObjectByName("PORTED_BODY")) }\n' +
    '      }) });\n' + readFileSync(path.join(here, "racewall/voluntary-pit-fixture.txt"), "utf8") + '    }'
  )),
  "lib/sim/race-session.ts": source => league.results(once(once(once(source,
    "    const aheadS = a ? (timer.gapS(raceTimeS, a.id, me.distM) ?? (a.distM - me.distM) / Math.max(5, me.speedMs)) : null;\n    const behindS = b && b.finishTimeS === null ? (timer.gapS(raceTimeS, me.id, b.distM) ?? (me.distM - b.distM) / Math.max(5, b.speedMs)) : null;",
    "    const aheadTimed = a ? timer.gapS(raceTimeS, a.id, me.distM) : null;\n    const behindTimed = b && b.finishTimeS === null ? timer.gapS(raceTimeS, me.id, b.distM) : null;\n    const aheadS = a ? (aheadTimed ?? (a.distM - me.distM) / Math.max(5, me.speedMs)) : null;\n    const behindS = b && b.finishTimeS === null ? (behindTimed ?? (me.distM - b.distM) / Math.max(5, b.speedMs)) : null;"),
    "gapS: aheadS, changeS:", "gapS: aheadS, estimated: aheadTimed === null, changeS:"),
    "gapS: behindS, changeS:", "gapS: behindS, estimated: behindTimed === null, changeS:")),
  "types/f1.ts": source => league.types(once(source,
    "  /** How the gap moved over the last few seconds (s; + = growing); absent until known */",
    "  /** At race start, the simulator falls back to a distance/speed estimate until there is split history. */\n  estimated?: boolean;\n  /** How the gap moved over the last few seconds (s; + = growing); absent until known */")),
  "components/LibreCorsaSimulator.tsx": source => {
    const replacements = [
      ["  onRestart?: () => void;","  onRestart?: () => void;\n  raceEvent?: { race: Partial<RaceSetup>; conditions: Pick<SessionConditions, 'weather' | 'timeOfDay'>; aiSkill: number } | null;"],
      ["onSelectTrack, onRestart }) => {","onSelectTrack, onRestart, raceEvent }) => {\n  const applyEvent = (saved: PlayerSettings) => raceEvent ? parsePlayerSettings({ ...saved,\n    race: { ...saved.race, ...raceEvent.race }, aiSkill: raceEvent.aiSkill, timeOfDayChosen: true,\n    conditions: { ...saved.conditions, ...raceEvent.conditions, weatherNodes: undefined, timeScale: 0 },\n  }) : saved;"],
      ["        settings: loadPlayerSettings(),", "        settings: applyEvent(loadPlayerSettings()),"],
      ["    setSettings(loaded);\n    setOnboarded", "    setSettings(applyEvent(loaded));\n    setOnboarded"],
      ["    savePlayerSettings(settings);\n  }, [settingsHydrated, settings]);", "    if (!raceEvent) savePlayerSettings(settings);\n  }, [settingsHydrated, settings, raceEvent]);"],
      ["  const handleChangeRaceSetup = useCallback((patch: Partial<RaceSetup>) => {", "  const handleChangeRaceSetup = useCallback((patch: Partial<RaceSetup>) => {\n    if (raceEvent) return;"],
      ["setSettings((prev) => ({ ...prev, race: { ...prev.race, ...patch } }));\n  }, []);", "setSettings((prev) => ({ ...prev, race: { ...prev.race, ...patch } }));\n  }, [raceEvent]);"],
      ["  const handleChangeConditions = useCallback((conditions: SessionConditions) => {", "  const handleChangeConditions = useCallback((conditions: SessionConditions) => {\n    if (raceEvent) return;"],
      ["  }, [trackTimeOfDay]);\n  /** Simulation realism:", "  }, [trackTimeOfDay, raceEvent]);\n  /** Simulation realism:"],
      ["  const handleChangeAiSkill = useCallback((aiSkill: number) => {", "  const handleChangeAiSkill = useCallback((aiSkill: number) => {\n    if (raceEvent) return;"],
      ["if (session) aiFieldOf(session.race)?.setSkill(aiSkill);\n  }, [session]);", "if (session) aiFieldOf(session.race)?.setSkill(aiSkill);\n  }, [session, raceEvent]);"],
      ["onChangeRaceSetup: career.driving ? undefined : handleChangeRaceSetup,", "onChangeRaceSetup: career.driving || raceEvent ? undefined : handleChangeRaceSetup,"],
    ];
    return league.simulator(replacements.reduce((code, [from, to]) => once(code, from, to), source));
  },
  "components/menu/CarBrowser.tsx": source => league.cars(source),
  "components/menu/TitleMenu.tsx": source => league.menu(once(
    once(source,
      "  ];\n  const panelItems = items.filter((i) => i.panel);",
      `  ];\n  const practiceOnly = trackId !== "sepang_practice";\n  const onlineItems = new Set(["multiplayer","career","mods","request","support","whatsNew","challenge", ...(practiceOnly ? ["race"] : [])]);\n  items.splice(0, items.length, ...items.filter(item => !onlineItems.has(item.id)));\n  const panelItems = items.filter((i) => i.panel);`
    ),
    '            <InputHint pad={pad} />',
    `            <a href="/about/" className="racewall-entry" target="_blank" rel="noopener">源码与署名</a>\n            {<button className="racewall-entry" type="button" onClick={() => window.dispatchEvent(new Event("racewall-open"))}>车队工程台</button>}
            <InputHint pad={pad} />`
  ))
};
for (const [name, hooks] of Object.entries({
  "components/hud/styles/PhoneHud.tsx": [phoneLayoutHooks(once).query],
  "components/hud/BoardWidget.tsx": [phoneLayoutHooks(once).board],

  "lib/render/scan-materials.ts": [sepangLightingPort(once).material],
  "lib/render/golden-hour-environment.ts": [sepangLightingPort(once).environment],
  "lib/render/virtual-mirror.ts": [driverViewPort(once).mirror],
  "components/hud/StartLights.tsx": [startGoBannerPort.go],
  "lib/scene-builder.ts": [whiteLinePaintHooks(once).scene],
  "lib/net/state-codec.ts": [audio.codec, halo.codec],
  "lib/net/wire.ts": [audio.wire, halo.wire],
  "lib/sim/multiplayer-sync.ts": [audio.manager, redService.manager],
  "lib/drive-session.ts": [mixedAi.session, audio.session, halo.session, phaseMap.driver, redLaps.driver, redService.driver, whiteLinePaintHooks(once).driver, guardrailPanelDriverHook(once), spectatorCockpit.session, driverHalo.mount, sepangLightingPort(once).session, drillRenderPort(once), withoutSoundtrack],
  "lib/sim/visual-fx.ts": [spectatorCockpit.visual],
  "lib/sim/ai-opponents.ts": [audio.drill, redLaps.ai, aiContact.ai, redService.ai, timedAiPit.ai, aiPitPenalty.ai, practiceAiLaunch, mixedAi.ai, halo.drill],
  "lib/sim/pit/ai-pit.ts": [aiContact.pit, timedAiPit.pit, aiPitPenalty.pit],
  "lib/sim/race-session.ts": [redLaps.results],
  "lib/sim/car-damage.ts": [redService.damage],
  "lib/sim/CarAudio.ts": [audio.engine],
  "lib/sim/opponent-audio.ts": [audio.opponent, shiftAudio.opponent],
  "lib/sim/lc26-audio.ts": [shiftAudio.driver],
  "types/f1.ts": [phaseMap.types, pilotFlags.types],
  "components/hud/styles/hud-style-parts.tsx": [phaseMap.shared],
  "components/hud/styles/BladeOrder.tsx": [phaseMap.blade, pilotFlags.blade],
  "components/hud/styles/EnduranceHud.tsx": [pilotFlags.endurance],
  "components/hud/styles/PitWallHud.tsx": [pilotFlags.pitwall],
  "components/hud/styles/RacingLineHud.tsx": [pilotFlags.racingLine],
  "components/hud/styles/F1LikeHud.tsx": [pilotFlags.f1Like],
  "components/hud/styles/BlocksHud.tsx": [pilotFlags.blocks],
  "components/hud/styles/TracksideHud.tsx": [pilotFlags.trackside],
  "components/hud/styles/PhoneHud.tsx": [pilotFlags.phone, driverHalo.phone],
  "components/hud/styles/BladeHud.tsx": [driverHalo.blade],
  "components/hud/styles/GrandPrixHud.tsx": [driverHalo.grandPrix],
  "components/hud/SpeedCluster.tsx": [driverHalo.minimal],
  "components/F1TelemetryHud.tsx": [pilotFlags.telemetry, formationStartOverlayHooks(once).hud, trackLimitHudHook(once), redService.hud, driverHalo.hud],
  "components/settings/panes/DisplayPane.tsx": [driverHalo.settings],
  "components/hud/StartLights.tsx": [formationStartOverlayHooks(once).lamps],
  "components/hud/styles/EnduranceMap.tsx": [phaseMap.endurance],
  "components/LibreCorsaSimulator.tsx": [audio.viewerGesture, redService.simulator],
})) {
  const previous = edits[name] ?? (source => source);
  edits[name] = source => hooks.reduce((code, transform) => transform(code), previous(source));
}
if (!fidelityFlag) {
  // All release clients (including the simulation worker and host AI) agree on the new LC26 model.
  // The upstream browser preference can still be used in explicitly isolated A/B builds.
  edits["lib/cars/lc26-engine.ts"] = () =>
    "export function setLc26OnRigidBody(_rigid: boolean): void {}\n" +
    "export function lc26OnRigidBody(): boolean { return true; }\n";
  // Separate laps under the old handling and make existing multiplayer version checks reject old clients.
  const lc26Offset = fidelity === "combined" || fidelity === "power" ? 560 : 540;
  const older = lc26Offset === 560 ? "520, 530, 540, 550" : "520, 530";
  edits["lib/sim/lap-types.ts"] = source => once(
    once(source, "const LC26_RIGID_BODY_OFFSET = 530;", `const LC26_RIGID_BODY_OFFSET = ${lc26Offset};`),
    "lc26Offset: 530, priorLc26Offsets: [520]", `lc26Offset: ${lc26Offset}, priorLc26Offsets: [${older}]`);
}
if (useFidelity) {
  edits["lib/sim/f12026-car/Lc26Sim.ts"] = source => once(
    once(source, "import type { BuiltTrackData }", 'import { fidelityProfile } from "@lc26-ab/profile";\nimport type { BuiltTrackData }'),
    "export function createLc26Sim(track: BuiltTrackData, root?: THREE.Object3D | null, profile: CarSimProfile = LC26_SIM_PROFILE)",
    `const BUILT_LC26_PROFILE = fidelityProfile(LC26_SIM_PROFILE, ${JSON.stringify(fidelity)});\n` +
      "export function createLc26Sim(track: BuiltTrackData, root?: THREE.Object3D | null, profile: CarSimProfile = BUILT_LC26_PROFILE)");
  if (fidelity === "combined" || fidelity === "power") {
    const energySession = riseErsTimedSessionSourcePatch(once);
    const driveBase = edits["lib/drive-session.ts"];
    edits["lib/drive-session.ts"] = source => energySession.drive(driveBase(source));
    edits["lib/sim/f12026-car/F12026CarSim.ts"] = source => sepangAeroSourcePatch(energySession.car(league.recovery(source)), once);
    edits["lib/sim/overtaking-rules.ts"] = source => overtakeRuleSourcePatch(energySession.rules(source), once);
    edits["lib/sim/f12026-car/VehiclePhysics.ts"] = source => powerFidelitySourcePatch(league.aero(source));
    edits["lib/sim/f12026-car/ers-2026.ts"] = ersDeploymentSourcePatch;
    edits["lib/sim/f1-energy-circuits.ts"] = riseErsGeographySourcePatch;
    edits["lib/sim/straight-mode-zones.ts"] = sepangStraightModeSourcePatch;
  }
}
const shims = {
  "next/link": path.join(here, "link.tsx"),
  "next/dynamic": path.join(here, "dynamic.tsx")
};
const adapter = {
  name: "librecorsa-standalone",
  setup(builder) {
    builder.onResolve({ filter: /^next\/(?:link|dynamic)$/ }, args => ({ path: shims[args.path] }));
    builder.onResolve({ filter: /^@pitwall\/zh-hans$/ }, () => ({ path: simplifiedChinesePath }));
    for (const [alias, file] of [
      ["race-room", "room-protocol.ts"], ["drill", "drill-bridge.ts"], ["broadcast", "broadcast-bridge.ts"],
      ["spec-car", "spec-car.ts"], ["sc-view", "safety-car-view.ts"],
      ["white-line-paint", "white-line-paint.ts"],
      ["start-gantry", "start-gantry.ts"], ["guardrail-panels", "guardrail-panels.ts"], ["marshal-panel-feed", "marshal-panel-feed.ts"],
      ["practice-marshal", "practice-marshal.ts"], ["sepang-weekend", "sepang-weekend.ts"],
      ["sepang-atmosphere", "sepang-atmosphere.ts"],
      ["race-quality", "race-quality.mjs"],
      ["sc-motion", "safety-car-motion.ts"], ["phase-map", "phase-map.tsx"], ["red-service", "red-service.ts"],
      ["halo-instrument", "broadcast-cockpit.tsx"], ["halo-feed", "broadcast-cockpit-feed.ts"], ["driver-halo-settings", "driver-halo-settings.ts"],
    ]) {
      builder.onResolve({ filter: new RegExp(`^@pitwall/${alias}$`) }, () => ({ path: path.join(here, "racewall", file) }));
    }
    builder.onResolve({ filter: /public\/tracks\/sepang_practice\/track_data\.json$/ }, () => ({
      path: path.join(practiceRoot,"sepang_practice/track_data.json")
    }));
    builder.onLoad({ filter: /[\\/]public[\\/]tracks[\\/]index\.json$/ }, () => ({
      contents: JSON.stringify(practice.map(layout => layout.index)), loader: "json"
    }));
    builder.onLoad({ filter: /[\\/]home[\\/]circuit-outlines\.json$/ }, () => {
      const outlines = Object.fromEntries(practiceTrackIds.map(id => {
        const {samples} = JSON.parse(readFileSync(path.join(practiceRoot,id,"track_data.json"),"utf8"));
        const xs=samples.map(row=>row.p[0]), zs=samples.map(row=>row.p[2]);
        const x0=Math.min(...xs), z0=Math.min(...zs), scale=960/(Math.max(...xs)-x0);
        const points=samples.map(row=>[20+(row.p[0]-x0)*scale,20+(row.p[2]-z0)*scale].map(v=>+v.toFixed(1)));
        return [id,{w:1000,h:Math.ceil(40+(Math.max(...zs)-z0)*scale),
          d:"M"+points.filter((_,i)=>!(i%2)).map(p=>p.join(" ")).join("L")+"Z",
          start:[...points[0],Math.round(Math.atan2(zs[1]-zs[0],xs[1]-xs[0])*180/Math.PI)]}];
      }));
      return {contents:JSON.stringify(outlines),loader:"json"};
    });
    builder.onLoad({filter:/[\\/]home[\\/]whats-new\.json$/}, () => ({
      contents:JSON.stringify([{date:"2026-12-13",title:"PITWALL RACE",items:["雪邦国际赛车场 · 24 台车","斯帕 · 20 台车"]}]),loader:"json"
    }));
    builder.onLoad({ filter: /\.json$/ }, args => {
      if (args.path !== simplifiedChinesePath && !args.path.includes(path.sep+"i18n"+path.sep)) return;
      const source = readFileSync(args.path, "utf8");
      const branded = source.replaceAll("RISE Motordrome", "PITWALL RACE").replace(/\bLibreCorsa\b(?!\.org)/g, "PITWALL RACE");
      // gameBy credits the original game. Never pair the fork's name with the upstream author.
      if (!source.includes('"gameBy"')) return { contents: branded, loader: "json" };
      const original = JSON.parse(source);
      const messages = JSON.parse(branded);
      const hans = args.path === simplifiedChinesePath;
      const locale = hans ? "zh-Hans" : path.basename(path.dirname(args.path));
      const loading = hans ? messages.menu.loading : messages.loading;
      const credit = hans ? original.menu.loading.gameBy : original.loading.gameBy;
      assert(credit.includes("LibreCorsa") && credit.includes("{maker}"), "Unexpected original game credit");
      loading.gameBy = ({
        "zh-Hans": "本站移植与运营 <name>PITWALL</name> · 原作 LibreCorsa 开发者 <name>{maker}</name>",
        "zh-Hant": "本站移植與營運 <name>PITWALL</name> · 原作 LibreCorsa 開發者 <name>{maker}</name>",
        en: "Adapted and hosted by <name>PITWALL</name> · Original LibreCorsa by <name>{maker}</name>",
      })[locale] ?? credit;
      assert(!loading.gameBy.includes("PITWALL RACE") && loading.gameBy.includes("LibreCorsa"));
      return { contents: JSON.stringify(messages), loader: "json" };
    });
    if (useFidelity) builder.onResolve({ filter: /^@lc26-ab\/(?:profile|power)$/ }, args => ({
      path: path.join(here, "physics-ab/fidelity", args.path.slice("@lc26-ab/".length) + ".ts"),
    }));
    // Resolve React against the pinned upstream lock for both the app and its shims.
    builder.onResolve({ filter: /^(?:react|react-dom)(?:\/.*)?$/ }, args => {
      if (!args.importer.startsWith(here + path.sep)) return;
      return { path: require.resolve(args.path) };
    });
    builder.onLoad({ filter: /\.(tsx|ts)$/ }, args => {
      const name = path.relative(path.join(upstream, "src"), args.path).replaceAll("\\", "/");
      const transform = edits[name];
      if (!transform && !/^(components|i18n|lib)\//.test(name)) return;
      const input = readFileSync(args.path, "utf8").replaceAll("\r\n", "\n");
      let contents = transform ? transform(input) : input;
      if (name === "lib/sim/CarAudio.ts") contents=contents.replace(/const F1_SAMPLE_LAYERS: SampleLayerDef\[\] = \[[\s\S]*?\n\];/,"const F1_SAMPLE_LAYERS: SampleLayerDef[] = [];");
      contents = electricHud(name,contents);
      if (name === "components/menu/CircuitBrowser.tsx") contents=contents.replace('"pitwall-park-line"',JSON.stringify(path.join(here,"racewall/luogang-line.json")));
      if (name === "components/menu/TitleMenu.tsx") contents=contents.replace(/<CreditRow title=\{tx\("sceneryTitle"\)\}[\s\S]*?<\/CreditRow>/,'<a href="/about/" target="_blank" rel="noreferrer">PITWALL RACE · Powered by LibreCorsa</a>');
      if (name === "lib/model-source.ts") contents=contents.replace(/const RISE_SOURCE:[\s\S]*?\n};/,"")
        .replace('track.quality === "original" ? RISE_SOURCE : null','null');
      if (name === "lib/render/circuit-night-lights.ts" || name === "lib/ktx2-models.ts")
        contents=contents.replace(/^.*rwanda_official.*$/gm,"");
      if (name === "lib/net/weekly-challenge.ts" || name === "lib/career/ladder.ts") {
        contents=contents.replace('rwanda_official_short: 91','spa_francorchamps_practice: 140')
          .replace('rwanda_official: 105','sepang_practice: 112')
          .replaceAll('rwanda_official_short','spa_francorchamps_practice').replaceAll('rwanda_official','sepang_practice');
      }
      if (name.startsWith("lib/")) contents=contents.replaceAll('"LIBRECORSA"', '"PITWALL"')
        .replaceAll("LibreCorsa app on","PITWALL RACE on").replaceAll("LibreCorsa performance report","PITWALL RACE performance report");
      if (/^(lib|components|i18n)\//.test(name)) contents = contents.replace(/\bLibreCorsa\b(?!\.org)/g,"PITWALL RACE")
        .replaceAll("Powered by PITWALL RACE","Powered by LibreCorsa");
      return {
        contents,
        loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
        resolveDir: path.dirname(args.path)
      };
    });
  }
};

mkdirSync(output, { recursive: true });
if (existsSync(dist)) {
  const resolved = realpathSync(dist);
  assert(!lstatSync(dist).isSymbolicLink() && path.dirname(resolved) === realpathSync(output) && path.basename(resolved) === "web");
  rmSync(resolved, { recursive: true });
}
mkdirSync(path.join(dist, "assets"), { recursive: true });
const bundleOptions = {
  absWorkingDir: upstream,
  tsconfig: path.join(upstream, "tsconfig.json"),
  nodePaths: [path.join(upstream, "node_modules")],
  bundle: true, minify: true, plugins: [adapter],
  define: {
    "process.env.NODE_ENV": '"production"',
    ...Object.fromEntries([
      "NEXT_PUBLIC_HOSTED_CONTENT","NEXT_PUBLIC_ONLINE_API","NEXT_PUBLIC_BASE_PATH",
      "NEXT_PUBLIC_SIM_WS_URL","NEXT_PUBLIC_TURN_URLS","NEXT_PUBLIC_TURN_USERNAME",
      "NEXT_PUBLIC_TURN_CREDENTIAL","NEXT_PUBLIC_BUILD","NEXT_PUBLIC_MOD_CATALOGUE_URL","NEXT_PUBLIC_SITE_URL"
    ].map(name => ["process.env."+name, '""']))
  }
};
const result = await build({
  ...bundleOptions,
  jsx: "automatic", target: ["es2022"], platform: "browser",
  format: "esm", splitting: true, chunkNames: "chunks/[name]-[hash]",
  outdir: path.join(dist, "assets"), legalComments: "linked",
  entryPoints: {
    app: path.join(here, "entry.tsx"),
    "sim-worker": path.join(upstream, "src/lib/sim/runtime/sim-worker.ts"),
    "car-lod-worker": path.join(upstream, "src/lib/render/car-lod-worker.ts")
  },
  metafile: true
});
await build({
  ...bundleOptions,
  entryPoints: [path.join(here, "racewall/net-runtime.ts")], outfile: path.join(output, "race-runtime.cjs"),
  platform: "node", target: ["node22"], format: "cjs",
  external: ["bufferutil", "utf-8-validate"],
});
cpSync(path.join(upstream, "node_modules/ws/LICENSE"), path.join(output, "race-runtime.LICENSE"));
// The original colour, type and layout tokens. Add the locally bundled Latin faces.
const font = (family, file, weight, style) => "@font-face{font-family:" + family +
  ';src:url("./fonts/'+file+'.woff2") format("woff2");font-weight:'+weight+';font-style:'+style+';font-display:swap}';
const from = path.join(upstream, "src/app/globals.css");
const uiCss = (await postcss([tailwind({ base: path.join(upstream, "src"), optimize: true })])
  .process(readFileSync(from, "utf8"), { from })).css;
const fontCss = [
  font('"LC Geist"', "geist-variable", "100 900", "normal"),
  font('"LC Geist Mono"', "geist-mono-variable", "100 900", "normal"),
  ...[600,700].flatMap(weight => ["italic","normal"].map(style => font('"LC Chakra"', "chakra-petch-"+weight+"-"+style, weight, style))),
  ':root{--font-geist:"LC Geist";--font-geist-mono:"LC Geist Mono";--font-chakra:"LC Chakra"}'
].join("\n");
const safeCss = uiCss.replace(/env\(safe-area-inset-(top|right|bottom|left)(?:,\s*0px)?\)/g,
  (_, edge) => "max(env(safe-area-inset-"+edge+",0px),var(--host-"+edge+",0px))");
const bootCss = ".lab-boot{min-height:100dvh;display:grid;align-content:center;justify-items:center;gap:.8rem;background:#08090d;color:#f5f5f5;padding:1rem}.lab-boot strong{font-size:clamp(1.5rem,5vw,3rem);font-family:var(--font-chakra),sans-serif}.lab-boot button{min-height:44px;padding-inline:1rem;color:#08090d;background:#cf0}.lab-boot button:focus-visible{outline:2px solid white;outline-offset:4px}";
writeFileSync(path.join(dist, "assets/game.css"), fontCss+"\n"+safeCss+"\n"+bootCss+"\n"+
  ["driver.css", "broadcast-pylon.css", "broadcast.css", "broadcast-cockpit.css", "broadcast-pit.css", "ui/race-timing.css"].map(file => readFileSync(path.join(here,"racewall",file),"utf8")).join("\n"));
if (!existsSync(path.join(dist,"assets/app.css"))) writeFileSync(path.join(dist,"assets/app.css"),"");
cpSync(path.join(upstream,"src/app/fonts"), path.join(dist,"assets/fonts"),{recursive:true});
for (const name of ["ai","basis","sky",...Object.keys(digests).map(file=>file.slice("public/".length))]) {
  cpSync(path.join(upstream,"public",name),path.join(dist,name),{recursive:true});
}
mkdirSync(path.join(dist,"tracks"),{recursive:true});
assert.deepEqual([...eventCircuitIds].sort(),[...practiceTrackIds].sort());
writeFileSync(path.join(dist,"tracks/index.json"),JSON.stringify(practice.map(layout => layout.index), null, 2)+"\n");
for (const { index, hashes } of practice) {
  for (const relative of Object.keys(hashes)) {
    const target = path.join(dist, "tracks", index.id, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(practiceRoot, index.id, relative), target);
  }
}
for (const file of ["pitwall-mark.webp", "pitwall-wordmark.webp"]) {
  cpSync(path.join(here, "racewall/media", file), path.join(dist, "branding", file));
}
for (const name of ["slick","intermediate","wet","art"]) {
  const file = "pitwall-" + name + ".webp";
  cpSync(path.join(here,"racewall/media/tyres",file),path.join(dist,"cars/shared/tyres",file));
}
for (const [relative, source] of stockFiles) {
  const target = path.join(dist, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(source, target);
}
cpSync(path.join(stockRoot,"CAR-MODEL-CREDITS.md"), path.join(dist,"CAR-MODEL-CREDITS.md"));
cpSync(path.join(here, "race.webmanifest"), path.join(dist, "race.webmanifest"));
cpSync(path.join(here, "index.html"), path.join(dist, "index.html"));
// Optional rights-reserved art is supplied separately from the source tree.
if (process.env.PITWALL_DRE26_MODEL) {
  const art = readFileSync(process.env.PITWALL_DRE26_MODEL);
  assert.equal(createHash("sha256").update(art).digest("hex"), "5d291314dc45a34a398a6429ecd72fa153cba2219e5d9945a2ff8f07e0b8045b");
  const dir = path.join(dist, "dre26");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "exterior.glb"), art);
  const thumb = readFileSync(path.join(path.dirname(process.env.PITWALL_DRE26_MODEL), "thumb.png"));
  assert.equal(createHash("sha256").update(thumb).digest("hex"), "307a09c108bed38997a6462f9ae23bc84d3452129d1809f4ea9130f6b2bfceba");
  writeFileSync(path.join(dir, "thumb.png"), thumb);
  const index = path.join(dist, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace("<html ", "<html data-dre26 "));
  writeFileSync(path.join(dir, "index.html"), readFileSync(index, "utf8").replace('<head>', '<head><base href="/drive/">'));
}

mkdirSync(path.join(dist, "media"), { recursive: true });
cpSync(path.join(here, "racewall/media/lobby-audio-check.m4a"), path.join(dist, "media/lobby-audio-check.m4a"));
cpSync(path.join(here, "racewall/ui"), path.join(dist,"engineer"),{recursive:true});
cpSync(path.join(here, "racewall/control-ui"), path.join(dist,"control"),{recursive:true});
cpSync(path.join(here, "racewall/results-ui"), path.join(dist,"results"),{recursive:true});
cpSync(path.join(here, "racewall/ui/live-timing.mjs"), path.join(dist, "control/race-timing.mjs"));
for (const file of ["race-timing.css", "wall.css", "mark.svg"])
  cpSync(path.join(here, "racewall/ui", file), path.join(dist, "control", file));
mkdirSync(path.join(dist, "about"), { recursive: true });
cpSync(path.join(here, "racewall/about.html"), path.join(dist, "about/index.html"));
cpSync(path.join(dist, "engineer/wall.css"), path.join(dist, "about/wall.css"));
for (const name of ["LICENSE","CREDITS.md","THIRD_PARTY_NOTICES.md"]) {
  cpSync(path.join(upstream,name),path.join(dist,name));
}
writeFileSync(path.join(dist,"UPSTREAM.txt"),
  "PITWALL RACE is adapted and operated by PITWALL. Original LibreCorsa by Alp Yalay (KhazP) and contributors.\n" +
  "https://github.com/librecorsa/librecorsa/tree/"+revision+"\n" +
  "Code: AGPL-3.0-or-later. 2026 car model: CC BY 4.0.\n" +
  "Changes: PITWALL Race, Sepang and Spa layouts, original tyre art, standalone build, driver-to-engineer telemetry, and PITWALL-operated invitation races.\n" +
  (fidelityFlag ? `Local A/B build, LC26 physics group: ${fidelity}.\n`
    : "LC26: combined ride-height and plank, hybrid brake blending, and dry-tyre fidelity profile.\n") +
  "See CREDITS.md, THIRD_PARTY_NOTICES.md and the included track NOTICE files for credits.\n"
);
writeFileSync(path.join(output,"build.json"),JSON.stringify({ revision, physicsFidelity: fidelity, localPhysicsOverride: !!fidelityFlag, digests, files: readdirSync(dist,{recursive:true}).length,
  inputs:Object.keys(result.metafile.inputs).length },null,2)+"\n");
console.log("LibreCorsa local build:",dist);

import { electricHud } from "./racewall/dre-native-port.mjs";
