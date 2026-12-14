import * as THREE from "three";
import survey from "./guardrail-panel-sites.json";
import { practicePanelSites } from "./practice-marshal";

const flags = ["yellow", "double", "green", "red", "blue", "sc", "vsc", "ss", "rs"] as const;
export type GuardrailFlag = typeof flags[number];
type Lamp = GuardrailFlag | "off";
type Phase = 0 | 1;
export type GuardrailSignal = Readonly<{ station: number; flag: GuardrailFlag; carNumber?: string }>;
export type GuardrailSignalOptions = Readonly<{ fullGreen?: boolean; nowMs?: number }>;
type FacePose = readonly [THREE.Matrix4, THREE.Matrix4?];
type FaceBucket = { mesh: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>; carNumber?: string };

const specs = survey.layouts as Record<string, { stations: number[][] }>;
const validFlag = new Set<string>(flags);
const numberPattern = /^[0-9]{1,3}$/;
// FIA 3504-2019 v2, Appendix 2 pp. 22–23. Double yellow permits 2–4 Hz;
// use 2 Hz per alternating half, matching the other implemented signals.
const phaseMs = 1000 / (2 * 2);
const colours = { yellow: "#ffd300", blue: "#294eff", red: "#ff3029", green: "#23ed66" } as const;
const up = new THREE.Vector3(0, 1, 0);
const positiveScale = new THREE.Vector3(1, 1, 1);
const enclosureScale = new THREE.Vector3(.82, .82, .82);

const stationVec = (row: number[], i: number) => new THREE.Vector3(row[i], row[i + 1], row[i + 2]);
function edge(x: number, y: number, n: number) { return Math.min(x, y, n - 1 - x, n - 1 - y); }

// Visible masks match the approved preview and FIA 3504-2019 Appendix 2 pictograms.
function panelPixel(flag: Lamp, phase: Phase, x: number, y: number, n: number) {
  if (x < 0 || x >= n || y < 0 || y >= n) return null;
  if (flag === "double") return ((x + y < n - 1) === (phase === 0)) ? colours.yellow : null;
  if (phase === 1) return null;
  if (flag === "sc" || flag === "vsc") {
    const cut = Math.min(x + y, x + n - 1 - y, n - 1 - x + y, 2 * (n - 1) - x - y);
    return edge(x, y, n) < 2 || cut < 6 ? colours.yellow : null;
  }
  if (flag === "blue" || flag === "ss" || flag === "rs")
    return edge(x, y, n) < 2 ? colours[flag === "ss" ? "red" : flag === "rs" ? "green" : "blue"] : null;
  return flag === "off" ? null : colours[flag];
}

function makePixels(flag: Lamp, phase: Phase, raceNumber?: string) {
  const textureCanvas = document.createElement("canvas");
  textureCanvas.width = 512;
  textureCanvas.height = 434;
  const ctx = textureCanvas.getContext("2d");
  if (!ctx) throw new Error("Unavailable marshal panel texture context");
  ctx.fillStyle = "#0c1116";
  ctx.fillRect(0, 0, 512, 434);
  const label = flag === "sc" || flag === "vsc" ? flag.toUpperCase() :
    phase === 0 && (flag === "ss" || flag === "rs") ? flag.toUpperCase() :
      phase === 0 && flag === "blue" ? raceNumber ?? "" : "";
  let mask: Uint8ClampedArray | undefined;
  if (label) {
    const letters = document.createElement("canvas");
    letters.width = 38;
    letters.height = 32;
    const text = letters.getContext("2d", { willReadFrequently: true });
    if (text) {
      const blue = flag === "blue", restart = flag === "ss" || flag === "rs";
      text.fillStyle = "white";
      text.textAlign = "center";
      text.textBaseline = "middle";
      text.font = `${restart ? 500 : blue ? 600 : 700} ${restart ? 27 : blue ? 26 : 21}px Arial`;
      const width = text.measureText(label).width;
      text.translate(19, 17);
      text.scale(Math.min(1, (restart ? 23 : blue ? 24 : 26) / width), 1);
      text.fillText(label, 0, 0);
      mask = text.getImageData(0, 0, 38, 32).data;
    }
  }
  for (let y = 0; y < 32; y++) for (let x = 0; x < 38; x++) {
    const textPixel = mask?.[(y * 38 + x) * 4 + 3] ?? 0;
    const pixel = panelPixel(flag, phase, x - 4, y - 1, 30);
    ctx.globalAlpha = textPixel > 70 ? Math.min(1, .54 + textPixel / 450) : pixel ? .89 + ((x * 3 + y * 5) % 13) / 120 : .49;
    ctx.fillStyle = textPixel > 70 ? "#fffdf5" : pixel ?? "#111a21";
    ctx.beginPath();
    ctx.arc(15 + x * 13, 16 + y * 13, 5.6, 0, Math.PI * 2);
    ctx.fill();
  }
  const map = new THREE.CanvasTexture(textureCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return new THREE.MeshBasicMaterial({ map, toneMapped: false });
}

function yaw(angle: number) { return new THREE.Quaternion().setFromAxisAngle(up, angle); }
function pose(x: number, y: number, z: number, angle = 0, scale = positiveScale) {
  return new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), yaw(angle), scale);
}

