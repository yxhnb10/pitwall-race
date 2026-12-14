import * as THREE from "three";
import { loadTemplate } from "@/lib/ported-car-model";
import type { GroundQuery } from "@/lib/sim/f12026-car/TrackColliderQuery";
import { createSafetyCarGrounding, type SafetyCarWheel } from "./safety-car-ground";
import { createDriverSafetyCarMotion, createSafetyCarMotion } from "./safety-car-motion";
import type { SafetyCarState } from "./safety-car-state";

const asset = "/cars/amg-gt3-evo/model/amg-gt3-evo.glb";
const amber = 0xffb72b;
const green = 0x57ff8b;
const dark = 0x0e1620;
const corners = ["LF", "RF", "LR", "RR"] as const;
const loadingWheels = corners.map((corner): SafetyCarWheel => ({ x: corner.startsWith("L") ? .89 : -.89,
  y: .34, z: corner.endsWith("F") ? 1.38 : -1.29, radius: .34 }));

/** One local render copy of the server-owned AMG. It never enters the player or peer collection. */
export function createSafetyCarView(scene: THREE.Scene, { liveContact = false }: { liveContact?: boolean } = {}) {
  const root = new THREE.Group(); root.name = "PitwallSafetyCar"; root.visible = false;
  scene.add(root);
  const disposables: Array<{ dispose(): void }> = [];
  const own = <T extends { dispose(): void }>(resource: T) => (disposables.push(resource), resource);
  const box = (width: number, height: number, length: number, material: THREE.Material, x: number, y: number, z: number) => {
    const m = new THREE.Mesh(own(new THREE.BoxGeometry(width, height, length)), material);
    m.position.set(x, y, z); return m;
  };
  const paint = own(new THREE.MeshStandardMaterial({ color: 0xb5c6d0, metalness: .45, roughness: .32 }));
  const black = own(new THREE.MeshStandardMaterial({ color: dark, roughness: .65 }));
  const visor = own(new THREE.MeshStandardMaterial({ color: 0x314559, metalness: .55, roughness: .36 }));
  const temporary = new THREE.Group(); temporary.name = "PitwallSafetyCarLoadingBody";
  temporary.add(box(1.96, .49, 4.72, paint, 0, .48, 0), box(1.42, .47, 1.73, visor, 0, .92, -.28));
  const tyre = own(new THREE.CylinderGeometry(.34, .34, .27, 12)); tyre.rotateZ(Math.PI / 2);
  for (const x of [-.89, .89]) for (const z of [-1.29, 1.38]) {
    const wheel = new THREE.Mesh(tyre, black); wheel.position.set(x, .34, z); temporary.add(wheel);
  }
  root.add(temporary);
  const roof = new THREE.Group(); roof.name = "PitwallSafetyCarLightBar"; root.add(roof);
  const amberLeft = own(new THREE.MeshBasicMaterial({ color: 0x453421, toneMapped: false }));
  const amberRight = own(new THREE.MeshBasicMaterial({ color: 0x453421, toneMapped: false }));
  const greenLamp = own(new THREE.MeshBasicMaterial({ color: 0x203927, toneMapped: false }));
  roof.position.set(0, 1.26, -.29);
  roof.add(box(1.34, .065, .29, black, 0, 0, 0), box(.48, .068, .23, amberLeft, -.365, .057, 0),
    box(.48, .068, .23, amberRight, .365, .057, 0), box(.19, .068, .23, greenLamp, 0, .057, 0));

  const label = document.createElement("canvas"); label.width = 512; label.height = 104;
  const ctx = label.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#0a141c"; ctx.fillRect(0, 0, 512, 104);
    ctx.fillStyle = "#ffcc44"; ctx.fillRect(0, 0, 512, 9); ctx.fillRect(0, 95, 512, 9);
    ctx.font = "900 62px system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "center";
    ctx.fillStyle = "#ffffff"; ctx.fillText("SAFETY CAR", 256, 56);
    const map = own(new THREE.CanvasTexture(label)); map.colorSpace = THREE.SRGBColorSpace;
    const material = own(new THREE.MeshBasicMaterial({ map, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2 }));
    const geo = own(new THREE.PlaneGeometry(1.72, .34));
    const rear = new THREE.Mesh(geo, material); rear.position.set(0, .67, -2.42); rear.rotation.y = Math.PI;
    root.add(rear);
    for (const side of [-1, 1]) {
      const door = new THREE.Mesh(geo, material); door.position.set(side * 1.025, .64, -.12); door.rotation.y = side * Math.PI / 2;
      root.add(door);
    }
  }

  let loaded = false, started = false, disposed = false, wheels: Array<{ node: THREE.Object3D; base: THREE.Quaternion }> = [];
  let supports = loadingWheels;
  const grounding = createSafetyCarGrounding();
  let visualYaw = 0;
  const spin = new THREE.Quaternion(), axle = new THREE.Vector3(1, 0, 0);
  const motion = createSafetyCarMotion();
  const currentMotion = liveContact ? createDriverSafetyCarMotion() : null;
  let lights: "amber" | "green" | "off" = "off";
  function prepare() {
    if (started) return;
    started = true;
    void loadTemplate(asset).then(template => {
      if (disposed || !template) return;
      const model = template.clone(true); model.name = "PitwallSafetyCarAMG";
      const extras = model.getObjectByName("CAR")?.userData;
      const modelSupports = corners.map(corner => {
        const centre = extras?.wheelCentres?.["WHEEL_" + corner], radius = extras?.tyreRadius?.[corner];
        return Array.isArray(centre) && centre.length === 3 && centre.every(Number.isFinite) && Number.isFinite(radius) && radius > 0
          ? { x: centre[0], y: centre[1], z: centre[2], radius } : null;
      });
      if (modelSupports.every(w => w !== null)) supports = modelSupports;
      model.traverse(node => {
        const mesh = node as THREE.Mesh;
        if (mesh.isMesh) {
          const select = (m: THREE.Material) => m.name.includes("Mercedes_AMG_GT3_Evo_Livery") ? paint : m;
          mesh.material = Array.isArray(mesh.material) ? mesh.material.map(select) : select(mesh.material);
        }
        if (/^WHEEL_(LF|RF|LR|RR)$/.test(node.name)) wheels.push({ node, base: node.quaternion.clone() });
      });
      root.add(model);
      temporary.visible = false;
      loaded = true;
    }).catch(() => { /* Keep the distinct marked cover car until a reload. */ });
  }
  return {
    prepare,
    update(sc: SafetyCarState | null, now: number, authorized = false, hostNow = NaN, ground?: GroundQuery | null) {
      const p = sc?.pose;
      if (!p) { root.visible = false; motion.reset(); currentMotion?.reset(); lights = "off"; return; }
      prepare();
      const visual = currentMotion?.update(p, hostNow) ?? motion.update(p, now);
      const seat = grounding.seat(ground, visual.x, visual.y, visual.z, visual.yaw, supports);
      root.visible = true;
      root.position.set(visual.x, seat.y, visual.z);
      root.quaternion.copy(seat.rotation);
      visualYaw = visual.yaw;
      spin.setFromAxisAngle(axle, visual.wheelRadians);
      for (const w of wheels) w.node.quaternion.copy(w.base).multiply(spin);
      lights = sc.lights === "amber" && authorized ? "green" : sc.lights;
      const left = Math.floor(now / 520) % 2 === 0;
      amberLeft.color.setHex(lights === "amber" && left ? amber : 0x453421);
      amberRight.color.setHex(lights === "amber" && !left ? amber : 0x453421);
      greenLamp.color.setHex(lights === "green" ? green : 0x203927);
    },
    proof: () => ({ visible: root.visible, model: loaded, vehicle: "amg-gt3", position: root.position.toArray(), yaw: visualYaw, lights,
      ground: root.visible ? grounding.proof() : null,
      ...(currentMotion && { contactPose: currentMotion.proof() }) }),
    dispose() { disposed = true; root.removeFromParent(); wheels = []; disposables.forEach(resource => resource.dispose()); },
  };
}
