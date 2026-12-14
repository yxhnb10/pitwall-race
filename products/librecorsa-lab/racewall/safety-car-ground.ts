import * as THREE from "three";
import { createGroundHit, type GroundQuery } from "@/lib/sim/f12026-car/TrackColliderQuery";

export type SafetyCarWheel = { x: number; y: number; z: number; radius: number };
const seatClearanceM = .005;
const probeAboveM = 1.05;
const maxBelowM = 1.05;
const maxGrade = .35;
const clampGrade = (value: number) => Math.max(-maxGrade, Math.min(maxGrade, value));
const axlePairs = [[0, 1], [2, 3]] as const;
const sidePairs = [[0, 2], [1, 3]] as const;

// Wheel order is front-left, front-right, rear-left, rear-right. The authoritative
// XZ and heading never move; the collider supplies only visual heave, pitch and roll.
export function createSafetyCarGrounding() {
  const hit = createGroundHit();
  const normal = new THREE.Vector3(), forward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const point = new THREE.Vector3(), basis = new THREE.Matrix4();
  const rotation = new THREE.Quaternion();
  const floors = new Float64Array(4), offsets = new Float64Array(4), clearances = new Float64Array(4);
  let pitchRad = 0, rollRad = 0, groundedWheels = 0;
  const surface = (ground: GroundQuery, x: number, y: number, z: number) => {
    const query = ground.queryBase ?? ground.query;
    return query.call(ground, x, z, y + probeAboveM, hit) && hit.ny >= .65 && Number.isFinite(hit.height) &&
      hit.height >= y - maxBelowM && hit.height <= y + probeAboveM ? hit.height : NaN;
  };
  return {
    seat(ground: GroundQuery | null | undefined, x: number, y: number, z: number, yaw: number, wheels: readonly SafetyCarWheel[]) {
      const sx = Math.sin(yaw), cz = Math.cos(yaw);
      pitchRad = rollRad = groundedWheels = 0;
      clearances.fill(NaN);
      forward.set(sx, 0, cz);
      normal.set(0, 1, 0);
      let support = NaN;
      if (ground && wheels.length === 4) {
        for (let i = 0; i < 4; i++) {
          const w = wheels[i];
          floors[i] = surface(ground, x + cz * w.x + sx * w.z, y, z - sx * w.x + cz * w.z);
        }
        let slopeX = 0, slopeZ = 0, pairsX = 0, pairsZ = 0;
        for (const [a, b] of axlePairs) if (Number.isFinite(floors[a]) && Number.isFinite(floors[b])) {
          slopeX += (floors[a] - floors[b]) / (wheels[a].x - wheels[b].x); pairsX++;
        }
        for (const [a, b] of sidePairs) if (Number.isFinite(floors[a]) && Number.isFinite(floors[b])) {
          slopeZ += (floors[a] - floors[b]) / (wheels[a].z - wheels[b].z); pairsZ++;
        }
        slopeX = pairsX ? clampGrade(slopeX / pairsX) : 0;
        slopeZ = pairsZ ? clampGrade(slopeZ / pairsZ) : 0;
        pitchRad = Math.atan(slopeZ);
        rollRad = Math.atan(slopeX);
        forward.set(sx, slopeZ, cz).normalize();
        normal.set(-cz * slopeX - sx * slopeZ, 1, sx * slopeX - cz * slopeZ).normalize();
      }
      right.crossVectors(normal, forward).normalize();
      up.crossVectors(forward, right);
      rotation.setFromRotationMatrix(basis.makeBasis(right, up, forward));
      if (ground && wheels.length === 4) {
        for (let i = 0; i < 4; i++) {
          const w = wheels[i];
          // Recheck under the rotated tread, which moves on both steep grades and banks.
          point.set(w.x, w.y - w.radius, w.z).applyQuaternion(rotation);
          floors[i] = surface(ground, x + point.x, y, z + point.z);
          offsets[i] = point.y;
          if (!Number.isFinite(floors[i])) continue;
          const rootHeight = floors[i] - offsets[i];
          support = Number.isFinite(support) ? Math.max(support, rootHeight) : rootHeight;
          groundedWheels++;
        }
        if (!groundedWheels) support = surface(ground, x, y, z);
        if (groundedWheels) for (let i = 0; i < 4; i++) clearances[i] = support + seatClearanceM + offsets[i] - floors[i];
      }
      return { y: Number.isFinite(support) ? support + seatClearanceM : y + .025, rotation };
    },
    proof: () => ({ groundedWheels, pitchRad, rollRad, wheelClearancesM: Array.from(clearances, v => Number.isFinite(v) ? v : null) }),
  };
}