function surveyHardware(rows: number[][], group: THREE.Group) {
  const unit = new THREE.BoxGeometry(1, 1, 1);
  const faces = new THREE.PlaneGeometry(1.28, 1.085);
  const kinds = {
    frame: new THREE.MeshStandardMaterial({ color: 0x444b55, roughness: .55, metalness: .41 }),
    pole: new THREE.MeshStandardMaterial({ color: 0x71808a, roughness: .59, metalness: .55 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x161b21, roughness: .55, metalness: .27 }),
  };
  type Kind = keyof typeof kinds;
  const matrices: Record<Kind, THREE.Matrix4[]> = { frame: [], pole: [], dark: [] };
  function box(
    kind: Kind, parent: THREE.Matrix4, sizes: [number, number, number], at: THREE.Vector3,
    rotation = new THREE.Quaternion(),
  ) {
    matrices[kind].push(parent.clone().multiply(new THREE.Matrix4().compose(at, rotation, new THREE.Vector3(...sizes))));
  }
  const boards: FacePose[] = rows.map(row => {
    const [, x, y, z, angle, railX, railZ, railDX, railDZ] = row;
    const stand = pose(x, y, z, angle);
    for (const spread of [-.24, .24]) {
      const plate = new THREE.Vector3(railX + spread * railDX - x, -.24, railZ + spread * railDZ - z).applyAxisAngle(up, -angle);
      const railRotation = yaw(Math.atan2(railDZ, -railDX) - angle);
      box("pole", stand, [.13, .32, .045], plate, railRotation);
      box("frame", stand, [.052, .055, .08], plate.clone().add(new THREE.Vector3(0, .058, 0)), railRotation);
      const upright = new THREE.Vector3(spread, .43, -.14);
      const brace = upright.clone().sub(plate);
      box("pole", stand, [.056, brace.length(), .056], plate.clone().lerp(upright, .5),
        new THREE.Quaternion().setFromUnitVectors(up, brace.normalize()));
    }
    box("frame", stand, [.81, .085, .19], new THREE.Vector3(0, .43, -.14));
    const enclosure = stand.clone().multiply(pose(0, .43, 0, 0, enclosureScale));
    box("frame", enclosure, [1.55, 1.20, .25], new THREE.Vector3(0, .68, -.14));
    box("dark", enclosure, [1.50, 1.15, .10], new THREE.Vector3(0, .68, .005));
    box("dark", enclosure, [1.58, .072, .38], new THREE.Vector3(0, 1.27, -.045));
    for (const sign of [-1, 1]) box("frame", enclosure, [.037, 1.12, .12], new THREE.Vector3(sign * .773, .68, -.01));
    return [enclosure.clone().multiply(pose(0, .68, .068)), enclosure.clone().multiply(pose(0, .68, -.273, Math.PI))];
  });
  let instances = 0;
  for (const key of Object.keys(kinds) as Kind[]) {
    const instancesForKind = matrices[key];
    const mesh = new THREE.InstancedMesh(unit, kinds[key], instancesForKind.length);
    mesh.name = "Guardrail panel fittings · " + key;
    instancesForKind.forEach((instance, i) => mesh.setMatrixAt(i, instance));
    mesh.computeBoundingSphere();
    group.add(mesh);
    instances += instancesForKind.length;
  }
  return {
    boards, faces, instances,
    dispose() {
      unit.dispose();
      faces.dispose();
      for (const material of Object.values(kinds)) material.dispose();
    },
  };
}

