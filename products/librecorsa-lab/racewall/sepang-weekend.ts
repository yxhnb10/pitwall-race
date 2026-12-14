import type { Object3D, Mesh, MeshStandardMaterial, Texture } from "three";

// One atlas per effect. Both tiers share a sampler. Only the texture transform
// changes, so spectators need no scene traversal or texture upload per frame.
export function createSepangWeekend(root: Object3D) {
  const crowd = new Set<Texture>();
  const screens = new Set<Texture>();
  for (const key of ["GrandstandFans", "K1Fans", "VideoBoard"]) {
    const mesh = root.getObjectByName("Sepang_" + key) as Mesh | undefined;
    const material = mesh?.material as MeshStandardMaterial | undefined;
    const video = key === "VideoBoard";
    if (material?.userData?.pitwallFrames !== (video ? 3 : 4) || !material?.map) continue;
    if (video) {
      screens.add(material.map);
      if (material.emissiveMap) screens.add(material.emissiveMap);
    } else crowd.add(material.map);
  }
  let lastPose = -1, lastAd = -1;
  return {
    update(ms: number, holdCrowd = false) {
      if (!Number.isFinite(ms)) return;
      const pose = Math.floor(ms / 210) & 3;
      const ad = Math.floor(Math.max(ms, 0) / 12000) % 3;
      if (!holdCrowd && pose !== lastPose) {
        for (const map of crowd) map.offset.y = pose / 4;
        lastPose = pose;
      }
      if (ad !== lastAd) {
        for (const map of screens) map.offset.y = ad / 3;
        lastAd = ad;
      }
    },
    dispose() {
      for (const map of crowd) map.offset.y = 0;
      for (const map of screens) map.offset.y = 0;
      crowd.clear();
      screens.clear();
    },
  };
}

