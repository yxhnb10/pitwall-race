import type { Material, Mesh, Object3D } from "three";

type Weather = {
  windVxMs: number; windVzMs: number; trackTempC: number;
  rainIntensity: number; waterMm: number; sun: { elevationDeg: number };
};
type Kind = "cloth" | "palm" | "leaves" | "distant";
const clamp = (v: number) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;

export function heatStrength(w: Weather) {
  // Hot pavement, low angle of sight. Wet surfaces and night suppress shimmer.
  return clamp((w.trackTempC - 32) / 14) * clamp(w.sun.elevationDeg / 16)
    * clamp(1 - w.waterMm * 6) * clamp(1 - 10 * w.rainIntensity);
}

function category(mesh: Mesh): Kind | undefined {
  if (mesh.name === "Sepang_SupporterFlags" && mesh.geometry.getAttribute("_flex")) return "cloth";
  if (/^Sepang_OilPalm_/.test(mesh.name)) return "palm";
  if (/^Sepang_(PalmLeaf|PalmLight|Grove[0-3]|Broadleaf|ForestFringe|Understorey.*)$/.test(mesh.name)) return "leaves";
  if (/^Sepang_(EventType|K1Fans|GrandstandFans|Canopy.*|Pit_Back|Pit_Glass.*|PaddockRoof|VenueBack|Armco|BarrierSteel|BarrierTop|Stair|Seats_.*|VenueCanopy|Parking.*|MarshalGlass|MarshallCabin|Shuttle[01])$/.test(mesh.name)) return "distant";
}

// The same vertex pass handles reflections and instancing. No extra screen pass,
// colour-buffer copy, or distortion of the HUD, racing line, lights or cars.
function vertexBody(kind: Kind) {
  const weight = kind === "cloth" ? "_flex * _flex * 0.18" :
    kind === "palm" ? "smoothstep(0.48, 3.35, length(position.xz)) * 0.205" : "0.098";
  return `
  #include <project_vertex>
  {
    float pwRange = -mvPosition.z;
    float pwTime = pwSepangAir.x;
    vec3 pwRelative = mvPosition.xyz * mat3(viewMatrix);
    vec3 pwSite = pwRelative + cameraPosition;
    ${kind === "distant" ? "" : `
      if (pwRange > 0.0 && pwRange < 365.0 && dot(pwSepangAir.yz,pwSepangAir.yz) > 0.00001) {
        float pwWeight = ${weight};
        float pwPhase = 0.37 * pwSite.x + 0.54 * pwSite.z;
        float pwWave = 0.58 + 0.29 * sin(pwPhase - pwTime * 1.7) + 0.13 * sin(3.7 * pwPhase + pwTime * 4.1);
        ${kind === "cloth" ? "pwWave += 0.35 * sin(6.3 * (pwSite.x + pwSite.z) - pwTime * 7.3);" : ""}
        vec2 pwOffset = pwSepangAir.yz * (pwWeight * pwWave * (1.0 - smoothstep(235.0,365.0,pwRange)));
        vec3 pwMove = vec3(pwOffset.x, 0.16 * length(pwOffset), pwOffset.y);
        mvPosition.xyz += mat3(viewMatrix) * pwMove;
        gl_Position = projectionMatrix * mvPosition;
      }`}
    if (pwSepangAir.w > 0.0 && pwRange > 95.0) {
      float pwBand = 1.0 - smoothstep(0.012, 0.055, abs(pwRelative.y) / pwRange);
      float pwStrength = pwBand * pwSepangAir.w * smoothstep(95.0, 245.0, pwRange);
      float pwPhase = dot(pwSite,vec3(1.14,3.1,-0.71));
      float pwRise = 0.63 * sin(pwPhase - pwTime * 5.7) + 0.37 * sin(1.67 * pwPhase - pwTime * 9.1);
      gl_Position.y += pwRise * pwStrength * gl_Position.w * 0.00185;
    }
  }`;
}