function practiceHardware(rows: readonly number[][]) {
  const faces = new THREE.PlaneGeometry(1.184, .80);
  const boards: FacePose[] = rows.map(([, x, y, z, yaw]) => [pose(x, y, z, yaw)]);
  return { boards, faces, instances: 0, dispose: () => faces.dispose() };
}

export function createGuardrailPanels(trackId: string, trackRoot?: THREE.Object3D) {
  if (typeof document === "undefined") return null;
  const practice = Object.hasOwn(practicePanelSites, trackId) ? practicePanelSites[trackId] : null;
  if (!practice && !Object.hasOwn(specs, trackId)) return null;
  const stations = practice ?? specs[trackId].stations;
  const oldPixels = practice ? trackRoot?.getObjectByName("Sepang_LightPixels") : null;
  if (practice && !oldPixels) return null;
  if (oldPixels) oldPixels.visible = false;
  const group = new THREE.Group();
  group.name = "PITWALL · Rail mount marshal panels";
  // Add this group after native collider registration. It carries visual instances only.
  group.userData.marshalVisualOnly = true;
  const hardware = practice ? practiceHardware(stations) : surveyHardware(specs[trackId].stations, group);
  const buckets = new Map<string, FaceBucket>();
  const motion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  let signals = new Map<number, GuardrailSignal>();
  let phase: Phase = 0, mark = performance.now(), dirty = true;
  let revision = "", fullGreen = false, disposed = false;

  function bucket(flag: Lamp, currentPhase: Phase, carNumber?: string) {
    // Dark phases use a single material except for the two alternating triangles and SC/VSC letters.
    const displayFlag: Lamp = currentPhase === 1 && flag !== "double" && flag !== "sc" && flag !== "vsc" ? "off" : flag;
    const displayPhase = displayFlag === "off" ? 0 : currentPhase;
    const label = displayFlag === "blue" ? carNumber : undefined;
    const key = `${displayFlag}:${displayPhase}:${label ?? ""}`;
    let row = buckets.get(key);
    if (row) return row.mesh;
    const mesh = new THREE.InstancedMesh(hardware.faces, makePixels(displayFlag, displayPhase, label), stations.length * 2);
    mesh.name = "Guardrail panel LED · " + key;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    row = { mesh, carNumber: label };
    buckets.set(key, row);
    group.add(mesh);
    return mesh;
  }
  function free(row: FaceBucket) {
    row.mesh.removeFromParent();
    row.mesh.dispose();
    row.mesh.material.map?.dispose();
    row.mesh.material.dispose();
  }
  function paint(nextPhase: Phase) {
    phase = nextPhase;
    for (const row of buckets.values()) row.mesh.count = 0;
    for (let i = 0; i < hardware.boards.length; i++) {
      const item = signals.get(i + 1);
      const mesh = bucket(item?.flag ?? "off", phase, item?.carNumber);
      const [a, b] = hardware.boards[i];
      mesh.setMatrixAt(mesh.count++, a);
      if (b) mesh.setMatrixAt(mesh.count++, b);
    }
    for (const { mesh } of buckets.values()) if (mesh.count) mesh.instanceMatrix.needsUpdate = true;
    dirty = false;
  }
  function tick(nowMs = performance.now()) {
    // The scene's own RAF drives this scope. No timers or unnecessary texture uploads when idle.
    if (disposed || document.hidden) return;
    const next = !signals.size || motion?.matches ? 0 : (Math.floor(Math.max(0, nowMs - mark) / phaseMs) % 2) as Phase;
    if (dirty || phase !== next) paint(next);
  }
  function setSignals(rows: readonly GuardrailSignal[] | null | undefined, options: GuardrailSignalOptions = {}) {
    if (disposed) return;
    const normalized = new Map<number, GuardrailSignal>();
    const ambiguous = new Set<number>();
    // The relay owns the gate number and car number. Never guess a number or coerce padded identifiers.
    if (Array.isArray(rows)) for (const row of rows.slice(0, 64)) {
      if (!row || !Number.isInteger(row.station) || row.station < 1 || row.station > stations.length || !validFlag.has(row.flag)) continue;
      if (row.flag === "blue" && (typeof row.carNumber !== "string" || !numberPattern.test(row.carNumber))) continue;
      const clean: GuardrailSignal = { station: row.station, flag: row.flag, ...(row.flag === "blue" && { carNumber: row.carNumber }) };
      const existing = normalized.get(row.station);
      if (existing && (existing.flag !== clean.flag || existing.carNumber !== clean.carNumber)) ambiguous.add(row.station);
      else normalized.set(row.station, clean);
    }
    for (const station of ambiguous) normalized.delete(station);
    const nextFullGreen = options.fullGreen === true && [...normalized.values()].some(row => row.flag === "green");
    const nextRevision = [...normalized.values()].sort((a, b) => a.station - b.station).map(r => `${r.station}/${r.flag}/${r.carNumber ?? ""}`).join("|");
    if (nextRevision === revision && nextFullGreen === fullGreen) return;
    const activeLabels = new Set([...normalized.values()].flatMap(r => r.carNumber == null ? [] : [r.carNumber]));
    for (const [key, row] of buckets) if (row.carNumber != null && !activeLabels.has(row.carNumber)) {
      free(row);
      buckets.delete(key);
    }
    // Keep the clock when another station clears or changes. New timing packets
    // must not restart the pulse for flags already lit elsewhere on the track.
    if (!signals.size && normalized.size) mark = options.nowMs ?? performance.now();
    fullGreen = nextFullGreen;
    revision = nextRevision;
    signals = normalized;
    dirty = true;
    tick(options.nowMs);
  }
  function focus(station: number, close = false) {
    const row = stations[station - 1];
    if (!row || !Number.isInteger(station)) return null;
    if (practice) {
      const target = stationVec(row, 1);
      const d = close ? 3.5 : 11;
      return { position: target.clone().add(new THREE.Vector3(d*Math.sin(row[4]), .14, d*Math.cos(row[4]))), target };
    }
    return { position: stationVec(row, close ? 15 : 9), target: stationVec(row, close ? 18 : 12) };
  }
  function proof() {
    return {
      trackId, phase, fullGreen, reducedMotion: motion?.matches === true,
      hardwareMeshBatches: practice ? 0 : 3, hardwareInstances: hardware.instances,
      ledMeshBatches: [...buckets.values()].filter(b => b.mesh.count > 0).length,
      ledInstances: [...buckets.values()].reduce((n, b) => n + b.mesh.count, 0),
      displayed: stations.map((row, i) => ({
        station: i + 1, distance: row[0], position: row.slice(1, 4), yaw: row[4],
        ...(signals.get(i + 1) ?? { flag: "off" }),
      })),
    };
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const row of buckets.values()) free(row);
    for (const child of group.children) if (child instanceof THREE.InstancedMesh) child.dispose();
    buckets.clear();
    group.clear();
    group.removeFromParent();
    hardware.dispose();
    if (oldPixels) oldPixels.visible = true;
  }
  paint(0);
  return { group, setSignals, tick, focus, proof, dispose };
}
