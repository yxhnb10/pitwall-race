import * as THREE from "three";
import type { BuiltTrackData } from "@/lib/track-data";
import { createGroundHit, type GroundQuery } from "@/lib/sim/f12026-car/TrackColliderQuery";
import layoutData from "./white-line-layouts.json";

const stripeWidth = .12;
const surfaceLift = .028;
const paintMeshName = "PitwallWhiteLineLinks";
const layouts: Readonly<Record<string, {
  lengthM: number;
  authoredLinkPoints: { left: number[][][]; right: number[][][] };
}>> = layoutData.layouts;

type LinkMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;

export function buildWhiteLinePaint(track: BuiltTrackData) {
  const group = new THREE.Group();
  group.name = "PitwallWhiteLinePaint";
  group.matrixAutoUpdate = false;
  const layout = track.id && Object.hasOwn(layouts, track.id) ? layouts[track.id] : undefined;
  if (!layout || Math.abs(track.totalLengthM - layout.lengthM) > .01) return group;

  const vertices: number[] = [];
  const indices: number[] = [];
  const authoredHeights: number[] = [];
  for (const [side, sign] of [["left", -1], ["right", 1]] as const) {
    for (const line of layout.authoredLinkPoints[side]) {
      const base = vertices.length / 3;
      for (const [i, [s, x, y, z]] of line.entries()) {
        const { tangent } = track.getSampleAtDistance(s);
        const width = stripeWidth / Math.hypot(tangent.x, tangent.z);
        // Preserve the scoring edge. All of the visible stripe is on the track side of it.
        vertices.push(x, y + surfaceLift, z, x + sign * tangent.z * width, y + surfaceLift, z - sign * tangent.x * width);
        authoredHeights.push(y, y);
        if (i > 0) {
          const a = base + 2 * (i - 1);
          indices.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
        }
      }
    }
  }
  if (!vertices.length) return group;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  const material = new THREE.MeshBasicMaterial({
    color: 0xe9e9e3,
    side: THREE.DoubleSide,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = paintMeshName;
  mesh.userData.authoredHeights = new Float32Array(authoredHeights);
  mesh.matrixAutoUpdate = false;
  group.add(mesh);
  return group;
}

function linkMesh(group: THREE.Group) {
  return group.getObjectByName(paintMeshName) as LinkMesh | undefined;
}

export function conformWhiteLinePaint(group: THREE.Group, ground: GroundQuery) {
  const mesh = linkMesh(group);
  if (!mesh) return;
  const { geometry } = mesh;
  const positions = geometry.getAttribute("position");
  const heights = mesh.userData.authoredHeights as Float32Array;
  const hit = createGroundHit();
  for (let i = 0; i < positions.count; i++) {
    const y = heights[i];
    const sameRoad = ground.query(positions.getX(i), positions.getZ(i), y + 1, hit) && Math.abs(hit.height - y) < 1;
    positions.setY(i, (sameRoad ? hit.height : y) + surfaceLift);
  }
  positions.needsUpdate = true;
  geometry.computeBoundingSphere();
}

export function disposeWhiteLinePaint(group: THREE.Group) {
  const mesh = linkMesh(group);
  if (!mesh) return;
  mesh.removeFromParent();
  mesh.geometry.dispose();
  mesh.material.dispose();
  group.removeFromParent();
}