function fitMaterial(mat: Material, kind: Kind, uniform: { value: Float32Array }) {
  const previous = mat.onBeforeCompile;
  const cache = mat.customProgramCacheKey;
  const key = cache.call(mat) + "/sepang-air/" + kind;
  mat.customProgramCacheKey = () => key;
  mat.onBeforeCompile = function(shader, renderer) {
    previous.call(this, shader, renderer);
    shader.uniforms.pwSepangAir = uniform;
    shader.vertexShader = "uniform vec4 pwSepangAir;\n"
      + (kind === "cloth" ? "attribute float _flex;\n" : "")
      + shader.vertexShader.replace("#include <project_vertex>", vertexBody(kind));
  };
  mat.needsUpdate = true;
  return () => {
    mat.onBeforeCompile = previous;
    mat.customProgramCacheKey = cache;
    mat.needsUpdate = true;
  };
}

type Point = [number, number, number, number?];

function serviceCart(node: Object3D, points: Point[], speed: number) {
  const start = node.position.clone(), rest = node.quaternion.clone();
  const at = start.clone(), ahead = at.clone(), rear = at.clone();
  const distance = [0];
  for (let i = 0; i < points.length; i++) {
    const [x,y,z] = points[i]!, next = points[(i+1)%points.length]!;
    distance.push(distance[i]! + Math.hypot(next[0]-x,next[1]-y,next[2]-z));
  }
  const length = distance[points.length]!;
  function sample(m: number, out: typeof at) {
    const s = (m + length) % length;
    let lo = 0, hi = points.length;
    while (hi - lo > 1) {
      const mid = (lo+hi) >> 1;
      if (s < distance[mid]!) hi = mid;
      else lo = mid;
    }
    const t = (s-distance[lo]!) / Math.max(.0001,distance[hi]!-distance[lo]!);
    const a = points[lo]!, b = points[hi % points.length]!;
    out.set(a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t);
    return (a[3] ?? 0) + ((b[3] ?? 0) - (a[3] ?? 0)) * t;
  }
  let s = 0;
  return {
    advance(dt: number) {
      // Slow down through the service-road hairpins. Interpolate along distance
      // rather than waypoint indices to avoid acceleration at changes of spacing.
      sample(s-1.6,rear); sample(s+1.6,ahead);
      const straight = clamp((rear.distanceTo(ahead)-2.5)/.68);
      s = (s + dt * (1.5 + (speed-1.5) * straight)) % length;
      const roll = sample(s,at); sample(s-.85,rear); sample(s+.85,ahead);
      node.position.copy(at);
      ahead.sub(rear);
      node.rotation.set(roll, Math.atan2(-ahead.z,ahead.x), Math.atan2(ahead.y,Math.hypot(ahead.x,ahead.z)), "YZX");
      node.updateMatrix();
      node.updateMatrixWorld(true);
    },
    restore() {
      node.position.copy(start); node.quaternion.copy(rest);
      node.updateMatrix(); node.updateMatrixWorld(true);
    },
  };
}

export function createSepangAtmosphere(root: Object3D) {
  const air = {value:new Float32Array(4)};
  const seen = new Set<Material>();
  const restore: Array<() => void> = [];
  const carts: ReturnType<typeof serviceCart>[] = [];
  root.traverse(o => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const path = mesh.userData.serviceLoop;
    if (Array.isArray(path) && path.length > 2 && mesh.userData.metresPerSecond > 0)
      carts.push(serviceCart(mesh, path, mesh.userData.metresPerSecond));
    const kind = category(mesh);
    if (!kind) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (seen.has(m)) continue;
      seen.add(m);
      restore.push(fitMaterial(m,kind,air));
    }
  });
  let previous = NaN;
  return {
    update(ms: number, wx: Weather, paused: boolean, reduced: boolean, budget: boolean) {
      const dt = Number.isFinite(previous) ? Math.max(0,Math.min(.1,(ms-previous)/1000)) : 0;
      previous = ms;
      if (paused) return;
      const u = air.value;
      if (reduced) { u.fill(0); return; }
      u[0] = (u[0]! + dt) % (Math.PI * 20);
      const speed = Math.hypot(wx.windVxMs,wx.windVzMs);
      const gain = (budget ? .6 : 1) / Math.max(5,speed);
      u[1] = Number.isFinite(speed) ? wx.windVxMs * gain : 0;
      u[2] = Number.isFinite(speed) ? wx.windVzMs * gain : 0;
      u[3] = budget ? 0 : heatStrength(wx);
      if (dt) for (const cart of carts) cart.advance(dt);
    },
    dispose() {
      for (const undo of restore) undo();
      for (const cart of carts) cart.restore();
      restore.length = carts.length = 0;
      seen.clear();
    }
  };
}

