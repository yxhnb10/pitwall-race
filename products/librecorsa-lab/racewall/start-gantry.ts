import * as THREE from "three";

// The server supplies absolute timestamps. Joining halfway through a sequence
// must not start a fresh five-second warning on the new client.
export function startAspect(raw: unknown, now: number) {
  const s = raw as { kind?: string; at?: number; end?: number } | null;
  const dark = { text: "", blue: false, green: false, amber: false, reds: 0 };
  if (!s || !Number.isFinite(now) || !Number.isFinite(s.at)) return dark;
  if (s.kind === "suspended") return { ...dark, amber: true };
  if (!Number.isFinite(s.end) || now >= s.end!) return dark;
  const elapsed = now - s.at!;
  if (s.kind === "abort" && elapsed >= 0) return { ...dark, text: "ABORTED START", amber: true };
  if (s.kind === "formation") return { ...dark, green: elapsed >= 0 };
  if (s.kind !== "start" || elapsed < -5000) return dark;
  if (elapsed < 0) return { ...dark, text: "Pre-Start", blue: Math.floor((elapsed + 5000) / 250) % 2 === 0 };
  return { ...dark, reds: Math.min(5, 1 + Math.floor(elapsed / 1000)) };
}

// Pit-out shows local civil time in Sepang (UTC+8). A session clock
// can reset during starts or a red flag and must never drive this dial.
export function pitClock(root: THREE.Object3D) {
  const hands = ["Hour", "Minute", "Second"].flatMap((name, index) => {
    const hand = root.getObjectByName("Sepang_Exit" + name);
    if (!hand || !Array.isArray(hand.userData.clockAxis)) return [];
    const axis = new THREE.Vector3().fromArray(hand.userData.clockAxis).normalize();
    const rest = Number(hand.userData.restAngle);
    const period = [43200, 3600, 60][index]!;
    return [{ hand, axis, rest, period }];
  });
  let previous = -1;
  return (epochMs: number) => {
    const second = Math.floor(epochMs / 1000) + 28800;
    if (previous === second) return;
    previous = second;
    for (const { hand, axis, rest, period } of hands) {
      hand.quaternion.setFromAxisAngle(axis, ((second % period) / period) * Math.PI * 2 - rest);
      hand.updateMatrix();
    }
  };
}

export function createStartGantry(root: THREE.Object3D) {
  const releases: Array<() => void> = [];
  function face(id: string) {
    const mesh = root.getObjectByName("Sepang_" + id);
    if (!(mesh instanceof THREE.Mesh)) return null;
    const old = mesh.material;
    const canvas = document.createElement("canvas");
    canvas.width = 1024; canvas.height = 144;
    const ctx = canvas.getContext("2d")!;
    const map = new THREE.CanvasTexture(canvas);
    map.flipY = false;
    map.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.MeshBasicMaterial({ map, toneMapped: false, side: THREE.DoubleSide });
    mesh.material = material;
    releases.push(() => { mesh.material = old; map.dispose(); material.dispose(); });
    // Cache the diode lattice once. Redrawing it every frame stalls the start.
    const cell = document.createElement("canvas");
    cell.width = cell.height = 4;
    const dot = cell.getContext("2d")!;
    dot.fillStyle = "rgba(2,4,7,.83)";
    dot.fillRect(0,0,4,4);
    dot.globalCompositeOperation = "destination-out";
    dot.beginPath(); dot.arc(2,2,1.88,0,Math.PI*2); dot.fill();
    const lattice = ctx.createPattern(cell, "repeat");
    const ad = id === "StartAd";
    let last: string | null = null;
    return (text: string) => {
      if (text === last) return;
      last = text;
      const gulf = text === "GULF AIR";
      ctx.fillStyle = ad ? gulf ? "#0b1934" : "#17191e" : "#13171c";
      ctx.fillRect(0, 0, 1024, 144);
      if (text) {
        ctx.save();
        ctx.font = ad ? gulf ? "bold 108px Arial" : "italic 900 118px Arial" : "bold 120px Arial";
        ctx.fillStyle = ad ? gulf ? "#ffeac3" : "#d4ff16" : "#ffc344";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        if (ad) {
          for (let j=0; j<(gulf ? 5 : 3); j++) {
            const x = (gulf ? 113 : 129) + j * 17;
            const y = gulf ? 32 + 17*j : 34;
            ctx.beginPath();
            ctx.moveTo(x,y);
            ctx.lineTo(gulf ? 280 : x+11,y);
            ctx.lineTo(gulf ? 263 : x-16,gulf ? y+13 : 111);
            ctx.lineTo(gulf ? x+25 : x-27,gulf ? y+13 : 111);
            ctx.fill();
          }
        } else {
          ctx.shadowColor = "#e79313"; ctx.shadowBlur = 5;
        }
        ctx.fillText(text,ad ? (gulf ? 582 : 538) : 512,78,ad ? 663 : 969);
        ctx.restore();
      }
      if (lattice) {
        ctx.fillStyle = lattice;
        ctx.fillRect(0,0,1024,144);
      }
      ctx.fillStyle = "rgba(0,0,0,.37)";
      for (let x=0;x<=1024;x+=128) ctx.fillRect(x-1,0,2,144);
      ctx.fillRect(0,71,1024,2);
      map.needsUpdate = true;
    };
  }
  function lamps(id: string, color: number) {
    const mesh = root.getObjectByName("Sepang_" + id);
    if (!(mesh instanceof THREE.Mesh) || !(mesh.material instanceof THREE.MeshStandardMaterial)) return;
    const old = mesh.material, m = old.clone();
    mesh.material = m;
    m.emissive.setHex(color); m.emissiveIntensity = 0;
    releases.push(() => { mesh.material = old; m.dispose(); });
    return (on: boolean) => { m.emissiveIntensity = on ? 3 : 0; };
  }
  const showTime = pitClock(root);
  const front = face("StartInfo"), back = face("StartAd");
  const blue = lamps("GridLED",0x003bff), green = lamps("LaunchGreen",0x00ff46), amber = lamps("AbortAmber",0xff7500);
  return {
    update(raw: unknown, now: number) {
      showTime(Date.now());
      const view = startAspect(raw, now);
      front?.(view.text);
      back?.(Math.floor(now / 12000) % 2 === 0 ? "GULF AIR" : "PITWALL");
      blue?.(view.blue); green?.(view.green); amber?.(view.amber);
      return view.reds;
    },
    dispose() { for (const release of releases) release(); releases.length = 0; },
  };
}
